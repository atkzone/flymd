//! fork 自有能力的唯一 Tauri 命令入口。
//!
//! 前端用法（与上游 `invoke` 一致）：
//! ```ts
//! invoke('fork_api', { method: 'search.query', payload: { root, query, mode, limit } })
//! ```
//!
//! 方法清单：
//! - `ping`            探活，返回版本与能力
//! - `search.status`   { root } → 索引状态（库里有几条、分词器、上次同步时间）
//! - `search.sync`     { root } → 增量同步（首建/补齐），返回统计
//! - `search.list`     { root, limit } → 索引里的全部文档（替代 listAllFiles 全树遍历）
//! - `search.query`    { root, query, mode: path|content|both, limit } → 命中列表
//! - `search.reindex`  { root, path } → 单文件增量（供未来 file watcher）
//! - `search.forget`   { root } → 丢弃句柄并删除索引库文件
//!
//! 为什么走 spawn_blocking：SQLite 首建索引读盘，放在 UI 线程会卡窗口。

use flymd_core::{Hit, Index, Mode, Status, SyncStats};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

/// 索引句柄缓存：同一 root 复用同一个 SQLite 连接，避免每次开面板都重新 open。
struct Registry {
    /// key = 规范化后的 root 路径（小写、正斜杠）
    indexes: HashMap<String, Index>,
    /// 上次错误（便于 `search.status` 报告"为什么没建起来"）
    last_error: Option<String>,
}

static REGISTRY: OnceLock<Mutex<Registry>> = OnceLock::new();

fn registry() -> &'static Mutex<Registry> {
    REGISTRY.get_or_init(|| {
        Mutex::new(Registry {
            indexes: HashMap::new(),
            last_error: None,
        })
    })
}

/// 规范化 root，作为缓存键；也用于判断"是不是本地路径"
fn norm_root(root: &str) -> String {
    let r = root.trim().replace('\\', "/");
    let r = r.trim_end_matches('/').to_string();
    if cfg!(windows) {
        r.to_lowercase()
    } else {
        r
    }
}

fn is_non_local(root: &str) -> bool {
    let r = root.trim().to_ascii_lowercase();
    r.starts_with("content://")
        || r.starts_with("file://")
        || r.starts_with("http://")
        || r.starts_with("https://")
}

fn root_hash8(root: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(norm_root(root).as_bytes());
    let d = h.finalize();
    let mut out = String::with_capacity(8);
    for b in d.iter().take(4) {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn index_db_path(app: &tauri::AppHandle, root: &str) -> Result<PathBuf, String> {
    use tauri::Manager;
    let base = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("取 app_local_data_dir 失败: {e}"))?;
    Ok(base
        .join("fork")
        .join(format!("search-{}.db", root_hash8(root))))
}

/// 取（或建）指定 root 的索引句柄
fn with_index<T>(
    app: &tauri::AppHandle,
    root: &str,
    f: impl FnOnce(&mut Index) -> Result<T, String>,
) -> Result<T, String> {
    if root.trim().is_empty() {
        return Err("root 为空".to_string());
    }
    if is_non_local(root) {
        return Err(format!(
            "该库路径不是本地文件系统路径，索引不可用: {root}（Android SAF / 远程库请走回退路径）"
        ));
    }
    let p = PathBuf::from(root);
    if !p.is_dir() {
        return Err(format!("库目录不存在: {root}"));
    }
    let key = norm_root(root);
    let mut reg = registry()
        .lock()
        .map_err(|_| "索引注册表锁中毒".to_string())?;

    if !reg.indexes.contains_key(&key) {
        let db = index_db_path(app, root)?;
        match Index::open(&db, &p) {
            Ok(ix) => {
                reg.indexes.insert(key.clone(), ix);
                reg.last_error = None;
            }
            Err(e) => {
                reg.last_error = Some(e.clone());
                return Err(e);
            }
        }
    }
    let ix = reg
        .indexes
        .get_mut(&key)
        .ok_or_else(|| "索引句柄丢失".to_string())?;
    let r = f(ix);
    if let Err(e) = &r {
        reg.last_error = Some(e.clone());
    }
    r
}

fn payload_str(payload: &Value, key: &str) -> String {
    payload
        .get(key)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

fn payload_usize(payload: &Value, key: &str, default: usize) -> usize {
    payload
        .get(key)
        .and_then(|v| v.as_u64())
        .map(|n| n as usize)
        .unwrap_or(default)
}

fn to_json<T: serde::Serialize>(v: &T) -> Result<Value, String> {
    serde_json::to_value(v).map_err(|e| format!("序列化结果失败: {e}"))
}

/// fork 命令总入口：按 `method` 分发，出错统一返回前端可读的中文消息。
#[tauri::command]
pub async fn fork_api(
    app: tauri::AppHandle,
    method: String,
    payload: Value,
) -> Result<Value, String> {
    let m = method.trim().to_string();
    let p = if payload.is_null() { json!({}) } else { payload };

    // 索引/检索都是阻塞 IO，扔到阻塞线程池，别占 UI 主线程
    tauri::async_runtime::spawn_blocking(move || dispatch(&app, &m, &p))
        .await
        .map_err(|e| format!("fork_api 调度失败: {e}"))?
}

fn dispatch(app: &tauri::AppHandle, method: &str, payload: &Value) -> Result<Value, String> {
    match method {
        "ping" => Ok(json!({
            "ok": true,
            "engine": "fork-api",
            "core": env!("CARGO_PKG_VERSION"),
            "methods": [
                "ping", "search.status", "search.sync", "search.list",
                "search.query", "search.reindex", "search.forget"
            ],
        })),

        "search.status" => {
            let root = payload_str(payload, "root");
            with_index(app, &root, |ix| {
                let st: Status = ix.status();
                to_json(&st)
            })
        }

        "search.sync" => {
            let root = payload_str(payload, "root");
            with_index(app, &root, |ix| {
                let st: SyncStats = ix.sync()?;
                to_json(&st)
            })
        }

        "search.list" => {
            let root = payload_str(payload, "root");
            let limit = payload_usize(payload, "limit", 0);
            with_index(app, &root, |ix| {
                let rows = ix.list(limit)?;
                Ok(json!({
                    "count": rows.len(),
                    "files": rows,
                }))
            })
        }

        "search.query" => {
            let root = payload_str(payload, "root");
            let query = payload_str(payload, "query");
            let mode = Mode::parse(&payload_str(payload, "mode"));
            let limit = payload_usize(payload, "limit", 30);
            with_index(app, &root, |ix| {
                let hits: Vec<Hit> = ix.search(&query, mode, limit)?;
                Ok(json!({
                    "count": hits.len(),
                    "mode": format!("{mode:?}"),
                    "hits": hits,
                }))
            })
        }

        "search.reindex" => {
            let root = payload_str(payload, "root");
            let rel = payload_str(payload, "path");
            if rel.is_empty() {
                return Err("path 为空".to_string());
            }
            with_index(app, &root, |ix| Ok(json!({ "updated": ix.reindex_one(&rel)? })))
        }

        "search.forget" => {
            let root = payload_str(payload, "root");
            let key = norm_root(&root);
            let db = index_db_path(app, &root)?;
            {
                let mut reg = registry()
                    .lock()
                    .map_err(|_| "索引注册表锁中毒".to_string())?;
                reg.indexes.remove(&key);
            }
            // 句柄已 drop，SQLite 文件可以删了（WAL 可能存在）
            let mut removed = Vec::new();
            for suffix in ["", "-wal", "-shm"] {
                let p = PathBuf::from(format!("{}{}", db.display(), suffix));
                if p.exists() && std::fs::remove_file(&p).is_ok() {
                    removed.push(p.display().to_string());
                }
            }
            Ok(json!({ "removed": removed }))
        }

        // 尚未实现的 P2P 能力：显式报错，别假装成功
        other if other.starts_with("p2p.") => Err(format!(
            "P2P 能力尚未在本版本实现（method={other}）"
        )),

        other => Err(format!("未知方法: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn norm_root_unifies_separators_and_trailing_slash() {
        let a = norm_root(r"C:\Lib\Notes");
        let b = norm_root("C:/Lib/Notes");
        assert_eq!(a, b, "反斜杠/正斜杠应归一到同一 key");
        assert_eq!(
            norm_root("C:/Lib/Notes/"),
            norm_root("C:/Lib/Notes"),
            "尾斜杠应被裁掉"
        );
        if cfg!(windows) {
            assert_eq!(a, norm_root("c:/lib/NOTES"), "Windows 下大小写应忽略");
        }
    }

    #[test]
    fn hash8_is_stable_and_short() {
        let h1 = root_hash8("C:/Lib/Notes");
        let h2 = root_hash8(r"C:\Lib\Notes");
        assert_eq!(h1, h2, "同一目录不同写法必须落到同一个索引库文件");
        assert_eq!(h1.len(), 8, "hash 长度应为 8 位十六进制");
        assert!(h1.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(h1, root_hash8("C:/Lib/Other"), "不同目录不能撞同一个库");
    }

    #[test]
    fn non_local_roots_are_detected() {
        assert!(is_non_local("content://com.android.providers/document/1"));
        assert!(is_non_local("file:///storage/emulated/0/notes"));
        assert!(is_non_local("HTTP://example.com/lib"));
        assert!(!is_non_local("C:/Lib/Notes"));
        assert!(!is_non_local("/home/u/lib"));
    }

    #[test]
    fn payload_helpers_are_lenient() {
        let p = json!({ "root": "C:/Lib", "limit": 7, "query": "abc" });
        assert_eq!(payload_str(&p, "root"), "C:/Lib");
        assert_eq!(payload_str(&p, "missing"), "");
        assert_eq!(payload_usize(&p, "limit", 30), 7);
        assert_eq!(payload_usize(&p, "missing", 30), 30);
    }
}
