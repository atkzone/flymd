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
//! - `search.drop`     { root, paths: [relPath] } → 精确删掉若干条目（幽灵条目清理）
//! - `search.sweep`    { root, keep_days, dry_run } → 清理已过期（久未访问）的索引库文件
//! - `search.forget`   { root } → 丢弃句柄并删除索引库文件
//!
//! 为什么走 spawn_blocking：SQLite 首建索引读盘，放在 UI 线程会卡窗口。

use flymd_core::{Hit, Index, Mode, PushDoc, Status, SyncStats};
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

/// 库根路径能走哪条索引通道
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RootMode {
    /// 本机目录：Rust 自己 walk + 读正文（`search.sync`）
    Local,
    /// SAF 树（`content://`）：Rust 没法直读，正文必须由前端 `search.push` 推过来
    Pushed,
}

/// 索引通道判定 + 可读性校验。
///
/// `content://` 单独放行（Android 的库全是这个形态）；`file://` / `http(s)://` 仍然拒绝 ——
/// 它们既不是 Rust 能 walk 的目录，也不是前端能读正文的 SAF 树，属于「看上去能建、实际建空」
/// 的伪支持，早报错比晚回退好。
fn root_mode(root: &str) -> Result<RootMode, String> {
    let r = root.trim();
    if r.is_empty() {
        return Err("root 为空".to_string());
    }
    let lower = r.to_ascii_lowercase();
    if lower.starts_with("content://") {
        return Ok(RootMode::Pushed);
    }
    if lower.starts_with("file://") || lower.starts_with("http://") || lower.starts_with("https://") {
        return Err(format!("该库路径不支持索引（远程/URL 库请走回退路径）: {r}"));
    }
    if !PathBuf::from(r).is_dir() {
        return Err(format!("库目录不存在: {r}"));
    }
    Ok(RootMode::Local)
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
    Ok(fork_db_dir(app)?.join(format!("search-{}.db", root_hash8(root))))
}

/// 索引库文件所在目录（`app_local_data_dir/fork`）
fn fork_db_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let base = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("取 app_local_data_dir 失败: {e}"))?;
    Ok(base.join("fork"))
}

/// 取（或建）指定 root 的索引句柄
fn with_index<T>(
    app: &tauri::AppHandle,
    root: &str,
    f: impl FnOnce(&mut Index) -> Result<T, String>,
) -> Result<T, String> {
    let mode = root_mode(root)?;
    // SAF 树的 root 只是个字符串（索引键 + abs_path 拼接前缀），不存在「目录必须存在」这回事
    let root_path = PathBuf::from(root.trim());
    if mode == RootMode::Local && !root_path.is_dir() {
        return Err(format!("库目录不存在: {root}"));
    }
    let key = norm_root(root);
    let mut reg = registry()
        .lock()
        .map_err(|_| "索引注册表锁中毒".to_string())?;

    if !reg.indexes.contains_key(&key) {
        let db = index_db_path(app, root)?;
        match Index::open(&db, &root_path) {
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

/// 相对路径归一：反斜杠转正斜杠、折叠重复斜杠、去掉首尾斜杠与 `./`。
///
/// 与 core 的 `norm_rel` 同规则。`search.drop` 必须先归一：前端从绝对路径剥出来的 rel
/// 可能是 `a\b.md` 或 `/a//b.md`，不归一就成了「另一条条目」，删不掉 → 幽灵永远在。
fn norm_rel_path(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev_slash = false;
    for ch in s.trim().replace('\\', "/").chars() {
        if ch == '/' {
            if prev_slash {
                continue;
            }
            prev_slash = true;
        } else {
            prev_slash = false;
        }
        out.push(ch);
    }
    let out = out.trim_start_matches('/').to_string();
    out.strip_prefix("./").map(|s| s.to_string()).unwrap_or(out)
}

/// 过期索引库判定：久未访问（mtime 早于 keep_days）且不是正在用的库才删。
///
/// `keep_days` 由调用方给，这里兜底最小 1 天 —— 传 0 的语义是「全清」，
/// 那会连另一个用户还没切换回去的库一起删掉，代价（下次全量重建）远大于收益。
fn should_sweep_db(db_mtime_ms: u64, now_ms: u64, keep_days: u64, is_protected: bool) -> bool {
    if is_protected {
        return false;
    }
    let keep_ms = keep_days.max(1).saturating_mul(86_400_000);
    now_ms.saturating_sub(db_mtime_ms) > keep_ms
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
            // 完整版号（1.4.5.Modify26120702）：Cargo.toml 里只能是 semver 基线，
            // 后缀由 build.rs 从仓库根 VERSION 注入，出问题时一眼能对上是哪个构建。
            "full": option_env!("FLYMD_FULL_VERSION").unwrap_or(env!("CARGO_PKG_VERSION")),
            "methods": [
                "ping", "search.status", "search.sync", "search.list",
                "search.query", "search.push", "search.reindex", "search.drop",
                "search.sweep", "search.forget"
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
            if root_mode(&root)? == RootMode::Pushed {
                return Err(
                    "该库是 SAF 树（content://），Rust 侧无法直读：请由客户端读正文后用 search.push"
                        .to_string(),
                );
            }
            with_index(app, &root, |ix| {
                let st: SyncStats = ix.sync()?;
                to_json(&st)
            })
        }

        "search.push" => {
            let root = payload_str(payload, "root");
            // full=true 表示这批是全量快照（名单外的条目会被删）
            let full = payload.get("full").and_then(|v| v.as_bool()).unwrap_or(false);
            let docs: Vec<PushDoc> = match payload.get("docs") {
                Some(Value::Array(arr)) => arr
                    .iter()
                    .map(|v| serde_json::from_value::<PushDoc>(v.clone()))
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|e| format!("docs 解析失败: {e}"))?,
                Some(Value::Null) | None => return Err("docs 必须是数组".to_string()),
                Some(_) => return Err("docs 必须是数组".to_string()),
            };
            with_index(app, &root, move |ix| {
                let st = ix.push_batch(docs, full)?;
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
            if root_mode(&root)? == RootMode::Pushed {
                // Rust 读不到 SAF 文件：若放行，reindex_one 会走「文件不存在 ⇒ forget」，
                // 把刚读过的条目从索引里删掉（静默丢结果，比报错难查得多）。
                return Err(
                    "该库是 SAF 树（content://）：单文件刷新请用 search.push 只推这一条".to_string(),
                );
            }
            with_index(app, &root, |ix| Ok(json!({ "updated": ix.reindex_one(&rel)? })))
        }

        "search.drop" => {
            let root = payload_str(payload, "root");
            let rels: Vec<String> = match payload.get("paths") {
                Some(Value::Array(arr)) => arr
                    .iter()
                    .filter_map(|v| v.as_str())
                    .map(norm_rel_path)
                    .filter(|s| !s.is_empty())
                    .collect(),
                Some(Value::Null) | None => return Err("paths 必须是数组".to_string()),
                Some(_) => return Err("paths 必须是数组".to_string()),
            };
            if rels.is_empty() {
                return Ok(json!({ "dropped": 0, "missing": 0, "doc_count": 0 }));
            }
            with_index(app, &root, move |ix| {
                let (dropped, missing) = ix.forget_many(rels)?;
                Ok(json!({
                    "dropped": dropped,
                    "missing": missing,
                    "doc_count": ix.status().doc_count,
                }))
            })
        }

        "search.sweep" => {
            let root = payload_str(payload, "root");
            let keep_days = payload_usize(payload, "keep_days", 30) as u64;
            let dry = payload
                .get("dry_run")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);

            let dir = fork_db_dir(app)?;
            if !dir.is_dir() {
                return Ok(json!({ "removed": [], "kept": 0, "freed_bytes": 0, "dry_run": dry }));
            }

            // 正在用的库一律不删：当前 root + 注册表里还持有句柄的全部 root。
            // 删掉一个活着的句柄底下的文件，下一次查询就是「索引损坏」。
            let mut protected: std::collections::HashSet<String> = std::collections::HashSet::new();
            if !root.trim().is_empty() {
                protected.insert(format!("search-{}.db", root_hash8(&root)));
            }
            if let Ok(reg) = registry().lock() {
                for key in reg.indexes.keys() {
                    protected.insert(format!("search-{}.db", root_hash8(key)));
                }
            }

            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);

            // 先按「库」聚合（主库 + -wal/-shm）：按文件删会留下孤儿 -wal，
            // 主库重建时可被 SQLite 当作历史日志回放（等于把删掉的索引又装回去）。
            let mut dbs: Vec<(String, u64, u64)> = Vec::new();
            let rd = std::fs::read_dir(&dir).map_err(|e| format!("读索引目录失败: {e}"))?;
            for ent in rd.flatten() {
                let name = ent.file_name().to_string_lossy().to_string();
                if !name.starts_with("search-") || !name.ends_with(".db") {
                    continue;
                }
                let mut newest = 0u64;
                let mut bytes = 0u64;
                for suffix in ["", "-wal", "-shm"] {
                    let p = dir.join(format!("{name}{suffix}"));
                    if let Ok(md) = std::fs::metadata(&p) {
                        bytes = bytes.saturating_add(md.len());
                        if let Ok(t) = md.modified() {
                            let ms = t
                                .duration_since(std::time::UNIX_EPOCH)
                                .map(|d| d.as_millis() as u64)
                                .unwrap_or(0);
                            newest = newest.max(ms);
                        }
                    }
                }
                dbs.push((name, newest, bytes));
            }

            let mut removed: Vec<String> = Vec::new();
            let mut kept = 0usize;
            let mut freed = 0u64;
            for (name, mtime, bytes) in dbs {
                if !should_sweep_db(mtime, now_ms, keep_days, protected.contains(&name)) {
                    kept += 1;
                    continue;
                }
                if !dry {
                    for suffix in ["", "-wal", "-shm"] {
                        let p = dir.join(format!("{name}{suffix}"));
                        if p.exists() {
                            let _ = std::fs::remove_file(&p);
                        }
                    }
                }
                removed.push(name);
                freed = freed.saturating_add(bytes);
            }
            removed.sort();
            Ok(json!({
                "removed": removed,
                "kept": kept,
                "freed_bytes": freed,
                "dry_run": dry,
            }))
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
    fn root_mode_routes_saf_to_push_and_rejects_urls() {
        // Android SAF 树：必须在 Rust 侧放行（否则搜索面板永远回退到全树遍历）
        assert_eq!(
            root_mode("content://com.android.externalstorage.documents/tree/primary%3ANotes"),
            Ok(RootMode::Pushed)
        );
        assert_eq!(
            root_mode("  CONTENT://provider/tree/x  "),
            Ok(RootMode::Pushed),
            "协议名大小写不敏感"
        );
        // 远程 / URL 库：既不能 walk 也不能推，明确拒绝而不是建个空索引
        assert!(root_mode("file:///storage/emulated/0/notes").is_err());
        assert!(root_mode("HTTP://example.com/lib").is_err());
        // 空 root 与不存在的本地目录都要报错
        assert!(root_mode("   ").is_err());
        assert!(root_mode("C:/definitely/not/here").is_err());
        // 真实存在的目录走 Local
        let tmp = std::env::temp_dir();
        assert_eq!(root_mode(&tmp.to_string_lossy()), Ok(RootMode::Local));
    }

    #[test]
    fn pushed_root_gets_its_own_index_db_key() {
        let a = root_hash8("content://provider/tree/primary%3ANotes");
        let b = root_hash8("content://provider/tree/primary%3AOther");
        assert_ne!(a, b, "两个不同的 SAF 库不能共用同一个索引文件");
        assert_eq!(root_hash8("content://provider/tree/primary%3ANotes/"), a, "尾斜杠归一");
    }

    #[test]
    fn payload_helpers_are_lenient() {
        let p = json!({ "root": "C:/Lib", "limit": 7, "query": "abc" });
        assert_eq!(payload_str(&p, "root"), "C:/Lib");
        assert_eq!(payload_str(&p, "missing"), "");
        assert_eq!(payload_usize(&p, "limit", 30), 7);
        assert_eq!(payload_usize(&p, "missing", 30), 30);
    }

    #[test]
    fn norm_rel_path_matches_core_rules() {
        assert_eq!(norm_rel_path("a/b.md"), "a/b.md");
        assert_eq!(norm_rel_path(r"a\b.md"), "a/b.md", "反斜杠要归一，否则删不掉");
        assert_eq!(norm_rel_path("/a//b///c.md"), "a/b/c.md");
        assert_eq!(norm_rel_path("./x.md"), "x.md");
        assert_eq!(norm_rel_path("  spaced.md  "), "spaced.md");
        assert_eq!(norm_rel_path("   "), "");
    }

    #[test]
    fn sweep_protects_live_db_and_keeps_recent_ones() {
        let day = 86_400_000u64;
        let now = 100 * day;
        assert!(!should_sweep_db(now - 90 * day, now, 30, true), "正在用的库哪怕是老古董也不能删");
        assert!(should_sweep_db(now - 31 * day, now, 30, false), "超过 30 天没动过 → 清");
        assert!(!should_sweep_db(now - 29 * day, now, 30, false), "29 天还在保留期内");
        assert!(!should_sweep_db(now - 2 * day, now, 30, false));
        // keep_days 传 0 不能变成「清空所有历史库」：兜底最小 1 天
        assert!(!should_sweep_db(now - day / 2, now, 0, false), "半天没动过，兜底 1 天内不清");
        assert!(should_sweep_db(now - 2 * day, now, 0, false), "2 天没动过就该清（兜底 1 天）");
        assert!(should_sweep_db(now - 3 * day, now, 1, false), "1 天保留期之外 → 清");
    }
}
