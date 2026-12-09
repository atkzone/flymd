/*
  Android 返回键：把「当前开着的弹层」逐个关掉。

  上一版只挂了 FAB 菜单和文件库抽屉，其余浮层（快速搜索、命令面板、主题、
  扩展、同步、上传、重命名、插入链接、关于、确认框）按返回键会**直接退出 App**。
  用户从任何一个子界面按返回都该先退回上一层，而不是整个 App 消失。

  为什么不改上游那 11 个模块去 registerBackHandler：
  1. 它们分布在上游文件里（预算门禁盯着改动量），逐处改会直接顶穿预算；
  2. 各模块本来就提供「取消 / 关闭」按钮，按钮的 click 里带着它们自己的清理
     （removeEventListener、Promise resolve、预览回滚），点按钮比硬改 class 安全。

  所以这里只认 DOM 契约：
  - 层是否开着：宿主要么带 `show`，要么不是 `hidden`；
  - 怎么关：点它的关闭按钮；没有关闭按钮的（遮罩点击关闭型）点它自己 ——
    这些模块的 handler 都是 `if (e.target === overlay)`，合成 click 的 target
    就是宿主本身，正好命中。
*/

export interface OverlayNode {
  classList: { contains(token: string): boolean }
  querySelector(selector: string): OverlayNode | null
  click(): void
}

export interface OverlayDom {
  querySelector(selector: string): OverlayNode | null
}

interface LayerSpec {
  /** 层名，只用于诊断 / 测试标签 */
  name: string
  /** 宿主选择器 */
  host: string
  /**
   * 这一层靠什么 class 表示「开着」。别凭名字猜，上游各模块写法不一样：
   *   show     —— `classList.add('show')`，关闭只是移除 show，元素一直留在 DOM
   *   hidden   —— 默认带 `hidden`，打开时移除（upl-overlay / about-overlay 这批）
   *   presence —— 创建即显示、关闭时整块 remove（dialog.ts 的确认框）
   */
  shownBy: 'show' | 'hidden' | 'presence'
  /** 关闭按钮；不填 = 点宿主自身（遮罩点击关闭） */
  button?: string
}

/**
 * 内层 → 外层。返回键一次只关最内层那一层，所以顺序里有依赖关系的要排在前面
 * （比如同步日志浮层盖在同步面板上）。
 */
export const OVERLAY_LAYERS: LayerSpec[] = [
  // dialog.ts 的确认框：动态创建、无 id，第一个按钮恒为「取消」
  { name: 'custom-dialog', host: '.custom-dialog-overlay', shownBy: 'presence', button: '.custom-dialog-button' },
  // 重命名：刻意禁止遮罩点击关闭（防误触），只能点取消
  { name: 'rename', host: '#rename-overlay', shownBy: 'hidden', button: '#rename-cancel' },
  { name: 'link', host: '#link-overlay', shownBy: 'hidden', button: '#link-cancel' },
  { name: 'uploader', host: '#uploader-overlay', shownBy: 'hidden', button: '#upl-close' },
  // 库设置：创建即显示、关闭整块 remove（和确认框一样是 presence 型）
  { name: 'lib-settings', host: '#lib-settings-overlay', shownBy: 'presence', button: '#lib-settings-close' },
  // 同步日志 / 同步面板都是 upl-overlay + hidden（不是 ext-overlay 的 show 型）
  { name: 'sync-log', host: '#sync-log-overlay', shownBy: 'hidden', button: '#sync-log-close' },
  { name: 'sync', host: '#sync-overlay', shownBy: 'hidden', button: '#sync-close' },
  { name: 'extensions', host: '#extensions-overlay', shownBy: 'show', button: '#ext-close' },
  { name: 'theme', host: '#theme-panel', shownBy: 'hidden', button: '.theme-panel-close' },
  { name: 'quick-search', host: '.quick-search-overlay', shownBy: 'show' },
  { name: 'command-palette', host: '#command-palette-overlay', shownBy: 'show' },
  { name: 'about', host: '#about-overlay', shownBy: 'hidden', button: '#about-close' },
]

function isOpen(node: OverlayNode, spec: LayerSpec): boolean {
  try {
    if (spec.shownBy === 'presence') return true
    if (spec.shownBy === 'show') return node.classList.contains('show')
    return !node.classList.contains('hidden')
  } catch {
    return false
  }
}

/** 关掉一指定层；开着才动，返回「这次返回键是否真的被它消费」 */
export function closeLayer(doc: OverlayDom, spec: LayerSpec): boolean {
  const node = doc.querySelector(spec.host)
  if (!node || !isOpen(node, spec)) return false

  // 没有关闭按钮的层 = 遮罩点击关闭型，点宿主自己
  const target = spec.button ? node.querySelector(spec.button) : node
  if (!target || typeof target.click !== 'function') return false
  try {
    target.click()
  } catch (e) {
    console.warn('[mobileOverlays] 关闭弹层失败:', spec.name, e)
    return false
  }
  return true
}

/**
 * 关掉最内层那一个弹层。返回 false = 没有任何弹层需要关，
 * 返回键继续往下走（抽屉 → WebView 历史 → 退出）。
 */
export function closeTopOverlay(doc: OverlayDom | null | undefined): boolean {
  // 单测 / 老版本桩对象未必带 querySelector，别让返回键变成「点了没反应」
  if (!doc || typeof doc.querySelector !== 'function') return false
  for (const spec of OVERLAY_LAYERS) {
    if (closeLayer(doc, spec)) return true
  }
  return false
}
