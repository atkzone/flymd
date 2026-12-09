// fork 自有：索引库文件的过期清理。
//
// 每个库一份 SQLite（`app_local_data_dir/fork/search-<hash8>.db`）。换库、试几个库、
// 甚至只是把库目录挪了个位置，都会各留一份 —— 4000 篇的库动辄几十 MB，
// 而这些文件永远不会再被访问（root 不同 ⇒ hash8 不同 ⇒ 永远不命中）。
//
// 策略：**启动后延迟**跑一次，删「超过 keepDays 没动过、且不是当前/在用库」的文件。
// 为什么不立即跑：启动瞬间正在建索引 / 首屏渲染，这时候去删几十 MB 的库文件是抢 IO。
// 为什么只删够旧的：删掉一个「下周还会用」的库，代价是下次切回去要全量重建索引；
// 30 天的窗口足够长，而收益（几十 MB / 库）是实实在在的。
//
// 安全边界在后端：`search.sweep` 会保护当前 root + 进程里所有还开着句柄的 root，
// 前端这里只负责挑时机，不负责挑对象 —— 不重复实现一遍「谁在用」。

import { getActiveLibraryRoot } from '../utils/library'
import { forkSweepDb } from './forkApi'

/** 启动后多久跑（毫秒）。够首屏和预热索引先跑完 */
export const SWEEP_DELAY_MS = 20_000
/** 保留期：超过这么多天没动过的索引库才删 */
export const KEEP_DAYS = 30

/** 索引库清理的结果（调试 / 日志用） */
export type SweepOutcome = {
  removed: string[]
  freedBytes: number
}

let installed = false

/**
 * 跑一次清理。失败静默返回 null —— 清理是锦上添花，绝不能因此打扰用户。
 * root 传空串也是合法的：此时不额外保护「当前库」，只靠 keepDays 判。
 */
export async function sweepOnce(keepDays = KEEP_DAYS): Promise<SweepOutcome | null> {
  let root = ''
  try {
    root = (await getActiveLibraryRoot()) || ''
  } catch {
    root = ''
  }
  try {
    const r = await forkSweepDb(root, { keepDays })
    if (!r) return null
    if (r.removed.length > 0) {
      const mb = Math.round((r.freedBytes / (1024 * 1024)) * 10) / 10
      console.info(`[fork] 清理过期索引库 ${r.removed.length} 个，释放 ${mb}MB`)
    }
    return { removed: r.removed, freedBytes: r.freedBytes }
  } catch {
    return null
  }
}

export type SweepEnv = {
  delayMs?: number
  keepDays?: number
  /** 测试用：注入定时器 */
  schedule?: (fn: () => void, ms: number) => unknown
}

/** 装一次（幂等）。返回卸载函数（清掉定时器） */
export function initIndexSweep(env: SweepEnv = {}): () => void {
  if (installed) return () => {}
  installed = true

  const delay = env.delayMs ?? SWEEP_DELAY_MS
  const keepDays = env.keepDays ?? KEEP_DAYS
  const schedule = env.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))

  const timer = schedule(() => {
    void sweepOnce(keepDays)
  }, delay)

  return () => {
    installed = false
    // 浏览器里是 number、Node 里是 Timeout 对象；注入的 schedule 可能返回别的，一律 best-effort
    try {
      if (timer != null) clearTimeout(timer as any)
    } catch {}
  }
}
