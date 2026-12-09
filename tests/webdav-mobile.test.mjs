// Android WebDAV 同步的接线门禁：
//
// 背景：`src/extensions/webdavSync.ts`（3000+ 行的上游模块）原本直接 import
// `@tauri-apps/plugin-fs`。桌面端没问题，Android 上库目录是 SAF（content://），
// plugin-fs 完全不认 —— 同步一开就「路径不存在」。修法是把 7 个 fs 函数换成
// `core/fsBridge`（按 content:// 分流），但桥必须补两个能力才够用：
//   ① desktop 分支透传 opts（同步日志/元数据走 `{ baseDir: AppLocalData }`）；
//   ② readDir 支持 `fresh`（否则吃 SAF 目录缓存，扫描与轮询永远看旧快照）。
//
// 这里锁四件事：桥的新行为、libraryFs 的透传、轮询/预热真的用了 fresh、上游改动的形状。
// 跑法：npm test（node --test tests/*.test.mjs）
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const ROOT = new URL('..', import.meta.url)
const read = (rel) => readFileSync(new URL(rel, ROOT), 'utf8')

function transpile(source) {
  return ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
}

/** 极简 CJS 装载器：相对导入由 sandboxRequire 提供 */
function loadTs(relPath, sandboxRequire = {}) {
  const file = new URL(relPath, ROOT)
  const code = transpile(readFileSync(file, 'utf8'))
  const exportsObj = {}
  const sandbox = {
    exports: exportsObj,
    module: { exports: exportsObj },
    require: (id) => {
      if (id in sandboxRequire) return sandboxRequire[id]
      throw new Error(`未预期的外部依赖: ${id}`)
    },
    console: { warn() {}, log() {}, error() {} },
    TextEncoder,
    TextDecoder,
    Promise,
  }
  vm.runInNewContext(code, sandbox, { filename: fileURLToPath(file) })
  return sandbox.exports
}

const uriMod = loadTs('src/core/androidUri.ts')
const base64Mod = loadTs('src/core/base64.ts')
const bridgeMod = loadTs('src/core/bridgeCore.ts', { './androidUri': uriMod, './base64': base64Mod })

const BASE = 'content://test.authority/tree/primary%3ANotes'
const plain = (v) => JSON.parse(JSON.stringify(v))

// ---------------------------------------------------------------------------
// 桩：一棵内存里的 SAF 树 + 记录调用的桌面端
// ---------------------------------------------------------------------------
function makeFakeSaf() {
  // path -> { isDir, content }
  const fs = new Map([[BASE, { isDir: true, content: '' }]])
  const calls = []
  const uriOf = (p) =>
    p === BASE ? BASE : `${BASE}/document/${encodeURIComponent(p.slice(BASE.length + 1))}`
  const pathOf = (u) => {
    if (u === BASE) return BASE
    if (u.startsWith(`${BASE}/document/`)) return `${BASE}/${decodeURIComponent(u.slice(`${BASE}/document/`.length))}`
    return null
  }

  const saf = async (method, payload = {}) => {
    calls.push({ method, payload })
    switch (method) {
      case 'listDir': {
        const dir = pathOf(payload.uri)
        assert.ok(fs.get(dir)?.isDir, `listDir 目标不是目录: ${dir}`)
        const prefix = `${dir}/`
        const entries = []
        for (const [p, v] of fs) {
          if (!p.startsWith(prefix) || p === dir) continue
          if (p.slice(prefix.length).includes('/')) continue
          entries.push({ name: p.slice(prefix.length), uri: uriOf(p), isDir: v.isDir, size: v.content.length, mtimeMs: 1 })
        }
        return { entries }
      }
      case 'stat': {
        const p = pathOf(payload.uri)
        const v = p ? fs.get(p) : undefined
        return v ? { exists: true, isDir: v.isDir, size: v.content.length, mtimeMs: 1 } : { exists: false }
      }
      case 'exists': {
        const p = pathOf(payload.uri)
        return { exists: !!p && fs.has(p) }
      }
      case 'readText': {
        const v = fs.get(pathOf(payload.uri))
        if (!v || v.isDir) throw new Error('不能读目录')
        return { content: v.content }
      }
      case 'writeText': {
        const v = fs.get(pathOf(payload.uri))
        if (!v || v.isDir) throw new Error('写入目标不存在')
        v.content = payload.content
        return {}
      }
      case 'readBytes': {
        const v = fs.get(pathOf(payload.uri))
        if (!v || v.isDir) throw new Error('不能读目录')
        return { base64: Buffer.from(v.content, 'utf8').toString('base64') }
      }
      case 'writeBytes': {
        const v = fs.get(pathOf(payload.uri))
        if (!v || v.isDir) throw new Error('写入目标不存在')
        v.content = Buffer.from(String(payload.base64 ?? ''), 'base64').toString('utf8')
        return {}
      }
      case 'mkdir': {
        const parent = pathOf(payload.parentUri)
        assert.ok(fs.get(parent)?.isDir, 'mkdir 父目录不存在')
        fs.set(`${parent}/${payload.name}`, { isDir: true, content: '' })
        return { uri: uriOf(`${parent}/${payload.name}`) }
      }
      case 'createFile': {
        const parent = pathOf(payload.parentUri)
        fs.set(`${parent}/${payload.name}`, { isDir: false, content: '' })
        return { uri: uriOf(`${parent}/${payload.name}`) }
      }
      case 'remove': {
        const p = pathOf(payload.uri)
        for (const key of [...fs.keys()]) if (key === p || key.startsWith(`${p}/`)) fs.delete(key)
        return {}
      }
      case 'rename': {
        const p = pathOf(payload.uri)
        const v = fs.get(p)
        const parent = p.slice(0, p.lastIndexOf('/'))
        fs.delete(p)
        fs.set(`${parent}/${payload.newName}`, v)
        return { uri: uriOf(`${parent}/${payload.newName}`) }
      }
      default:
        throw new Error(`假后端未实现: ${method}`)
    }
  }
  return { saf, calls, fs, listCount: () => calls.filter((c) => c.method === 'listDir').length }
}

function makeFakeDesktop() {
  const calls = []
  const rec = (name) => async (...args) => {
    calls.push({ name, args })
    if (name === 'readDir') return []
    if (name === 'stat') return { isFile: true, isDirectory: false, isSymlink: false, size: 1, mtime: new Date(0) }
    if (name === 'exists') return true
    if (name === 'readTextFile') return 'desktop'
    if (name === 'readFile') return new TextEncoder().encode('desktop')
    return undefined
  }
  return {
    calls,
    readDir: rec('readDir'),
    stat: rec('stat'),
    exists: rec('exists'),
    mkdir: rec('mkdir'),
    rename: rec('rename'),
    remove: rec('remove'),
    readTextFile: rec('readTextFile'),
    writeTextFile: rec('writeTextFile'),
    readFile: rec('readFile'),
    writeFile: rec('writeFile'),
    copyFile: rec('copyFile'),
  }
}

function setup(seed = {}) {
  const saf = makeFakeSaf()
  for (const [rel, val] of Object.entries(seed)) {
    saf.fs.set(`${BASE}/${rel}`, { isDir: !!val.isDir, content: val.content ?? '' })
  }
  const desktop = makeFakeDesktop()
  const bridge = bridgeMod.createFsBridge({ saf: saf.saf, desktop })
  return { bridge, saf, desktop }
}

// ===========================================================================
// 1. 桥：fresh 绕缓存
// ===========================================================================

test('readDir 默认吃目录缓存（同一目录只问一次后端）', async () => {
  const { bridge, saf } = setup({ 'a.md': { content: 'x' } })

  const first = plain(await bridge.readDir(BASE))
  assert.deepEqual(first.map((e) => e.name), ['a.md'])

  await bridge.readDir(BASE)
  await bridge.readDir(BASE)
  assert.equal(saf.listCount(), 1, '重复读同一目录不该再问后端')
})

test('readDir({fresh}) 会重新问后端，且把新结果写回缓存', async () => {
  const { bridge, saf } = setup({ 'a.md': { content: 'x' } })
  await bridge.readDir(BASE)
  assert.equal(saf.listCount(), 1)

  // 别的 App 在库根加了一个文件：缓存里没有
  saf.fs.set(`${BASE}/b.md`, { isDir: false, content: 'y' })
  const stale = plain(await bridge.readDir(BASE))
  assert.deepEqual(stale.map((e) => e.name), ['a.md'], '缓存态下看不到外部新增')
  assert.equal(saf.listCount(), 1)

  const fresh = plain(await bridge.readDir(BASE, { fresh: true }))
  assert.deepEqual(fresh.map((e) => e.name).sort(), ['a.md', 'b.md'], 'fresh 必须看到真实目录内容')
  assert.equal(saf.listCount(), 2)

  // fresh 顺手刷新缓存：后续普通调用也应该是新的
  const after = plain(await bridge.readDir(BASE))
  assert.deepEqual(after.map((e) => e.name).sort(), ['a.md', 'b.md'])
  assert.equal(saf.listCount(), 2, 'fresh 之后的普通读应命中新缓存')
})

test('fresh 只丢自己那一层，不影响其它目录的缓存', async () => {
  const { bridge, saf } = setup({ 'dir1/a.md': { isDir: false, content: 'x' }, 'dir2/b.md': { isDir: false, content: 'y' } })
  // dir1 / dir2 是目录条目，需要小写开头——这里直接造目录结构
  saf.fs.set(`${BASE}/dir1`, { isDir: true, content: '' })
  saf.fs.set(`${BASE}/dir2`, { isDir: true, content: '' })
  saf.fs.delete(`${BASE}/dir1/a.md`)
  saf.fs.set(`${BASE}/dir1/a.md`, { isDir: false, content: 'x' })

  await bridge.readDir(`${BASE}/dir1`)
  await bridge.readDir(`${BASE}/dir2`)
  const before = saf.listCount()

  await bridge.readDir(`${BASE}/dir1`, { fresh: true })
  assert.equal(saf.listCount(), before + 1, '只该重列 dir1')

  await bridge.readDir(`${BASE}/dir2`)
  assert.equal(saf.listCount(), before + 1, 'dir2 的缓存不该被牵连清掉')
})

// ===========================================================================
// 2. 桥：desktop 分支透传 opts
// ===========================================================================

test('desktop 分支必须透传 opts（App 私有目录靠 baseDir 才能定位）', async () => {
  const { bridge, desktop } = setup()
  const opts = { baseDir: 'AppLocalData' }

  await bridge.stat('/app/flymd-sync.log', opts)
  await bridge.readFile('/app/flymd-sync.log', opts)
  await bridge.readTextFile('/app/flymd-sync.log', opts)
  await bridge.exists('/app/flymd-sync.log', opts)

  for (const name of ['stat', 'readFile', 'readTextFile', 'exists']) {
    const call = desktop.calls.find((c) => c.name === name)
    assert.ok(call, `没有调用 desktop.${name}`)
    assert.deepEqual(call.args[1], opts, `desktop.${name} 丢了 opts —— 相对路径会解析失败`)
  }
})

test('content:// 路径不进 desktop 分支（SAF 失败的根因就是这里走错）', async () => {
  const { bridge, desktop } = setup({ 'a.md': { content: 'x' } })

  await bridge.stat(`${BASE}/a.md`)
  await bridge.readFile(`${BASE}/a.md`)
  await bridge.exists(`${BASE}/a.md`)
  assert.deepEqual(desktop.calls, [], 'content:// 不能落到 plugin-fs 上')
})

test('生产接线（fsBridge）也必须把 opts 交到 plugin-fs 手上', async () => {
  // 上面那条只验了「桥核心 → desktop 适配器」这一段；真正会在 Android 上出问题的是
  // fsBridge.ts 里那一层薄映射（`stat: (p) => fsStat(p)` 就悄悄吞掉 baseDir）。
  // 所以这里把 fsBridge 整个加载起来，看 plugin-fs 的桩到底收到什么。
  const seen = []
  const pluginFs = {
    readDir: async (p, o) => { seen.push(['readDir', p, o]); return [] },
    stat: async (p, o) => { seen.push(['stat', p, o]); return { size: 1 } },
    exists: async (p, o) => { seen.push(['exists', p, o]); return true },
    mkdir: async (p, o) => { seen.push(['mkdir', p, o]) },
    rename: async (a, b) => { seen.push(['rename', a, b]) },
    remove: async (p, o) => { seen.push(['remove', p, o]) },
    readTextFile: async (p, o) => { seen.push(['readTextFile', p, o]); return '' },
    writeTextFile: async (p, c, o) => { seen.push(['writeTextFile', p, c, o]) },
    readFile: async (p, o) => { seen.push(['readFile', p, o]); return new Uint8Array() },
    writeFile: async (p, d, o) => { seen.push(['writeFile', p, d, o]) },
    copyFile: async (a, b, o) => { seen.push(['copyFile', a, b, o]) },
  }
  const fsBridge = loadTs('src/core/fsBridge.ts', {
    '@tauri-apps/api/core': { invoke: async () => ({}) },
    '@tauri-apps/plugin-fs': pluginFs,
    './bridgeCore': bridgeMod,
    './fsWriteNotify': { notifyFsWritten: () => {} },
    './androidUri': uriMod,
  })

  const opts = { baseDir: 'AppLocalData' }
  await fsBridge.stat('/app/log', opts)
  await fsBridge.readFile('/app/log', opts)
  await fsBridge.readTextFile('/app/log', opts)
  await fsBridge.exists('/app/log', opts)

  for (const name of ['stat', 'readFile', 'readTextFile', 'exists']) {
    const call = seen.find((c) => c[0] === name)
    assert.ok(call, `plugin-fs.${name} 没被调用`)
    assert.deepEqual(call[2], opts, `plugin-fs.${name} 没收到 opts —— Android 上 App 私有目录会定位失败`)
  }
})

// ===========================================================================
// 3. libraryFs：fresh 要透传到每一层
// ===========================================================================

test('listAllFiles({fresh}) 把 fresh 透传给每一次 readDir', async () => {
  const seen = []
  const tree = {
    [BASE]: [{ name: 'sub', isDirectory: true, isFile: false, isSymlink: false }, { name: 'a.md', isDirectory: false, isFile: true, isSymlink: false }],
    [`${BASE}/sub`]: [{ name: 'b.md', isDirectory: false, isFile: true, isSymlink: false }],
  }
  const stub = {
    readDir: async (dir, opts) => {
      seen.push({ dir, opts })
      return tree[dir] ?? []
    },
    // stat 必须按真实类型回答：listAllFiles 靠它判断要不要递归
    stat: async (p) => ({
      isDirectory: !!tree[p],
      isFile: !tree[p],
      isSymlink: false,
      size: 1,
      mtime: new Date(0),
    }),
  }
  const { listAllFiles } = loadTs('src/core/libraryFs.ts', { './fsBridge': stub })

  const got = await listAllFiles(BASE, 10, { fresh: true })
  // vm 里造出来的对象/数组 prototype 与宿主不同，deepStrictEqual 会判「结构相同但不等」
  assert.deepEqual(plain(got).map((e) => e.name).sort(), ['a.md', 'b.md'])
  assert.equal(seen.length, 2, '应递归到 sub')
  for (const s of seen) {
    assert.equal(s.opts.fresh, true, `目录 ${s.dir} 没带 fresh —— 会读到旧缓存`)
  }
})

test('listAllFiles 不带 opts 时不许顺手塞 fresh（普通浏览要利用缓存）', async () => {
  const seen = []
  const stub = {
    readDir: async (dir, opts) => { seen.push(opts); return [] },
    stat: async () => ({}),
  }
  const { listAllFiles } = loadTs('src/core/libraryFs.ts', { './fsBridge': stub })
  await listAllFiles(BASE)
  assert.equal(seen[0].fresh, undefined)
})

test('轮询与索引预热都真的传了 fresh', () => {
  const poll = read('src/fork/libraryPoll.ts')
  // 轮询走 scanAllFiles（带回 dirErrors 判断名单是否可信），fresh 仍然必须传
  assert.match(
    poll,
    /listTree:\s*\(root\)\s*=>\s*scanAllFiles\(root,\s*10,\s*\{\s*fresh:\s*true\s*\}\)/,
    '外部改动轮询没传 fresh —— SAF 目录缓存会让它永远看到同一份旧快照'
  )

  const pushed = read('src/fork/pushedIndex.ts')
  assert.match(
    pushed,
    /scanAllFiles\(root,\s*10,\s*\{\s*fresh:\s*true\s*\}\)/,
    '索引预热没传 fresh —— 建索引会漏掉缓存之后新增/删除的文件'
  )
})

// ===========================================================================
// 4. webdavSync 的改动形状
// ===========================================================================

test('webdavSync 不再直接从 plugin-fs 拿读写函数', () => {
  const src = read('src/extensions/webdavSync.ts')

  const pluginImport = src.match(/import\s*\{([^}]*)\}\s*from\s*['"]@tauri-apps\/plugin-fs['"]/)
  assert.ok(pluginImport, 'plugin-fs 的 import 不见了？（若整体删掉也要更新本守卫）')
  const names = pluginImport[1].split(',').map((s) => s.trim().split(/\s+as\s+/)[0]).filter(Boolean)
  for (const forbidden of ['readDir', 'stat', 'readFile', 'writeFile', 'mkdir', 'exists', 'remove']) {
    assert.ok(
      !names.includes(forbidden),
      `${forbidden} 仍从 plugin-fs 直取 —— Android 上库目录是 content://，plugin-fs 一律报路径不存在`
    )
  }

  // 必须从桥拿全这 7 个
  const bridgeImport = src.match(/import\s*\{([^}]*)\}\s*from\s*['"][./]*core\/fsBridge['"]/)
  assert.ok(bridgeImport, '没有从 core/fsBridge 导入')
  const fromBridge = bridgeImport[1].split(',').map((s) => s.trim()).filter(Boolean)
  for (const need of ['readDir', 'stat', 'readFile', 'writeFile', 'mkdir', 'exists', 'remove']) {
    assert.ok(fromBridge.includes(need), `桥缺 ${need} 的导入`)
  }
})

test('webdavSync 里不再有 BaseDirectory（桥只吃绝对路径）', () => {
  const src = read('src/extensions/webdavSync.ts')
  assert.ok(!src.includes('BaseDirectory'), '还有 BaseDirectory 残留：走桥的调用拿不到 baseDir 解析')

  // 三处私有目录文件必须先用 appLocalDataPath 变绝对路径
  const uses = src.match(/appLocalDataPath\(SYNC_LOG_FILENAME\)/g) || []
  assert.ok(uses.length >= 3, `App 私有目录的日志文件应全部改绝对路径（当前 ${uses.length} 处）`)
  assert.ok(
    /async function appLocalDataPath\(/.test(src),
    '缺少 appLocalDataPath helper'
  )
})

test('webdavSync 的两处库扫描必须带 fresh，且同步收尾刷新侧栏', () => {
  const src = read('src/extensions/webdavSync.ts')
  const scans = src.match(/readDir\(dir,\s*\{\s*recursive:\s*false,\s*fresh:\s*true\s*\}/g) || []
  assert.equal(scans.length, 2, `库扫描（quickSummarizeLocal / scanLocal）应各带 fresh，实际 ${scans.length} 处`)

  assert.match(src, /try \{ fileTree\.refresh\(\) \} catch \{\}/, '同步完成后没有刷新文件树')
})

test('HTTP 通道仍优先 plugin-http（Android WebView 的 fetch 过不了自签/明文限制）', () => {
  const src = read('src/extensions/webdavSync.ts')
  assert.ok(
    src.includes("import('@tauri-apps/plugin-http')"),
    'plugin-http 的动态导入丢了：Android 上应该走原生 HTTP 而不是 WebView fetch'
  )
  // 动态导入必须排在裸 fetch 兜底之前
  const dyn = src.indexOf("import('@tauri-apps/plugin-http')")
  const fallback = src.indexOf('fetch: (input: string, init: any) => fetch(input, init)')
  assert.ok(dyn > 0 && fallback > dyn, '裸 fetch 兜底被排到了 plugin-http 前面')
})
