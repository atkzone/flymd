// fork 自有：文件写入广播。
//
// 为什么需要：Android 上刚保存的笔记，如果索引不跟着更新，全文检索会搜不到最新内容
// （索引只在预热时建一次）。上游没有「保存完成」的钩子，但**所有写入都经过 fsBridge**，
// 所以在这里广播、由 `src/fork/indexAutoSync.ts` 消费，不动上游的保存流程。
//
// 用 window 自定义事件而不是直接互相 import：fsBridge 是底层（被 pushedIndex 依赖），
// 反向 import 会成环。

export const FORK_FS_WRITTEN = 'fork-fs-written'

export type ForkFsWrittenDetail = { path: string }

/** 写入成功后广播（静默，任何异常都不影响写入本身） */
export function notifyFsWritten(path: unknown): void {
  const p = String(path ?? '')
  if (!p) return
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(
        new CustomEvent<ForkFsWrittenDetail>(FORK_FS_WRITTEN, { detail: { path: p } }),
      )
    }
  } catch {
    // 广播失败不影响写入
  }
}
