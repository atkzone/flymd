// fork 自有：首次建索引的「进行中 → 就绪」提示。
//
// 问题：Android 上库是 SAF 树，第一次建索引要把整库正文读一遍再推给 Rust。
// 4000 篇的库在手机上要几秒到十几秒，这段时间里搜索面板仍是上游的全树扫描，
// 用户看到的是「卡住」+「搜不到刚写的笔记」，而且完全不知道后台在建索引。
//
// 三条约束：
// 1. **快的不许闪**：小于 SHOW_DELAY_MS 就建完的（桌面小库）不弹，否则每次开搜索都闪一下。
// 2. **同一库只有一个提示**：搜索面板反复打开会反复 warmIndex，全都要并到同一个提示上。
// 3. **结束必须说结果**：失败要说「这次搜索走全盘扫描」，不能悄悄消失让用户以为建好了。
//
// 文案与计时都可以注入，方便单测（不引 jsdom：DOM 只用 createElement/style/textContent）。

/** 建索引慢到这个程度才值得打扰用户（毫秒） */
export const SHOW_DELAY_MS = 700
/** 成功提示停留多久 */
export const DONE_HIDE_MS = 3200
/** 失败提示停留多久（比成功久一点，别让人错过） */
export const FAIL_HIDE_MS = 6000

export function formatProgress(done: number, total: number): string {
  const d = Math.max(0, Math.floor(Number(done) || 0))
  const t = Math.max(0, Math.floor(Number(total) || 0))
  if (t <= 0) return '正在建立搜索索引…'
  return `正在建立搜索索引… ${Math.min(d, t)}/${t}`
}

export function formatDone(docCount: number | null): string {
  if (docCount !== null && Number.isFinite(docCount) && docCount > 0) {
    return `搜索索引就绪 · ${Math.floor(docCount)} 篇`
  }
  return '搜索索引就绪'
}

export function formatFail(): string {
  return '索引建立失败 · 本次搜索改用全盘扫描'
}

export type NoticeEnv = {
  doc?: any
  schedule?: (fn: () => void, ms: number) => any
  cancel?: (handle: any) => void
  showDelayMs?: number
  doneHideMs?: number
  failHideMs?: number
}

export type NoticeController = {
  /** 已推完 done / 共 total 篇（total<=0 = 未知总量） */
  progress: (done: number, total: number) => void
  /** 结束：ok=false 表示这一轮没建成 */
  done: (ok: boolean, docCount?: number | null) => void
  /** 立刻收起（切库 / 卸载时用） */
  dispose: () => void
  /** 是否已经建过 DOM（诊断 / 单测用） */
  isShown: () => boolean
}

type State = 'pending' | 'shown' | 'finished'

/** 同一 root 共用一个提示（warmIndex 会被搜索面板反复触发） */
const active = new Map<string, NoticeController>()

function hideController(root: string, ctl: NoticeController) {
  if (active.get(root) === ctl) active.delete(root)
}

function createDom(doc: any) {
  const el = doc.createElement('div')
  el.className = 'fork-index-notice'
  try {
    el.setAttribute('role', 'status')
    el.setAttribute('aria-live', 'polite')
  } catch {}
  el.style.cssText =
    'position:fixed;left:50%;transform:translateX(-50%);' +
    'bottom:calc(16px + env(safe-area-inset-bottom, 0px));z-index:2147483000;' +
    'display:flex;flex-direction:column;gap:6px;padding:10px 14px;border-radius:12px;' +
    'background:rgba(32,32,34,0.94);color:#fff;font-size:13px;line-height:1.35;' +
    'box-shadow:0 8px 24px rgba(0,0,0,0.28);max-width:calc(100% - 32px);' +
    'pointer-events:none;transition:opacity .2s ease'
  const text = doc.createElement('span')
  el.appendChild(text)
  const bar = doc.createElement('span')
  bar.style.cssText = 'display:block;height:3px;border-radius:2px;background:rgba(255,255,255,0.22);overflow:hidden'
  const fill = doc.createElement('span')
  fill.style.cssText = 'display:block;height:100%;width:0;background:#4a9eff;transition:width .2s ease'
  bar.appendChild(fill)
  el.appendChild(bar)
  return { el, text, bar, fill }
}

/**
 * 开始（或复用）一条建索引提示。
 * 没有 document 的环境（单测 / 非 UI 上下文）返回一个安全空壳，所有方法都可调用。
 */
export function beginIndexNotice(root: string, env: NoticeEnv = {}): NoticeController {
  const key = String(root || '')
  const existing = active.get(key)
  if (existing) return existing

  const doc = env.doc || (typeof document !== 'undefined' ? document : null)
  const schedule = env.schedule || ((fn: () => void, ms: number) => setTimeout(fn, ms))
  const cancel = env.cancel || ((h: any) => clearTimeout(h))
  const showDelayMs = env.showDelayMs ?? SHOW_DELAY_MS
  const doneHideMs = env.doneHideMs ?? DONE_HIDE_MS
  const failHideMs = env.failHideMs ?? FAIL_HIDE_MS

  let state: State = 'pending'
  let shown = false
  let dom: ReturnType<typeof createDom> | null = null
  let showTimer: any = null
  let hideTimer: any = null
  let lastProgress = { done: 0, total: 0 }
  let lastOk = true
  let lastCount: number | null = null

  const ctl: NoticeController = {
    progress(done, total) {
      if (state === 'finished') return
      lastProgress = { done: Math.max(0, Number(done) || 0), total: Math.max(0, Number(total) || 0) }
      if (!shown || !dom) return // 还在延迟窗口里：等显示时一次性渲染最新值，不白算
      try {
        dom.text.textContent = formatProgress(lastProgress.done, lastProgress.total)
        const pct = lastProgress.total > 0 ? Math.min(100, Math.round((lastProgress.done / lastProgress.total) * 100)) : 0
        dom.bar.style.display = lastProgress.total > 0 ? 'block' : 'none'
        dom.fill.style.width = `${pct}%`
      } catch {}
    },
    done(ok, docCount) {
      if (state === 'finished') return
      state = 'finished'
      lastOk = !!ok
      lastCount = docCount === undefined ? null : docCount
      if (showTimer !== null) {
        try { cancel(showTimer) } catch {}
        showTimer = null
      }

      if (!shown) {
        // 快于延迟窗：成功的直接不打扰；失败的仍然要说（用户否则不知道索引没建好）
        if (lastOk) {
          hideController(key, ctl)
          return
        }
        mount()
      }
      finishText(lastOk, lastCount)
      const ttl = lastOk ? doneHideMs : failHideMs
      hideTimer = schedule(() => ctl.dispose(), ttl)
    },
    dispose() {
      state = 'finished'
      try { if (showTimer !== null) cancel(showTimer) } catch {}
      try { if (hideTimer !== null) cancel(hideTimer) } catch {}
      showTimer = null
      hideTimer = null
      if (shown && dom) {
        try { dom.el.remove() } catch {}
        shown = false
      }
      hideController(key, ctl)
    },
    isShown: () => shown,
  }

  function finishText(ok: boolean, count: number | null) {
    if (!dom) return
    try {
      dom.text.textContent = ok ? formatDone(count) : formatFail()
      dom.bar.style.display = 'none'
      dom.el.style.background = ok ? 'rgba(32,32,34,0.94)' : 'rgba(150,40,40,0.96)'
    } catch {}
  }

  function mount() {
    if (shown) return
    if (!doc || typeof doc.createElement !== 'function' || !doc.body) {
      // 没有 DOM：标记成「已结束」的空壳，绝不 throw 到调用方
      state = 'finished'
      hideController(key, ctl)
      return
    }
    try {
      dom = createDom(doc)
      dom.text.textContent = formatProgress(0, 0)
      dom.bar.style.display = 'none'
      doc.body.appendChild(dom.el)
      shown = true
      ctl.progress(lastProgress.done, lastProgress.total)
    } catch {
      state = 'finished'
      hideController(key, ctl)
    }
  }

  active.set(key, ctl)
  showTimer = schedule(() => {
    showTimer = null
    if (state === 'finished') return
    mount()
    // 挂上时把已经收到的进度补渲染一遍（延迟窗口期间可能已经推了几批）
    ctl.progress(lastProgress.done, lastProgress.total)
  }, Math.max(0, showDelayMs))

  return ctl
}

/** 当前有几个提示活着（单测 / 诊断用） */
export function activeNoticeCount(): number {
  return active.size
}

/** 清空全部提示（切库 / 测试隔离） */
export function disposeAllNotices(): void {
  for (const ctl of Array.from(active.values())) {
    try { ctl.dispose() } catch {}
  }
  active.clear()
}
