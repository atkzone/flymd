/*
  Android / 窄屏布局的**行为**部分（样式在 fork/mobileLayout.css）。

  为什么不在上游 src/mobile.ts 里改：
  - 那份文件是上游的移动端壳层，改动行数受「上游冲突预算」门禁限制（12 行，已用满 10）；
  - 它内部查的是 `#fileTreePanel`，上游重构后侧栏已经是 `#library` ⇒ FAB「文件库」
    按钮永远打不开面板，返回键也关不掉抽屉（`mobileBack.closeLibraryDrawer` 同病）。
  所以抽屉的开关动作搬到这里，由 platform-integration 直接引用本模块的 `openDrawer`。

  浏览器里的 DOM 契约（必须与真实节点一致，tests/mobile-layout.test.mjs 会核对）：
  - 侧栏宿主：#library（上游 main.ts 创建，class 含 hidden / side-left）
  - 遮罩：    #drawerOverlay（mobile.ts 创建）
*/

/** 抽屉宿主 id —— 上游重构后的真实节点 */
const LIBRARY_ID = 'library'
const OVERLAY_ID = 'drawerOverlay'

/** 打开文件库抽屉：解除 hidden + 移入屏幕 + 上遮罩 + 锁背景滚动 */
export function openDrawer(): void {
  const panel = document.getElementById(LIBRARY_ID)
  const overlay = document.getElementById(OVERLAY_ID)
  if (!panel) return
  panel.classList.remove('hidden')
  panel.classList.add('mobile-open')
  if (overlay) overlay.classList.add('show')
  document.body.style.overflow = 'hidden'
}

/** 关闭文件库抽屉：移出屏幕 + 复位 hidden + 撤遮罩 + 恢复滚动 */
export function closeDrawer(): void {
  const panel = document.getElementById(LIBRARY_ID)
  const overlay = document.getElementById(OVERLAY_ID)
  if (!panel) return
  panel.classList.remove('mobile-open')
  panel.classList.add('hidden')
  if (overlay) overlay.classList.remove('show')
  document.body.style.overflow = ''
}

/**
 * 虚拟键盘：只写一个 CSS 变量，由 .container 收缩高度（见 mobileLayout.css）。
 * 上游做法是给 #editor 加内联 padding-bottom，正文会被顶出一屏且无法精确复位；
 * CSS 里已经用 !important 把那条内联 padding 压回去。
 */
function installKeyboardProbe(): void {
  const viewport = window.visualViewport
  if (!viewport) return
  const root = document.documentElement
  const apply = () => {
    const raw = Math.round(window.innerHeight - viewport.height)
    // 100px 以下多是地址栏伸缩/滚动抖动，不当键盘
    root.style.setProperty('--keyboard-height', `${raw > 100 ? raw : 0}px`)
  }
  viewport.addEventListener('resize', apply)
  viewport.addEventListener('scroll', apply)
  apply()
}

/**
 * Android 没有窗口最大化，把「最大化」定义成「收起左侧侧边工具栏（ribbon）」：
 * 正文拿到整屏宽度，再点一次恢复。
 *
 * 不复用 #window-maximize：它的点击已经被上游绑成 window.maximize()
 * （移动端没这概念，且无法解绑），复用会出现「按了既没反应又报错」。
 * 所以自己造一个按钮，只在窄屏显示（见 mobileLayout.css）。
 */
const RIBBON_HIDDEN_KEY = 'fork:ribbon-hidden'

function installRibbonToggle(): void {
  const row = document.getElementById('tabbar-row')
  if (!row) return
  if (document.getElementById('fork-maximize')) return

  const btn = document.createElement('button')
  btn.id = 'fork-maximize'
  btn.className = 'fork-max-btn'
  btn.type = 'button'
  btn.innerHTML =
    '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="3" width="11" height="10" rx="1.5" fill="none" stroke="currentColor"/><path d="M7 3v10" stroke="currentColor"/></svg>'

  const apply = (hidden: boolean) => {
    document.body.classList.toggle('ribbon-hidden', hidden)
    btn.classList.toggle('active', hidden)
    btn.title = hidden ? '显示侧边工具栏' : '隐藏侧边工具栏'
    btn.setAttribute('aria-label', btn.title)
  }
  let hidden = false
  try {
    hidden = localStorage.getItem(RIBBON_HIDDEN_KEY) === '1'
  } catch {}
  apply(hidden)

  btn.addEventListener('click', () => {
    hidden = !hidden
    apply(hidden)
    try {
      localStorage.setItem(RIBBON_HIDDEN_KEY, hidden ? '1' : '0')
    } catch {}
  })

  // 放在标签栏最左侧（标签栏本身是 flex 行）
  row.insertBefore(btn, row.firstChild)
}

/**
 * 装好移动端布局：body 标记 + 键盘探针 + 「最大化」按钮。幂等，重复调用无副作用。
 * `platform-mobile` 是给 CSS 之外的逻辑（以及横屏平板）用的判定位。
 */
export function installForkMobileLayout(): void {
  try {
    document.body.classList.add('platform-mobile')
    const marker = document.body as unknown as { __forkMobileLayout?: boolean }
    if (!marker.__forkMobileLayout) {
      marker.__forkMobileLayout = true
      installKeyboardProbe()
      installRibbonToggle()
    }
  } catch (e) {
    console.warn('[mobileLayout] 初始化失败:', e)
  }
}
