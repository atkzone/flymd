// fork 自有：Android「打开本地库」的入口。
//
// 桌面端的库是「随便选一个本机目录」，Android 没有可直读的目录，必须走 SAF 树授权：
// 用户选一次文件夹 → 拿到可持久化的 tree URI → 之后所有读写都通过 SafPlugin。
//
// 这里不碰上游的库面板逻辑，只做三件事：
//   1. 首次进「文件库」时若没有可用库，就弹 SAF 选目录并把库写进 settings；
//   2. 库里记录的 URI 权限已失效（重装/撤销授权）时，引导重新选择；
//   3. 选完立即刷新侧栏树，用户能直接看到文件。

import { getPlatform } from '../platform'
import { pickDirectory, persistUriPermission } from '../platform'
import { getActiveLibraryRoot, upsertLibrary } from '../utils/library'
import { isContentUri } from '../core/androidUri'
import { fsBridge } from '../core/fsBridge'
import { openDrawer } from './mobileLayout'
import fileTree from '../fileTree'

export async function isAndroidPlatform(): Promise<boolean> {
  try {
    return (await getPlatform()) === 'android'
  } catch {
    return false
  }
}

/** 弹 SAF 目录选择器；取消返回 null */
export async function pickLibraryFolder(): Promise<{ root: string; name: string } | null> {
  const picked = await pickDirectory()
  if (!picked || !picked.path) return null
  if (isContentUri(picked.path)) {
    // 持久化授权：不然重进 App 就丢了访问权
    await persistUriPermission(picked.path)
  }
  const fallback = isContentUri(picked.path) ? 'Android 文档库' : picked.path
  return { root: picked.path, name: picked.name || fallback }
}

/**
 * 保证 Android 上有一个可打开的本地库。
 * 返回可用的库根（虚拟 SAF 路径）或 null（用户取消）。
 */
export async function ensureAndroidLibrary(): Promise<string | null> {
  const root = await getActiveLibraryRoot()

  if (!(await isAndroidPlatform())) return root
  // 桌面绝对路径在 Android 上不可用，只有 content:// 才算有效库
  if (root && isContentUri(root)) {
    try {
      if (await fsBridge.exists(root)) return root
    } catch {
      // 落到下面重新选择
    }
  }

  const picked = await pickLibraryFolder()
  if (!picked) return root && isContentUri(root) ? root : null
  await upsertLibrary({ root: picked.root, name: picked.name })
  return picked.root
}

/**
 * 让「文件库」按钮在 Android 上先确保有库，再刷树，最后把抽屉拉出来。
 *
 * 抽屉必须由这里打开：上游 platform-integration 的 FAB 分支调的是
 * mobile.ts 的 openDrawer()，而它查的 `#fileTreePanel` 早已不存在 ⇒ 点了没反应。
 * 这里监听同一个事件（事件允许多个监听者），用真实的 `#library` 补上这一步。
 */
export function initAndroidLibraryEntry(): void {
  window.addEventListener('fab-action', ((e: CustomEvent) => {
    if (e?.detail?.action !== 'library') return
    void (async () => {
      try {
        const root = await ensureAndroidLibrary()
        if (!root) return
        await fileTree.refresh()
        openDrawer()
      } catch (err) {
        console.warn('[android-library] 打开库失败:', err)
      }
    })()
  }) as EventListener)
}
