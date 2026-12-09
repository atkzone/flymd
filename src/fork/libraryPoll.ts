// fork 自有：Android 库的「外部改动感知」。
//
// 桌面端 Rust 有 inotify 之类，库里的文件被别的程序改了会自己重扫索引。
// Android 的库是 `content://` SAF 树：没有 inotify，Rust 也读不到，
// 前端只在「自己写文件」时收到广播（indexAutoSync）。也就是说：
//   - 用别的 App / 系统文件管理器改了库里的笔记 → 索引里还是旧正文，搜不到新内容；
//   - 删掉 / 新增的文件 → 文件树和索引都不动。
//
// 这里补一条轮询：前台每 30s 走一次 `listAllFiles`（SAF listDir 自带 size + mtimeMs），
// 和上一轮快照比 (size, mtimeMs)，把差异直接怼进索引。
//
// 四条硬约束：
// 1. **换库不能当新增**：第一次见到某个 root（或 root 变了）只回填基线，不报差异 ——
//    否则换库瞬间会把整个库当「新增」全推一遍。
// 2. **自己写入不重复上报**：fsBridge 写盘后 indexAutoSync 已经推过这一条，
//    轮询再发现一次 change 就是白跑（正文重新读 + 重推），给最近自己写过的路径一个宽限期。
// 3. **删除要走精确删条目**：后端 `search.drop` 逐条删，比整树重建便宜得多，
//    也不受 MAX_DOCS 截断影响（超过 5000 篇的库，全量重建永远发不了 full 快照 ⇒ 删不掉）。
//    条目太多（>MAX_DROP）或后端不支持时才回退全量重建。
// 4. 任何失败都静默：读不到就当没变化，保留旧快照，下一轮再试。轮询把 App 弄崩是灾难。
//
// 额外一条：**目录读失败的那一轮整轮跳过**。只读到一半的名单会把「没读到的」当成「已删除」，
// 一次 SAF 抽风就能把索引清掉半个库 —— 宁可晚 30 秒发现变化。

import { getActiveLibraryRoot } from '../utils/library'
import { isContentUri } from '../core/androidUri'
import { scanAllFiles, type LibScan } from './libraryScan'
import { FORK_FS_WRITTEN, type ForkFsWrittenDetail } from '../core/fsWriteNotify'
import fileTree from '../fileTree'
import { dropDocs, pushOneDoc, warmPushedIndex } from './pushedIndex'

/** 前台轮询间隔。30s ≈ 4000 文件的库每次 1.5~2s 的遍历开销，能接受 */
export const POLL_INTERVAL_MS = 30_000
/** 单轮内「逐个重推」的上限；超过就直接全量重建（逐条读正文比整树扫更贵） */
export const MAX_INCREMENTAL = 20
/** 单轮内「逐条删」的上限；超过就走全量重建（一次删上百条时事务反而更快，也顺带重读正文） */
export const MAX_DROP = 200
/** 自己写过这条之后，这段时间内轮询看到了也不上报（等 indexAutoSync 那边收尾） */
export const SELF_WRITE_GRACE_MS = 5_000

export type FileSig = {
  path: string
  size: number
  mtimeMs: number
}

/** 轮询只关心文件；目录进不进快照都无所谓，但别让目录变化触发重建 */
export type SnapshotEntry = {
  path: string
  isDir?: boolean
  size?: number
  mtimeMs?: number
}

export type SnapshotDiff = {
  added: string[]
  changed: string[]
  removed: string[]
}

/** 条目列表 → 签名表（path → size/mtime）。空 path 与目录都丢掉 */
export function buildSnapshot(entries: Iterable<SnapshotEntry>): Map<string, FileSig> {
  const map = new Map<string, FileSig>()
  for (const ent of entries) {
    if (!ent || ent.isDir) continue
    const p = String(ent.path ?? '')
    if (!p) continue
    map.set(p, { path: p, size: Number(ent.size) || 0, mtimeMs: Number(ent.mtimeMs) || 0 })
  }
  return map
}

/**
 * 两轮快照的差异。
 * 判「改过」只看 (size, mtimeMs)：SAF 的 lastModified 精度是秒，同秒内的纯内容替换会漏，
 * 但换来的是「绝不误报」。漏一次有下一次兜底（5 分钟后 warmPushedIndex 的缓存也会过期）。
 */
export function diffSnapshot(
  prev: Map<string, FileSig>,
  next: Map<string, FileSig>,
): SnapshotDiff {
  const added: string[] = []
  const changed: string[] = []
  const removed: string[] = []

  for (const [p, sig] of next) {
    const old = prev.get(p)
    if (!old) added.push(p)
    else if (old.size !== sig.size || old.mtimeMs !== sig.mtimeMs) changed.push(p)
  }
  for (const p of prev.keys()) {
    if (!next.has(p)) removed.push(p)
  }

  // 稳定顺序：测试与日志里 diff 的排列不该随 Map 插入顺序抖动
  added.sort()
  changed.sort()
  removed.sort()
  return { added, changed, removed }
}

export function diffIsEmpty(diff: SnapshotDiff): boolean {
  return diff.added.length === 0 && diff.changed.length === 0 && diff.removed.length === 0
}

export type PollDeps = {
  /** 列库；可只返回名单，也可返回带 `dirErrors` 的 scan 结果（后者才有可信度判断） */
  listTree: (root: string) => Promise<SnapshotEntry[] | LibScan>
  /** 推单条（新增 / 改过） */
  pushOne: (root: string, path: string) => Promise<unknown> | unknown
  /** 精确删条目（删除）；缺省或返回负数时回退 rebuild */
  drop?: (root: string, paths: string[]) => Promise<number> | number
  /** 全量重建（本轮变更/删除太多，或后端不支持 drop） */
  rebuild: (root: string) => Promise<unknown> | unknown
  /** 发现了真实变化后刷一次文件树（可选；失败不影响索引） */
  refreshTree?: () => Promise<unknown> | unknown
  now?: () => number
  maxIncremental?: number
  maxDrop?: number
  selfWriteGraceMs?: number
  log?: (msg: string, err?: unknown) => void
}

export type LibraryPoller = {
  /** 跑一轮；null = 没得比（首轮 / 换库 / 读失败） */
  tick: (root: string) => Promise<SnapshotDiff | null>
  /** 记下「这个路径是我自己刚写的」，宽限期内不重复上报 */
  noteSelfWrite: (path: string) => void
  /** 丢掉基线（切库时用；下次 tick 重新回填） */
  reset: () => void
  /** 当前基线（调试 / 测试用，别改） */
  peek: () => ReadonlyMap<string, FileSig>
}

export function createLibraryPoller(deps: PollDeps): LibraryPoller {
  const now = deps.now ?? (() => Date.now())
  const maxIncremental = deps.maxIncremental ?? MAX_INCREMENTAL
  const maxDrop = deps.maxDrop ?? MAX_DROP
  const graceMs = deps.selfWriteGraceMs ?? SELF_WRITE_GRACE_MS
  const log = deps.log ?? ((msg, err) => console.warn(msg, err))

  let root: string | null = null
  let baseline = new Map<string, FileSig>()
  const selfWrites = new Map<string, number>()

  function reset(): void {
    root = null
    baseline = new Map()
  }

  function noteSelfWrite(path: string): void {
    const p = String(path ?? '')
    if (!p) return
    selfWrites.set(p, now())
  }

  /** 宽限期内自己写过的路径：从上报里剔除（快照照常更新） */
  function absorbSelfWrite(paths: string[]): string[] {
    if (selfWrites.size === 0) return paths
    const at = now()
    // 顺手剪枝，别让 map 无限长
    for (const [p, ts] of selfWrites) {
      if (at - ts > graceMs) selfWrites.delete(p)
    }
    return paths.filter((p) => !selfWrites.has(p))
  }

  async function tick(nextRoot: string): Promise<SnapshotDiff | null> {
    if (!nextRoot) {
      reset()
      return null
    }

    let listed: SnapshotEntry[] | LibraryScan
    try {
      listed = await deps.listTree(nextRoot)
    } catch (err) {
      // 读失败：保留旧基线，下一轮再比。绝不能当成「文件全没了」
      log('[libraryPoll] 读库失败，跳过这一轮:', err)
      return null
    }
    if (!listed) return null

    const entries: SnapshotEntry[] = Array.isArray(listed) ? listed : listed.entries
    const dirErrors = Array.isArray(listed) ? 0 : Number(listed.dirErrors) || 0
    if (!Array.isArray(entries)) return null
    if (dirErrors > 0) {
      // 只读到一半：名单残缺，diff 会把没读到的目录当成「全删了」。
      // 保留旧基线、整轮跳过，下一轮再试 —— 晚一次发现变化远好于清掉半个索引。
      log(`[libraryPoll] ${dirErrors} 个目录读失败，跳过这一轮（保留旧基线）`)
      return null
    }

    const next = buildSnapshot(entries)

    // 首轮 / 换库：只回填基线，不报差异
    if (root !== nextRoot) {
      root = nextRoot
      baseline = next
      return null
    }

    const raw = diffSnapshot(baseline, next)
    // 先写快照，再做上报判断：无论报不报，基线都要跟上
    baseline = next
    if (diffIsEmpty(raw)) return raw

    const diff: SnapshotDiff = {
      added: absorbSelfWrite(raw.added),
      changed: absorbSelfWrite(raw.changed),
      removed: raw.removed,
    }
    if (diffIsEmpty(diff)) return diff

    const incremental = diff.added.length + diff.changed.length
    try {
      // 变更或删除太多：一次全量重读比重建后就地改更省 —— 反正 rebuild 会重读一遍全树
      if (incremental > maxIncremental || diff.removed.length > maxDrop) {
        await deps.rebuild(nextRoot)
      } else {
        if (diff.removed.length > 0) {
          // 删除优先走精确删条目：一次 SQL DELETE，不用整树重读正文。
          // 后端是老版本（没有 search.drop）时 dropped<0 → 回退全量重建。
          let dropped = -1
          if (deps.drop) {
            try {
              dropped = await deps.drop(nextRoot, diff.removed)
            } catch (err) {
              log('[libraryPoll] 精确删条目失败，回退全量重建:', err)
              dropped = -1
            }
          }
          if (!(dropped >= 0)) {
            await deps.rebuild(nextRoot)
          }
        }
        for (const p of [...diff.added, ...diff.changed]) {
          await deps.pushOne(nextRoot, p)
        }
      }
    } catch (err) {
      log('[libraryPoll] 索引刷新失败:', err)
    }

    try {
      await deps.refreshTree?.()
    } catch (err) {
      log('[libraryPoll] 刷新文件树失败:', err)
    }

    return diff
  }

  return {
    tick,
    noteSelfWrite,
    reset,
    peek: () => baseline,
  }
}

// ---------------------------------------------------------------------------
// 挂载：前台 30s 一轮 + 切回前台立即补一轮
// ---------------------------------------------------------------------------

export type PollerEnv = {
  intervalMs?: number
  visible?: () => boolean
  getRoot?: () => Promise<string | null>
  deps?: Omit<PollDeps, 'listTree' | 'pushOne' | 'rebuild' | 'refreshTree'>
}

let installed = false
let runtimePoller: LibraryPoller | null = null
let lastTickAt = 0

/** 是否该跑这一轮：只有前台跑，且两次之间至少隔 intervalMs */
export function shouldTick(
  state: { visible: boolean; now: number; lastAt: number },
  intervalMs = POLL_INTERVAL_MS,
): boolean {
  if (!state.visible) return false
  if (!state.lastAt) return true
  return state.now - state.lastAt >= intervalMs
}

/**
 * 装轮询（幂等）。只在 Android + content:// 库时真的干活：
 * 别的平台 getRoot 返回普通路径，这里直接跳过，不会白扫磁盘。
 */
export function initLibraryPoller(env: PollerEnv = {}): () => void {
  if (installed) return () => {}
  installed = true

  const intervalMs = env.intervalMs ?? POLL_INTERVAL_MS
  const visible = env.visible ?? (() => {
    try {
      return typeof document === 'undefined' || document.visibilityState !== 'hidden'
    } catch {
      return true
    }
  })
  const getRoot = env.getRoot ?? (() => getActiveLibraryRoot())

  const poller = createLibraryPoller({
    ...env.deps,
    // fresh：轮询的全部意义就是「看见外部改动」，吃 SAF 目录缓存等于永远看旧快照。
    // scanAllFiles：带回 dirErrors —— 只读到一半的名单必须整轮跳过，否则会误删条目。
    listTree: (root) => scanAllFiles(root, 10, { fresh: true }),
    pushOne: (root, path) => pushOneDoc(root, path),
    drop: (root, paths) => dropDocs(root, paths),
    // 删除与大批变更都重建；force 是为了跳过 5 分钟成败缓存（空库清空也靠它）
    rebuild: (root) => warmPushedIndex(root, { force: true }),
    refreshTree: () => fileTree.refresh(),
  })
  runtimePoller = poller

  const runOnce = async (): Promise<void> => {
    try {
      if (!shouldTick({ visible: visible(), now: Date.now(), lastAt: lastTickAt }, intervalMs)) return
      const root = await getRoot()
      if (!root || !isContentUri(root)) return
      lastTickAt = Date.now()
      await poller.tick(root)
    } catch {
      // 轮询永远不该把 App 弄崩
    }
  }

  const timer = setInterval(() => { void runOnce() }, intervalMs)

  // 自己写的文件由 indexAutoSync 推索引；这里只记录一下，别让下一轮把同一条当外部改动再推一遍。
  // 放在轮询模块里而不是 indexAutoSync 里，是为了避免两个 fork 模块互相 import。
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener(FORK_FS_WRITTEN, ((e: Event) => {
      const detail = (e as CustomEvent<ForkFsWrittenDetail>).detail
      poller.noteSelfWrite(String(detail?.path ?? ''))
    }) as EventListener)
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (visible()) {
        // 刚切回前台：上一次可能已经过了一分钟，别等下一个 interval
        lastTickAt = 0
        void runOnce()
      }
    })
  }

  return () => {
    clearInterval(timer)
    installed = false
    runtimePoller = null
    lastTickAt = 0
  }
}

/** 供 indexAutoSync 之类外部模块「告诉轮询：这条是我自己写的」 */
export function notePollerSelfWrite(path: string): void {
  runtimePoller?.noteSelfWrite(path)
}
