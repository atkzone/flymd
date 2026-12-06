//! 跨平台"移到回收站"。
//!
//! 桌面端走 `trash` crate（Windows 回收站 / macOS 废纸篓 / Linux FDO Trash）。
//! Android 没有回收站语义（SAF 只提供删除），这里**明确报不支持**，
//! 不做"悄悄直接删"的降级——那会让用户以为还能恢复。

#[cfg(not(target_os = "android"))]
pub fn move_to_trash(path: &str) -> Result<(), String> {
    trash::delete(path).map_err(|e| format!("move_to_trash error: {e}"))
}

#[cfg(target_os = "android")]
pub fn move_to_trash(_path: &str) -> Result<(), String> {
    Err("Android 不提供回收站，请直接删除".to_string())
}

#[cfg(test)]
mod tests {
    #[cfg(not(target_os = "android"))]
    #[test]
    fn missing_path_errors_without_deleting() {
        let ghost = std::env::temp_dir().join("flymd-core-trash-ghost-not-exist");
        assert!(!ghost.exists());
        assert!(super::move_to_trash(ghost.to_str().unwrap()).is_err());
    }

    #[cfg(target_os = "android")]
    #[test]
    fn android_reports_unsupported() {
        let err = super::move_to_trash("/tmp/whatever").unwrap_err();
        assert!(err.contains("回收站"), "错误信息应说明不支持回收站: {err}");
    }
}
