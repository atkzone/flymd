// 推送式索引单测（Android SAF 库的搜索预热）。
//
// 这是「Rust 读不到 content://，只能由前端遍历 + 读正文再推开索引」这条链路的唯一保险丝。
// 重点咬住三条契约：
//   1. 遍历被上限截断时**绝不能**发 full=true —— 否则索引会把没扫到的文件删掉（搜索静默丢文件）；
//   2. 正文读不出来时不传 body（后端保留旧正文），绝不传空串把全文索引清空；
//   3. 全链路失败静默，调用方照旧走上游全树扫描。
//
// 跑法：npm test（node --test tests/*.test.mjs）
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

function transpile(source) {
  return ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
}

function loadTs(relPath, sandboxRequire = {}) {
  const file = new URL(`../${relPath}`, import.meta.url)
  const code = transpile(readFileSync(file, 'utf8'))
  const exportsObj = {}
  const sandbox = {
    exports: exportsObj,
    module: { exports: exportsObj },
    require: (id) => {
      if (id in sandboxRequire) return sandboxRequire[id]
      throw new Error(`未预期的外部依赖: ${id}`)
    },
    console,
    TextEncoder,
    TextDecoder,
    Promise,
    Date,
  }
  vm.runInNewContext(code, sandbox, { filename: fileURLToPath(file) })
  return sandbox.exports
}

const plain = (v) => JSON.parse(JSON.stringify(v))

const androidUri = loadTs('src/core/androidUri.ts')
const TREE = 'content://com.android.externalstorage.documents/tree/primary%3ANotes'

/** 造一个模块装的 pushedIndex：fs 桥 / 遍历 / forkApi 全部是假的，录制调用 */
function makeHarness(opts = {}) {
  const files = new Map() // path -> { text, size, mtime, failStat, failRead }
  for (const [path, v] of Object.entries(opts.files || {})) {
    files.set(path, { text: '', size: 10, mtime: 1000, ...v })
  }
  const statCalls = []
  const readCalls = []
  const pushes = []
  let listCalls = 0
  let pushFail = false

  const fsBridge = {
    async stat(p) {
      statCalls.push(p)
      const v = files.get(p)
      if (!v) throw new Error(`stat 不存在: ${p}`)
      if (v.failStat) throw new Error('stat 权限拒绝')
      return {
        isFile: true,
        isDirectory: false,
        size: v.size ?? String(v.text || '').length,
        mtime: new Date(v.mtime ?? 1000),
      }
    },
    async readTextFile(p) {
      readCalls.push(p)
      const v = files.get(p)
      if (!v) throw new Error(`readTextFile 不存在: ${p}`)
      if (v.failRead) throw new Error('读失败')
      return v.text ?? ''
    },
  }

  // PDF 走这一条（读 bytes 再交给 pdfjs）；opts.pdfText 控制抽出来的正文
  const readFileCalls = []
  fsBridge.readFile = async (p) => {
    readFileCalls.push(p)
    return new Uint8Array([1, 2, 3])
  }

  const libraryFs = {
    // 建索引走 fork 自己的 scanAllFiles：它带回 dirErrors（「名单是否可信」的唯一信号）
    async scanAllFiles() {
      listCalls += 1
      if (opts.listFail) throw new Error('读目录直接炸')
      return { entries: opts.entries || [], dirErrors: opts.dirErrors || 0 }
    },
  }

  const drops = []
  const forkApi = {
    async forkPushDocs(root, docs, full) {
      pushes.push({ root, docs: plain(docs), full })
      if (pushFail) return null
      return { added: docs.length, updated: 0, unchanged: 0, removed: 0, docCount: docs.length, truncated: false }
    },
    async forkDropDocs(root, rels) {
      drops.push({ root, rels: plain(rels) })
      if (opts.dropFail) return null
      return { dropped: rels.length, missing: 0, docCount: 0 }
    },
  }

  const mod = loadTs('src/fork/pushedIndex.ts', {
    '../core/fsBridge': fsBridge,
    './libraryScan': libraryFs,
    '../core/androidUri': androidUri,
    './forkApi': forkApi,
    // PDF 正文抽取：默认抽不出内容（等价于坏 PDF），用例按需覆盖
    './pdfText': { extractPdfText: opts.extractPdfText || (async () => '') },
  })

  return {
    mod,
    files,
    pushes,
    drops,
    statCalls,
    readCalls,
    readFileCalls,
    get listCalls() {
      return listCalls
    },
    setPushFail(v) {
      pushFail = v
    },
  }
}

const entry = (name, rel) => ({ name, path: `${TREE}/${rel}`, isDir: false })

// ---------------- 路径 / 后缀 ----------------

test('relPathUnder: 库根是树根时按前缀剥离', () => {
  const { mod } = makeHarness()
  assert.equal(mod.relPathUnder(TREE, `${TREE}/a/b.md`), 'a/b.md')
  assert.equal(mod.relPathUnder(`${TREE}/`, `${TREE}/a.md`), 'a.md', '根带尾斜杠也要能剥')
  assert.equal(mod.relPathUnder(TREE, TREE), '', '根自身相对路径为空（调用方会跳过）')
})

test('relPathUnder: 库根是子树时按树根段数组相减', () => {
  const { mod } = makeHarness()
  const subRoot = `${TREE}/work/notes`
  assert.equal(mod.relPathUnder(subRoot, `${TREE}/work/notes/x/y.md`), 'x/y.md')
})

test('hasIndexableBody: 文本与 PDF 都抽正文，其余二进制不抽', () => {
  const { mod } = makeHarness()
  for (const n of ['a.md', 'a.MARKDOWN', 'a.txt', 'a.mdown', 'a.mkd', 'a.pdf', 'a.PDF']) {
    assert.equal(mod.hasIndexableBody(n), true, `${n} 应该有正文`)
  }
  for (const n of ['a.png', 'a.jpg', 'a.docx', 'noext']) {
    assert.equal(mod.hasIndexableBody(n), false, `${n} 不该读正文`)
  }
  // 文本与 PDF 的读取通道不同：前者 readTextFile，后者 readFile + pdfjs
  assert.equal(mod.bodyKind('a.md'), 'text')
  assert.equal(mod.bodyKind('a.pdf'), 'pdf')
  assert.equal(mod.bodyKind('a.png'), null)
})

// ---------------- collectDocs ----------------

test('collectDocs: 读正文 + 元数据，遍历完整时 complete=true', async () => {
  const h = makeHarness({
    files: {
      [`${TREE}/a.md`]: { text: '正文内容甲', size: 12, mtime: 5000 },
      [`${TREE}/b.pdf`]: { text: '', size: 900, mtime: 6000 },
    },
  })
  const entries = [entry('a.md', 'a.md'), entry('b.pdf', 'b.pdf')]
  const got = await h.mod.collectDocs(TREE, entries)
  assert.equal(got.complete, true)
  assert.equal(got.total, 2)
  assert.equal(got.bodies, 1, '只有 md 抽了正文')
  assert.deepEqual(plain(got.docs), [
    { relPath: 'a.md', size: 12, mtimeMs: 5000, body: '正文内容甲' },
    { relPath: 'b.pdf', size: 900, mtimeMs: 6000 },
  ])
  assert.deepEqual(
    h.readCalls.map((p) => p.replace(TREE, '')),
    ['/a.md'],
    '文本走 readTextFile；pdf 不走这条',
  )
  assert.deepEqual(
    h.readFileCalls.map((p) => p.replace(TREE, '')),
    ['/b.pdf'],
    'pdf 走 readFile（bytes → pdfjs）',
  )
})

test('collectDocs: 正文超 512KB 截断，超 8MB 干脆不读', async () => {
  const big = 'a'.repeat(512 * 1024 + 100)
  const huge = 'b'.repeat(9 * 1024 * 1024)
  const h = makeHarness({
    files: {
      [`${TREE}/big.md`]: { text: big, size: big.length, mtime: 1 },
      [`${TREE}/huge.md`]: { text: huge, size: huge.length, mtime: 2 },
    },
  })
  const got = await h.mod.collectDocs(TREE, [entry('big.md', 'big.md'), entry('huge.md', 'huge.md')])
  assert.equal(got.docs[0].body.length, 512 * 1024, '正文入索引上限应与 Rust MAX_BODY_BYTES 一致')
  assert.equal(got.docs[1].body, undefined, '超大文件不进正文，只做路径索引')
  assert.deepEqual(h.readCalls.map((p) => p.replace(TREE, '')), ['/big.md'])
})

test('collectDocs: 读正文失败不传 body（后端保留旧正文，不能被清空）', async () => {
  const h = makeHarness({
    files: { [`${TREE}/x.md`]: { text: '正文', failRead: true } },
  })
  const got = await h.mod.collectDocs(TREE, [entry('x.md', 'x.md')])
  assert.equal('body' in got.docs[0], false, '没有 body 字段，而不是 body:""')
})

test('collectDocs: stat 失败也要产出条目（路径索引仍然有用）', async () => {
  const h = makeHarness({
    files: { [`${TREE}/y.md`]: { text: '正文', failStat: true } },
  })
  const got = await h.mod.collectDocs(TREE, [entry('y.md', 'y.md')])
  assert.equal(got.docs.length, 1)
  assert.equal(got.docs[0].size, 0)
  assert.equal(got.docs[0].mtimeMs, 0)
  assert.equal(got.docs[0].body, '正文')
})

test('collectDocs: 超过 maxDocs 时截断且 complete=false', async () => {
  const entries = Array.from({ length: 5 }, (_, i) => entry(`f${i}.md`, `f${i}.md`))
  const h = makeHarness({ entries })
  const got = await h.mod.collectDocs(TREE, entries, { maxDocs: 3 })
  assert.equal(got.docs.length, 3)
  assert.equal(got.total, 5)
  assert.equal(got.complete, false, '被截断就不是完整快照')
})

// ---------------- warmPushedIndex ----------------

test('warmPushedIndex: 分块推送，只有最后一批带 full=true', async () => {
  const count = 5
  const entries = Array.from({ length: count }, (_, i) => entry(`f${i}.md`, `f${i}.md`))
  const files = {}
  for (let i = 0; i < count; i += 1) files[`${TREE}/f${i}.md`] = { text: `正文${i}` }
  const h = makeHarness({ entries, files })
  const ok = await h.mod.warmPushedIndex(TREE)
  assert.equal(ok, true)
  assert.equal(h.pushes.length, 1, '5 条 < PUSH_CHUNK 应一次推完')
  assert.equal(h.pushes[0].full, true)
  assert.equal(h.pushes[0].root, TREE)
  assert.equal(h.pushes[0].docs.length, count)
})

test('warmPushedIndex: 列表被上限截断时绝不发 full=true（否则删掉没扫到的文件）', async () => {
  const entries = Array.from({ length: 4 }, (_, i) => ({ name: `f${i}.md`, path: `${TREE}/f${i}.md`, isDir: false }))
  const files = {}
  for (let i = 0; i < 4; i += 1) files[`${TREE}/f${i}.md`] = { text: 'x' }
  const h = makeHarness({ entries, files })
  // maxDocs 压到 2，模拟「文件太多提前收工」
  await h.mod.warmPushedIndex(TREE, { maxDocs: 2 })
  assert.ok(h.pushes.length > 0)
  assert.equal(h.pushes[0].docs.length, 2, '只推了前 2 条')
  assert.ok(
    h.pushes.every((p) => p.full === false),
    '被截断的遍历永远是增量推送，绝不能发全量快照',
  )
})

test('warmPushedIndex: 同一 root 并发只跑一次（防重复全树遍历）', async () => {
  const entries = [entry('a.md', 'a.md')]
  const h = makeHarness({ entries, files: { [`${TREE}/a.md`]: { text: 'x' } } })
  await Promise.all([h.mod.warmPushedIndex(TREE), h.mod.warmPushedIndex(TREE), h.mod.warmPushedIndex(TREE)])
  assert.equal(h.listCalls, 1, '三个并发调用只应触发一次遍历')
  assert.equal(h.pushes.length, 1)
})

test('warmPushedIndex: 成功后再调用不重复遍历（结果被缓存）', async () => {
  const entries = [entry('a.md', 'a.md')]
  const h = makeHarness({ entries, files: { [`${TREE}/a.md`]: { text: 'x' } } })
  assert.equal(await h.mod.warmPushedIndex(TREE), true)
  assert.equal(await h.mod.warmPushedIndex(TREE), true)
  assert.equal(h.listCalls, 1)
})

test('warmPushedIndex: 每推完一批报一次进度（首次建索引的 UI 全靠它）', async () => {
  // 多一个批次才能看出「不是一次性报总数」：64 / 65
  const chunk = 64
  const count = chunk + 1
  const entries = Array.from({ length: count }, (_, i) => entry(`f${i}.md`, `f${i}.md`))
  const files = {}
  for (let i = 0; i < count; i += 1) files[`${TREE}/f${i}.md`] = { text: `正文${i}` }
  const h = makeHarness({ entries, files })

  const seen = []
  const ok = await h.mod.warmPushedIndex(TREE, { onProgress: (p) => seen.push({ ...p }) })
  assert.equal(ok, true)
  assert.equal(h.pushes.length, 2, '65 条应分成两批推')
  assert.deepEqual(
    seen.map((p) => p.done),
    [chunk, count],
    '进度必须跟着批次递进，而且最后一条要等于总数',
  )
  assert.ok(seen.every((p) => p.total === count), '总量每批都一样，UI 才算得出百分比')
  assert.deepEqual(h.pushes.map((p) => p.full), [false, true], '只有最后一批是全量快照')
})

test('warmPushedIndex: onProgress 抛错不能把建索引弄挂', async () => {
  const entries = Array.from({ length: 3 }, (_, i) => entry(`f${i}.md`, `f${i}.md`))
  const files = {}
  for (let i = 0; i < 3; i += 1) files[`${TREE}/f${i}.md`] = { text: 'x' }
  const h = makeHarness({ entries, files })
  let hits = 0
  const ok = await h.mod.warmPushedIndex(TREE, {
    onProgress: () => {
      hits += 1
      throw new Error('UI 炸了')
    },
  })
  assert.equal(ok, true, '提示层炸了不许影响索引本身')
  assert.equal(h.pushes.length, 1)
  assert.equal(hits, 1)
})

test('warmPushedIndex: 真空库发一次空全量快照（否则删光的文件永远是幽灵条目）', async () => {
  const empty = makeHarness({ entries: [] })
  // 之前这里是「空就跑」：库被清空后索引永远不清，搜索命中点不开的条目且永不自愈
  assert.equal(await empty.mod.warmPushedIndex(TREE), true)
  assert.equal(empty.pushes.length, 1)
  assert.equal(empty.pushes[0].full, true, '空库只能靠 full 快照清条目')
  assert.deepEqual(empty.pushes[0].docs, [], '零篇也要真发一次（forkPushDocs 允许 docs=[] + full）')
})

test('warmPushedIndex: 有目录读失败时绝不发全量快照（读不到 ≠ 已删除）', async () => {
  // 空名单 + 读失败：分不清「库空了」和「库读不出来」，一个字都不能删
  const blind = makeHarness({ entries: [], dirErrors: 2 })
  assert.equal(await blind.mod.warmPushedIndex(TREE), false)
  assert.equal(blind.pushes.length, 0, '读失败时绝不能发空全量快照把索引清空')

  // 读到一半：剩下的照常增量推，但不能发 full（否则没读到的子树被当删除）
  const partial = makeHarness({
    entries: [entry('a.md', 'a.md')],
    files: { [`${TREE}/a.md`]: { text: '正文' } },
    dirErrors: 1,
  })
  assert.equal(await partial.mod.warmPushedIndex(TREE), true)
  assert.equal(partial.pushes.length, 1)
  assert.equal(partial.pushes[0].full, false, '残缺名单不能当全量快照')
  assert.equal(partial.pushes[0].docs.length, 1, '能读到的那条仍然要进索引')
})

test('warmPushedIndex: 推送失败静默返回 false（调用方回退全树扫描）', async () => {
  const failing = makeHarness({
    entries: [entry('a.md', 'a.md')],
    files: { [`${TREE}/a.md`]: { text: 'x' } },
  })
  failing.setPushFail(true)
  assert.equal(await failing.mod.warmPushedIndex(TREE), false)
})

test('warmPushedIndex: 遍历抛错也不冒到调用方', async () => {
  // 真让「列目录」抛：替换模块导出的 collectDocs 是无效变异（模块内部直接引用局部函数），
  // 那样写出来的用例其实从没跑到过抛错分支。
  const h = makeHarness({ listFail: true })
  await assert.doesNotReject(() => h.mod.warmPushedIndex(TREE))
  assert.equal(await h.mod.warmPushedIndex(TREE), false)
  assert.equal(h.pushes.length, 0)
})

// ---------------- dropDocs（精确删条目） ----------------

test('dropDocs: 绝对路径转成相对库根路径，调 search.drop', async () => {
  const h = makeHarness()
  const n = await h.mod.dropDocs(TREE, [`${TREE}/a/b.md`, `${TREE}/c.pdf`])
  assert.equal(n, 2)
  assert.equal(h.drops.length, 1)
  assert.equal(h.drops[0].root, TREE)
  assert.deepEqual(h.drops[0].rels, ['a/b.md', 'c.pdf'])
})

test('dropDocs: 树外路径被丢弃（不能把别的树里的同名文件删掉）', async () => {
  const h = makeHarness()
  const other = 'content://provider/tree/primary%3AOther/x.md'
  const n = await h.mod.dropDocs(TREE, [other, `${TREE}/y.md`])
  assert.equal(n, 1)
  assert.equal(h.drops.length, 1)
  assert.deepEqual(h.drops[0].rels, ['y.md'], '只有真在本库下的那条能进删除名单')

  // 全部树外 → 空操作，不该打后端
  const only = makeHarness()
  assert.equal(await only.mod.dropDocs(TREE, [other]), 0)
  assert.equal(only.drops.length, 0)
})

test('dropDocs: 后端不支持（null）返回 -1，调用方据此回退重建', async () => {
  const h = makeHarness({ dropFail: true })
  assert.equal(await h.mod.dropDocs(TREE, [`${TREE}/a.md`]), -1)
  // 空列表是合法 no-op，不该打后端
  const empty = makeHarness()
  assert.equal(await empty.mod.dropDocs(TREE, []), 0)
  assert.equal(empty.drops.length, 0)
})

// ---------------- collectDocs 的 IPC 收敛 ----------------

test('collectDocs: 条目自带 size/mtime 时不再逐个 stat', async () => {
  const h = makeHarness({
    files: { [`${TREE}/a.md`]: { text: '正文', size: 12, mtime: 5000 } },
  })
  const got = await h.mod.collectDocs(TREE, [
    { name: 'a.md', path: `${TREE}/a.md`, isDir: false, size: 12, mtimeMs: 5000 },
  ])
  assert.deepEqual(plain(got.docs), [{ relPath: 'a.md', size: 12, mtimeMs: 5000, body: '正文' }])
  assert.deepEqual(h.statCalls, [], '目录列表已经给了元数据，4000 文件能省 4000 次跨桥调用')
})

test('collectDocs: mtime 缺省时回退 stat（旧桥 / 缺字段仍要正确）', async () => {
  const h = makeHarness({
    files: { [`${TREE}/a.md`]: { text: '正文', size: 12, mtime: 5000 } },
  })
  const got = await h.mod.collectDocs(TREE, [
    { name: 'a.md', path: `${TREE}/a.md`, isDir: false, size: 12 },
  ])
  assert.equal(got.docs[0].mtimeMs, 5000)
  assert.deepEqual(h.statCalls, [`${TREE}/a.md`])
})

// ---------------- pushOneDoc ----------------

test('pushOneDoc: 单文件推送带正文且不发 full', async () => {
  const h = makeHarness({ files: { [`${TREE}/n.md`]: { text: '新增笔记正文', size: 20, mtime: 777 } } })
  const ok = await h.mod.pushOneDoc(TREE, `${TREE}/n.md`)
  assert.equal(ok, true)
  assert.equal(h.pushes.length, 1)
  assert.equal(h.pushes[0].full, false)
  assert.deepEqual(plain(h.pushes[0].docs), [
    { relPath: 'n.md', size: 20, mtimeMs: 777, body: '新增笔记正文' },
  ])
})

test('pushOneDoc: 文件读不出来时返回 false，不推空条目', async () => {
  const h = makeHarness({ files: {} })
  const ok = await h.mod.pushOneDoc(TREE, `${TREE}/missing.md`)
  assert.equal(ok, false)
})
