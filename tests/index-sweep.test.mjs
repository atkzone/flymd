// 索引库文件过期清理单测。
//
// 背景：每个库一份 `search-<hash8>.db`。换库就多一份，且永远不会再命中（hash 不同）。
// 这里咬住三件事：
//   1. 清理**只删够旧的**（保留期内的库一个都不能碰）；
//   2. 「谁在用」由后端判断，前端不重复实现（前端只传当前 root）；
//   3. 任何失败静默 —— 清理是锦上添花，不能因为它弹错/抛错。
//
// 跑法：npm test（node --test tests/*.test.mjs）
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

function loadSweep(stubs = {}) {
  const file = new URL('../src/fork/indexSweep.ts', import.meta.url)
  const code = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText

  const merged = {
    '../utils/library': { getActiveLibraryRoot: async () => 'content://provider/tree/primary%3ANotes' },
    './forkApi': { forkSweepDb: async () => ({ removed: [], kept: 0, freedBytes: 0 }) },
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
    setTimeout,
    clearTimeout,
    Math,
  }
  vm.runInNewContext(code, sandbox, { filename: fileURLToPath(file) })
  return sandbox.exports
}

test('sweepOnce：把当前库根交给后端，由后端决定谁在用', async () => {
  const calls = []
  const { sweepOnce } = loadSweep({
    './forkApi': {
      forkSweepDb: async (root, opts) => {
        calls.push({ root, opts })
        return { removed: ['search-deadbeef.db'], kept: 2, freedBytes: 8 * 1024 * 1024 }
      },
    },
  })
  const r = await sweepOnce(30)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].root, 'content://provider/tree/primary%3ANotes')
  assert.equal(calls[0].opts.keepDays, 30, '保留期必须透传给后端')
  assert.deepEqual(r.removed, ['search-deadbeef.db'])
})

test('sweepOnce：拿不到当前库也在合法路径上（只靠保留期判断）', async () => {
  const calls = []
  const { sweepOnce } = loadSweep({
    '../utils/library': { getActiveLibraryRoot: async () => { throw new Error('还没选库') } },
    './forkApi': {
      forkSweepDb: async (root) => { calls.push(root); return { removed: [], kept: 1, freedBytes: 0 } },
    },
  })
  await sweepOnce()
  assert.equal(calls[0], '', '拿不到 root 就传空串，不能因此跳过清理')
})

test('sweepOnce：后端失败 / 老版本没有该方法 → 静默返回 null', async () => {
  const nulled = loadSweep({ './forkApi': { forkSweepDb: async () => null } })
  assert.equal(await nulled.sweepOnce(), null)

  const thrown = loadSweep({ './forkApi': { forkSweepDb: async () => { throw new Error('boom') } } })
  assert.equal(await thrown.sweepOnce(), null)
})

test('initIndexSweep：延迟到点才跑一次，卸载能清掉定时器', async () => {
  const scheduled = []
  const calls = []
  const { initIndexSweep } = loadSweep({
    './forkApi': {
      forkSweepDb: async () => { calls.push(Date.now()); return { removed: [], kept: 0, freedBytes: 0 } },
    },
  })
  const off = initIndexSweep({
    delayMs: 20_000,
    schedule: (fn, ms) => { scheduled.push({ fn, ms }); return { id: 1 } },
  })
  assert.equal(scheduled.length, 1)
  assert.equal(scheduled[0].ms, 20_000, '启动瞬间不能扫盘，必须延迟')
  assert.equal(calls.length, 0, '定时器没到点就不该干活')

  scheduled[0].fn()
  await new Promise((r) => setImmediate(r))
  assert.equal(calls.length, 1)
  off()
})

test('initIndexSweep：幂等（重复装不会排两次清理）', () => {
  const scheduled = []
  const { initIndexSweep } = loadSweep()
  const opts = { delayMs: 1, schedule: (fn, ms) => { scheduled.push(ms); return 0 } }
  const off1 = initIndexSweep(opts)
  const off2 = initIndexSweep(opts)
  assert.equal(scheduled.length, 1)
  off1()
  off2()
})

// ---------------------------------------------------------------------------
// 装配守卫：清理必须真的挂在启动路径上
// ---------------------------------------------------------------------------

test('启动路径：索引清理挂在 main.ts（两端都装，不限移动端）', () => {
  const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
  assert.ok(main.includes("from './fork/indexSweep'"), '没有引用 indexSweep')
  assert.ok(main.includes('initIndexSweep()'), '启动时没有装清理 —— 换过的库会一直留着')

  // 桌面端也有索引库，不该只挂在 isMobile 分支里
  const platform = readFileSync(new URL('../src/platform-integration.ts', import.meta.url), 'utf8')
  const mobileBlock = platform.slice(platform.indexOf('if (isMobile())'), platform.indexOf("console.log('[Platform] Mobile UI initialized')"))
  assert.equal(
    mobileBlock.includes('initIndexSweep()'),
    false,
    '清理应挂在 isMobile 之外（桌面也留 db）',
  )
})
