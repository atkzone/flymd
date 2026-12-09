package com.flymd

import android.os.Bundle
import android.view.View
import android.view.inputmethod.InputMethodManager
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

/**
 * flymd Android 入口（fork 自有源码）。
 *
 * 这个文件会由 `scripts/android/install-saf-plugin.sh` 覆盖进 `src-tauri/gen/android/`
 * （gen/ 被 gitignore，真源码必须留在这里）。上游模板默认只有 `enableEdgeToEdge()`，
 * 我们在它基础上补两件事：
 *
 * 1. **系统栏安全区**：targetSdk 36 起 Android 强制 edge-to-edge，
 *    窗口不再自动让出状态栏 / 导航栏，WebView 会一直铺到状态栏下面 ——
 *    表现就是顶部工具栏和正文第一行被状态栏压住。这里给 WebView 的宿主
 *    （`android.R.id.content`）补一圈内边距，界面整体下移到系统栏下方，
 *    滚动手感与 `100vh` 布局都不受影响。
 *
 * 2. **返回键语义**：TauriActivity 把 `handleBackNavigation` 定为 false，
 *    于是返回键（含手势返回）直接退出 App —— 抽屉开着、FAB 菜单开着也一样。
 *    这里改用 `OnBackPressedDispatcher`：软键盘先收、再问前端
 *    `window.__flymdAndroidBack()` 是否有层被消费，最后才回退 WebView 历史 / 退出。
 *
 * 若上游 Tauri 模板将来给 MainActivity 加了新内容，记得同步过来（本文件很小）。
 */
class MainActivity : TauriActivity() {
  private var appWebView: WebView? = null
  private var insetHost: View? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    applySystemBarInsets()
    installBackNavigation()
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    appWebView = webView
  }

  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    // 部分 OEM（小米 / 华为 / 三星）首次分发的 insets 是全 0，拿到焦点后补一次
    if (hasFocus) applySystemBarInsets()
  }

  // ---------------------------------------------------------------------------
  // 1. 系统栏安全区
  // ---------------------------------------------------------------------------

  private fun applySystemBarInsets() {
    val host = findViewById<View>(android.R.id.content) ?: return
    insetHost = host
    ViewCompat.setOnApplyWindowInsetsListener(host) { view, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
      )
      if (view.paddingTop != bars.top || view.paddingBottom != bars.bottom ||
        view.paddingLeft != bars.left || view.paddingRight != bars.right
      ) {
        view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
      }
      insets
    }
    // onCreate 之后 WebView 是异步挂上来的，先主动请求一次分发，避免白等一帧
    ViewCompat.requestApplyInsets(host)
  }

  private fun imeVisible(): Boolean {
    val host = insetHost ?: return false
    val insets = ViewCompat.getRootWindowInsets(host) ?: return false
    return insets.isVisible(WindowInsetsCompat.Type.ime())
  }

  private fun hideIme() {
    val webView = appWebView ?: return
    val imm = getSystemService(InputMethodManager::class.java) ?: return
    imm.hideSoftInputFromWindow(webView.windowToken, 0)
  }

  // ---------------------------------------------------------------------------
  // 2. 返回键语义
  // ---------------------------------------------------------------------------

  private fun installBackNavigation() {
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        dispatchBack()
      }
    })
  }

  private fun dispatchBack() {
    // ① 软键盘开着：Android 惯例是「返回 = 收键盘」，不关层也不退出
    if (imeVisible()) {
      hideIme()
      return
    }

    val webView = appWebView
    if (webView == null) {
      finish()
      return
    }

    // ② 问前端：有没有可以关掉的层（FAB 菜单 / 文件库抽屉 / 后续注册的弹层）
    //    返回 1 = 已消费；0 / null = 没人接管。
    val js = "(() => { try { return (window.__flymdAndroidBack && window.__flymdAndroidBack()) ? 1 : 0 } catch (e) { return 0 } })()"
    webView.evaluateJavascript(js) { raw ->
      val consumed = raw?.trim()?.trim('"') == "1"
      if (consumed) return@evaluateJavascript
      // ③ 文档内还有可回退的浏览历史（点了正文链接之类）就先回退
      if (webView.canGoBack()) {
        webView.goBack()
      } else {
        finish()
      }
    }
  }
}
