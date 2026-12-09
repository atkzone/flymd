// 首次建索引提示（indexNotice）单测。
//
// 咬住的点：
//   1. **快的不许闪**：建完了才到延迟窗的一律不弹（桌面小库每次开搜索都闪一下很烦）。
//   2. **慢的要能看见进度**：延迟后真的挂上 DOM，分批推完要刷新 N/M 与进度条。
//   3. **失败必须说出来**：哪怕快于延迟窗也要弹（否则用户以为索引建好了，其实还在全盘扫描）。
//   4. **同一库只有一个提示**：搜索面板反复打开会反复 warmIndex。
//   5. 没有 DOM 的环境不能抛（单测 / 非 UI 上下文），所有方法都可用。
//
// 不用 jsdom：这里只造假 document（createElement / appendChild / remove / style）。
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

function loadTs(relPath, stubs = {}) {
  const file = new URL(`../${relPath}`, import.meta.url)
  const exportsObj = {}
  const sandbox = {
    exports: exportsObj,
    module: { exports: exportsObj },
    require: (id) => {
      if (id in stubs) return stubs[id]
      throw new Error(`未预期的外部依赖: ${id}`)
    },
    console: { info() {}, warn() {}, log() {}, error() {} },
    Promise,
    Date,
    Math,
    Number,
    JSON,
    setTimeout,
    clearTimeout,
    // 默认没有 document：由用例注入
  }
  vm.runInNewContext(transpile(readFileSync(file, 'utf8')), sandbox, { filename: fileURLToPath(file) })
  return sandbox.exports
}

/** 假 document：够 indexNotice 用（createElement / body.appendChild / remove / style） */
function makeDoc() {
  const makeEl = (tag) => {
    const el = {
      tag,
      style: { cssText: '', display: '', width: '', background: '' },
      className: '',
      textContent: '',
      children: [],
      attrs: {},
      _parent: null,
      appendChild(c) {
        c._parent = el
        el.children.push(c)
        return c
      },
      remove() {
        const p = el._parent
        if (!p) return
        const i = p.children.indexOf(el)
        if (i >= 0) p.children.splice(i, 1)
        el._parent = null
      },
      setAttribute(k, v) {
        el.attrs[k] = v
      },
    }
    return el
  }
  const body = makeEl('body')
  return { body, createElement: makeEl }
}

/** 假时钟：手动推进，能看清「什么时候挂上 / 什么时候收起」 */
function makeClock() {
  let t = 0
  let seq = 1
  const tasks = new Map()
  return {
    schedule(fn, ms) {
      const h = seq++
      tasks.set(h, { at: t + ms, fn })
      return h
    },
    cancel(h) {
      tasks.delete(h)
    },
    advance(ms) {
      t += ms
      for (const [h, task] of [...tasks]) {
        if (task.at <= t) {
          tasks.delete(h)
          task.fn()
        }
      }
    },
    get pending() {
      return tasks.size
    },
  }
}

const tick = () => new Promise((r) => setImmediate(r))

function loadNotice() {
  return loadTs('src/fork/indexNotice.ts')
}

const TREE = 'content://provider/tree/primary%3ANotes'

// ---------------------------------------------------------------------------
// 文案
// ---------------------------------------------------------------------------

test('formatProgress：有总量时报 N/M，没总量时不瞎编', () => {
  const { formatProgress } = loadNotice()
  assert.equal(formatProgress(64, 4000), '正在建立搜索索引… 64/4000')
  assert.equal(formatProgress(0, 0), '正在建立搜索索引…')
  assert.equal(formatProgress(5, 0), '正在建立搜索索引…')
  assert.equal(formatProgress(9, 3), '正在建立搜索索引… 3/3', '超过总量也不能报 9/3')
  assert.equal(formatProgress(-2, 10), '正在建立搜索索引… 0/10')
})

test('formatDone / formatFail：都是人话，且不冒充成功', () => {
  const { formatDone, formatFail } = loadNotice()
  assert.equal(formatDone(4000), '搜索索引就绪 · 4000 篇')
  assert.equal(formatDone(0), '搜索索引就绪')
  assert.equal(formatDone(null), '搜索索引就绪')
  assert.match(formatFail(), /失败/)
  assert.match(formatFail(), /全盘扫描/, '失败时要说清楚这次搜索走的是什么')
})

// ---------------------------------------------------------------------------
// 延迟 / 进度 / 收起
// ---------------------------------------------------------------------------

test('快于延迟窗且成功 → 一次都不弹（桌面小库不闪）', async () => {
  const clock = makeClock()
  const doc = makeDoc()
  const { beginIndexNotice, activeNoticeCount } = loadNotice()
  const ctl = beginIndexNotice(TREE, { doc, schedule: clock.schedule, cancel: clock.cancel, showDelayMs: 700 })

  ctl.progress(10, 10)
  ctl.done(true, 10)
  clock.advance(700)
  await tick()

  assert.equal(doc.body.children.length, 0, '快到没感觉的建索引不该弹提示')
  assert.equal(ctl.isShown(), false)
  assert.equal(activeNoticeCount(), 0, '结束后不能把控制器漏在表里（下次建索引会被吞）')
})

test('慢于延迟窗 → 挂上 DOM、显示进度、完成后自动收起', async () => {
  const clock = makeClock()
  const doc = makeDoc()
  const { beginIndexNotice } = loadNotice()
  const ctl = beginIndexNotice(TREE, {
    doc,
    schedule: clock.schedule,
    cancel: clock.cancel,
    showDelayMs: 700,
    doneHideMs: 3000,
  })

  ctl.progress(64, 4000)
  assert.equal(doc.body.children.length, 0, '延迟窗内不许出现')

  clock.advance(700)
  await tick()
  assert.equal(doc.body.children.length, 1, '到点必须挂上')
  const el = doc.body.children[0]
  assert.equal(el.className, 'fork-index-notice')
  const text = el.children[0]
  assert.equal(text.textContent, '正在建立搜索索引… 64/4000', '延迟期间收到的进度要在显示时补渲染')
  const bar = el.children[1]
  assert.equal(bar.style.display, 'block')
  assert.equal(bar.children[0].style.width, '2%', '64/4000 ≈ 2%')

  ctl.progress(2000, 4000)
  assert.equal(text.textContent, '正在建立搜索索引… 2000/4000')
  assert.equal(bar.children[0].style.width, '50%')

  ctl.done(true, 4000)
  assert.equal(text.textContent, '搜索索引就绪 · 4000 篇')
  assert.equal(bar.style.display, 'none', '完成后不该还挂着进度条')

  clock.advance(2999)
  await tick()
  assert.equal(doc.body.children.length, 1, '没到时间不许提前消失')
  clock.advance(1)
  await tick()
  assert.equal(doc.body.children.length, 0, '到点必须自己收起来')
})

test('失败：即使快于延迟窗也要弹，并且停留更久、配色变红', async () => {
  const clock = makeClock()
  const doc = makeDoc()
  const { beginIndexNotice } = loadNotice()
  const ctl = beginIndexNotice(TREE, {
    doc,
    schedule: clock.schedule,
    cancel: clock.cancel,
    showDelayMs: 700,
    doneHideMs: 1000,
    failHideMs: 6000,
  })

  ctl.progress(3, 100)
  ctl.done(false, null)
  await tick()

  assert.equal(doc.body.children.length, 1, '失败不能悄悄消失')
  const el = doc.body.children[0]
  assert.equal(el.children[0].textContent, '索引建立失败 · 本次搜索改用全盘扫描')
  assert.match(el.style.background, /150,40,40/, '失败要用不同的底色')

  clock.advance(1000)
  await tick()
  assert.equal(doc.body.children.length, 1, '失败提示要比成功停更久')
  clock.advance(5000)
  await tick()
  assert.equal(doc.body.children.length, 0)
})

test('同一库反复 begin → 复用同一个控制器，不会叠出两条提示', async () => {
  const clock = makeClock()
  const doc = makeDoc()
  const { beginIndexNotice, activeNoticeCount } = loadNotice()
  const a = beginIndexNotice(TREE, { doc, schedule: clock.schedule, cancel: clock.cancel })
  const b = beginIndexNotice(TREE, { doc, schedule: clock.schedule, cancel: clock.cancel })
  const other = beginIndexNotice('content://other/tree/x', { doc, schedule: clock.schedule, cancel: clock.cancel })

  assert.equal(a, b, '同一个库必须并到同一条提示上')
  assert.notEqual(a, other, '不同库互不影响')
  assert.equal(activeNoticeCount(), 2)

  clock.advance(700)
  await tick()
  a.dispose()
  other.dispose()
  assert.equal(doc.body.children.length, 0)
  assert.equal(activeNoticeCount(), 0)
})

test('dispose 会取消还在等待的定时器（切库后不能冒出幽灵提示）', async () => {
  const clock = makeClock()
  const doc = makeDoc()
  const { beginIndexNotice, activeNoticeCount } = loadNotice()
  const ctl = beginIndexNotice(TREE, { doc, schedule: clock.schedule, cancel: clock.cancel, showDelayMs: 700 })
  assert.equal(clock.pending, 1)
  ctl.dispose()
  assert.equal(clock.pending, 0, 'dispose 必须把定时器摘干净')
  clock.advance(5000)
  await tick()
  assert.equal(doc.body.children.length, 0)
  assert.equal(activeNoticeCount(), 0)
})

test('落后到的 done 不能覆盖已经 finished 的状态（幂等）', async () => {
  const clock = makeClock()
  const doc = makeDoc()
  const { beginIndexNotice } = loadNotice()
  const ctl = beginIndexNotice(TREE, { doc, schedule: clock.schedule, cancel: clock.cancel, showDelayMs: 0 })
  clock.advance(0)
  await tick()

  ctl.done(true, 100)
  const el = doc.body.children[0]
  const after = el.children[0].textContent
  ctl.done(false, null)
  ctl.progress(50, 100)
  assert.equal(el.children[0].textContent, after, '收尾之后不该再被改写')
})

test('没有 DOM 的环境（单测 / 非 UI）不能抛', () => {
  const clock = makeClock()
  const { beginIndexNotice, activeNoticeCount } = loadNotice()
  const ctl = beginIndexNotice(TREE, { schedule: clock.schedule, cancel: clock.cancel, showDelayMs: 0 })
  clock.advance(0)
  assert.equal(ctl.isShown(), false)
  assert.doesNotThrow(() => ctl.progress(1, 2))
  assert.doesNotThrow(() => ctl.done(true, 2))
  assert.doesNotThrow(() => ctl.dispose())
  assert.equal(activeNoticeCount(), 0)
})

// ---------------------------------------------------------------------------
// 接线：只有「首次建索引」才提示，且 SAF 库要接上分批进度
// ---------------------------------------------------------------------------

function loadSearch(stubs = {}) {
  const merged = {
    './forkApi': {
      forkIndexStatus: async () => ({ docCount: 0 }),
      forkIndexSync: async () => null,
      forkListDocs: async () => [],
      forkQuery: async () => [],
    },
    './pushedIndex': { warmPushedIndex: async () => true },
    '../core/androidUri': { isContentUri: () => true },
    './searchRank': { hitToEntry: () => null },
    ...stubs,
  }
  return loadTs('src/fork/indexedSearch.ts', merged)
}

test('warmIndex：索引里已有条目 → 一个提示都不开（增量同步不该打扰）', async () => {
  let began = 0
  let syncs = 0
  const mod = loadSearch({
    './forkApi': {
      forkIndexStatus: async () => ({ docCount: 42, fts: true }),
      forkIndexSync: async () => { syncs += 1; return { docCount: 42, added: 0 } },
    },
    '../core/androidUri': { isContentUri: () => false },
    './indexNotice': { beginIndexNotice: () => { began += 1; return { progress() {}, done() {}, dispose() {}, isShown: () => false } } },
  })
  await mod.warmIndex('D:/Notes')
  assert.equal(syncs, 1)
  assert.equal(began, 0, '已有索引时弹提示 = 噪音')
})

test('warmIndex：首次建索引，SAF 库接上分批进度并按回读结果收尾', async () => {
  const events = []
  let statusCalls = 0
  const mod = loadSearch({
    './forkApi': {
      forkIndexStatus: async () => {
        statusCalls += 1
        // 第一次问 = 还没索引；建完后第二次问 = 已经 7 篇
        return { docCount: statusCalls === 1 ? 0 : 7 }
      },
    },
    './pushedIndex': {
      warmPushedIndex: async (root, opts) => {
        events.push({ push: root, hasProgress: typeof opts?.onProgress === 'function' })
        opts?.onProgress?.({ done: 3, total: 7 })
        return true
      },
    },
    './indexNotice': {
      beginIndexNotice: (root) => {
        events.push({ begin: root })
        return {
          progress: (done, total) => events.push({ progress: [done, total] }),
          done: (ok, count) => events.push({ done: [ok, count] }),
          dispose() {},
          isShown: () => true,
        }
      },
    },
  })
  await mod.warmIndex(TREE)

  assert.deepEqual(events[0], { begin: TREE }, '首次建索引必须先开提示')
  const push = events.find((e) => e.push)
  assert.ok(push, 'SAF 库必须走前端推送')
  assert.equal(push.hasProgress, true, '没接 onProgress 就永远看不到 3/7')
  assert.deepEqual(events.find((e) => e.progress), { progress: [3, 7] }, '进度要透传到提示')
  assert.deepEqual(events.find((e) => e.done), { done: [true, 7] }, '完成时要用回读的篇数')
})

test('warmIndex：平台不支持（sync 返回 null）→ 提示按失败收尾，不说「就绪」', async () => {
  const dones = []
  const mod = loadSearch({
    './forkApi': {
      forkIndexStatus: async () => ({ docCount: 0 }),
      forkIndexSync: async () => null,
    },
    '../core/androidUri': { isContentUri: () => false },
    './indexNotice': {
      beginIndexNotice: () => ({ progress() {}, done: (ok, c) => dones.push([ok, c]), dispose() {}, isShown: () => true }),
    },
  })
  await mod.warmIndex('D:/Notes')
  assert.deepEqual(dones, [[false, null]])
})
