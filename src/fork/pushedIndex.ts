// fork 自有：推送式索引（给 Rust 读不到的库用）。
//
// 桌面库是本机目录，Rust 自己 walkdir + 读正文就完事。Android 的库是 `content://` SAF 树，
// Rust 侧没有任何直读手段（必须过 Kotlin 的 `DocumentsContract`），于是上游做法是让前端
// 每次搜索都 `listAllFiles` + 串行 `readTextFileLines` 全树扫 —— 文件一多就是几秒到几十秒。
//
// 这里把「遍历 + 读正文」这一步挪到后台预热里跑一次，结果推给 Rust 建 SQLite/FTS5 索引；
// 之后打开搜索面板 / 全文检索都只是一次 IPC。
//
// 三条硬约束：
// 1. **只有遍历完整才发 `full=true`**。full 是「全量快照」语义，后端会删掉名单外的条目；
//    一旦因为数量上限提前收工还发 full，就会把没扫到的文件从索引里删掉（搜索静默丢文件）。
// 2. **正文拿不到就不传 `body`**，后端会保留已有正文；绝不能传空串 —— 那等于把全文索引清空。
// 3. 任何失败都静默返回，调用方照旧走上游全树扫描，装了 fork 不允许比原版更糟。

import { readFile, readTextFile, stat } from '../core/fsBridge'
import { extractPdfText } from './pdfText'
import { listAllFiles, type LibEntry } from '../core/libraryFs'
import { baseNameOf, relSegments, trimSlashes } from '../core/androidUri'
import { forkPushDocs, type PushDocInput } from './forkApi'

/** 与 Rust `MAX_BODY_BYTES` 对齐：单文件正文入库上限 512KB */
export const MAX_BODY_BYTES = 512 * 1024
/** 单个文件超过这个大小就不读正文了（readTextFile 是整读，别把 WebView 内存读爆） */
export const MAX_READ_BYTES = 8 * 1024 * 1024
/** 一次快照最多索引多少个文件（手机上的现实上限；触发后**不再**发 full=true） */
export const MAX_DOCS = 5000
/** 每批推送条数（控制单次 IPC 的正文体积） */
export const PUSH_CHUNK = 64

/** 这些后缀才抽正文；png 之类二进制只做路径索引（与 Rust 侧 `is_text_name` 一致） */
export function hasIndexableBody(name: string): boolean {
  return bodyKind(name) !== null
}

/** 正文抽取方式：纯文本直接 readTextFile；PDF 要读 bytes 再交给 pdfjs */
export function bodyKind(name: string): 'text' | 'pdf' | null {
  const n = String(name || '')
  if (/\.(md|markdown|txt|mdown|mkd)$/i.test(n)) return 'text'
  if (/\.pdf$/i.test(n)) return 'pdf'
  return null
}

/** 读一份文档的正文；失败返回空串（调用方据此退回「只索引文件名」） */
export async function readDocBody(absPath: string, name: string): Promise<string> {
  const kind = bodyKind(name)
  if (!kind) return ''
  try {
    if (kind === 'text') {
      const text = await readTextFile(absPath)
      return typeof text === 'string' ? text : ''
    }
    const bytes = await readFile(absPath)
    if (!bytes || bytes.length === 0) return ''
    return await extractPdfText(bytes)
  } catch {
    return ''
  }
}

/**
 * 由库根与文件虚拟路径算出「相对库根」的路径。
 * 优先按字符串前缀剥离（SAF 虚拟路径都是同一格式）；
 * 库根是子树时退回「相对树根的段数组相减」。
 */
export function relPathUnder(root: string, absPath: string): string {
  const r = trimSlashes(root)
  const a = trimSlashes(absPath)
  if (a === r) return ''
  if (a.startsWith(`${r}/`)) return a.slice(r.length + 1)
  const rootSegs = relSegments(r) ?? []
  const segs = relSegments(a)
  if (segs && segs.length >= rootSegs.length) return segs.slice(rootSegs.length).join('/')
  return baseNameOf(a)
}

export type CollectOptions = {
  maxDocs?: number
  readBody?: boolean
}

export type CollectResult = {
  docs: PushDocInput[]
  /** 遍历是否完整覆盖了库（只有 true 才允许 full 快照） */
  complete: boolean
  total: number
  bodies: number
}

/** 把一批库条目变成「可推送的文档」（读元数据 + 可选正文） */
export async function collectDocs(
  root: string,
  entries: LibEntry[],
  opts: CollectOptions = {},
): Promise<CollectResult> {
  const maxDocs = opts.maxDocs ?? MAX_DOCS
  const readBody = opts.readBody !== false
  const capped = entries.slice(0, maxDocs)
  let bodies = 0

  const docs: PushDocInput[] = []
  for (const ent of capped) {
    const relPath = relPathUnder(root, ent.path)
    if (!relPath) continue
    let size = 0
    let mtimeMs = 0
    try {
      const st: any = await stat(ent.path)
      size = Number(st?.size) || 0
      const ms = st?.mtime instanceof Date ? st.mtime.getTime() : Number(st?.mtimeMs) || 0
      mtimeMs = Number.isFinite(ms) ? ms : 0
    } catch {
      // stat 失败也别跳过：路径索引本身有用（列表/按名搜），只是元数据为 0
    }
    const doc: PushDocInput = { relPath, size, mtimeMs }
    if (readBody && bodyKind(ent.name) && size <= MAX_READ_BYTES) {
      // 只读一次：PDF 走 bytes + pdfjs，文本走 readTextFile（同一入口，失败都返回空串）
      const text = await readDocBody(ent.path, ent.name)
      if (text.length > 0) {
        doc.body = text.length > MAX_BODY_BYTES ? text.slice(0, MAX_BODY_BYTES) : text
        bodies += 1
      }
    }
    docs.push(doc)
  }

  return { docs, complete: entries.length <= maxDocs, total: entries.length, bodies }
}

const inFlight = new Map<string, Promise<boolean>>()
// 预热结果缓存：成功就不再重跑；失败也给个冷却期 —— 否则「搜索面板每打开一次就全树扫一遍」
// 会把上游的串行扫描变成双倍开销（Android 上尤其明显）。
const settled = new Map<string, { at: number; ok: boolean }>()
const RETRY_MS = 5 * 60 * 1000

export type WarmOptions = {
  /** 覆盖快照上限（默认 MAX_DOCS）；被截断时不会发 full 快照 */
  maxDocs?: number
  /**
   * 跳过 5 分钟的成败缓存。轮询发现文件被外部删除时必须重建 ——
   * 否则这里会直接返回上次的 ok 而不真的扫树，索引里的幽灵条目永远清不掉。
   */
  force?: boolean
}

/**
 * 后台预热：遍历 → 分块推送。同一 root 并发调用只会跑一次。
 * 返回「索引是否至少推成功一批」。全程静默，调用方无需 await（但可以）。
 */
export function warmPushedIndex(root: string, opts: WarmOptions = {}): Promise<boolean> {
  if (!root) return Promise.resolve(false)
  if (!opts.force) {
    const done = settled.get(root)
    if (done && (done.ok || Date.now() - done.at < RETRY_MS)) {
      return Promise.resolve(done.ok)
    }
  }
  const running = inFlight.get(root)
  if (running) return running

  const task = (async (): Promise<boolean> => {
    try {
      // fresh：建索引必须看到真实目录内容。吃缓存的话，上次 scan 之后新增/删除的文件
      // 在这一轮里既不会进也不会出，索引与实际文件长期漂移。
      const entries = await listAllFiles(root, 10, { fresh: true })
      if (!entries || entries.length === 0) {
        settled.set(root, { at: Date.now(), ok: false })
        return false
      }
      const { docs, complete } = await collectDocs(root, entries, { maxDocs: opts.maxDocs })
      if (docs.length === 0) {
        settled.set(root, { at: Date.now(), ok: false })
        return false
      }

      let ok = false
      for (let i = 0; i < docs.length; i += PUSH_CHUNK) {
        const batch = docs.slice(i, i + PUSH_CHUNK)
        const isLast = i + PUSH_CHUNK >= docs.length
        // 只有「最后一批 + 遍历完整」才是全量快照
        const full = isLast && complete
        const r = await forkPushDocs(root, batch, full)
        if (r) ok = true
      }
      settled.set(root, { at: Date.now(), ok })
      if (ok) {
        console.info(`[fork] SAF 索引就绪：${docs.length}/${entries.length} 篇`)
      }
      return ok
    } catch (err) {
      settled.set(root, { at: Date.now(), ok: false })
      try {
        console.warn('[fork] SAF 索引预热失败，保持上游全树扫描:', err)
      } catch {}
      return false
    } finally {
      inFlight.delete(root)
    }
  })()

  inFlight.set(root, task)
  return task
}

/** 单文件刷新（改名 / 保存后）：推这一条即可；Rust 侧读不到 SAF，不能走 reindex */
export async function pushOneDoc(root: string, absPath: string): Promise<boolean> {
  if (!root || !absPath) return false
  try {
    // 先确认文件真的在：collectDocs 对「stat 失败」是宽容的（批量场景要保留路径条目），
    // 但单文件刷新不能宽容 —— 否则会给索引插进一条 size/mtime 全 0 的幽灵条目，
    // 用户搜得到、点开却打不开。
    await stat(absPath)
  } catch {
    return false
  }
  try {
    const { docs } = await collectDocs(root, [
      { name: baseNameOf(absPath), path: absPath, isDir: false },
    ])
    if (docs.length === 0) return false
    const r = await forkPushDocs(root, docs, false)
    return !!r
  } catch {
    return false
  }
}
