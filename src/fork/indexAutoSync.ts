// fork 自有：Android 库内「写文件 → 刷新单条索引」。
//
// 预热只建一次索引；之后用户改了笔记，索引里还是旧正文（全文检索搜不到新内容）。
// Rust 侧读不到 SAF，所以保存后要由前端把这一条重推上去。
//
// 只处理 SAF 树内的路径；桌面端由 `search.sync` 在打开搜索面板时增量补，不需要这里。

import { getActiveLibraryRoot } from '../utils/library'
import { isContentUri, isInsideTree } from '../core/androidUri'
import { FORK_FS_WRITTEN, type ForkFsWrittenDetail } from '../core/fsWriteNotify'
import { pushOneDoc } from './pushedIndex'

/** 保存常常是「写临时文件 → 改名」，同一路径连写多次只推最后状态 */
export const REFRESH_DEBOUNCE_MS = 1200

const timers = new Map<string, ReturnType<typeof setTimeout>>()
let installed = false

/** 立即按路径刷新索引（不防抖；失败静默） */
export async function refreshIndexFor(path: string): Promise<boolean> {
  try {
    if (!path || !isContentUri(path)) return false
    const root = await getActiveLibraryRoot()
    if (!root || !isContentUri(root)) return false
    if (!isInsideTree(root, path)) return false
    return await pushOneDoc(root, path)
  } catch {
    return false
  }
}

/** 防抖调度：同一路径在窗口内多次写入只处理一次 */
export function scheduleIndexRefresh(path: string): void {
  const p = String(path ?? '')
  if (!p || !isContentUri(p)) return
  const old = timers.get(p)
  if (old) clearTimeout(old)
  timers.set(
    p,
    setTimeout(() => {
      timers.delete(p)
      void refreshIndexFor(p)
    }, REFRESH_DEBOUNCE_MS),
  )
}

/** 挂载（幂等）：监听 fsBridge 的写入广播 */
export function initIndexAutoSync(): void {
  if (installed) return
  installed = true
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  window.addEventListener(FORK_FS_WRITTEN, ((e: Event) => {
    const detail = (e as CustomEvent<ForkFsWrittenDetail>).detail
    scheduleIndexRefresh(String(detail?.path ?? ''))
  }) as EventListener)
}
