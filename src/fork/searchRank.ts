// fork 搜索：纯函数部分（可脱离 Tauri 单测）。
//
// 这里的逻辑必须能在 node 里直接跑（tests/fork-search.test.mjs 用 vm 加载），
// 所以不要 import 任何 @tauri-apps/* 或 DOM。

export type SearchMode = 'path' | 'content' | 'both'

/** 与 Rust 侧 `flymd_core::search::Hit` 对齐（前端统一转 camelCase） */
export type ForkHit = {
  relPath: string
  absPath: string
  name: string
  /** 命中词用 `<<` `>>` 包裹 */
  snippet: string
  score: number
  size: number
  mtimeMs: number
  source: 'path' | 'content'
}

export type ForkStatus = {
  root: string
  dbPath: string
  docCount: number
  fts: boolean
  tokenizer: string
  lastSyncMs: number
  dbBytes: number
}

export type ForkSyncStats = {
  scanned: number
  added: number
  updated: number
  removed: number
  unchanged: number
  bytesRead: number
  truncated: boolean
  elapsedMs: number
  fts: boolean
  tokenizer: string
  docCount: number
}

/** `:` → content，`::` 已由调用方剥离；默认按路径 */
export function parseMode(raw: string): SearchMode {
  const s = String(raw || '').trim().toLowerCase()
  if (s === 'content' || s === 'fulltext' || s === 'text') return 'content'
  if (s === 'both' || s === 'all') return 'both'
  return 'path'
}

export function clampLimit(n: any, def = 30, max = 200): number {
  const v = Number(n)
  if (!Number.isFinite(v) || v <= 0) return def
  return Math.min(Math.floor(v), max)
}

/** 摘要里的 `<<命中>>` 拆成片段，供 UI 高亮 */
export function splitSnippet(snippet: string): Array<{ text: string; hit: boolean }> {
  const s = String(snippet || '')
  const out: Array<{ text: string; hit: boolean }> = []
  let rest = s
  for (;;) {
    const a = rest.indexOf('<<')
    if (a < 0) break
    const b = rest.indexOf('>>', a + 2)
    if (b < 0) break
    if (a > 0) out.push({ text: rest.slice(0, a), hit: false })
    out.push({ text: rest.slice(a + 2, b), hit: true })
    rest = rest.slice(b + 2)
  }
  if (rest) out.push({ text: rest, hit: false })
  return out
}

/** 去掉标记，只留纯文本（终端/标题栏/aria 用） */
export function plainSnippet(snippet: string): string {
  return splitSnippet(snippet)
    .map((x) => x.text)
    .join('')
}

/**
 * 合并两批命中并按 relPath 去重，保留分数更高的那条。
 * 排序：分数降序 → relPath 短者优先 → 字典序（保证稳定，前端可预测）。
 */
export function mergeHits(
  primary: ForkHit[],
  secondary: ForkHit[],
  limit: number,
): ForkHit[] {
  const byPath = new Map<string, ForkHit>()
  for (const h of [...primary, ...secondary]) {
    const key = h.relPath
    const prev = byPath.get(key)
    if (!prev || h.score > prev.score) byPath.set(key, h)
  }
  const list = Array.from(byPath.values())
  list.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    if (a.relPath.length !== b.relPath.length) return a.relPath.length - b.relPath.length
    return a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0
  })
  return list.slice(0, Math.max(0, limit))
}

/** 索引里的条目 → 库侧栏用的 LibEntry 形状 */
export function hitToEntry(h: ForkHit): { name: string; path: string; isDir: boolean } {
  return { name: h.name, path: h.absPath, isDir: false }
}
