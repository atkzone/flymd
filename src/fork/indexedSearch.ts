// fork 搜索：给 `src/ui/quickSearch.ts` 用的薄胶水层。
//
// 目标（也是验收点）：
// 1. 打开搜索面板不再全树遍历 —— 直接读索引里的条目清单（一次 IPC）。
// 2. 全文检索走 SQLite FTS5 —— 毫秒级，而不是串行 readTextFileLines 扫 400 个文件。
// 3. 索引还没建好时，先用上游 `listAllFiles` 保底，同时后台建索引，第二次快。
//
// 所有函数失败返回 null，调用方负责回退。

import {
  forkListDocs,
  forkQuery,
  forkIndexStatus,
  forkIndexSync,
} from './forkApi'
import { warmPushedIndex } from './pushedIndex'
import { isContentUri } from '../core/androidUri'
import { hitToEntry, type ForkHit, type SearchMode } from './searchRank'

export type LibEntryLite = { name: string; path: string; isDir: boolean }

/** 已建索引且条目数达标的库，直接返回清单；否则返回 null 并在后台补建 */
export async function loadLibraryFiles(root: string): Promise<LibEntryLite[] | null> {
  if (!root) return null
  const st = await forkIndexStatus(root)
  if (!st) return null
  if (st.docCount <= 0) {
    // 首次使用：后台建索引，本次仍走原实现
    void warmIndex(root)
    return null
  }
  const docs = await forkListDocs(root, 0)
  if (!docs || docs.length === 0) return null
  return docs.map((d) => ({ name: d.name, path: d.path, isDir: false }))
}

/** 后台增量同步（不阻塞 UI，失败静默） */
export async function warmIndex(root: string): Promise<void> {
  if (!root) return
  try {
    // SAF 树（content://）：Rust 读不到，必须由前端遍历 + 读正文后推送建索引
    if (isContentUri(root)) {
      await warmPushedIndex(root)
      return
    }
    const st = await forkIndexSync(root)
    if (st) {
      try {
        console.info(
          `[fork] 索引就绪：${st.docCount} 篇（新增 ${st.added}/更新 ${st.updated}/删除 ${st.removed}，` +
            `${st.elapsedMs}ms，分词器 ${st.tokenizer}）`,
        )
      } catch {}
    }
  } catch {}
}

/** 全文检索：null=索引不可用（回退原实现）；[]=索引可用但无命中 */
export async function indexedFulltextSearch(
  root: string,
  query: string,
  limit = 40,
): Promise<ForkHit[] | null> {
  if (!root) return null
  const st = await forkIndexStatus(root)
  if (!st) return null
  if (st.docCount <= 0) {
    void warmIndex(root)
    return null
  }
  const hits = await forkQuery(root, query, 'content' as SearchMode, limit)
  if (hits === null) return null
  return hits
}

/** 路径/文件名检索（"both" 会把正文命中一起带出来） */
export async function indexedPathSearch(
  root: string,
  query: string,
  limit = 40,
): Promise<ForkHit[] | null> {
  if (!root) return null
  const hits = await forkQuery(root, query, 'path' as SearchMode, limit)
  return hits
}

export { hitToEntry }
export type { ForkHit }
