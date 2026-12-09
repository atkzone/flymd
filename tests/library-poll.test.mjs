// Android 库「外部改动感知」单测。
//
// SAF 没有 inotify：别的 App 改了库里的笔记，索引和文件树都不会动。
// 这里给轮询这条补上保险丝，重点咬住四条契约：
//   1. 首轮 / 换库只回填基线，**绝不能**把整库当「新增」推一遍；
//   2. 自己刚写过的路径在宽限期内不重复上报（indexAutoSync 已经推过了）；
//   3. 删除只能走全量重建（后端没有删单条接口），变更过多也走重建；
//   4. 读失败静默并保留旧基线，不能把「读不到」当成「文件全没了」。
//
// 跑法：npm test（node --test tests/*.test.mjs）
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const ROOT = new URL('..', import.meta.url)

function loadPoll(overrides = {}) {
  const file = new URL('src/fork/libraryPoll.ts', ROOT)
  const code = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText

  const stubs = {
    '../utils/library': { getActiveLibraryRoot: async () => null },
    '../core/androidUri': { isContentUri: (p) => String(p).startsWith('content://') },
    './libraryScan': { scanAllFiles: async () => ({ entries: [], dirErrors: 0 }) },
    '../core/fsWriteNotify': { FORK_FS_WRITTEN: 'fork:fs-written' },
    '../fileTree': { default: { refresh: async () => {} } },
    './pushedIndex': {
      pushOneDoc: async () => true,
      warmPushedIndex: async () => true,
      dropDocs: async () => 1,
    },
    ...overrides,
  }

  const exportsObj = {}
  const sandbox = {
    exports: exportsObj,
    module: { exports: exportsObj },
    require: (id) => {
      if (id in stubs) return stubs[id]
      throw new Error(`未预期的外部依赖: ${id}`)
    },
    console: { warn() {}, log() {}, info() {}, error() {} },
    Promise,
    Date,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  }
  vm.runInNewContext(code, sandbox, { filename: fileURLToPath(file) })
  return sandbox.exports
}

const TREE_A = 'content://com.android.externalstorage.documents/tree/primary%3ANotes'
const TREE_B = 'content://com.android.externalstorage.documents/tree/primary%3AOther'

const f = (path, size = 10, mtimeMs = 1000) => ({ path: `${TREE_A}/doc/${path}`, isDir: false, size, mtimeMs })

// vm 里造出来的对象 prototype 和宿主不同，deepStrictEqual 会判「结构相同但不等」
const plain = (v) => JSON.parse(JSON.stringify(v))

/** 造一个 poller + 录制所有副作用 */
function makeHarness(opts = {}) {
  let files = opts.files ?? [f('a.md'), f('b.md')]
  let listError = null
  let listScan = null
  let clock = 1000
  const calls = { list: [], push: [], rebuild: [], drop: [], refresh: 0 }
  const dropResult = opts.dropResult ?? null

  const poller = loadPoll().createLibraryPoller({
    listTree: async (root) => {
      calls.list.push(root)
      if (listError) throw listError
      if (listScan) return listScan
      return files
    },
    pushOne: async (root, path) => {
      calls.push.push(path)
    },
    drop: async (root, paths) => {
      calls.drop.push({ root, paths: [...paths] })
      if (dropResult === 'fail') throw new Error('后端不认 search.drop')
      if (dropResult === 'unsupported') return -1
      return paths.length
    },
    rebuild: async (root) => {
      calls.rebuild.push(root)
    },
    refreshTree: async () => {
      calls.refresh += 1
    },
    now: () => clock,
    maxIncremental: opts.maxIncremental ?? 20,
    maxDrop: opts.maxDrop ?? 200,
    selfWriteGraceMs: opts.graceMs ?? 5000,
    log: () => {},
    // 老版本后端（没有 drop）的装配形态
    ...(opts.noDrop ? { drop: undefined } : {}),
  })

  return {
    poller,
    calls,
    setFiles: (next) => { files = next },
    setScan: (next) => { listScan = next },
    failList: (err) => { listError = err },
    advance: (ms) => { clock += ms },
  }
}

// ---------------------------------------------------------------------------
// 纯函数
// ---------------------------------------------------------------------------

test('buildSnapshot：只留文件，空路径与目录丢掉，缺字段按 0', () => {
  const { buildSnapshot } = loadPoll()
  const snap = buildSnapshot([
    { path: '/x/a.md', size: 12, mtimeMs: 34 },
    { path: '/x/dir', isDir: true, size: 0 },
    { path: '', size: 1 },
    { path: '/x/b.md' },
    null,
  ])
  assert.deepEqual(Array.from(snap.keys()).sort(), ['/x/a.md', '/x/b.md'])
  assert.deepEqual(plain(snap.get('/x/b.md')), { path: '/x/b.md', size: 0, mtimeMs: 0 })
})

test('diffSnapshot：新增 / 改过（size 或 mtime 变）/ 删除，顺序稳定', () => {
  const { buildSnapshot, diffSnapshot } = loadPoll()
  const prev = buildSnapshot([
    { path: '/a', size: 1, mtimeMs: 10 },
    { path: '/b', size: 2, mtimeMs: 20 },
    { path: '/c', size: 3, mtimeMs: 30 },
  ])
  const next = buildSnapshot([
    { path: '/b', size: 2, mtimeMs: 21 }, // 只有 mtime 变
    { path: '/c', size: 4, mtimeMs: 30 }, // 只有 size 变
    { path: '/d', size: 5, mtimeMs: 40 }, // 新增
  ])
  const diff = plain(diffSnapshot(prev, next))
  assert.deepEqual(diff.added, ['/d'])
  assert.deepEqual(diff.changed, ['/b', '/c'])
  assert.deepEqual(diff.removed, ['/a'])
})

test('diffSnapshot：完全没变就是空 diff', () => {
  const { buildSnapshot, diffSnapshot, diffIsEmpty } = loadPoll()
  const a = buildSnapshot([{ path: '/a', size: 1, mtimeMs: 10 }])
  const b = buildSnapshot([{ path: '/a', size: 1, mtimeMs: 10 }])
  assert.equal(diffIsEmpty(diffSnapshot(a, b)), true)
})

test('shouldTick：不可见不跑、首次跑、间隔没到不跑', () => {
  const { shouldTick, POLL_INTERVAL_MS } = loadPoll()
  assert.equal(shouldTick({ visible: false, now: 1e6, lastAt: 0 }), false)
  assert.equal(shouldTick({ visible: true, now: 1e6, lastAt: 0 }), true)
  assert.equal(shouldTick({ visible: true, now: 1e6, lastAt: 1e6 - POLL_INTERVAL_MS + 1 }), false)
  assert.equal(shouldTick({ visible: true, now: 1e6, lastAt: 1e6 - POLL_INTERVAL_MS }), true)
})

// ---------------------------------------------------------------------------
// poller 行为
// ---------------------------------------------------------------------------

test('首轮只回填基线：不推索引、不重建、不刷树', async () => {
  const h = makeHarness()
  assert.equal(await h.poller.tick(TREE_A), null)
  assert.equal(h.poller.peek().size, 2)
  assert.deepEqual(h.calls.push, [])
  assert.deepEqual(h.calls.rebuild, [])
  assert.equal(h.calls.refresh, 0)
})

test('换库不当新增：第二次 tick 直接换基线，不把整个新库推上去', async () => {
  const h = makeHarness()
  await h.poller.tick(TREE_A)
  const other = [{ path: `${TREE_B}/doc/x.md`, isDir: false, size: 1, mtimeMs: 1 }]
  h.setFiles(other)

  assert.equal(await h.poller.tick(TREE_B), null)
  assert.deepEqual(h.calls.push, [])
  assert.deepEqual(h.calls.rebuild, [])
  assert.equal(h.poller.peek().has(`${TREE_B}/doc/x.md`), true)
})

test('新增 + 改过：逐条重推，并刷一次文件树', async () => {
  const h = makeHarness({ files: [f('a.md')] })
  await h.poller.tick(TREE_A)

  h.setFiles([f('a.md', 10, 2000), f('b.md')]) // a 的 mtime 变了 + b 新增
  const diff = plain(await h.poller.tick(TREE_A))

  assert.deepEqual(diff.added, [f('b.md').path])
  assert.deepEqual(diff.changed, [f('a.md').path])
  assert.deepEqual(h.calls.push.sort(), [f('a.md').path, f('b.md').path])
  assert.deepEqual(h.calls.rebuild, [], '少量变更不该走全量重建')
  assert.equal(h.calls.refresh, 1)
})

test('删除：走 search.drop 精确删条目，不做全量重建', async () => {
  const h = makeHarness({ files: [f('a.md'), f('b.md')] })
  await h.poller.tick(TREE_A)

  h.setFiles([f('a.md')])
  const diff = plain(await h.poller.tick(TREE_A))

  assert.deepEqual(diff.removed, [f('b.md').path])
  assert.deepEqual(h.calls.drop, [{ root: TREE_A, paths: [f('b.md').path] }])
  assert.deepEqual(h.calls.rebuild, [], '删一条就整树重建，5000 篇的库要几分钟')
  assert.deepEqual(h.calls.push, [], '删除不能靠逐条 push —— 那只会把幽灵条目再写一遍')
  assert.equal(h.calls.refresh, 1)
})

test('删除：后端不支持 drop（返回 -1）时回退全量重建', async () => {
  const h = makeHarness({ files: [f('a.md'), f('b.md')], dropResult: 'unsupported' })
  await h.poller.tick(TREE_A)

  h.setFiles([f('a.md')])
  await h.poller.tick(TREE_A)

  assert.equal(h.calls.drop.length, 1, '先试过精确删')
  assert.deepEqual(h.calls.rebuild, [TREE_A], '不支持就必须回退，否则幽灵条目永远清不掉')
})

test('删除：drop 抛错也回退重建（失败不能静默丢删除）', async () => {
  const h = makeHarness({ files: [f('a.md'), f('b.md')], dropResult: 'fail' })
  await h.poller.tick(TREE_A)

  h.setFiles([f('a.md')])
  await h.poller.tick(TREE_A)

  assert.deepEqual(h.calls.rebuild, [TREE_A])
})

test('删除：装配里没有 drop（老版本）直接走重建', async () => {
  const h = makeHarness({ files: [f('a.md'), f('b.md')], noDrop: true })
  await h.poller.tick(TREE_A)

  h.setFiles([f('a.md')])
  await h.poller.tick(TREE_A)

  assert.deepEqual(h.calls.drop, [])
  assert.deepEqual(h.calls.rebuild, [TREE_A])
})

test('删除过多：超过 maxDrop 直接重建（一次删上百条时事务重建更省）', async () => {
  const many = Array.from({ length: 5 }, (_, i) => f(`f${i}.md`))
  const h = makeHarness({ files: many, maxDrop: 2 })
  await h.poller.tick(TREE_A)

  h.setFiles([f('f0.md')])
  await h.poller.tick(TREE_A)

  assert.deepEqual(h.calls.drop, [], '超过阈值就别逐条删了')
  assert.deepEqual(h.calls.rebuild, [TREE_A])
})

test('删除 + 少量新增：先删后推，两条路各走各的', async () => {
  const h = makeHarness({ files: [f('a.md'), f('b.md')] })
  await h.poller.tick(TREE_A)

  h.setFiles([f('a.md'), f('c.md')])
  const diff = plain(await h.poller.tick(TREE_A))

  assert.deepEqual(diff.removed, [f('b.md').path])
  assert.deepEqual(diff.added, [f('c.md').path])
  assert.deepEqual(h.calls.drop, [{ root: TREE_A, paths: [f('b.md').path] }])
  assert.deepEqual(h.calls.push, [f('c.md').path])
})

test('目录读失败：整轮跳过、保留基线（残缺名单不能当删除）', async () => {
  const h = makeHarness({ files: [f('a.md'), f('b.md')] })
  await h.poller.tick(TREE_A)

  // 只读到 a.md，且有 1 个目录读失败 ⇒ 绝不能把 b.md 当删除
  h.setScan({ entries: [f('a.md')], dirErrors: 1 })
  assert.equal(await h.poller.tick(TREE_A), null)
  assert.deepEqual(h.calls.drop, [])
  assert.deepEqual(h.calls.rebuild, [], '读失败触发重建 = 空名单把索引清空')
  assert.equal(h.poller.peek().size, 2, '基线必须留着')

  // 下一轮恢复正常：b.md 仍然在，不该被当成新增
  h.setScan(null)
  h.setFiles([f('a.md'), f('b.md')])
  assert.deepEqual(plain(await h.poller.tick(TREE_A)), { added: [], changed: [], removed: [] })
})

test('变更过多：不逐条推，直接全量重建', async () => {
  const h = makeHarness({ files: [f('a.md')], maxIncremental: 2 })
  await h.poller.tick(TREE_A)

  h.setFiles([f('a.md'), f('b.md'), f('c.md'), f('d.md')])
  const diff = plain(await h.poller.tick(TREE_A))

  assert.equal(diff.added.length, 3)
  assert.deepEqual(h.calls.rebuild, [TREE_A])
  assert.deepEqual(h.calls.push, [])
})

test('自己刚写过的路径：宽限期内不上报，快照仍然跟上', async () => {
  const h = makeHarness({ files: [f('a.md')] })
  await h.poller.tick(TREE_A)

  h.poller.noteSelfWrite(f('a.md').path)
  h.setFiles([f('a.md', 99, 2000)]) // 自己保存后的新 mtime
  const diff = plain(await h.poller.tick(TREE_A))

  assert.deepEqual(diff.changed, [], 'indexAutoSync 已经推过了，轮询别再读一遍正文')
  assert.deepEqual(h.calls.push, [])
  assert.deepEqual(h.calls.rebuild, [])
  assert.equal(h.calls.refresh, 0, '没有真实变化就不该刷树')
  // 但基线要跟上，否则下一轮还会报同一条
  assert.equal(h.poller.peek().get(f('a.md').path).mtimeMs, 2000)
})

test('宽限期过后，同样的改动仍然要上报（宽限是延后，不是吞掉）', async () => {
  const h = makeHarness({ files: [f('a.md')] })
  await h.poller.tick(TREE_A)

  h.poller.noteSelfWrite(f('a.md').path)
  h.setFiles([f('a.md', 99, 2000)])
  assert.deepEqual(plain(await h.poller.tick(TREE_A)).changed, [])

  h.advance(6000) // 超过 5s 宽限
  h.setFiles([f('a.md', 100, 3000)])
  const diff = plain(await h.poller.tick(TREE_A))
  assert.deepEqual(diff.changed, [f('a.md').path])
  assert.deepEqual(h.calls.push, [f('a.md').path])
})

test('读库失败：返回 null 且保留旧基线（不能当成文件全没了）', async () => {
  const h = makeHarness({ files: [f('a.md', 10, 1000)] })
  await h.poller.tick(TREE_A)

  h.failList(new Error('SAF 抽风'))
  assert.equal(await h.poller.tick(TREE_A), null)
  assert.deepEqual(h.calls.rebuild, [], '读失败不能触发全量重建，否则空名单会把索引清空')
  assert.equal(h.poller.peek().size, 1, '基线必须留着')

  // 恢复后仍能和旧基线比出改动（基线没被清空，所以是 changed 不是 added）
  h.failList(null)
  h.setFiles([f('a.md', 10, 5000)])
  const diff = plain(await h.poller.tick(TREE_A))
  assert.deepEqual(diff.changed, [f('a.md').path])
  assert.deepEqual(diff.added, [])
})

test('空 root 直接重置基线，不清索引也不报错', async () => {
  const h = makeHarness()
  await h.poller.tick(TREE_A)
  assert.equal(await h.poller.tick(''), null)
  assert.equal(h.poller.peek().size, 0)
  assert.deepEqual(h.calls.rebuild, [])
})

// ---------------------------------------------------------------------------
// 装配守卫：轮询必须挂在 Android 启动路径上，重建必须绕过缓存
// ---------------------------------------------------------------------------

test('platform-integration：移动端启动时装了轮询', () => {
  const src = readFileSync(new URL('../src/platform-integration.ts', import.meta.url), 'utf8')
  assert.ok(src.includes("from './fork/libraryPoll'"), '没有引用 libraryPoll')
  assert.ok(src.includes('initLibraryPoller()'), '启动时没有装轮询 —— Android 上外部改动永远感知不到')

  // 只在移动端分支里装：桌面端有 Rust 侧的目录监听，不该白扫
  const mobileBlock = src.slice(src.indexOf('if (isMobile())'), src.indexOf("console.log('[Platform] Mobile UI initialized')"))
  assert.ok(mobileBlock.includes('initLibraryPoller()'), '轮询应挂在 isMobile() 分支内')
})

test('全量重建必须 force：warmPushedIndex 的 5 分钟缓存会让删掉的文件永远清不掉', () => {
  const src = readFileSync(new URL('../src/fork/libraryPoll.ts', import.meta.url), 'utf8')
  assert.match(src, /warmPushedIndex\(root,\s*\{\s*force:\s*true\s*\}\)/)
})
