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
