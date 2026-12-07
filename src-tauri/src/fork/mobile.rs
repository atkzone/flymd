//! 移动端（Android）专属能力：SAF 文件访问。
//!
//! 为什么放在 fork 目录：上游 `main.rs` 只留一个挂载点（`mod fork;` 已有），
//! 这里再挂一个 `fork::mobile::android_fs` 命令 + 一个 plugin 注册，冲突面最小。
//!
//! 分工：
//! - Kotlin `com.flymd.saf.SafPlugin` 负责真正的 SAF 调用（ACTION_OPEN_DOCUMENT_TREE、
//!   DocumentsContract 增删改查）。源码在 `src-tauri/mobile/android/`，构建前由
//!   `scripts/android/install-saf-plugin.sh` 同步进 `gen/android`。
//! - 这里负责把它注册成 Tauri 插件，并暴露**单个**命令 `android_fs(method, payload)`
//!   给前端。单入口的理由和 `fork_api` 一样：加方法不用再动 `main.rs`。
//!
//! 前端拿到的路径是虚拟路径 `content://<authority>/tree/<treeDocId>[/<子项名>...]`，
//! 由 `src/core/androidUri.ts` + `src/core/bridgeCore.ts` 负责映射到真实文档 URI ——
//! 真实 URI 里的 document id 是不透明串，前端拼不出来，只能靠 listDir 缓存逐个解析。

use serde_json::{json, Value};

/// Kotlin 插件允许被调用的方法白名单。
///
/// 前端只能通过这些方法名穿透到 Kotlin，避免把 `android_fs` 变成任意反射入口。
pub const SAF_METHODS: &[&str] = &[
  "pickDirectory",
  "pickDocument",
  "createDocument",
  "listDir",
  "stat",
  "exists",
  "readText",
  "writeText",
  "readBytes",
  "writeBytes",
  "createFile",
  "mkdir",
  "remove",
  "rename",
  "persistPermission",
];

/// 方法是否在白名单内（大小写敏感，与 Kotlin `@Command` 方法名一一对应）。
pub fn is_supported_method(method: &str) -> bool {
  SAF_METHODS.iter().any(|m| *m == method)
}

#[cfg(target_os = "android")]
mod android_impl {
  use super::Value;
  use std::sync::OnceLock;
  use tauri::plugin::PluginHandle;

  static SAF_HANDLE: OnceLock<PluginHandle<tauri::Wry>> = OnceLock::new();

  /// 注册 Kotlin 侧 `com.flymd.saf.SafPlugin`。
  ///
  /// 返回类型写死 `Wry`：`Builder` 的泛型不会从 `.plugin()` 调用点反向推导
  /// （实测报 "expected TauriPlugin<R>, found TauriPlugin<Wry>"）。
  pub fn saf_plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("saf")
      .setup(|_app, api| {
        let handle = api.register_android_plugin("com.flymd.saf", "SafPlugin")?;
        let _ = SAF_HANDLE.set(handle);
        Ok(())
      })
      .build()
  }

  /// 转发一次调用到 Kotlin 插件。
  pub fn forward(method: String, payload: Value) -> Result<Value, String> {
    let handle = SAF_HANDLE
      .get()
      .ok_or_else(|| "saf: Kotlin 插件尚未注册（setup 未执行？）".to_string())?;
    handle
      .run_mobile_plugin::<Value>(method, payload)
      .map_err(|e| format!("saf 调用失败: {e}"))
  }
}

#[cfg(target_os = "android")]
pub use android_impl::saf_plugin;

/// 移动端 SAF 单入口命令。
///
/// - `method`  见 [`SAF_METHODS`]
/// - `payload` 直接透传（`{uri}` / `{parentUri,name}` / `{filename,mimeType}` …）
///
/// 用 `spawn_blocking`：`run_mobile_plugin` 内部是阻塞等 Kotlin 回包，而选择器要让用户
/// 在系统文件管理里点半天，绝不能占用 tokio 的 worker。
#[tauri::command]
pub async fn android_fs(method: String, payload: Option<Value>) -> Result<Value, String> {
  let payload = payload.unwrap_or_else(|| json!({}));
  if !is_supported_method(&method) {
    return Err(format!("android_fs: 不支持的方法 `{method}`"));
  }

  #[cfg(target_os = "android")]
  {
    tauri::async_runtime::spawn_blocking(move || android_impl::forward(method, payload))
      .await
      .map_err(|e| format!("saf join error: {e}"))?
  }

  #[cfg(not(target_os = "android"))]
  {
    let _ = (method, payload);
    Err("android_fs 仅在 Android 上可用".to_string())
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  /// Kotlin 真源码（构建前由 scripts/android/install-saf-plugin.sh 同步进 gen/android）。
  /// 用 include_str! 而不用 fs::read：路径写错会直接编译失败，不会静默跳过断言。
  const SAF_KT: &str =
    include_str!("../../mobile/android/app/src/main/java/com/flymd/saf/SafPlugin.kt");

  #[test]
  fn whitelist_and_kotlin_commands_stay_in_sync() {
    // 双向对齐：白名单里每个方法，Kotlin 必须有同名 @Command；
    // Kotlin 里每个 @Command，白名单里也必须有 —— 漏一边就是「真机上莫名不支持」。
    for m in SAF_METHODS {
      assert!(
        SAF_KT.contains(&format!("fun {m}(invoke: Invoke)")),
        "Kotlin 里找不到 @Command 方法: {m}"
      );
    }
    let kotlin_commands = SAF_KT.matches("@Command").count();
    assert_eq!(
      kotlin_commands,
      SAF_METHODS.len(),
      "Kotlin @Command 数量与 Rust 白名单不一致（Kotlin={kotlin_commands}, Rust={}）",
      SAF_METHODS.len()
    );
  }

  #[test]
  fn binary_channel_is_whitelisted() {
    // 二进制保真的前提：这两个方法必须能穿透到 Kotlin，否则图片/PDF 会退回文本通道被烧坏。
    assert!(is_supported_method("readBytes"));
    assert!(is_supported_method("writeBytes"));
    assert!(SAF_KT.contains("Base64.NO_WRAP"), "readBytes 必须用无换行 base64");
  }

  #[test]
  fn whitelist_covers_every_kotlin_command() {
    // 与 SafPlugin.kt 的 @Command 方法逐一对应；少一个就会有功能在真机上莫名其妙失败。
    for m in [
      "pickDirectory",
      "pickDocument",
      "createDocument",
      "listDir",
      "stat",
      "exists",
      "readText",
      "writeText",
      "readBytes",
      "writeBytes",
      "createFile",
      "mkdir",
      "remove",
      "rename",
      "persistPermission",
    ] {
      assert!(is_supported_method(m), "白名单缺方法: {m}");
    }
    assert_eq!(SAF_METHODS.len(), 15, "新增方法要同步更新这条断言");
  }

  #[test]
  fn rejects_unknown_and_case_mismatched() {
    assert!(!is_supported_method("execShell"));
    assert!(!is_supported_method("listdir"), "方法名大小写必须严格匹配 Kotlin");
    assert!(!is_supported_method(""));
  }

  #[test]
  fn concrete_command_rejects_unknown_method_before_platform_check() {
    // 桌面构建下也要先做白名单校验：未知方法必须给出「不支持的方法」，而不是平台错误，
    // 这样前端拼错方法名能立刻看出来，不会被 "仅在 Android 可用" 掩盖。
    let err = tauri::async_runtime::block_on(android_fs("nope".into(), None)).unwrap_err();
    assert!(err.contains("不支持的方法"), "实际错误: {err}");
  }
}
