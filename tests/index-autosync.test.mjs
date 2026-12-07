// 「写文件 → 刷新单条索引」链路单测。
//
// 动机：Android 上索引只在预热时建一次，用户改完笔记如果不同步这一条，
// 全文检索会一直搜到旧正文（比搜不到更难发现）。
//
// 咬住四条：
//   1. 只有 SAF 树内的路径才刷新（桌面路径由 search.sync 增量兜，不该在这里多打 IPC）；
//   2. 库根必须是 content://，且路径得在这个库里（别的树不能串库）；
//   3. 同一路径连续写（保存常是写临时文件 → 改名）只刷一次；
//   4. 任何异常都静默 —— 刷新失败绝不能影响保存本身。
//
// 跑法：npm test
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

function loadTs(relPath, sandboxRequire = {}, extraGlobals = {}) {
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
    Promise,
    Date,
    ...extraGlobals,
  }
  vm.runInNewContext(code, sandbox, { filename: fileURLToPath(file) })
  return sandbox.exports
}

const TREE_A = 'content://com.android.externalstorage.documents/tree/primary%3ANotes'

/** 让被 void 掉的异步回调跑完（indexAutoSync 里是 void refreshIndexFor(...)） */
async function drain() {
  for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r))
}
const TREE_B = 'content://com.android.externalstorage.documents/tree/primary%3AOther'

/** 假 window：记录监听器，手动派发 */
function makeWindow() {
  const listeners = new Map()
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push(fn)
    },
    dispatchEvent(ev) {
      for (const fn of listeners.get(ev.type) || []) fn(ev)
      return true
    },
    countListeners(type) {
      return (listeners.get(type) || []).length
    },
  }
}

/** 造 handle：androidUri 用真实实现，库根/推送/定时器全部可控 */
function makeHarness(opts = {}) {
  const androidUri = loadTs('src/core/androidUri.ts')
  const win = makeWindow()
  const notify = loadTs('src/core/fsWriteNotify.ts', {}, { window: win, CustomEvent: class {
    constructor(type, init) {
      this.type = type
      this.detail = init?.detail
    }
  } })

  const pushes = []
  const pushedIndex = {
    async pushOneDoc(root, path) {
      pushes.push([root, path])
      if (opts.pushThrows) throw new Error('boom')
      return true
    },
  }
  const library = {
    async getActiveLibraryRoot() {
      if (opts.rootThrows) throw new Error('boom')
      return opts.root ?? null
    },
  }

  const timers = []
  const cleared = []
  const fakeSetTimeout = (fn, ms) => {
    timers.push({ fn, ms })
    return timers.length
  }
  const fakeClearTimeout = (id) => {
    cleared.push(id)
  }

  const mod = loadTs(
    'src/fork/indexAutoSync.ts',
    {
      '../utils/library': library,
      '../core/androidUri': androidUri,
      '../core/fsWriteNotify': notify,
      './pushedIndex': pushedIndex,
    },
    { window: win, setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout },
  )

  return { mod, notify, win, pushes, timers, cleared }
}

test('refreshIndexFor: SAF 库内的文件才推，参数是（库根, 文件路径）', async () => {
  const h = makeHarness({ root: TREE_A })
  const ok = await h.mod.refreshIndexFor(`${TREE_A}/a.md`)
  assert.equal(ok, true)
  assert.deepEqual(h.pushes, [[TREE_A, `${TREE_A}/a.md`]])
})

test('refreshIndexFor: 桌面路径 / 空路径直接跳过（桌面有 search.sync 兜）', async () => {
  const h = makeHarness({ root: 'C:/lib' })
  assert.equal(await h.mod.refreshIndexFor('C:/lib/a.md'), false)
  assert.equal(await h.mod.refreshIndexFor(''), false)
  assert.deepEqual(h.pushes, [])
})

test('refreshIndexFor: 库根不是 content:// 时不推', async () => {
  const h = makeHarness({ root: 'C:/lib' })
  assert.equal(await h.mod.refreshIndexFor(`${TREE_A}/a.md`), false)
  assert.deepEqual(h.pushes, [])
})

test('refreshIndexFor: 路径不在当前库（另一棵树）时不串库', async () => {
  const h = makeHarness({ root: TREE_A })
  assert.equal(await h.mod.refreshIndexFor(`${TREE_B}/a.md`), false)
  assert.deepEqual(h.pushes, [])
})

test('refreshIndexFor: 取库根抛错 / 推送抛错都静默返回 false', async () => {
  const a = makeHarness({ rootThrows: true })
  assert.equal(await a.mod.refreshIndexFor(`${TREE_A}/a.md`), false)

  const b = makeHarness({ root: TREE_A, pushThrows: true })
  assert.equal(await b.mod.refreshIndexFor(`${TREE_A}/a.md`), false)
})

test('scheduleIndexRefresh: 同一路径连续写只刷一次（防抖）', async () => {
  const h = makeHarness({ root: TREE_A })
  h.mod.scheduleIndexRefresh(`${TREE_A}/a.md`)
  h.mod.scheduleIndexRefresh(`${TREE_A}/a.md`)
  h.mod.scheduleIndexRefresh(`${TREE_A}/a.md`)
  assert.equal(h.timers.length, 3, '三次写入各起一个定时器')
  assert.equal(h.cleared.length, 2, '后两次应取消前一次')
  assert.equal(h.pushes.length, 0, '防抖窗口内不推送')

  // 只跑最后一次的定时器回调
  h.timers[h.timers.length - 1].fn()
  await drain()
  assert.deepEqual(h.pushes, [[TREE_A, `${TREE_A}/a.md`]])
})

test('initIndexAutoSync: 幂等挂载，且 fsBridge 广播能被消费', async () => {
  const h = makeHarness({ root: TREE_A })
  h.mod.initIndexAutoSync()
  h.mod.initIndexAutoSync()
  const type = 'fork-fs-written'
  assert.equal(h.win.countListeners(type), 1, '重复调用不能挂两次（否则一次保存推两遍）')

  h.notify.notifyFsWritten(`${TREE_A}/b.md`)
  assert.equal(h.timers.length, 1, '广播应进入防抖队列')
  h.timers[0].fn()
  await drain()
  assert.deepEqual(h.pushes, [[TREE_A, `${TREE_A}/b.md`]])
})

test('notifyFsWritten: 空路径 / 无 window 都不报错', () => {
  const h = makeHarness({ root: TREE_A })
  assert.doesNotThrow(() => h.notify.notifyFsWritten(''))
  assert.doesNotThrow(() => h.notify.notifyFsWritten(null))
  const noWin = loadTs('src/core/fsWriteNotify.ts', {}, {})
  assert.doesNotThrow(() => noWin.notifyFsWritten('/tmp/a.md'))
})
