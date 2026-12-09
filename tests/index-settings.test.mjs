// 索引设置面板（库设置里的「重建 / 清空 / 清理过期库」）单测。
//
// 咬住的点：
//   1. **报数必须回读**：按钮上写「重建完成 · 共 12 篇」里的 12 必须来自操作后的 status，
//      不能是操作前的快照，也不能拍脑袋（这就是「读了旧值当好结果」那类谎报）。
//   2. **清空 / 清理必须过确认**：用户点取消时后端一次都不能被调用。
//   3. **清理先 dryRun**：没东西可清时不能弹确认，更不能直接删。
//   4. **SAF 库走前端推送**（Rust 读不到 content://）；桌面库才走 Rust 直读。
//   5. 动作失败要在页面上说清楚（返回 ok:false + 文案），不能静默。
//
// 跑法：npm test（node --test tests/*.test.mjs）
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const TREE = 'content://provider/tree/primary%3ANotes'

function loadMod(stubs = {}) {
  const file = new URL('../src/fork/indexSettings.ts', import.meta.url)
  const code = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText

  const merged = {
    '@tauri-apps/plugin-dialog': { ask: async () => true },
    '../core/androidUri': { isContentUri: (p) => String(p).startsWith('content://') },
    '../utils/library': { getActiveLibraryRoot: async () => TREE },
    './forkApi': {
      forkIndexStatus: async () => null,
      forkIndexSync: async () => null,
      forkForget: async () => null,
      forkSweepDb: async () => null,
    },
    './pushedIndex': { warmPushedIndex: async () => false },
    ...stubs,
  }
  const exportsObj = {}
  const sandbox = {
    exports: exportsObj,
    module: { exports: exportsObj },
    require: (id) => {
      if (id in merged) return merged[id]
      throw new Error(`未预期的外部依赖: ${id}`)
    },
    console: { info() {}, warn() {}, log() {}, error() {} },
    Promise,
    Date,
    Math,
    Number,
    Array,
    Object,
    String,
    setTimeout,
    clearTimeout,
  }
  vm.runInNewContext(code, sandbox, { filename: fileURLToPath(file) })
  return sandbox.exports
}

const plain = (v) => JSON.parse(JSON.stringify(v))

function status(docCount, extra = {}) {
  return {
    root: TREE,
    dbPath: '/data/fork/search-deadbeef.db',
    docCount,
    fts: true,
    tokenizer: 'trigram',
    lastSyncMs: 0,
    dbBytes: 3.5 * 1024 * 1024,
    ...extra,
  }
}

// ---------------------------------------------------------------------------
// 文案
// ---------------------------------------------------------------------------

test('formatStatus：空索引要说「首次搜索会自动建」，不能只报 0', () => {
  const { formatStatus } = loadMod()
  assert.match(formatStatus(null), /不可用/)
  const zero = formatStatus(status(0))
  assert.match(zero, /尚未建立索引/)
  assert.match(zero, /自动/, '空索引必须告诉用户会自动建，否则会被当成坏了')
  assert.doesNotMatch(zero, /共 0 篇/)
})

test('formatStatus：有索引时报篇数 / 体积 / 检索能力', () => {
  const { formatStatus } = loadMod()
  const s = formatStatus(status(1234))
  assert.match(s, /共 1234 篇/)
  assert.match(s, /3\.5MB/)
  assert.match(s, /全文检索/, 'FTS 可用时要说明是全文检索')
  assert.match(s, /trigram/)

  const noFts = formatStatus(status(10, { fts: false, dbBytes: 0 }))
  assert.match(noFts, /仅路径检索/)
  assert.doesNotMatch(noFts, /全文检索/)
})

test('formatBytes：边界值', () => {
  const { formatBytes } = loadMod()
  assert.equal(formatBytes(0), '0B')
  assert.equal(formatBytes(-5), '0B')
  assert.equal(formatBytes(512), '512B')
  assert.equal(formatBytes(1024), '1KB')
  assert.equal(formatBytes(1536), '1.5KB')
  assert.equal(formatBytes(5 * 1024 * 1024), '5MB')
  assert.equal(formatBytes(2 * 1024 * 1024 * 1024), '2GB')
})

// ---------------------------------------------------------------------------
// 重建：报数必须回读
// ---------------------------------------------------------------------------

test('runRebuild：篇数取自操作之后的状态，不是操作之前', async () => {
  const order = []
  let docs = 3
  const mod = loadMod({
    './forkApi': {
      forkIndexStatus: async () => {
        order.push(`status:${docs}`)
        return status(docs)
      },
    },
  })
  const ops = {
    status: async (root) => {
      order.push(`status:${docs}`)
      return status(docs)
    },
    rebuild: async () => {
      order.push('rebuild')
      docs = 12 // 重建后真的变多了
      return true
    },
    clear: async () => true,
    sweep: async () => null,
  }
  const r = await mod.runRebuild(TREE, ops)
  assert.equal(r.ok, true)
  assert.equal(r.docCount, 12, '必须用回读值')
  assert.match(r.message, /共 12 篇/)
  assert.deepEqual(order, ['rebuild', 'status:12'], '先重建再回读，顺序不能反')
})

test('runRebuild：失败时说清楚「索引里仍是 N 篇」', async () => {
  const mod = loadMod()
  const ops = {
    status: async () => status(7),
    rebuild: async () => false,
    clear: async () => true,
    sweep: async () => null,
  }
  const r = await mod.runRebuild(TREE, ops)
  assert.equal(r.ok, false)
  assert.match(r.message, /重建失败/)
  assert.match(r.message, /7 篇/, '失败也要把现状说出来，用户才知道后果')
})

test('runRebuild：rebuild 抛错也不能冒到 UI', async () => {
  const mod = loadMod()
  const ops = {
    status: async () => status(5),
    rebuild: async () => { throw new Error('boom') },
    clear: async () => true,
    sweep: async () => null,
  }
  const r = await mod.runRebuild(TREE, ops)
  assert.equal(r.ok, false)
  assert.match(r.message, /重建失败/)
})

test('runRebuild：还没选库时一个后端调用都不发', async () => {
  let called = 0
  const mod = loadMod()
  const ops = {
    status: async () => { called += 1; return null },
    rebuild: async () => { called += 1; return true },
    clear: async () => { called += 1; return true },
    sweep: async () => { called += 1; return null },
  }
  const r = await mod.runRebuild('', ops)
  assert.equal(r.ok, false)
  assert.match(r.message, /还没选择笔记库/)
  assert.equal(called, 0)
})

// ---------------------------------------------------------------------------
// 清空
// ---------------------------------------------------------------------------

test('runClear：清空成功，但回读又扫到条目时要如实说', async () => {
  const mod = loadMod()
  const ops = {
    status: async () => status(4),
    rebuild: async () => true,
    clear: async () => true,
    sweep: async () => null,
  }
  const r = await mod.runClear(TREE, ops)
  assert.equal(r.ok, true)
  assert.match(r.message, /已清空/)
  assert.match(r.message, /又扫到 4 篇/, '清空后状态非零必须说出来，否则用户以为清干净了')
})

test('runClear：清空后归零就是干净成功', async () => {
  const mod = loadMod()
  const ops = {
    status: async () => status(0),
    rebuild: async () => true,
    clear: async () => true,
    sweep: async () => null,
  }
  const r = await mod.runClear(TREE, ops)
  assert.equal(r.ok, true)
  assert.match(r.message, /已清空/)
  assert.match(r.message, /下次搜索会自动重建/)
})

test('runClear：后端不支持（null）→ 明确失败', async () => {
  const mod = loadMod()
  const ops = {
    status: async () => status(9),
    rebuild: async () => true,
    clear: async () => null,
    sweep: async () => null,
  }
  const r = await mod.runClear(TREE, ops)
  assert.equal(r.ok, false)
  assert.match(r.message, /清空失败/)
  assert.equal(r.docCount, 9)
})

// ---------------------------------------------------------------------------
// 清理过期库
// ---------------------------------------------------------------------------

test('runSweep：dryRun 通过时只报告，不假装删了', async () => {
  const calls = []
  const mod = loadMod()
  const ops = {
    status: async () => status(1),
    rebuild: async () => true,
    clear: async () => true,
    sweep: async (root, opts) => {
      calls.push(plain(opts))
      return { removed: ['search-1.db', 'search-2.db'], kept: 1, freedBytes: 12 * 1024 * 1024 }
    },
  }
  const r = await mod.runSweep(TREE, ops, { dryRun: true })
  assert.equal(calls[0].dryRun, true, '先探后删，不能上来就删')
  assert.equal(calls[0].keepDays, mod.KEEP_DAYS)
  assert.match(r.message, /可清理 2 个/)
  assert.match(r.message, /12MB/)
  assert.doesNotMatch(r.message, /已清理/)
})

test('runSweep：真删时文案是「已清理」且保留期照传', async () => {
  const calls = []
  const mod = loadMod()
  const ops = {
    status: async () => status(1),
    rebuild: async () => true,
    clear: async () => true,
    sweep: async (root, opts) => {
      calls.push(plain(opts))
      return { removed: ['search-1.db'], kept: 0, freedBytes: 2 * 1024 * 1024 }
    },
  }
  const r = await mod.runSweep(TREE, ops, { keepDays: 7 })
  assert.equal(calls[0].dryRun, false)
  assert.equal(calls[0].keepDays, 7)
  assert.match(r.message, /已清理 1 个/)
})

test('runSweep：没有可clean的库时两种模式文案一致（不能弹确认）', async () => {
  const mod = loadMod()
  const ops = {
    status: async () => status(1),
    rebuild: async () => true,
    clear: async () => true,
    sweep: async () => ({ removed: [], kept: 3, freedBytes: 0 }),
  }
  const dry = await mod.runSweep(TREE, ops, { dryRun: true })
  const real = await mod.runSweep(TREE, ops)
  assert.equal(dry.ok, true)
  assert.doesNotMatch(dry.message, /可清理/)
  assert.match(dry.message, /没有超过 30 天/)
  assert.equal(real.message, dry.message)
})

// ---------------------------------------------------------------------------
// runAction：确认流程（取消时后端不许被调用）
// ---------------------------------------------------------------------------

test('runAction clear：用户取消 → 后端零调用', async () => {
  let cleared = 0
  const mod = loadMod()
  const ops = {
    status: async () => status(3),
    rebuild: async () => true,
    clear: async () => { cleared += 1; return true },
    sweep: async () => null,
  }
  const r = await mod.runAction('clear', TREE, ops, async () => false)
  assert.equal(r.cancelled, true)
  assert.match(r.message, /已取消/)
  assert.equal(cleared, 0, '点了取消还去清空索引 = 数据丢失')
})

test('runAction clear：确认后才清空', async () => {
  let cleared = 0
  const mod = loadMod()
  const ops = {
    status: async () => status(0),
    rebuild: async () => true,
    clear: async () => { cleared += 1; return true },
    sweep: async () => null,
  }
  const asked = []
  const r = await mod.runAction('clear', TREE, ops, async (msg, title) => { asked.push(title); return true })
  assert.equal(cleared, 1)
  assert.equal(asked.length, 1)
  assert.match(r.message, /已清空/)
})

test('runAction sweep：没东西可清时不弹确认', async () => {
  const mod = loadMod()
  let asked = 0
  const ops = {
    status: async () => status(1),
    rebuild: async () => true,
    clear: async () => true,
    sweep: async () => ({ removed: [], kept: 5, freedBytes: 0 }),
  }
  const r = await mod.runAction('sweep', TREE, ops, async () => { asked += 1; return true })
  assert.equal(asked, 0, '没东西可清还弹框 = 骚扰')
  assert.match(r.message, /没有超过/)
})

test('runAction sweep：可清但取消 → 停在 dryRun，不删', async () => {
  const modes = []
  const mod = loadMod()
  const ops = {
    status: async () => status(1),
    rebuild: async () => true,
    clear: async () => true,
    sweep: async (root, opts) => {
      modes.push(opts.dryRun)
      return { removed: ['search-1.db'], kept: 0, freedBytes: 1024 }
    },
  }
  const r = await mod.runAction('sweep', TREE, ops, async () => false)
  assert.equal(r.cancelled, true)
  assert.deepEqual(modes, [true], '取消后绝不能再发第二次（真删）请求')
})

test('runAction sweep：确认后探一次 + 删一次', async () => {
  const modes = []
  const mod = loadMod()
  const ops = {
    status: async () => status(1),
    rebuild: async () => true,
    clear: async () => true,
    sweep: async (root, opts) => {
      modes.push(opts.dryRun)
      return { removed: ['search-1.db'], kept: 0, freedBytes: 1024 }
    },
  }
  const r = await mod.runAction('sweep', TREE, ops, async () => true)
  assert.deepEqual(modes, [true, false])
  assert.match(r.message, /已清理 1 个/)
})

test('runAction：未知动作要说出来，不能静默', async () => {
  const mod = loadMod()
  const r = await mod.runAction('nuke', TREE, {}, async () => true)
  assert.match(r.message, /未知操作/)
})

test('runAction：还没选库时先拦住', async () => {
  const mod = loadMod()
  const r = await mod.runAction('rebuild', '', {}, async () => true)
  assert.match(r.message, /还没选择笔记库/)
})

// ---------------------------------------------------------------------------
// 生产依赖：SAF 走前端推送，桌面走 Rust 直读
// ---------------------------------------------------------------------------

test('defaultOps.rebuild：content:// 库走前端推送（Rust 读不到 SAF）', async () => {
  const pushes = []
  let syncs = 0
  const mod = loadMod({
    '../core/androidUri': { isContentUri: (p) => String(p).startsWith('content://') },
    './pushedIndex': { warmPushedIndex: async (root, opts) => { pushes.push({ root, opts: plain(opts) }); return true } },
    './forkApi': { forkIndexSync: async () => { syncs += 1; return { docCount: 1 } } },
  })
  const ok = await mod.defaultOps().rebuild(TREE)
  assert.equal(ok, true)
  assert.equal(syncs, 0, 'SAF 库不能调 Rust 直读同步 —— 后端根本没有 content:// 的读法')
  assert.equal(pushes.length, 1)
  assert.equal(pushes[0].opts.force, true, '重建要跳过成败缓存，否则等于没点')
})

test('defaultOps.rebuild：本地库走 Rust 直读', async () => {
  let pushes = 0
  const syncs = []
  const mod = loadMod({
    '../core/androidUri': { isContentUri: () => false },
    './pushedIndex': { warmPushedIndex: async () => { pushes += 1; return true } },
    './forkApi': {
      forkIndexSync: async (root) => { syncs.push(root); return { docCount: 2 } },
    },
  })
  assert.equal(await mod.defaultOps().rebuild('D:/Notes'), true)
  assert.deepEqual(syncs, ['D:/Notes'])
  assert.equal(pushes, 0)
})

test('defaultOps：sync 返回 null（后端不支持）→ false，不能报成功', async () => {
  const mod = loadMod({
    '../core/androidUri': { isContentUri: () => false },
    './forkApi': { forkIndexSync: async () => null },
  })
  assert.equal(await mod.defaultOps().rebuild('D:/Notes'), false)
})

// ---------------------------------------------------------------------------
// 挂载 / 装配守卫
// ---------------------------------------------------------------------------

test('mountIndexSettings：没有宿主时安全返回 null（老版本 / 单测环境）', () => {
  const mod = loadMod()
  assert.equal(mod.mountIndexSettings(null), null)
  assert.equal(mod.mountIndexSettings(undefined), null)
  // 宿主没有 ownerDocument、全局也没有 document → 不该炸
  assert.equal(mod.mountIndexSettings({}), null)
})

test('装配：库设置对话框里真的挂了索引面板（挂在 appendChild 之后）', () => {
  const src = readFileSync(new URL('../src/ui/librarySettingsDialog.ts', import.meta.url), 'utf8')
  assert.ok(src.includes("from '../fork/indexSettings'"), '库设置没有引用索引面板')
  const at = src.indexOf('mountIndexSettings(overlay)')
  assert.ok(at > 0, '库设置没有调用 mountIndexSettings —— 面板永远不出现')
  assert.ok(
    src.indexOf('document.body.appendChild(overlay)') < at,
    '必须挂在 overlay 进 DOM 之后（面板要往 .upl-body 里塞）',
  )
})

test('装配：库设置浮层登记进了返回键层表（Android 返回要先关它）', async () => {
  const file = new URL('../src/fork/mobileOverlays.ts', import.meta.url)
  const code = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const exportsObj = {}
  vm.runInNewContext(code, { exports: exportsObj, module: { exports: exportsObj }, require: () => ({}), console, Promise }, {
    filename: fileURLToPath(file),
  })
  const layer = exportsObj.OVERLAY_LAYERS.find((l) => l.host === '#lib-settings-overlay')
  assert.ok(layer, '库设置没登记 → Android 在库设置里按返回会直接退出 App')
  assert.equal(layer.shownBy, 'presence', '它是创建即显示、关闭整块 remove 的类型')
  assert.equal(layer.button, '#lib-settings-close')
})
