/*
  Android 返回键（硬件键 / 手势返回）的「层栈」。

  背景：targetSdk 36 + Tauri 模板把 `handleBackNavigation` 定为 false，
  返回键会**直接退出 App** —— 哪怕文件库抽屉、FAB 菜单正开着。
  MainActivity 里已经改成这个顺序：

    ① 软键盘开着 → 只收键盘
    ② 前端 `window.__flymdAndroidBack()` → 返回 true 表示「这次返回我消费了」
    ③ WebView 有历史 → goBack
    ④ 都没有 → finish()

  本模块就是第 ②  步的答案来源：
  - 各 UI 用 `registerBackHandler` 登记自己的关闭动作（返回 true = 关掉了东西）；
  - `priority` 大的先问，同优先级按注册先后；当前的档位：
      60 弹层（mobileOverlays：搜索/命令面板/主题/各类对话框）
      30 FAB 菜单
      20 文件库抽屉
  - 任何一个 handler 返回 true 就停，后面的不再问。

  之所以不用 `history.pushState / popstate`：WebView 的历史栈和「当前打开了哪些层」
  是两套状态，人工对齐容易在「层已经被按钮关掉」时留下幽灵历史条目，
  返回键就得按两次才退出。这里只信 UI 自己报的状态。
*/

import { closeTopOverlay, type OverlayDom } from './mobileOverlays'

export type BackHandler = () => boolean

interface BackEntry {
  id: string
  priority: number
  fn: BackHandler
}

const entries: BackEntry[] = []

/** 登记一个「返回键优先关闭」的动作，返回注销函数 */
export function registerBackHandler(id: string, fn: BackHandler, priority = 0): () => void {
  const entry: BackEntry = { id, priority, fn }
  entries.push(entry)
  return () => {
    const i = entries.indexOf(entry)
    if (i >= 0) entries.splice(i, 1)
  }
}

/** 问一遍所有层：有任意一个消费掉这次返回就返回 true */
export function handleAndroidBack(): boolean {
  // 先快照：handler 内部可能会注销自己，直接遍历原数组会漏项
  const snapshot = entries.slice().sort((a, b) => b.priority - a.priority)
  for (const entry of snapshot) {
    if (entries.indexOf(entry) < 0) continue // 已被前面的 handler 注销
    try {
      if (entry.fn()) return true
    } catch (e) {
      // 单个 handler 出错不能把返回键变成「点了没反应」
      console.warn('[mobileBack] handler 抛错，已跳过:', entry.id, e)
    }
  }
  return false
}

/** 最小 DOM 契约：真 `document` 天然满足，单测里给桩对象 */
export interface BackDom {
  getElementById(id: string): {
    classList: {
      contains(token: string): boolean
      remove(...tokens: string[]): void
      /** 可选：老桩对象可能只实现了 contains/remove */
      add?(...tokens: string[]): void
    }
  } | null
  body: { style: { overflow: string } }
}

/**
 * 文件库抽屉（移动端把侧栏改成左侧抽屉）。
 * 判定与 `mobile.ts` 的 openDrawer/closeDrawer 用同一组 class，没有第二份状态，
 * 所以这里直接操作 DOM 不会和上游逻辑打架。
 *
 * 节点 id 是 `#library`：上游重构后 `#fileTreePanel` 已经不存在了，
 * 旧写法永远查不到节点 ⇒ 抽屉开着按返回会直接退出 App。
 */
export function closeLibraryDrawer(doc: BackDom): boolean {
  const panel = doc.getElementById('library')
  const overlay = doc.getElementById('drawerOverlay')
  const open = !!panel?.classList.contains('mobile-open') || !!overlay?.classList.contains('show')
  if (!open) return false
  panel?.classList.remove('mobile-open')
  // 抽屉是「移出屏幕」而不是 display:none，补 hidden 保证横屏回到桌面布局时也不露出来
  panel?.classList.add?.('hidden')
  overlay?.classList.remove('show')
  if (doc.body?.style) doc.body.style.overflow = ''
  return true
}

/**
 * 装好全局入口（幂等）。移动端启动时调用一次即可；
 * 桌面端调用也无害 —— 只是没人会去调 `window.__flymdAndroidBack`。
 */
export function installAndroidBack(
  doc: BackDom = document as unknown as BackDom,
  win: Record<string, unknown> = globalThis as unknown as Record<string, unknown>
): void {
  if (win.__flymdAndroidBackInstalled) return
  win.__flymdAndroidBackInstalled = true
  // 弹层最内层（60）：搜索面板、命令面板、主题、各类对话框都盖在抽屉和 FAB 之上
  registerBackHandler('overlay-layer', () => closeTopOverlay(doc as unknown as OverlayDom), 60)
  // 抽屉先挂（优先级 20）；FAB 菜单由 mobile.ts 用 30 注册，排在内层
  registerBackHandler('library-drawer', () => closeLibraryDrawer(doc), 20)
  win.__flymdAndroidBack = () => handleAndroidBack()
}
