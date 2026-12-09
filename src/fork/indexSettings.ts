// fork 自有：库设置里的「索引」一节 —— 状态 / 重建 / 清空 / 清理过期库。
//
// 为什么需要：索引是搜索的全部依据，但它一直是隐形的。用户遇到「搜不到刚写的笔记」
// 「删了的笔记还搜得到」时，唯一的自救手段是重启 App 碰运气。这里给三个确定性动作：
//
//   重建索引   = 重新扫一遍整库（SAF 走前端遍历推送 / 桌面走 Rust 直读），页面不动
//   清空索引   = 删掉这个库的索引文件；下次搜索会自动重建
//   清理过期库 = 删「久了没动过、且不是当前在用」的 search-*.db（换库会各留一份）
//
// 三条硬约束：
// 1. **动作完必须回读状态再报数**。按钮上写「1234 篇」却来自操作前的快照，就是在骗人。
// 2. 同一时刻只跑一个动作（按钮全 disabled），避免「重建 + 清空」交叉把索引写坏。
// 3. 任何失败都要在页面上说清楚（不是 console），否则用户以为点了有效。

import { ask } from '@tauri-apps/plugin-dialog'
import { isContentUri } from '../core/androidUri'
import { getActiveLibraryRoot } from '../utils/library'
import { forkForget, forkIndexStatus, forkIndexSync, forkSweepDb } from './forkApi'
import { warmPushedIndex } from './pushedIndex'
import type { ForkStatus } from './searchRank'

/** 清理保留期：与启动时自动清理（fork/indexSweep.ts）保持一致 */
export const KEEP_DAYS = 30

/** 索引操作依赖；单测注入桩，生产走默认实现 */
export type IndexOps = {
  status: (root: string) => Promise<ForkStatus | null>
  /** 重建：重扫整库。true = 这一轮扫完了 */
  rebuild: (root: string) => Promise<boolean>
  /** 清空：删索引文件。true = 删了（或后端没这个方法 → null） */
  clear: (root: string) => Promise<boolean | null>
  sweep: (
    root: string,
    opts: { keepDays: number; dryRun: boolean },
  ) => Promise<{ removed: string[]; kept: number; freedBytes: number } | null>
}

export type OpResult = {
  ok: boolean
  /** 给用户看的一句话，直接上屏 */
  message: string
  /** 操作后回读的篇数；拿不到状态时为 null */
  docCount: number | null
}

export function defaultOps(): IndexOps {
  return {
    status: (root) => forkIndexStatus(root),
    rebuild: async (root) => {
      // SAF 树 Rust 读不到：必须由前端遍历 + 读正文推过去；force 跳过多余的成败缓存
      if (isContentUri(root)) return warmPushedIndex(root, { force: true })
      return !!(await forkIndexSync(root))
    },
    clear: (root) => forkForget(root),
    sweep: (root, opts) => forkSweepDb(root, opts),
  }
}

export function formatBytes(n: number): string {
  const v = Number(n) || 0
  if (v <= 0) return '0B'
  if (v < 1024) return `${v}B`
  if (v < 1024 * 1024) return `${Math.round((v / 1024) * 10) / 10}KB`
  if (v < 1024 * 1024 * 1024) return `${Math.round((v / (1024 * 1024)) * 10) / 10}MB`
  return `${Math.round((v / (1024 * 1024 * 1024)) * 10) / 10}GB`
}

/** 状态行文案。空索引要说「首次搜索会自动建」，不能让用户以为坏了 */
export function formatStatus(st: ForkStatus | null): string {
  if (!st) return '索引状态不可用（本机未启用 fork 后端）'
  if (st.docCount <= 0) return '尚未建立索引 · 首次搜索时会自动建立'
  const parts = [`共 ${st.docCount} 篇`]
  if (st.dbBytes > 0) parts.push(`索引 ${formatBytes(st.dbBytes)}`)
  if (st.fts) parts.push(st.tokenizer && st.tokenizer !== 'none' ? `全文检索（${st.tokenizer}）` : '全文检索')
  else parts.push('仅路径检索（缺 FTS5）')
  return parts.join(' · ')
}

/** 操作完成后统一回读状态，得到「现在真的是什么」 */
async function readBack(root: string, ops: IndexOps): Promise<number | null> {
  try {
    const st = await ops.status(root)
    return st ? st.docCount : null
  } catch {
    return null
  }
}

export async function runRebuild(root: string, ops: IndexOps): Promise<OpResult> {
  if (!root) return { ok: false, message: '还没选择笔记库', docCount: null }
  let ok = false
  try {
    ok = !!(await ops.rebuild(root))
  } catch {
    ok = false
  }
  const docCount = await readBack(root, ops)
  if (!ok) {
    return {
      ok: false,
      message: `重建失败${docCount !== null ? `（索引里仍是 ${docCount} 篇）` : ''}，可稍后重试`,
      docCount,
    }
  }
  return {
    ok: true,
    message: docCount !== null ? `重建完成 · 共 ${docCount} 篇` : '重建完成',
    docCount,
  }
}

export async function runClear(root: string, ops: IndexOps): Promise<OpResult> {
  if (!root) return { ok: false, message: '还没选择笔记库', docCount: null }
  let r: boolean | null = null
  try {
    r = await ops.clear(root)
  } catch {
    r = null
  }
  const docCount = await readBack(root, ops)
  if (!r) {
    return {
      ok: false,
      message: '清空失败（后端不支持或索引文件被占用），可重启后再试',
      docCount,
    }
  }
  return {
    ok: true,
    message: docCount !== null && docCount > 0
      ? `已清空，但立刻又扫到 ${docCount} 篇（搜索会自动重建）`
      : '已清空 · 下次搜索会自动重建',
    docCount,
  }
}

export async function runSweep(
  root: string,
  ops: IndexOps,
  opts: { keepDays?: number; dryRun?: boolean } = {},
): Promise<OpResult> {
  const keepDays = opts.keepDays ?? KEEP_DAYS
  const dryRun = !!opts.dryRun
  let r: { removed: string[]; kept: number; freedBytes: number } | null = null
  try {
    r = await ops.sweep(root, { keepDays, dryRun })
  } catch {
    r = null
  }
  if (!r) return { ok: false, message: '清理失败（后端不支持或目录不可写）', docCount: null }

  if (dryRun) {
    if (r.removed.length === 0) {
      return { ok: true, message: `没有超过 ${keepDays} 天未使用的索引库`, docCount: null }
    }
    const mb = formatBytes(r.freedBytes)
    return {
      ok: true,
      message: `可清理 ${r.removed.length} 个过期索引库，释放 ${mb}`,
      docCount: null,
    }
  }
  if (r.removed.length === 0) {
    return { ok: true, message: `没有超过 ${keepDays} 天未使用的索引库`, docCount: null }
  }
  return {
    ok: true,
    message: `已清理 ${r.removed.length} 个过期索引库 · 释放 ${formatBytes(r.freedBytes)}`,
    docCount: null,
  }
}

export type IndexAction = 'rebuild' | 'clear' | 'sweep'

export type ActionResult = {
  /** 直接上屏的一句话 */
  message: string
  /** 用户点了取消 */
  cancelled?: boolean
}

/**
 * 执行一个动作（含确认流程）。DOM 只负责调它 + 把 message 上屏 ——
 * 流程本身可以单测，不会因为「按钮没接上」而静默变成空操作。
 */
export async function runAction(
  action: string,
  root: string,
  ops: IndexOps,
  confirmFn: (message: string, title: string) => Promise<boolean>,
  opts: { keepDays?: number } = {},
): Promise<ActionResult> {
  const keepDays = opts.keepDays ?? KEEP_DAYS
  if (!root) return { message: '还没选择笔记库' }

  if (action === 'rebuild') {
    return { message: (await runRebuild(root, ops)).message }
  }

  if (action === 'clear') {
    const go = await confirmFn(
      '清空后本库的搜索索引会被删除，下次搜索会自动重建（首次会慢一点）。继续？',
      '清空索引',
    )
    if (!go) return { message: '已取消', cancelled: true }
    return { message: (await runClear(root, ops)).message }
  }

  if (action === 'sweep') {
    const dry = await runSweep(root, ops, { keepDays, dryRun: true })
    // dryRun 的文案既能是「没有…」，也能是「可清理 N 个」——只有后者才值得确认
    if (!dry.ok || !dry.message.startsWith('可清理')) return { message: dry.message }
    const go = await confirmFn(`${dry.message}。继续？`, '清理过期索引库')
    if (!go) return { message: '已取消', cancelled: true }
    return { message: (await runSweep(root, ops, { keepDays })).message }
  }

  return { message: `未知操作：${action || '(空)'}` }
}

/** 确认框：桌面/移动端优先用原生 ask，注入环境（单测）里退到 confirm */
async function confirmDialog(message: string, title: string): Promise<boolean> {
  try {
    if (typeof ask === 'function') {
      try {
        return !!(await ask(message, { title } as any))
      } catch {}
    }
  } catch {}
  try {
    return typeof confirm === 'function' ? !!confirm(message) : false
  } catch {
    return false
  }
}

export type MountOptions = {
  /** 覆盖当前库（默认每次动作时现取，切库后不用重挂） */
  root?: string | null
  ops?: IndexOps
  keepDays?: number
}

/**
 * 把「索引」一节挂到已有对话框里（库设置）。
 * 返回挂上的节点；环境不全（无 document / 老版本）返回 null，调用方不必处理异常。
 */
export function mountIndexSettings(overlay: HTMLElement | null, opts: MountOptions = {}): HTMLElement | null {
  if (!overlay) return null
  const doc = overlay.ownerDocument || (typeof document !== 'undefined' ? document : null)
  if (!doc || typeof doc.createElement !== 'function') return null

  const ops = opts.ops ?? defaultOps()
  const keepDays = opts.keepDays ?? KEEP_DAYS

  const wrap = doc.createElement('div')
  wrap.className = 'fork-index-settings'
  wrap.innerHTML = `
    <div class="lib-settings-sep"></div>
    <div class="lib-settings-subtitle-row">
      <div class="lib-settings-subtitle">索引</div>
      <span class="upl-hint fork-index-status"></span>
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin:2px 0 6px">
      <button type="button" class="btn-secondary" data-idx-action="rebuild">重建索引</button>
      <button type="button" class="btn-secondary" data-idx-action="clear">清空索引</button>
      <button type="button" class="btn-secondary" data-idx-action="sweep">清理过期索引库</button>
    </div>
    <span class="upl-hint fork-index-note" style="display:block;margin-bottom:4px">搜索走本地索引；重建会重新读一遍整库正文，库大时请耐心等</span>
  `
  try {
    ;(overlay.querySelector('.upl-body') || overlay).appendChild(wrap)
  } catch {
    try { overlay.appendChild(wrap) } catch { return null }
  }

  const elStatus = wrap.querySelector('.fork-index-status') as HTMLElement | null
  const elNote = wrap.querySelector('.fork-index-note') as HTMLElement | null
  const buttons = Array.from(wrap.querySelectorAll('[data-idx-action]')) as HTMLButtonElement[]

  const setNote = (msg: string) => {
    if (elNote) elNote.textContent = msg
  }
  const setStatus = (msg: string) => {
    if (elStatus) elStatus.textContent = msg
  }
  const setBusy = (busy: boolean) => {
    for (const b of buttons) {
      try { b.disabled = busy } catch {}
    }
    try { wrap.setAttribute('data-busy', busy ? '1' : '0') } catch {}
  }
  const currentRoot = async (): Promise<string> => {
    if (typeof opts.root === 'string' && opts.root) return opts.root
    try { return (await getActiveLibraryRoot()) || '' } catch { return '' }
  }

  const refresh = async () => {
    const root = await currentRoot()
    if (!root) {
      setStatus('还没选择笔记库')
      return
    }
    let st: ForkStatus | null = null
    try { st = await ops.status(root) } catch { st = null }
    setStatus(formatStatus(st))
  }

  void refresh()

  wrap.addEventListener('click', async (ev: any) => {
    const btn = ev?.target?.closest?.('[data-idx-action]') as HTMLButtonElement | null
    if (!btn) return
    const action = btn.getAttribute('data-idx-action') || ''
    const root = await currentRoot()
    if (!root) {
      setNote('还没选择笔记库')
      return
    }
    if (wrap.getAttribute('data-busy') === '1') return

    setBusy(true)
    try {
      const busyText =
        action === 'rebuild' ? '正在重建索引…（库大时要读完全部正文）' : action === 'clear' ? '正在清空索引…' : '正在检查过期索引库…'
      setNote(busyText)
      const r = await runAction(action, root, ops, confirmDialog, { keepDays })
      setNote(r.message)
    } catch (e: any) {
      setNote(`操作失败：${e?.message || e}`)
    } finally {
      setBusy(false)
      await refresh()
    }
  })

  return wrap
}
