// PDF 正文索引（Android SAF 通道）单测。
//
// 背景：桌面端索引走 Rust（pdf-extract 直接在本地抽正文），Android 的库是 content://，
// Rust 读不到，所以 PDF 必须在 WebView 里用 pdfjs 抽好，再走既有推送式索引。
//
// 这里咬住四类契约：
//   1. 归一化：PDF 每行都硬换行，不合并的话英文词组永远搜不到；段落/断词要保住；
//   2. 抽取流程：限页、限字符、item 间距（中文不补空格）、destroy 必须调用；
//   3. 失败面：空字节 / 超时 / 解析异常一律返回空串（调用方退化成只索引文件名）；
//   4. 接线：pushedIndex 的 PDF 分支真的走 readFile + 抽正文，不是按文本读。
//
// 跑法：npm test（node --test tests/*.test.mjs）
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const ROOT = new URL('..', import.meta.url)

function transpile(relPath) {
  const file = new URL(relPath, ROOT)
  return {
    file,
    code: ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText,
  }
}

function loadPdfText() {
  const { file, code } = transpile('src/fork/pdfText.ts')
  const exportsObj = {}
  const sandbox = {
    exports: exportsObj,
    module: { exports: exportsObj },
    // 不触发 pdfjs 懒加载：本文件只测纯函数与注入流程
    require: (id) => {
      throw new Error(`未预期的外部依赖: ${id}`)
    },
    console: { warn() {}, log() {}, info() {}, error() {} },
    Promise,
    Date,
    setTimeout,
    clearTimeout,
  }
  vm.runInNewContext(code, sandbox, { filename: fileURLToPath(file) })
  return sandbox.exports
}

function loadPushed(overrides = {}) {
  const { file, code } = transpile('src/fork/pushedIndex.ts')
  const stubs = {
    '../core/fsBridge': {
      stat: async () => ({ size: 10, mtime: new Date(0) }),
      readFile: async () => new Uint8Array([1, 2, 3]),
      readTextFile: async () => 'text body',
    },
    './pdfText': { extractPdfText: async () => 'pdf body' },
    './libraryScan': { scanAllFiles: async () => ({ entries: [], dirErrors: 0 }) },
    '../core/androidUri': {
      baseNameOf: (p) => String(p).split('/').pop(),
      relSegments: () => [],
      treeBaseOf: () => null,
      trimSlashes: (p) => String(p).replace(/^\/+|\/+$/g, ''),
    },
    './forkApi': {
      forkPushDocs: async () => ({ added: 1 }),
      forkDropDocs: async () => ({ dropped: 1, missing: 0, docCount: 0 }),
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
  }
  vm.runInNewContext(code, sandbox, { filename: fileURLToPath(file) })
  return sandbox.exports
}

// ---------------------------------------------------------------------------
// 1. 归一化
// ---------------------------------------------------------------------------

test('归一化：PDF 的硬换行要合并成空格（否则英文词组搜不到）', () => {
  const { normalizePdfText } = loadPdfText()
  assert.equal(normalizePdfText('hello\nworld'), 'hello world')
  assert.equal(normalizePdfText('第一行\n第二行'), '第一行 第二行')
})

test('归一化：保留段落边界（连续空行 / 换页符）', () => {
  const { normalizePdfText } = loadPdfText()
  assert.equal(normalizePdfText('段落一\n\n\n段落二'), '段落一\n\n段落二')
  assert.equal(normalizePdfText('第一页\f第二页'), '第一页\n\n第二页')
})

test('归一化：英文行尾断词复原，中文行尾连字符保留', () => {
  const { normalizePdfText } = loadPdfText()
  assert.equal(normalizePdfText('inter-\nesting'), 'interesting')
  assert.equal(normalizePdfText('项目-\n完成'), '项目- 完成')
})

test('归一化：控制字符与窄空格清掉', () => {
  const { normalizePdfText } = loadPdfText()
  const out = normalizePdfText('第一页\u0000\u0001内容\u000c第二页')
  assert.ok(!/[\u0000\u0001\u000c]/.test(out), `控制字符没清干净: ${JSON.stringify(out)}`)
  assert.equal(out, '第一页 内容\n\n第二页')
})

test('归一化：全角空格 / NBSP 折叠成普通空格', () => {
  const { normalizePdfText } = loadPdfText()
  assert.equal(normalizePdfText('a\u00a0b'), 'a b')
})

// ---------------------------------------------------------------------------
// 2. item 拼接（pdfjs 会把一行切成很多 item）
// ---------------------------------------------------------------------------

test('拼接：中文字符之间不补空格（否则正文变成「中 文 字」）', () => {
  const { appendPdfItem } = loadPdfText()
  assert.equal(appendPdfItem('中文', '字'), '中文字')
  assert.equal(appendPdfItem('中文', '标点，'), '中文标点，')
})

test('拼接：英文单词之间补空格', () => {
  const { appendPdfItem } = loadPdfText()
  assert.equal(appendPdfItem('hello', 'world'), 'hello world')
})

test('拼接：已有空白不重复补，标点前不补', () => {
  const { appendPdfItem } = loadPdfText()
  assert.equal(appendPdfItem('hello ', 'world'), 'hello world')
  assert.equal(appendPdfItem('hello', ', world'), 'hello, world')
})

// ---------------------------------------------------------------------------
// 3. 抽取流程（注入 stub pdfjs）
// ---------------------------------------------------------------------------

/** 造一个 stub pdfjs：pages 是每页的 item 数组 */
function stubPdfjs(pages) {
  const state = { loaded: 0, pages: [], destroyed: 0 }
  const pdfjs = {
    getDocument: () => ({
      promise: Promise.resolve({
        numPages: pages.length,
        getPage: async (n) => {
          state.pages.push(n)
          return {
            getTextContent: async () => ({ items: pages[n - 1] || [] }),
          }
        },
        destroy: async () => {
          state.destroyed += 1
        },
      }),
    }),
  }
  state.loaded += 1
  return { pdfjs, state }
}

test('抽取：多页按序拼接，页间是段落边界', async () => {
  const { extractPdfTextWith } = loadPdfText()
  const { pdfjs, state } = stubPdfjs([
    [{ str: 'page one', hasEOL: false }],
    [{ str: 'page two', hasEOL: false }],
  ])

  const text = await extractPdfTextWith(pdfjs, new Uint8Array([1]))
  assert.equal(text, 'page one\n\npage two')
  assert.deepEqual(state.pages, [1, 2], '页要按顺序读')
  assert.equal(state.destroyed, 1, '文档句柄必须释放')
})

test('抽取：hasEOL 分行，行内 item 拼接', async () => {
  const { extractPdfTextWith } = loadPdfText()
  const { pdfjs } = stubPdfjs([
    [
      { str: 'hello', hasEOL: false },
      { str: 'world', hasEOL: true },
      { str: 'second', hasEOL: false },
      { str: 'line', hasEOL: true },
    ],
  ])

  const text = await extractPdfTextWith(pdfjs, new Uint8Array([1]))
  // 单换行在归一化里会变成空格：这里只关心「没有被拆成两段」
  assert.equal(text, 'hello world second line')
})

test('抽取：maxPages 截断，后面的页根本不去读', async () => {
  const { extractPdfTextWith } = loadPdfText()
  const { pdfjs, state } = stubPdfjs([
    [{ str: 'p1' }],
    [{ str: 'p2' }],
    [{ str: 'p3' }],
  ])

  const text = await extractPdfTextWith(pdfjs, new Uint8Array([1]), { maxPages: 2 })
  assert.deepEqual(state.pages, [1, 2], '第 3 页不该被读')
  assert.ok(!text.includes('p3'))
})

test('抽取：maxChars 截断到字符边界', async () => {
  const { extractPdfTextWith } = loadPdfText()
  const { pdfjs } = stubPdfjs([[{ str: '汉字内容很长很长' }]])

  const text = await extractPdfTextWith(pdfjs, new Uint8Array([1]), { maxChars: 4 })
  assert.equal(text, '汉字内容')
})

test('抽取：空 item / 非字符串 str 不炸', async () => {
  const { extractPdfTextWith } = loadPdfText()
  const { pdfjs } = stubPdfjs([[{ str: '' }, {}, { str: 'ok' }]])

  const text = await extractPdfTextWith(pdfjs, new Uint8Array([1]))
  assert.equal(text, 'ok')
})

test('抽取：文档加载失败时抛错（由外层兜成空串）', async () => {
  const { extractPdfTextWith } = loadPdfText()
  const pdfjs = { getDocument: () => ({ promise: Promise.reject(new Error('corrupt')) }) }

  await assert.rejects(() => extractPdfTextWith(pdfjs, new Uint8Array([1])), /corrupt/)
})

// ---------------------------------------------------------------------------
// 4. 失败面：空输入 / 超时 / 依赖不可用
// ---------------------------------------------------------------------------

test('extractPdfText：空字节直接返回空串，不碰 pdfjs', async () => {
  const { extractPdfText } = loadPdfText()
  assert.equal(await extractPdfText(new Uint8Array(0)), '')
  assert.equal(await extractPdfText(null), '')
})

test('超时兜底：慢任务按 fallback 返回（索引不能为一份 PDF 卡住整批）', async () => {
  const { raceWithTimeout } = loadPdfText()
  const never = new Promise(() => {})
  assert.equal(await raceWithTimeout(never, 10, ''), '')
})

test('超时兜底：快任务正常返回，不走 fallback', async () => {
  const { raceWithTimeout } = loadPdfText()
  assert.equal(await raceWithTimeout(Promise.resolve('fast'), 1000, 'slow'), 'fast')
})

test('超时兜底：任务抛错也收敛成 fallback', async () => {
  const { raceWithTimeout } = loadPdfText()
  const boom = Promise.reject(new Error('boom'))
  assert.equal(await raceWithTimeout(boom, 1000, 'fallback'), 'fallback')
})

// ---------------------------------------------------------------------------
// 5. 接线：pushedIndex 的 PDF 分支
// ---------------------------------------------------------------------------

test('bodyKind：md/txt 走文本，pdf 走解析，图片不读正文', () => {
  const { bodyKind, hasIndexableBody } = loadPushed()
  assert.equal(bodyKind('a.md'), 'text')
  assert.equal(bodyKind('a.markdown'), 'text')
  assert.equal(bodyKind('a.txt'), 'text')
  assert.equal(bodyKind('a.PDF'), 'pdf')
  assert.equal(bodyKind('a.png'), null)
  assert.equal(bodyKind('a.docx'), null)
  assert.equal(hasIndexableBody('a.pdf'), true)
  assert.equal(hasIndexableBody('a.png'), false)
})

test('collectDocs：PDF 必须走 readFile + 抽正文（不是按文本读）', async () => {
  const calls = []
  const mod = loadPushed({
    '../core/fsBridge': {
      stat: async () => ({ size: 1000, mtime: new Date(0) }),
      readFile: async (p) => {
        calls.push(['readFile', p])
        return new Uint8Array([1, 2, 3])
      },
      readTextFile: async (p) => {
        calls.push(['readTextFile', p])
        return 'should not be used'
      },
    },
    './pdfText': { extractPdfText: async () => 'PDF 抽出来的正文' },
  })

  const root = 'content://tree/primary%3ANotes'
  const res = await mod.collectDocs(root, [
    { name: 'report.pdf', path: `${root}/report.pdf`, isDir: false },
  ])

  assert.equal(res.bodies, 1)
  assert.equal(res.docs[0].relPath, 'report.pdf')
  assert.equal(res.docs[0].body, 'PDF 抽出来的正文')
  assert.deepEqual(calls, [['readFile', `${root}/report.pdf`]], 'PDF 不能走 readTextFile')
})

test('collectDocs：PDF 抽取失败仍然保留路径条目（只是没有正文）', async () => {
  const mod = loadPushed({
    './pdfText': {
      extractPdfText: async () => {
        throw new Error('boom')
      },
    },
  })

  const root = 'content://tree/primary%3ANotes'
  const res = await mod.collectDocs(root, [
    { name: 'bad.pdf', path: `${root}/bad.pdf`, isDir: false },
  ])

  assert.equal(res.docs.length, 1, '坏 PDF 也要进索引（按文件名可搜）')
  assert.equal(res.docs[0].body, undefined, '没有正文时不能传空串（会清空全文索引）')
  assert.equal(res.bodies, 0)
})

test('collectDocs：文本文件仍按 readTextFile 读', async () => {
  const mod = loadPushed({
    '../core/fsBridge': {
      stat: async () => ({ size: 10, mtime: new Date(0) }),
      readFile: async () => {
        throw new Error('文本不该走 readFile')
      },
      readTextFile: async () => 'md body',
    },
  })

  const root = 'content://tree/primary%3ANotes'
  const res = await mod.collectDocs(root, [{ name: 'a.md', path: `${root}/a.md`, isDir: false }])
  assert.equal(res.docs[0].body, 'md body')
})

test('collectDocs：超大文件不读正文（避免把 WebView 内存读爆）', async () => {
  let read = 0
  const mod = loadPushed({
    '../core/fsBridge': {
      stat: async () => ({ size: mod.MAX_READ_BYTES + 1, mtime: new Date(0) }),
      readFile: async () => {
        read += 1
        return new Uint8Array([1])
      },
      readTextFile: async () => {
        read += 1
        return 'x'
      },
    },
  })

  const root = 'content://tree/primary%3ANotes'
  const res = await mod.collectDocs(root, [
    { name: 'huge.pdf', path: `${root}/huge.pdf`, isDir: false },
  ])
  assert.equal(read, 0, '超限文件不该读')
  assert.equal(res.docs.length, 1, '但路径条目要保留')
  assert.equal(res.docs[0].body, undefined)
})
