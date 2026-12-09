// fork 搜索：Tauri 侧封装。
//
// 一条命令 `fork_api` 全走这里，其它模块不要直接 invoke，方便以后换传输（P2P 复用同名方法）。
//
// **降级约定**：任何异常（老版本没有该命令 / 库不是本地路径 / 索引坏了）都返回 null，
// 由调用方回退到上游原实现，绝不让"装了 fork 反而搜不了"。

import { invoke } from '@tauri-apps/api/core'
import {
  clampLimit,
  parseMode,
  type ForkHit,
  type ForkStatus,
  type ForkSyncStats,
  type SearchMode,
} from './searchRank'

type RawHit = {
  rel_path: string
  abs_path: string
  name: string
  snippet: string
  score: number
  size: number
  mtime_ms: number
  source: string
}

type RawStatus = {
  root: string
  db_path: string
  doc_count: number
  fts: boolean
  tokenizer: string
  last_sync_ms: number
  db_bytes: number
}

type RawSync = {
  scanned: number
  added: number
  updated: number
  removed: number
  unchanged: number
  bytes_read: number
  truncated: boolean
  elapsed_ms: number
  fts: boolean
  tokenizer: string
  doc_count: number
}

let warned = false
function warnOnce(msg: string, err: any) {
  if (warned) return
  warned = true
  try {
    console.warn(`[fork] ${msg}，已回退到原始搜索实现`, err)
  } catch {}
}

async function call<T = any>(method: string, payload: Record<string, any>): Promise<T | null> {
  try {
    return (await invoke('fork_api', { method, payload })) as T
  } catch (e) {
    warnOnce(`调用 ${method} 失败`, e)
    return null
  }
}

function toHit(r: RawHit): ForkHit {
  return {
    relPath: r.rel_path,
    absPath: r.abs_path,
    name: r.name,
    snippet: r.snippet || '',
    score: Number.isFinite(r.score) ? r.score : 0,
    size: r.size || 0,
    mtimeMs: r.mtime_ms || 0,
    source: r.source === 'path' ? 'path' : 'content',
  }
}

/** 探活：老版本 / 非 Tauri 环境下为 null */
export async function forkPing(): Promise<{ ok: boolean; core: string } | null> {
  const r = await call<{ ok: boolean; core: string }>('ping', {})
  return r && r.ok ? r : null
}

export async function forkIndexStatus(root: string): Promise<ForkStatus | null> {
  if (!root) return null
  const r = await call<RawStatus>('search.status', { root })
  if (!r) return null
  return {
    root: r.root,
    dbPath: r.db_path,
    docCount: r.doc_count || 0,
    fts: !!r.fts,
    tokenizer: r.tokenizer || 'none',
    lastSyncMs: r.last_sync_ms || 0,
    dbBytes: r.db_bytes || 0,
  }
}

export async function forkIndexSync(root: string): Promise<ForkSyncStats | null> {
  if (!root) return null
  const r = await call<RawSync>('search.sync', { root })
  if (!r) return null
  return {
    scanned: r.scanned || 0,
    added: r.added || 0,
    updated: r.updated || 0,
    removed: r.removed || 0,
    unchanged: r.unchanged || 0,
    bytesRead: r.bytes_read || 0,
    truncated: !!r.truncated,
    elapsedMs: r.elapsed_ms || 0,
    fts: !!r.fts,
    tokenizer: r.tokenizer || 'none',
    docCount: r.doc_count || 0,
  }
}

/** 索引里的全部文档；limit=0 表示全部 */
export async function forkListDocs(
  root: string,
  limit = 0,
): Promise<{ name: string; path: string; relPath: string }[] | null> {
  if (!root) return null
  const r = await call<{ count: number; files: Array<{ rel_path: string; abs_path: string; name: string }> }>(
    'search.list',
    { root, limit },
  )
  if (!r || !Array.isArray(r.files)) return null
  return r.files.map((f) => ({ name: f.name, path: f.abs_path, relPath: f.rel_path }))
}

export async function forkQuery(
  root: string,
  query: string,
  mode: SearchMode | string = 'path',
  limit = 30,
): Promise<ForkHit[] | null> {
  if (!root) return null
  const q = String(query || '').trim()
  if (!q) return null
  const r = await call<{ count: number; hits: RawHit[] }>('search.query', {
    root,
    query: q,
    mode: parseMode(String(mode)),
    limit: clampLimit(limit),
  })
  if (!r || !Array.isArray(r.hits)) return null
  return r.hits.map(toHit)
}

/** 推送式索引的单条输入（相对库根的路径 + 元数据 + 可选正文） */
export type PushDocInput = {
  relPath: string
  size: number
  mtimeMs: number
  /** 省略 = 调用方没读正文（二进制 / 超大文件）→ 后端保留已有正文 */
  body?: string
}

export type PushResult = {
  added: number
  updated: number
  unchanged: number
  removed: number
  docCount: number
  truncated: boolean
}

/**
 * 把「前端读好的文档」推给 Rust 建索引。
 *
 * Android 的库是 `content://` SAF 树，Rust 侧没有直读手段（要过 Kotlin 的
 * `DocumentsContract`），所以只能由前端遍历 + 读正文后推过去；索引仍落在同一个
 * SQLite/FTS5 里，搜索就还是一次 IPC。
 *
 * `full=true` 表示这批是全量快照 → 后端删除名单外的条目。**只有遍历真的完整才能置 true**，
 * 否则会把没遍历到的文件从索引里删掉（搜索静默丢结果）。
 *
 * `docs=[] && full=true` 是合法且必要的一种：库被清空时用它把索引清零
 * （空数组 + 非 full 是没有意义的空转，照旧返回 null）。
 */
export async function forkPushDocs(
  root: string,
  docs: PushDocInput[],
  full = false,
): Promise<PushResult | null> {
  if (!root || !Array.isArray(docs)) return null
  if (docs.length === 0 && !full) return null
  const r = await call<{
    added: number
    updated: number
    unchanged: number
    removed: number
    doc_count: number
    truncated: boolean
  }>('search.push', {
    root,
    full: !!full,
    docs: docs.map((d) => ({
      rel_path: d.relPath,
      size: d.size || 0,
      mtime_ms: d.mtimeMs || 0,
      ...(typeof d.body === 'string' ? { body: d.body } : {}),
    })),
  })
  if (!r) return null
  return {
    added: r.added || 0,
    updated: r.updated || 0,
    unchanged: r.unchanged || 0,
    removed: r.removed || 0,
    docCount: r.doc_count || 0,
    truncated: !!r.truncated,
  }
}

/**
 * 单文件增量：本地库走它（Rust 直接读盘）。
 * SAF 库（content://）不要走这条 —— 后端会明确报错，正确做法是 `pushedIndex.pushOneDoc`。
 */
export async function forkReindexOne(root: string, relPath: string): Promise<boolean | null> {
  if (!root || !relPath) return null
  const r = await call<{ updated: boolean }>('search.reindex', { root, path: relPath })
  return r ? !!r.updated : null
}

export async function forkForget(root: string): Promise<boolean | null> {
  if (!root) return null
  const r = await call<{ removed: string[] }>('search.forget', { root })
  return r ? true : null
}

/**
 * 精确删掉索引里的若干条目（相对库根路径）。返回真正删掉的条数。
 *
 * 用于「文件被外部删掉了」—— 比全量重建便宜得多，也不受 MAX_DOCS 截断影响。
 * 老版本后端没有这个方法 → 返回 null，调用方回退到全量重建。
 */
export async function forkDropDocs(
  root: string,
  relPaths: string[],
): Promise<{ dropped: number; missing: number; docCount: number } | null> {
  if (!root || !Array.isArray(relPaths) || relPaths.length === 0) return null
  const r = await call<{ dropped: number; missing: number; doc_count: number }>('search.drop', {
    root,
    paths: relPaths,
  })
  if (!r) return null
  return {
    dropped: r.dropped || 0,
    missing: r.missing || 0,
    docCount: r.doc_count || 0,
  }
}

/**
 * 清理过期（久未访问）的索引库文件。保留当前库与进程里还开着的库。
 * `dryRun` 只报告不删 —— 设置页里可以先给用户看一眼占用。
 */
export async function forkSweepDb(
  root: string,
  opts: { keepDays?: number; dryRun?: boolean } = {},
): Promise<{ removed: string[]; kept: number; freedBytes: number } | null> {
  const r = await call<{ removed: string[]; kept: number; freed_bytes: number }>('search.sweep', {
    root,
    keep_days: opts.keepDays ?? 30,
    dry_run: !!opts.dryRun,
  })
  if (!r) return null
  return {
    removed: Array.isArray(r.removed) ? r.removed : [],
    kept: r.kept || 0,
    freedBytes: r.freed_bytes || 0,
  }
}
