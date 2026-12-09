// fork 自有：PDF 正文抽取（Android / SAF 库专用通道）。
//
// 为什么前端抽：Android 的库是 `content://` SAF 树，Rust 侧读不到文件，PDF 正文只能由
// WebView 读 bytes 再解析。桌面端不走这里 —— `flymd-core` 用 pdf-extract 自己在 Rust 里抽。
//
// 三条约束：
// 1. **抽取失败必须返回空串，绝不抛给调用方**：调用方（pushedIndex）靠「没有正文」表达
//    「这条只索引文件名」，抛错会把整批推送带崩。
// 2. **限页 + 限字符 + 限时**：手机上一个 300 页扫描件抽正文能跑几十秒，预热是串行的，
//    不设上限就等于索引建不完。
// 3. **pdfjs 懒加载**：这是一个 ~1MB 的 chunk，只在对库做预热时才需要。

/** 单份 PDF 最多抽多少页（后面的页不抽，正文够喂 FTS 就行） */
export const MAX_PDF_PAGES = 40
/** 单份 PDF 抽出的正文上限（字符数）。Rust 侧还有 512KB 字节的硬上限，这里先收一刀 */
export const MAX_PDF_CHARS = 120_000
/** 单份 PDF 的抽取时间上限（毫秒）。超时按「没有正文」处理，不阻断整批 */
export const PDF_TIMEOUT_MS = 8000

type PdfItem = { str?: string; hasEOL?: boolean }
type PdfPageLike = { getTextContent: () => Promise<{ items?: PdfItem[] }> }
type PdfDocLike = {
  numPages?: number
  getPage: (n: number) => Promise<PdfPageLike>
  destroy?: () => Promise<void> | void
}
type PdfjsLike = { getDocument: (opts: Record<string, unknown>) => any }

/** 中日韩表意文字 + 全角标点：判断「两个 item 之间要不要补空格」 */
export function isCjkChar(ch: string): boolean {
  if (!ch) return false
  const c = ch.codePointAt(0) || 0
  return (
    (c >= 0x3000 && c <= 0x303f) || // CJK 标点
    (c >= 0x3400 && c <= 0x4dbf) || // 扩展 A
    (c >= 0x4e00 && c <= 0x9fff) || // 基本区
    (c >= 0xf900 && c <= 0xfaff) || // 兼容表意
    (c >= 0xff00 && c <= 0xffef) || // 全角形式
    (c >= 0x3040 && c <= 0x30ff) // 假名
  )
}

/**
 * 把 PDF 抽出的原始文本归一化成「适合全文索引」的正文。
 *
 * 只做四件事，全部是确定性字符串处理（可单测）：
 * - 行尾软连字符拼接（`hyphen\n` → 直接接上，英文断词复原）；
 * - 单个换行 → 空格（PDF 每行都硬换行，不合并的话英文词组永远搜不到）；
 * - 连续空行 → 段落分隔（保留可读性，snippet 不至于变成一整段）；
 * - 折叠空白、去掉控制字符。
 */
export function normalizePdfText(raw: string): string {
  const src = String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\f/g, '\n\n')
    .replace(/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/g, ' ')
    .replace(/[\u00a0\u2007\u202f\u200b]/g, ' ')
    // 软连字符断词：`inter-\nesting` → `interesting`
    .replace(/([A-Za-z])-\n(?=[A-Za-z])/g, '$1')

  const paragraphs: string[] = []
  for (const block of src.split(/\n{2,}/)) {
    const lines = block
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' ').trim())
      .filter(Boolean)
    if (lines.length > 0) paragraphs.push(lines.join(' '))
  }
  return paragraphs.join('\n\n')
}

/** 把一个 text item 追加进当前行；跨 item 需要按字符类型决定是否补空格 */
export function appendPdfItem(out: string, str: string): string {
  if (!str) return out
  if (!out) return str
  const prev = out.slice(-1)
  const next = str.slice(0, 1)
  // 中文/日文之间不补空格（PDF 常把每个字切成独立 item）
  if (isCjkChar(prev) && isCjkChar(next)) return out + str
  // 已有空白 / 标点结尾就不重复补
  if (/\s$/.test(out) || /^[\s.,;:!?，。；：！？、）】」』]$/.test(next)) return out + str
  return `${out} ${str}`
}

export type ExtractOptions = {
  maxPages?: number
  maxChars?: number
  timeoutMs?: number
}

/**
 * 用「已加载的 pdfjs」抽正文。单独拆出来是为了让测试注入 stub，
 * 不必在 node 里真的加载 pdfjs（它要 worker，测试环境没有）。
 */
export async function extractPdfTextWith(
  pdfjs: PdfjsLike,
  bytes: Uint8Array,
  opts: ExtractOptions = {},
): Promise<string> {
  const maxPages = Math.max(1, opts.maxPages ?? MAX_PDF_PAGES)
  const maxChars = Math.max(1, opts.maxChars ?? MAX_PDF_CHARS)

  const task = pdfjs.getDocument({
    // 索引场景不需要字体/渲染，关掉能省一大截时间
    data: bytes,
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    // 只要文本，不要注释/表单
    disableAutoFetch: true,
    disableStream: true,
  } as Record<string, unknown>)
  const doc: PdfDocLike = await (task && typeof task.promise?.then === 'function' ? task.promise : task)

  try {
    const total = Number(doc?.numPages) || 0
    const pages = Math.min(total, maxPages)
    const out: string[] = []
    let chars = 0
    for (let n = 1; n <= pages; n += 1) {
      const page = await doc.getPage(n)
      const content = await page.getTextContent()
      let line = ''
      for (const item of content?.items || []) {
        const str = typeof item?.str === 'string' ? item.str : ''
        if (!str) continue
        line = appendPdfItem(line, str)
        if (item?.hasEOL) {
          out.push(line)
          line = ''
        }
      }
      if (line) out.push(line)
      // 页与页之间是段落边界，避免两页的句子粘成一句
      out.push('')
      chars = out.reduce((n2, s) => n2 + s.length + 1, 0)
      if (chars >= maxChars) break
    }
    const text = normalizePdfText(out.join('\n'))
    return text.length > maxChars ? text.slice(0, maxChars) : text
  } finally {
    try {
      await doc?.destroy?.()
    } catch {}
  }
}

// pdfjs-dist 是大 chunk：懒加载 + 失败可重试（与 plugins 面板的用法一致）
let pdfjsPromise: Promise<PdfjsLike | null> | null = null
let workerReady: Promise<boolean> | null = null
let workerInstance: Worker | null = null

function hasWorkerConfigured(pdfjs: any): boolean {
  try {
    const g = pdfjs?.GlobalWorkerOptions
    if (!g) return false
    if (g.workerPort) return true
    return typeof g.workerSrc === 'string' && !!g.workerSrc
  } catch {
    return false
  }
}

/** pdfjs v5 起必须显式给 worker，否则 getDocument 直接抛「workerSrc 未指定」 */
async function ensureWorker(pdfjs: any): Promise<boolean> {
  if (hasWorkerConfigured(pdfjs)) return true
  if (workerReady) return workerReady
  workerReady = (async () => {
    const g = pdfjs?.GlobalWorkerOptions
    if (!g) return false
    try {
      if (!workerInstance) {
        const mod: any = await import('pdfjs-dist/build/pdf.worker.min.mjs?worker')
        const Ctor: any = mod?.default || mod
        workerInstance = new Ctor()
      }
      g.workerPort = workerInstance
      if (hasWorkerConfigured(pdfjs)) return true
    } catch {}
    try {
      const mod: any = await import('pdfjs-dist/build/pdf.worker.min.mjs?url')
      const url: any = mod?.default || mod
      if (typeof url === 'string' && url) {
        g.workerSrc = url
        return hasWorkerConfigured(pdfjs)
      }
    } catch {}
    return hasWorkerConfigured(pdfjs)
  })().finally(() => {
    workerReady = null
  })
  return workerReady
}

async function loadPdfjs(): Promise<PdfjsLike | null> {
  if (pdfjsPromise) return pdfjsPromise
  pdfjsPromise = (async () => {
    const mod: any = await import('pdfjs-dist')
    const pdfjs: any = mod?.getDocument ? mod : mod?.default || mod
    if (!pdfjs || typeof pdfjs.getDocument !== 'function') return null
    await ensureWorker(pdfjs)
    return pdfjs as PdfjsLike
  })().catch(() => null)
  const got = await pdfjsPromise
  // 失败不留死缓存，下次还有机会
  if (!got) pdfjsPromise = null
  return got
}

/** 超时兜底：`ms` 内没结果就用 `fallback`（原 Promise 不取消，但调用方不再等它） */
export function raceWithTimeout<T>(task: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), Math.max(0, ms))
  })
  return Promise.race([task.catch(() => fallback), timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  }) as Promise<T>
}

/**
 * 抽 PDF 正文。任何失败（依赖加载不了 / 文件损坏 / 超时）都返回空串 ——
 * 调用方据此退回「只索引文件名」，绝不能让一条 PDF 阻断整批推送。
 */
export async function extractPdfText(bytes: Uint8Array, opts: ExtractOptions = {}): Promise<string> {
  if (!bytes || bytes.length === 0) return ''
  const timeoutMs = Math.max(500, opts.timeoutMs ?? PDF_TIMEOUT_MS)
  try {
    const pdfjs = await loadPdfjs()
    if (!pdfjs) return ''
    return await raceWithTimeout(extractPdfTextWith(pdfjs, bytes, opts).catch(() => ''), timeoutMs, '')
  } catch {
    return ''
  }
}
