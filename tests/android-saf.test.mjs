// Android SAF 前端桥单测：
//   1. androidUri.ts  —— 虚拟路径解析（树根/父路径/末段/合法性/MIME）
//   2. bridgeCore.ts  —— content:// 路由、逐段解析、缓存、写入自动建父目录、跨目录改名、透明 URI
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

/** 极简 CJS 装载器：sandboxRequire 里给相对导入 */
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
  }
  vm.runInNewContext(code, sandbox, { filename: fileURLToPath(file) })
  return sandbox.exports
}

const uri = loadTs('src/core/androidUri.ts')
const base64Mod = loadTs('src/core/base64.ts')
const bridgeMod = loadTs('src/core/bridgeCore.ts', { './androidUri': uri, './base64': base64Mod })

const BASE = 'content://test.authority/tree/primary%3ABooks'
const plain = (v) => JSON.parse(JSON.stringify(v))

// ============ 假 SAF 后端：内存里的一棵目录树 ============
function encodeRel(rel) {
  return encodeURIComponent(rel)
}

function makeFakeSaf(seed = {}) {
  // path -> { isDir, content: 文本, bytes: 二进制 }
  const fs = new Map([[BASE, { isDir: true, content: '' }]])
  for (const [rel, val] of Object.entries(seed)) {
    fs.set(`${BASE}/${rel}`, { isDir: !!val.isDir, content: val.content ?? '', bytes: val.bytes })
  }
  const calls = []

  // 严格解析：只接受「树根」与「树内 document URI」；虚拟路径混进来要暴露
  const pathOfUri = (u) => {
    if (u === BASE) return BASE
    if (u.startsWith(`${BASE}/document/`)) {
      return `${BASE}/${decodeURIComponent(u.slice(`${BASE}/document/`.length))}`
    }
    // 树外（其它 provider）的单文件 URI：假后端原样当键用
    if (u.startsWith('content://') && !u.startsWith(BASE)) return u
    return null
  }
  const uriOfPath = (p) => (p === BASE ? BASE : `${BASE}/document/${encodeRel(p.slice(BASE.length + 1))}`)

  const saf = async (method, payload = {}) => {
    calls.push({ method, payload })
    switch (method) {
      case 'listDir': {
        const dirPath = pathOfUri(payload.uri)
        assert.ok(dirPath, `listDir 的 uri 不合法: ${payload.uri}`)
        assert.ok(fs.get(dirPath)?.isDir, `listDir 目标不是目录: ${dirPath}`)
        const prefix = `${dirPath}/`
        const entries = []
        for (const [p, v] of fs) {
          if (!p.startsWith(prefix) || p === dirPath) continue
          const rest = p.slice(prefix.length)
          if (rest.includes('/')) continue
          entries.push({ name: rest, uri: uriOfPath(p), isDir: v.isDir, size: v.content.length, mtimeMs: 1700000000000 })
        }
        return { entries }
      }
      case 'exists': {
        const p = pathOfUri(payload.uri)
        return { exists: !!p && fs.has(p) }
      }
      case 'stat': {
        const p = pathOfUri(payload.uri)
        const v = p ? fs.get(p) : undefined
        return v ? { exists: true, isDir: v.isDir, size: v.content.length, mtimeMs: 1700000000000 } : { exists: false }
      }
      case 'readText': {
        const p = pathOfUri(payload.uri)
        const v = p ? fs.get(p) : undefined
        if (!v || v.isDir) throw new Error(`不能读目录/不存在: ${p}`)
        return { content: v.content }
      }
      case 'writeText': {
        const p = pathOfUri(payload.uri)
        if (p && !p.startsWith(BASE) && !fs.has(p)) {
          // 其它 provider 的可写文档：真机上就是直接写，这里补一个条目模拟
          fs.set(p, { isDir: false, content: '' })
        }
        const v = p ? fs.get(p) : undefined
        if (!v || v.isDir) throw new Error(`写入目标不存在: ${p}`)
        v.content = payload.content
        v.bytes = undefined
        return {}
      }
      case 'readBytes': {
        const p = pathOfUri(payload.uri)
        const v = p ? fs.get(p) : undefined
        if (!v || v.isDir) throw new Error(`不能读目录/不存在: ${p}`)
        const bytes = v.bytes ?? Buffer.from(v.content, 'utf8')
        return { base64: Buffer.from(bytes).toString('base64'), size: bytes.length }
      }
      case 'writeBytes': {
        const p = pathOfUri(payload.uri)
        if (p && !p.startsWith(BASE) && !fs.has(p)) fs.set(p, { isDir: false, content: '' })
        const v = p ? fs.get(p) : undefined
        if (!v || v.isDir) throw new Error(`写入目标不存在: ${p}`)
        v.bytes = new Uint8Array(Buffer.from(String(payload.base64 ?? ''), 'base64'))
        v.content = ''
        return { size: v.bytes.length }
      }
      case 'mkdir': {
        const parent = pathOfUri(payload.parentUri)
        assert.ok(fs.get(parent)?.isDir, 'mkdir 的父目录不存在')
        fs.set(`${parent}/${payload.name}`, { isDir: true, content: '' })
        return { uri: uriOfPath(`${parent}/${payload.name}`) }
      }
      case 'createFile': {
        const parent = pathOfUri(payload.parentUri)
        assert.ok(fs.get(parent)?.isDir, 'createFile 的父目录不存在')
        const p = `${parent}/${payload.name}`
        assert.ok(!fs.has(p), '同名文件已存在（真机同样会失败）')
        fs.set(p, { isDir: false, content: '' })
        return { uri: uriOfPath(p) }
      }
      case 'remove': {
        const p = pathOfUri(payload.uri)
        if (!p || !fs.has(p)) throw new Error('删除目标不存在')
        for (const key of [...fs.keys()]) {
          if (key === p || key.startsWith(`${p}/`)) fs.delete(key)
        }
        return {}
      }
      case 'rename': {
        const p = pathOfUri(payload.uri)
        const v = fs.get(p)
        if (!v) throw new Error('改名目标不存在')
        const parent = p.slice(0, p.lastIndexOf('/'))
        const np = `${parent}/${payload.newName}`
        fs.delete(p)
        fs.set(np, v)
        return { uri: uriOfPath(np), name: payload.newName }
      }
      default:
        throw new Error(`假后端未实现: ${method}`)
    }
  }

  return { saf, calls, fs, uriOfPath, pathOfUri }
}

/** 桌面端桩：记录调用，永不用于 content:// 路径 */
function makeFakeDesktop() {
  const calls = []
  const rec = (name) => async (...args) => {
    calls.push({ name, args })
    if (name === 'readDir') return [{ name: 'd.md', isDirectory: false, isFile: true, isSymlink: false }]
    if (name === 'stat') return { isFile: true, isDirectory: false, isSymlink: false, size: 3, mtime: new Date(0) }
    if (name === 'exists') return true
    if (name === 'readTextFile') return 'desktop'
    if (name === 'readFile') return new TextEncoder().encode('desktop')
    if (name === 'writeTextFile') return undefined
    if (name === 'writeFile') return undefined
    if (name === 'mkdir') return undefined
    if (name === 'rename') return undefined
    if (name === 'remove') return undefined
    if (name === 'copyFile') return undefined
    throw new Error(name)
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

function setup(seed) {
  const saf = makeFakeSaf(seed)
  const desktop = makeFakeDesktop()
  const bridge = bridgeMod.createFsBridge({ saf: saf.saf, desktop })
  return { bridge, saf, desktop, fs: saf.fs }
}

// ============ androidUri 纯函数 ============

test('androidUri: 树根识别与子路径解析', () => {
  assert.equal(uri.isContentUri(BASE), true)
  assert.equal(uri.isContentUri('content://x/document/y'), true)
  assert.equal(uri.isContentUri('D:/notes'), false)

  assert.equal(uri.treeBaseOf(BASE), BASE)
  assert.equal(uri.treeBaseOf(`${BASE}/sub/a.md`), BASE)
  // 不带 /tree/ 的单文件 URI 没有可拼接结构
  assert.equal(uri.treeBaseOf('content://x/document/y'), null)

  assert.equal(uri.isTreeBase(BASE), true)
  assert.equal(uri.isTreeBase(`${BASE}/a.md`), false)

  // vm 里生成的数组/对象原型与宿主不同，统一 JSON 归一化后再断言
  assert.deepEqual(plain(uri.relSegments(BASE)), [])
  assert.deepEqual(plain(uri.relSegments(`${BASE}/sub/a.md`)), ['sub', 'a.md'])
})

test('androidUri: 父路径 / 末段 / 拼接', () => {
  assert.equal(uri.parentPath(`${BASE}/sub/a.md`), `${BASE}/sub`)
  assert.equal(uri.parentPath(`${BASE}/a.md`), BASE)
  assert.equal(uri.parentPath(BASE), null, '树根没有父路径')

  assert.equal(uri.baseNameOf(`${BASE}/sub/a.md`), 'a.md')
  assert.equal(uri.baseNameOf(`${BASE}/sub`), 'sub')

  assert.equal(uri.childPath(BASE, 'x.md'), `${BASE}/x.md`)
  assert.equal(uri.childPath(`${BASE}/`, 'x.md'), `${BASE}/x.md`)

  // 带编码的 docId 不能被破坏
  const withEnc = 'content://auth/tree/primary%3AMy%20Notes/sub/a.md'
  assert.equal(uri.normalizeVirtualPath(`${withEnc}//`), withEnc)
  assert.equal(uri.treeBaseOf(withEnc), 'content://auth/tree/primary%3AMy%20Notes')
})

test('androidUri: 路径段合法性拦住穿越与空名', () => {
  assert.equal(uri.isSafeSegment('a.md'), true)
  assert.equal(uri.isSafeSegment('..'), false)
  assert.equal(uri.isSafeSegment('.'), false)
  assert.equal(uri.isSafeSegment(''), false)
  assert.equal(uri.isSafeSegment('a/b'), false)
  assert.equal(uri.isSafeSegment('a\\b'), false)
})

test('androidUri: 库内前缀判断', () => {
  assert.equal(uri.isInsideTree(BASE, `${BASE}/a/b.md`), true)
  assert.equal(uri.isInsideTree(BASE, BASE), true)
  assert.equal(uri.isInsideTree(BASE, 'content://other/tree/x/a.md'), false)
  assert.equal(uri.isInsideTree(BASE, `${BASE}evil/a.md`), false)
})

test('androidUri: 扩展名推 MIME', () => {
  assert.equal(uri.mimeForName('a.md'), 'text/markdown')
  assert.equal(uri.mimeForName('a.MARKDOWN'), 'text/markdown')
  assert.equal(uri.mimeForName('a.txt'), 'text/plain')
  assert.equal(uri.mimeForName('a.bin'), 'application/octet-stream')
})

// ============ bridgeCore ============

test('bridge: readDir 走 SAF，目录在前按名字排序，且只用 content:// 路径', async () => {
  const { bridge, saf, desktop } = setup({
    'b.md': { content: 'b' },
    'a.md': { content: 'a' },
    sub: { isDir: true },
  })
  const list = await bridge.readDir(BASE)
  assert.deepEqual(list.map((e) => e.name), ['sub', 'a.md', 'b.md'])
  assert.equal(list[0].isDirectory, true)
  assert.equal(list[1].isDirectory, false)
  assert.equal(saf.calls.filter((c) => c.method === 'listDir').length, 1)
  assert.equal(desktop.calls.length, 0, 'content:// 路径绝不能落到桌面实现')
})

test('bridge: 逐段解析真实 URI，第二次读目录命中缓存', async () => {
  const { bridge, saf } = setup({ sub: { isDir: true }, 'sub/note.md': { content: 'hello' } })

  assert.equal(await bridge.readTextFile(`${BASE}/sub/note.md`), 'hello')
  const listDirCalls = saf.calls.filter((c) => c.method === 'listDir').length
  assert.ok(listDirCalls >= 1)

  // 再读一次同目录：解析走缓存，不再多打 listDir
  saf.calls.length = 0
  assert.equal(await bridge.readTextFile(`${BASE}/sub/note.md`), 'hello')
  assert.equal(saf.calls.filter((c) => c.method === 'listDir').length, 0, '同目录应命中缓存')
  const read = saf.calls.find((c) => c.method === 'readText')
  assert.match(read.payload.uri, /\/document\/sub%2Fnote\.md$/, '读的必须是真实 document URI')
})

test('bridge: writeTextFile 对不存在的嵌套路径自动建父目录', async () => {
  const { bridge, saf, fs } = setup({})
  await bridge.writeTextFile(`${BASE}/notes/2026/plan.md`, '# plan')
  const methods = saf.calls.map((c) => c.method)
  assert.ok(methods.includes('mkdir'))
  assert.ok(methods.includes('createFile'))
  assert.ok(methods.includes('writeText'))
  assert.equal(fs.get(`${BASE}/notes/2026/plan.md`).content, '# plan')
  // 建目录顺序必须由外到内
  const mkdirNames = saf.calls.filter((c) => c.method === 'mkdir').map((c) => c.payload.name)
  assert.deepEqual(mkdirNames, ['notes', '2026'])
})

test('bridge: writeTextFile 覆盖已有文件不重复创建', async () => {
  const { bridge, saf } = setup({ 'a.md': { content: 'old' } })
  await bridge.writeTextFile(`${BASE}/a.md`, 'new')
  assert.equal(saf.calls.filter((c) => c.method === 'createFile').length, 0)
  assert.equal(saf.calls.filter((c) => c.method === 'writeText').length, 1)
})

test('bridge: exists 对缺失路径返回 false 而不抛错', async () => {
  const { bridge } = setup({ 'a.md': { content: 'x' } })
  assert.equal(await bridge.exists(`${BASE}/a.md`), true)
  assert.equal(await bridge.exists(`${BASE}/missing.md`), false)
  assert.equal(await bridge.exists(`${BASE}/nope/x.md`), false)
})

test('bridge: stat 缺失路径抛错（与 plugin-fs 语义一致）', async () => {
  const { bridge } = setup({})
  await assert.rejects(() => bridge.stat(`${BASE}/missing.md`), /不存在|找不到/)
})

test('bridge: 同目录 rename 只发一次 rename', async () => {
  const { bridge, saf, fs } = setup({ 'a.md': { content: 'x' } })
  await bridge.rename(`${BASE}/a.md`, `${BASE}/b.md`)
  assert.equal(saf.calls.filter((c) => c.method === 'rename').length, 1)
  assert.equal(saf.calls.find((c) => c.method === 'rename').payload.newName, 'b.md')
  assert.ok(fs.has(`${BASE}/b.md`))
  assert.ok(!fs.has(`${BASE}/a.md`))
})

test('bridge: 跨目录 rename 退回「读→写→删」', async () => {
  const { bridge, fs } = setup({ sub: { isDir: true }, 'a.md': { content: 'body' } })
  await bridge.rename(`${BASE}/a.md`, `${BASE}/sub/a.md`)
  assert.equal(new TextDecoder().decode(fs.get(`${BASE}/sub/a.md`).bytes), 'body')
  assert.ok(!fs.has(`${BASE}/a.md`))
})

test('bridge: remove 目录连同子树一起消失', async () => {
  const { bridge, fs } = setup({ sub: { isDir: true }, 'sub/a.md': { content: 'x' } })
  await bridge.remove(`${BASE}/sub`)
  assert.ok(!fs.has(`${BASE}/sub`))
  assert.ok(!fs.has(`${BASE}/sub/a.md`))
})

test('bridge: 树外单文件 URI 原样透传，不做走查', async () => {
  const { bridge, saf } = setup({})
  const opaque = 'content://other.provider/document/abc123'
  await bridge.writeTextFile(opaque, 'hi')
  const methods = saf.calls.map((c) => c.method)
  assert.ok(!methods.includes('listDir'), '树外 URI 不需要列目录')
  const write = saf.calls.find((c) => c.method === 'writeText')
  assert.equal(write.payload.uri, opaque)
})

test('bridge: 非 content 路径仍走桌面实现', async () => {
  const { bridge, desktop } = setup({})
  assert.equal(await bridge.readTextFile('D:/notes/a.md'), 'desktop')
  assert.equal(desktop.calls.length, 1)
  assert.equal(desktop.calls[0].name, 'readTextFile')
})

test('bridge: 非法路径段（穿越）被拒绝', async () => {
  const { bridge } = setup({})
  await assert.rejects(() => bridge.writeTextFile(`${BASE}/../evil.md`, 'x'), /非法|找不到/)
  await assert.rejects(() => bridge.remove(`${BASE}/a/../../evil.md`), /非法|找不到/)
})

test('bridge: copyFile 在 SAF 内按字节复制（文本同样保真）', async () => {
  const { bridge, fs } = setup({ 'a.md': { content: 'copy-me' } })
  await bridge.copyFile(`${BASE}/a.md`, `${BASE}/b.md`)
  const copied = new TextDecoder().decode(fs.get(`${BASE}/b.md`).bytes)
  assert.equal(copied, 'copy-me')
});

// ============ 二进制通道（图片/PDF 不能走文本） ============

test('base64: 编码/解码往返（含 0x00 / 0xFF / 非 3 倍数长度）', () => {
  const { encodeBase64, decodeBase64 } = base64Mod
  const cases = [
    new Uint8Array([]),
    new Uint8Array([0]),
    new Uint8Array([0, 255]),
    new Uint8Array([0, 255, 128]),
    new Uint8Array([1, 2, 3, 4]),
    Uint8Array.from({ length: 257 }, (_, i) => i & 0xff),
  ]
  for (const bytes of cases) {
    const round = decodeBase64(encodeBase64(bytes))
    assert.deepEqual([...round], [...bytes], `往返失败，长度 ${bytes.length}`)
  }
  // 已知向量：'Man' -> TWFu，'Ma' -> TWE=，'M' -> TQ==
  assert.equal(encodeBase64(new TextEncoder().encode('Man')), 'TWFu')
  assert.equal(encodeBase64(new TextEncoder().encode('Ma')), 'TWE=')
  assert.equal(encodeBase64(new TextEncoder().encode('M')), 'TQ==')
  assert.equal(new TextDecoder().decode(decodeBase64('TWFu')), 'Man')
  // 空白与非法输入
  assert.equal(new TextDecoder().decode(decodeBase64('TW\nFu')), 'Man')
  assert.throws(() => decodeBase64('TWF'), /长度/)
  assert.throws(() => decodeBase64('TW*u'), /非法/)
})

test('bridge: readFile 对 SAF 走 readBytes，二进制逐字节保真', async () => {
  const raw = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x7f, 0x80, 0x0a])
  const { bridge, saf } = setup({ 'logo.png': { bytes: raw } })
  const got = await bridge.readFile(`${BASE}/logo.png`)
  assert.deepEqual([...got], [...raw], 'PNG 字节必须原样返回')
  const methods = saf.calls.map((c) => c.method)
  assert.ok(methods.includes('readBytes'))
  assert.ok(!methods.includes('readText'), '二进制绝不能走文本通道')
})

test('bridge: writeFile 新文件自动建父目录，且字节经 base64 无损落盘', async () => {
  const raw = Uint8Array.from([0x00, 0x01, 0xfe, 0xff])
  const { bridge, saf, fs } = setup({})
  await bridge.writeFile(`${BASE}/assets/img/a.png`, raw)
  const write = saf.calls.find((c) => c.method === 'writeBytes')
  assert.ok(write, '必须走 writeBytes')
  assert.equal(typeof write.payload.base64, 'string')
  assert.deepEqual([...fs.get(`${BASE}/assets/img/a.png`).bytes], [...raw])
  assert.deepEqual(
    saf.calls.filter((c) => c.method === 'mkdir').map((c) => c.payload.name),
    ['assets', 'img']
  )
})

test('bridge: 跨目录 rename 按字节搬运，图片不变形', async () => {
  const raw = Uint8Array.from([0xff, 0xd8, 0xff, 0x00, 0xe0])
  const { bridge, saf, fs } = setup({ sub: { isDir: true }, 'photo.jpg': { bytes: raw } })
  await bridge.rename(`${BASE}/photo.jpg`, `${BASE}/sub/photo.jpg`)
  assert.deepEqual([...fs.get(`${BASE}/sub/photo.jpg`).bytes], [...raw])
  assert.ok(!fs.has(`${BASE}/photo.jpg`))
  assert.ok(!saf.calls.some((c) => c.method === 'readText'), '跨目录搬运不能经过文本')
})

