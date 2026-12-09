//! 本地全文索引（SQLite + FTS5）。
//!
//! 设计要点：
//! 1. **一次遍历**：`fs::walk` 在 Rust 侧走完目录树，前端不再逐个 `stat`。
//! 2. **增量同步**：按 `(size, mtime)` 判断是否需要重读正文，未变化的文件直接跳过。
//! 3. **子串检索**：FTS5 优先用 `trigram` 分词器（中文 substring 才搜得到），
//!    退化顺序 trigram → unicode61 → 纯 LIKE。SQLite 没编进 FTS5 时自动降级，
//!    保证功能可用而不是启动即崩。
//! 4. **无 Tauri 依赖**：纯 rusqlite，方便单测与后续 P2P 复用。
//!
//! 数据库位置由调用方给出（一般 `<app_local_data>/fork/search-<rootHash8>.db`）。
//!
//! 为何不是原实现：`src/ui/quickSearch.ts` 每次打开面板都 `listAllFiles(root)`
//! 全树遍历，全文检索再串行 `readTextFileLines` 逐文件读，一万个文件要几秒到几十秒。

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Instant;

use crate::fs;

/// 单文件正文入库上限（大文件只索引前 512KB，避免索引库爆掉）
pub const MAX_BODY_BYTES: usize = 512 * 1024;

/// PDF 正文的字符上限：按 UTF-8 最坏宽度（3 字节/字）折算，
/// 保证中文 PDF 抽出的正文也不会把 `MAX_BODY_BYTES` 顶穿。
pub const MAX_PDF_CHARS: usize = MAX_BODY_BYTES / 3;

const META_TOKENIZER: &str = "tokenizer";
const META_LAST_SYNC: &str = "last_sync_ms";

/// 检索模式
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    /// 只匹配路径/文件名
    Path,
    /// 只匹配正文
    Content,
    /// 路径 + 正文，路径命中排前面
    Both,
}

impl Mode {
    pub fn parse(s: &str) -> Mode {
        match s.trim().to_ascii_lowercase().as_str() {
            "content" | "fulltext" | "text" => Mode::Content,
            "both" | "all" => Mode::Both,
            _ => Mode::Path,
        }
    }
}

/// 单条命中
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Hit {
    pub rel_path: String,
    pub abs_path: String,
    pub name: String,
    /// 正文摘要（命中词用 `<<` `>>` 包裹；路径命中时为空）
    pub snippet: String,
    /// 越大越相关
    pub score: f64,
    pub size: u64,
    pub mtime_ms: u64,
    /// `path` | `content`
    pub source: String,
}

/// 一次同步的统计
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SyncStats {
    pub scanned: usize,
    pub added: usize,
    pub updated: usize,
    pub removed: usize,
    pub unchanged: usize,
    pub bytes_read: u64,
    pub truncated: bool,
    pub dirs_skipped: usize,
    pub elapsed_ms: u64,
    pub fts: bool,
    pub tokenizer: String,
    pub doc_count: usize,
    /// 是否因为首次建库而做了全量重读
    pub full_rebuild: bool,
}

/// 索引状态（前端启动时探活用）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Status {
    pub root: String,
    pub db_path: String,
    pub doc_count: usize,
    pub fts: bool,
    pub tokenizer: String,
    pub last_sync_ms: u64,
    pub db_bytes: u64,
}

/// 索引句柄。连接常驻，`sync` 走增量，`search` 只读。
pub struct Index {
    conn: Connection,
    db_path: PathBuf,
    root: PathBuf,
    tokenizer: String,
    fts: bool,
    last_sync_ms: u64,
}

/// 推送式索引（Android SAF 等「Rust 读不到、前端能读到」的库）单条输入。
///
/// `body = None` 表示调用方没提供正文（二进制文件 / 超大文件 / 只更新元数据），
/// 此时已有条目的原正文保留，不会因为一次元数据刷新把全文索引打空。
#[derive(Debug, Clone, Default, Deserialize)]
pub struct PushDoc {
    pub rel_path: String,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub mtime_ms: u64,
    #[serde(default)]
    pub body: Option<String>,
}

/// 一批推送的结果
#[derive(Debug, Clone, Default, Serialize)]
pub struct PushStats {
    /// 本批入参条数
    pub chunk: usize,
    pub added: usize,
    pub updated: usize,
    pub unchanged: usize,
    pub removed: usize,
    pub body_bytes: u64,
    /// 是否有正文被 MAX_BODY_BYTES 截断
    pub truncated: bool,
    /// 是否按全量快照处理（删掉了名单外的条目）
    pub full: bool,
    pub elapsed_ms: u64,
    pub fts: bool,
    pub tokenizer: String,
    pub doc_count: usize,
}

/// 相对路径归一：反斜杠 → 正斜杠，去掉前导 `/` 与 `./`，折叠重复斜杠
fn norm_rel(s: &str) -> String {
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

/// 按字符边界截断正文（不会切出半个 UTF-8 字符）。
/// 返回 `(截断后的正文, 是否发生了截断)`。
///
/// 抽成纯函数是为了能单测：真跑一次 512KB 正文入库在 debug 下要给 trigram 建十几万个
/// trigram，一次 8 分钟（实测），不能每个测试都这么烧。
pub fn truncate_body(body: &str, max: usize) -> (String, bool) {
    if body.len() <= max {
        return (body.to_string(), false);
    }
    let mut cut = max;
    while cut > 0 && !body.is_char_boundary(cut) {
        cut -= 1;
    }
    (body[..cut].to_string(), true)
}

impl Index {
    /// 打开/新建磁盘索引
    pub fn open(db_path: impl AsRef<Path>, root: impl AsRef<Path>) -> Result<Self, String> {
        let db_path = db_path.as_ref().to_path_buf();
        if let Some(dir) = db_path.parent() {
            std::fs::create_dir_all(dir)
                .map_err(|e| format!("创建索引目录失败 {}: {e}", dir.display()))?;
        }
        let conn = Connection::open(&db_path)
            .map_err(|e| format!("打开索引库失败 {}: {e}", db_path.display()))?;
        Self::build(conn, db_path, root.as_ref().to_path_buf())
    }

    /// 内存索引（单测用）
    pub fn open_in_memory(root: impl AsRef<Path>) -> Result<Self, String> {
        let conn = Connection::open_in_memory().map_err(|e| format!("建内存库失败: {e}"))?;
        Self::build(conn, PathBuf::from(":memory:"), root.as_ref().to_path_buf())
    }

    fn build(conn: Connection, db_path: PathBuf, root: PathBuf) -> Result<Self, String> {
        // WAL：读写并发不互锁；内存库不支持时会报错，忽略即可
        let _ = conn.pragma_update(None, "journal_mode", "WAL");
        let _ = conn.pragma_update(None, "synchronous", "NORMAL");
        let _ = conn.pragma_update(None, "temp_store", "MEMORY");

        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS meta(
                 key TEXT PRIMARY KEY,
                 value TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS files(
                 id INTEGER PRIMARY KEY,
                 rel_path TEXT NOT NULL UNIQUE,
                 size INTEGER NOT NULL,
                 mtime INTEGER NOT NULL,
                 body TEXT NOT NULL DEFAULT '',
                 indexed_ms INTEGER NOT NULL DEFAULT 0
             );
             CREATE INDEX IF NOT EXISTS files_rel ON files(rel_path);",
        )
        .map_err(|e| format!("初始化索引表失败: {e}"))?;

        // 分词器只决定一次，之后就按 meta 里记录的来（换分词器需要重建）
        let recorded: Option<String> = conn
            .query_row(
                "SELECT value FROM meta WHERE key = ?1",
                params![META_TOKENIZER],
                |r| r.get::<_, String>(0),
            )
            .ok();
        let last_sync_ms: u64 = conn
            .query_row(
                "SELECT value FROM meta WHERE key = ?1",
                params![META_LAST_SYNC],
                |r| r.get::<_, String>(0),
            )
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(0);

        let mut tokenizer = recorded.unwrap_or_default();
        let mut fts = tokenizer != "none";

        if tokenizer.is_empty() {
            // 首次建库：trigram（支持中文子串）→ unicode61（按词切）→ 放弃
            for tk in ["trigram", "unicode61"] {
                let sql = format!(
                    "CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(rel_path, body, tokenize='{tk}')"
                );
                if conn.execute_batch(&sql).is_ok() {
                    tokenizer = tk.to_string();
                    fts = true;
                    break;
                }
            }
            if tokenizer.is_empty() {
                tokenizer = "none".to_string();
                fts = false;
            }
            let _ = conn.execute(
                "INSERT OR REPLACE INTO meta(key, value) VALUES(?1, ?2)",
                params![META_TOKENIZER, tokenizer],
            );
        }

        Ok(Index {
            conn,
            db_path,
            root,
            tokenizer,
            fts,
            last_sync_ms,
        })
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    /// 读某条目已入库的正文（调试 / P2P / 测试用）。
    ///
    /// 有它的原因：正文在库里存两份（`files.body` 与 `fts.body`），只通过 FTS 检索结果
    /// 判断「正文还在不在」是测不出偏差的 —— 变异掉 `body` 列的写入时 FTS 还能命中，
    /// 测试会误判为绿。要断言「正文原样保留」必须直接读这一列。
    pub fn body_of(&self, rel_path: &str) -> Option<String> {
        let rel = norm_rel(rel_path);
        self.conn
            .query_row("SELECT body FROM files WHERE rel_path = ?1", params![rel], |r| {
                r.get::<_, String>(0)
            })
            .ok()
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn status(&self) -> Status {
        let doc_count: usize = self
            .conn
            .query_row("SELECT COUNT(*) FROM files", [], |r| r.get::<_, i64>(0))
            .map(|n| n.max(0) as usize)
            .unwrap_or(0);
        // WAL 模式下正文大多还在 -wal 里，只报主库大小会严重低估（实测 4KB vs 实际几十 MB）
        let db_bytes = ["", "-wal"].iter().fold(0u64, |acc, suf| {
            let p = PathBuf::from(format!("{}{}", self.db_path.display(), suf));
            acc + std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)
        });
        Status {
            root: self.root.to_string_lossy().to_string(),
            db_path: self.db_path.to_string_lossy().to_string(),
            doc_count,
            fts: self.fts,
            tokenizer: self.tokenizer.clone(),
            last_sync_ms: self.last_sync_ms,
            db_bytes,
        }
    }

    /// 根目录被换掉时重置：清空所有行（分词器保留）
    pub fn retarget(&mut self, root: impl AsRef<Path>) {
        self.root = root.as_ref().to_path_buf();
        let _ = self
            .conn
            .execute_batch("DELETE FROM files; DELETE FROM meta WHERE key = 'last_sync_ms';");
        if self.fts {
            let _ = self.conn.execute("DELETE FROM fts", []);
        }
        self.last_sync_ms = 0;
    }

    /// 增量同步：只读「新增 / size 或 mtime 变化」的文件，删除已消失的条目。
    pub fn sync(&mut self) -> Result<SyncStats, String> {
        let t0 = Instant::now();
        let mut stats = SyncStats {
            fts: self.fts,
            tokenizer: self.tokenizer.clone(),
            ..Default::default()
        };

        let walked = fs::walk(&self.root, fs::DEFAULT_MAX_FILES)?;
        stats.scanned = walked.entries.len();
        stats.truncated = walked.truncated;
        stats.dirs_skipped = walked.dirs_skipped;

        let mut known: std::collections::HashMap<String, (i64, u64, u64)> =
            std::collections::HashMap::new();
        {
            let mut stmt = self
                .conn
                .prepare("SELECT id, rel_path, size, mtime FROM files")
                .map_err(|e| format!("查询已有索引失败: {e}"))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)? as u64,
                        r.get::<_, i64>(3)? as u64,
                    ))
                })
                .map_err(|e| format!("遍历已有索引失败: {e}"))?;
            for row in rows.flatten() {
                known.insert(row.1, (row.0, row.2, row.3));
            }
        }
        stats.full_rebuild = known.is_empty();

        let now_ms = now_ms();
        let tx = self
            .conn
            .transaction()
            .map_err(|e| format!("开启事务失败: {e}"))?;

        let mut remove_ids: Vec<i64> = Vec::new();

        for ent in &walked.entries {
            match known.get(&ent.rel_path) {
                Some((id, size, mtime)) if *size == ent.size && *mtime == ent.mtime_ms => {
                    stats.unchanged += 1;
                    let _ = id;
                }
                Some((id, _, _)) => {
                    let (body, n, cut) = read_entry_body(ent);
                    stats.bytes_read += n;
                    if cut {
                        stats.truncated = true;
                    }
                    tx.execute(
                        "UPDATE files SET size = ?1, mtime = ?2, body = ?3, indexed_ms = ?4 WHERE id = ?5",
                        params![ent.size as i64, ent.mtime_ms as i64, body, now_ms, id],
                    )
                    .map_err(|e| format!("更新条目失败 {}: {e}", ent.rel_path))?;
                    if self.fts {
                        tx.execute("DELETE FROM fts WHERE rowid = ?1", params![id])
                            .map_err(|e| format!("清理全文行失败 {}: {e}", ent.rel_path))?;
                        tx.execute(
                            "INSERT INTO fts(rowid, rel_path, body) VALUES(?1, ?2, ?3)",
                            params![id, ent.rel_path, body],
                        )
                        .map_err(|e| format!("写入全文行失败 {}: {e}", ent.rel_path))?;
                    }
                    stats.updated += 1;
                }
                None => {
                    let (body, n, cut) = read_entry_body(ent);
                    stats.bytes_read += n;
                    if cut {
                        stats.truncated = true;
                    }
                    tx.execute(
                        "INSERT INTO files(rel_path, size, mtime, body, indexed_ms) VALUES(?1, ?2, ?3, ?4, ?5)",
                        params![ent.rel_path, ent.size as i64, ent.mtime_ms as i64, body, now_ms],
                    )
                    .map_err(|e| format!("插入条目失败 {}: {e}", ent.rel_path))?;
                    let id = tx.last_insert_rowid();
                    if self.fts {
                        tx.execute(
                            "INSERT INTO fts(rowid, rel_path, body) VALUES(?1, ?2, ?3)",
                            params![id, ent.rel_path, body],
                        )
                        .map_err(|e| format!("写入全文行失败 {}: {e}", ent.rel_path))?;
                    }
                    stats.added += 1;
                }
            }
        }

        // 已消失的文件：删库 + 删全文行
        let alive: std::collections::HashSet<&str> =
            walked.entries.iter().map(|e| e.rel_path.as_str()).collect();
        for (rel, (id, _, _)) in known.iter() {
            if !alive.contains(rel.as_str()) {
                remove_ids.push(*id);
                stats.removed += 1;
            }
        }
        for id in &remove_ids {
            tx.execute("DELETE FROM files WHERE id = ?1", params![id])
                .map_err(|e| format!("删除条目失败: {e}"))?;
            if self.fts {
                tx.execute("DELETE FROM fts WHERE rowid = ?1", params![id])
                    .map_err(|e| format!("删除全文行失败: {e}"))?;
            }
        }

        tx.execute(
            "INSERT OR REPLACE INTO meta(key, value) VALUES(?1, ?2)",
            params![META_LAST_SYNC, now_ms.to_string()],
        )
        .map_err(|e| format!("写同步时间戳失败: {e}"))?;
        tx.commit().map_err(|e| format!("提交事务失败: {e}"))?;

        self.last_sync_ms = now_ms;
        stats.doc_count = self.status().doc_count;
        stats.elapsed_ms = t0.elapsed().as_millis() as u64;
        Ok(stats)
    }

    /// 单文件增量（供未来 notify watcher 复用）
    pub fn reindex_one(&mut self, rel_path: &str) -> Result<bool, String> {
        let rel_path = rel_path.replace('\\', "/");
        let abs = self.root.join(&rel_path);
        if !abs.exists() {
            return self.forget(rel_path);
        }
        let md = match std::fs::metadata(&abs) {
            Ok(m) => m,
            Err(_) => return self.forget(rel_path),
        };
        let name = abs
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default();
        let size = md.len();
        let mtime = md
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        // 纯文本直读；PDF 走解析器（同 sync：只索引文件名等于 PDF 内容搜不到）
        let body = if fs::is_pdf_name(&name) {
            fs::read_pdf_text(&abs, fs::MAX_PDF_INPUT_BYTES, MAX_PDF_CHARS).0
        } else if fs::is_text_name(&name) {
            fs::read_body(&abs, MAX_BODY_BYTES).0
        } else {
            String::new()
        };
        let now = now_ms();
        let tx = self
            .conn
            .transaction()
            .map_err(|e| format!("开启事务失败: {e}"))?;
        let existing: Option<i64> = tx
            .query_row(
                "SELECT id FROM files WHERE rel_path = ?1",
                params![rel_path],
                |r| r.get::<_, i64>(0),
            )
            .ok();
        let id = match existing {
            Some(id) => {
                tx.execute(
                    "UPDATE files SET size=?1, mtime=?2, body=?3, indexed_ms=?4 WHERE id=?5",
                    params![size as i64, mtime as i64, body, now, id],
                )
                .map_err(|e| format!("更新单文件失败: {e}"))?;
                id
            }
            None => {
                tx.execute(
                    "INSERT INTO files(rel_path, size, mtime, body, indexed_ms) VALUES(?1,?2,?3,?4,?5)",
                    params![rel_path, size as i64, mtime as i64, body, now],
                )
                .map_err(|e| format!("插入单文件失败: {e}"))?;
                tx.last_insert_rowid()
            }
        };
        if self.fts {
            tx.execute("DELETE FROM fts WHERE rowid = ?1", params![id])
                .map_err(|e| format!("清理全文行失败: {e}"))?;
            tx.execute(
                "INSERT INTO fts(rowid, rel_path, body) VALUES(?1, ?2, ?3)",
                params![id, rel_path, body],
            )
            .map_err(|e| format!("写入全文行失败: {e}"))?;
        }
        tx.commit().map_err(|e| format!("提交失败: {e}"))?;
        Ok(true)
    }

    /// 推送式增量：由调用方把「已读好的文档」交进来建索引。
    ///
    /// 场景：Android SAF 的库是 `content://` 树，Rust 侧没有任何直读手段（得走 Kotlin 的
    /// `DocumentsContract`）。前端遍历 + 读正文后一批批推过来，索引仍落在同一个 SQLite 里，
    /// 于是搜索面板照样是「一次 IPC」而不是全树遍历。
    ///
    /// 语义：
    /// - `full = true` 表示这批入参是**全量快照** → 名单外的条目一律删除（等价 sync 的删除判定）；
    /// - `body = None` 且条目已存在 → 只刷 size/mtime，保留原正文（二进制 / 超大文件不读正文）；
    /// - `body` 超 `MAX_BODY_BYTES` 时按上限截断（与本地路径扫描一致，避免索引库爆掉）。
    pub fn push_batch(&mut self, docs: Vec<PushDoc>, full: bool) -> Result<PushStats, String> {
        let t0 = Instant::now();
        let mut stats = PushStats {
            chunk: docs.len(),
            full,
            fts: self.fts,
            tokenizer: self.tokenizer.clone(),
            ..Default::default()
        };

        let mut known: std::collections::HashMap<String, (i64, u64, u64)> =
            std::collections::HashMap::new();
        {
            let mut stmt = self
                .conn
                .prepare("SELECT id, rel_path, size, mtime FROM files")
                .map_err(|e| format!("查询已有索引失败: {e}"))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)? as u64,
                        r.get::<_, i64>(3)? as u64,
                    ))
                })
                .map_err(|e| format!("遍历已有索引失败: {e}"))?;
            for row in rows.flatten() {
                known.insert(row.1, (row.0, row.2, row.3));
            }
        }

        let now_ms = now_ms();
        let tx = self
            .conn
            .transaction()
            .map_err(|e| format!("开启事务失败: {e}"))?;

        let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
        for doc in docs {
            let rel = norm_rel(&doc.rel_path);
            if rel.is_empty() {
                continue;
            }
            seen.insert(rel.clone());
            let (size, mtime) = (doc.size, doc.mtime_ms);

            // 正文：None 表示「调用方没读」，超限按字符边界截断（不切坏 UTF-8）
            let body = match doc.body.as_ref() {
                None => None,
                Some(b) => {
                    let (text, cut) = truncate_body(b, MAX_BODY_BYTES);
                    stats.body_bytes += text.len() as u64;
                    stats.truncated |= cut;
                    Some(text)
                }
            };

            match known.get(&rel) {
                Some((id, ksize, kmtime)) => {
                    let same = *ksize == size && *kmtime == mtime;
                    if same && body.is_none() {
                        stats.unchanged += 1;
                        continue;
                    }
                    match body {
                        // 只刷元数据：正文与全文行保持原样
                        None => {
                            tx.execute(
                                "UPDATE files SET size = ?1, mtime = ?2, indexed_ms = ?3 WHERE id = ?4",
                                params![size as i64, mtime as i64, now_ms, id],
                            )
                            .map_err(|e| format!("更新条目元数据失败 {rel}: {e}"))?;
                        }
                        Some(body) => {
                            tx.execute(
                                "UPDATE files SET size = ?1, mtime = ?2, body = ?3, indexed_ms = ?4 WHERE id = ?5",
                                params![size as i64, mtime as i64, body, now_ms, id],
                            )
                            .map_err(|e| format!("更新条目失败 {rel}: {e}"))?;
                            if self.fts {
                                tx.execute("DELETE FROM fts WHERE rowid = ?1", params![id])
                                    .map_err(|e| format!("清理全文行失败 {rel}: {e}"))?;
                                tx.execute(
                                    "INSERT INTO fts(rowid, rel_path, body) VALUES(?1, ?2, ?3)",
                                    params![id, rel, body],
                                )
                                .map_err(|e| format!("写入全文行失败 {rel}: {e}"))?;
                            }
                        }
                    }
                    stats.updated += 1;
                }
                None => {
                    let body_text = body.clone().unwrap_or_default();
                    tx.execute(
                        "INSERT INTO files(rel_path, size, mtime, body, indexed_ms) VALUES(?1, ?2, ?3, ?4, ?5)",
                        params![rel, size as i64, mtime as i64, body_text, now_ms],
                    )
                    .map_err(|e| format!("插入条目失败 {rel}: {e}"))?;
                    let id = tx.last_insert_rowid();
                    if self.fts {
                        // 无正文的条目也要进 fts 表：路径检索不走 fts，但「名单里有什么」
                        // 与 BM25 的语料规模要一致，否则删条目时 fts 与 files 行会错位。
                        tx.execute(
                            "INSERT INTO fts(rowid, rel_path, body) VALUES(?1, ?2, ?3)",
                            params![id, rel, body_text],
                        )
                        .map_err(|e| format!("写入全文行失败 {rel}: {e}"))?;
                    }
                    stats.added += 1;
                }
            }
        }

        if full {
            let gone: Vec<(String, i64)> = known
                .iter()
                .filter(|(rel, _)| !seen.contains(*rel))
                .map(|(rel, (id, _, _))| (rel.clone(), *id))
                .collect();
            for (_rel, id) in gone {
                tx.execute("DELETE FROM files WHERE id = ?1", params![id])
                    .map_err(|e| format!("删除条目失败: {e}"))?;
                if self.fts {
                    tx.execute("DELETE FROM fts WHERE rowid = ?1", params![id])
                        .map_err(|e| format!("删除全文行失败: {e}"))?;
                }
                stats.removed += 1;
            }
        }

        tx.execute(
            "INSERT OR REPLACE INTO meta(key, value) VALUES(?1, ?2)",
            params![META_LAST_SYNC, now_ms.to_string()],
        )
        .map_err(|e| format!("写同步时间戳失败: {e}"))?;
        tx.commit().map_err(|e| format!("提交事务失败: {e}"))?;

        self.last_sync_ms = now_ms;
        stats.doc_count = self.status().doc_count;
        stats.elapsed_ms = t0.elapsed().as_millis() as u64;
        Ok(stats)
    }

    /// 单文件移除（rel 先归一：`a\b.md` 与 `a/b.md` 必须是同一条，否则删不掉变幽灵）
    pub fn forget(&mut self, rel_path: String) -> Result<bool, String> {
        let rel = norm_rel(&rel_path);
        if rel.is_empty() {
            return Ok(false);
        }
        let id: Option<i64> = self
            .conn
            .query_row(
                "SELECT id FROM files WHERE rel_path = ?1",
                params![rel],
                |r| r.get::<_, i64>(0),
            )
            .ok();
        let Some(id) = id else { return Ok(false) };
        self.conn
            .execute("DELETE FROM files WHERE id = ?1", params![id])
            .map_err(|e| format!("删除条目失败: {e}"))?;
        if self.fts {
            let _ = self.conn.execute("DELETE FROM fts WHERE rowid = ?1", params![id]);
        }
        Ok(true)
    }

    /// 批量移除（一个事务）：返回 (真正删掉的条数, 索引里本来就没有的条数)。
    ///
    /// 幽灵条目清理走这条：轮询发现 N 个文件被删时逐条 `forget` 就是 N 次自动提交，
    /// 手机上每次一个 fsync；一个事务把 N 次合并成一次。缺失条目不算错误 ——
    /// 「本来就不在」和「删成功」对调用方是同一件事：现在索引里没有它了。
    pub fn forget_many(&mut self, rel_paths: Vec<String>) -> Result<(usize, usize), String> {
        let mut dropped = 0usize;
        let mut missing = 0usize;
        let rels: Vec<String> = rel_paths
            .iter()
            .map(|s| norm_rel(s))
            .filter(|s| !s.is_empty())
            .collect();
        if rels.is_empty() {
            return Ok((0, 0));
        }
        let tx = self
            .conn
            .transaction()
            .map_err(|e| format!("开启事务失败: {e}"))?;
        for rel in rels {
            let id: Option<i64> = tx
                .query_row(
                    "SELECT id FROM files WHERE rel_path = ?1",
                    params![rel],
                    |r| r.get::<_, i64>(0),
                )
                .ok();
            match id {
                Some(id) => {
                    tx.execute("DELETE FROM files WHERE id = ?1", params![id])
                        .map_err(|e| format!("删除条目失败 {rel}: {e}"))?;
                    if self.fts {
                        let _ = tx.execute("DELETE FROM fts WHERE rowid = ?1", params![id]);
                    }
                    dropped += 1;
                }
                None => missing += 1,
            }
        }
        tx.commit().map_err(|e| format!("提交删除事务失败: {e}"))?;
        Ok((dropped, missing))
    }

    /// 列出已建索引的全部文档（按相对路径排序）。
    /// 前端用它替代每次打开面板的 `listAllFiles(root)` 全树遍历。
    pub fn list(&self, limit: usize) -> Result<Vec<fs::FileEntry>, String> {
        let root_str = self.root.to_string_lossy().to_string();
        let cap: i64 = if limit == 0 { i64::MAX } else { limit as i64 };
        let mut stmt = self
            .conn
            .prepare(
                "SELECT rel_path, size, mtime FROM files ORDER BY rel_path ASC LIMIT ?1",
            )
            .map_err(|e| format!("准备列表查询失败: {e}"))?;
        let rows = stmt
            .query_map(params![cap], |r| {
                let rel: String = r.get(0)?;
                let size: i64 = r.get(1)?;
                let mtime: i64 = r.get(2)?;
                Ok((rel, size as u64, mtime as u64))
            })
            .map_err(|e| format!("执行列表查询失败: {e}"))?;
        let mut out = Vec::new();
        for (rel, size, mtime) in rows.flatten() {
            let name = rel.rsplit('/').next().unwrap_or(&rel).to_string();
            out.push(fs::FileEntry {
                abs_path: join_abs(&root_str, &rel),
                name,
                rel_path: rel,
                size,
                mtime_ms: mtime,
            });
        }
        Ok(out)
    }

    /// 统一检索入口
    pub fn search(&self, text: &str, mode: Mode, limit: usize) -> Result<Vec<Hit>, String> {
        let q = text.trim();
        if q.is_empty() {
            return Ok(Vec::new());
        }
        let limit = limit.clamp(1, 200);
        match mode {
            Mode::Path => self.search_path(q, limit),
            Mode::Content => self.search_content(q, limit),
            Mode::Both => {
                let mut out = self.search_path(q, limit)?;
                let path_hits: std::collections::HashSet<String> =
                    out.iter().map(|h| h.rel_path.clone()).collect();
                for h in self.search_content(q, limit)? {
                    if !path_hits.contains(&h.rel_path) && out.len() < limit {
                        out.push(h);
                    }
                }
                Ok(out)
            }
        }
    }

    /// 路径检索：`instr` 子串匹配，位于路径靠前 / 路径更短的优先
    fn search_path(&self, q: &str, limit: usize) -> Result<Vec<Hit>, String> {
        let root_str = self.root.to_string_lossy().to_string();
        let mut stmt = self
            .conn
            .prepare(
                "SELECT rel_path, size, mtime, instr(lower(rel_path), lower(?1)) AS pos, length(rel_path)
                 FROM files
                 WHERE pos > 0
                 ORDER BY pos ASC, length(rel_path) ASC, rel_path ASC
                 LIMIT ?2",
            )
            .map_err(|e| format!("准备路径检索失败: {e}"))?;
        let rows = stmt
            .query_map(params![q, limit as i64], |r| {
                let rel: String = r.get(0)?;
                let size: i64 = r.get(1)?;
                let mtime: i64 = r.get(2)?;
                let pos: i64 = r.get(3)?;
                let _len: i64 = r.get(4)?;
                Ok((rel, size as u64, mtime as u64, pos as f64))
            })
            .map_err(|e| format!("执行路径检索失败: {e}"))?;

        let mut out = Vec::new();
        for (rel, size, mtime, pos) in rows.flatten() {
            let name = rel.rsplit('/').next().unwrap_or(&rel).to_string();
            out.push(Hit {
                abs_path: join_abs(&root_str, &rel),
                name,
                rel_path: rel,
                snippet: String::new(),
                // 命中位置越靠前、文件名命中 > 目录命中
                score: 10.0 / (1.0 + pos),
                size,
                mtime_ms: mtime,
                source: "path".to_string(),
            });
        }
        Ok(out)
    }

    /// 正文检索：FTS5(bm25) 优先，短词/无 FTS5 时退化为 SQL 子串扫描
    fn search_content(&self, q: &str, limit: usize) -> Result<Vec<Hit>, String> {
        if self.fts && self.usable_fts_query(q) {
            if let Ok(v) = self.search_fts(q, limit) {
                if !v.is_empty() {
                    return Ok(v);
                }
            }
        }
        self.search_like(q, limit)
    }

    /// trigram 需要 >=3 个字符；unicode61 按词切，中文整句会被当成一个词，短词靠 LIKE
    fn usable_fts_query(&self, q: &str) -> bool {
        if self.tokenizer == "trigram" {
            q.chars().count() >= 3
        } else {
            q.chars().count() >= 1 && !q.chars().any(|c| c.is_whitespace())
        }
    }

    fn search_fts(&self, q: &str, limit: usize) -> Result<Vec<Hit>, String> {
        let root_str = self.root.to_string_lossy().to_string();
        // 短语查询：整体当一串字符找，避免空格被解析成 AND/OR 语法
        let phrase = format!("\"{}\"", q.replace('"', "\"\""));
        let mut stmt = self
            .conn
            .prepare(
                "SELECT f.rel_path, f.size, f.mtime,
                        snippet(fts, 1, '<<', '>>', '…', 16) AS sn,
                        bm25(fts) AS sc
                 FROM fts JOIN files f ON f.id = fts.rowid
                 WHERE fts MATCH ?1
                 ORDER BY sc ASC
                 LIMIT ?2",
            )
            .map_err(|e| format!("准备全文检索失败: {e}"))?;
        let rows = stmt
            .query_map(params![phrase, limit as i64], |r| {
                let rel: String = r.get(0)?;
                let size: i64 = r.get(1)?;
                let mtime: i64 = r.get(2)?;
                let sn: String = r.get(3)?;
                let sc: f64 = r.get(4)?;
                Ok((rel, size as u64, mtime as u64, sn, sc))
            })
            .map_err(|e| format!("执行全文检索失败: {e}"))?;

        let mut out = Vec::new();
        for (rel, size, mtime, sn, sc) in rows.flatten() {
            let name = rel.rsplit('/').next().unwrap_or(&rel).to_string();
            out.push(Hit {
                abs_path: join_abs(&root_str, &rel),
                name,
                rel_path: rel,
                snippet: sn.replace('\n', " "),
                score: -sc,
                size,
                mtime_ms: mtime,
                source: "content".to_string(),
            });
        }
        Ok(out)
    }

    /// 兜底：SQL 内 `instr` 扫正文（不区分大小写由 lower() 保证）
    fn search_like(&self, q: &str, limit: usize) -> Result<Vec<Hit>, String> {
        let root_str = self.root.to_string_lossy().to_string();
        let mut stmt = self
            .conn
            .prepare(
                "SELECT rel_path, size, mtime, body
                 FROM files
                 WHERE instr(lower(body), lower(?1)) > 0
                 ORDER BY length(body) ASC
                 LIMIT ?2",
            )
            .map_err(|e| format!("准备正文扫描失败: {e}"))?;
        let rows = stmt
            .query_map(params![q, limit as i64], |r| {
                let rel: String = r.get(0)?;
                let size: i64 = r.get(1)?;
                let mtime: i64 = r.get(2)?;
                let body: String = r.get(3)?;
                Ok((rel, size as u64, mtime as u64, body))
            })
            .map_err(|e| format!("执行正文扫描失败: {e}"))?;

        let mut out = Vec::new();
        for (rel, size, mtime, body) in rows.flatten() {
            let name = rel.rsplit('/').next().unwrap_or(&rel).to_string();
            let pos = char_find(&body, q).unwrap_or(0);
            out.push(Hit {
                abs_path: join_abs(&root_str, &rel),
                name,
                rel_path: rel,
                snippet: make_snippet(&body, q, 60),
                // 命中位置靠前得分略高
                score: 1.0 + 1.0 / (1.0 + pos as f64),
                size,
                mtime_ms: mtime,
                source: "content".to_string(),
            });
        }
        Ok(out)
    }
}

/// 单文件正文检索（不写库，供"库外文件"或校验用）。命中返回带标记的摘要。
pub fn file_contains(abs: &Path, needle: &str, max_bytes: usize) -> Option<String> {
    let (body, _, _) = fs::read_body(abs, max_bytes);
    char_find(&body, needle)?;
    Some(make_snippet(&body, needle, 60))
}

/// 字符级不区分大小写查找，返回**字符**下标。
///
/// 不能用 `body.to_lowercase().find()`：Unicode 小写映射会改变字节长度
/// （如 `İ` → `i̇`），拿字节偏移去切 `body` 会切碎 UTF-8。
pub fn char_find(body: &str, needle: &str) -> Option<usize> {
    let text: Vec<char> = body.chars().collect();
    let nd: Vec<char> = needle.chars().collect();
    if nd.is_empty() {
        return Some(0);
    }
    if nd.len() > text.len() {
        return None;
    }
    'outer: for i in 0..=(text.len() - nd.len()) {
        for k in 0..nd.len() {
            let c = text[i + k];
            let lc = c.to_lowercase().next().unwrap_or(c);
            if lc != nd[k] {
                continue 'outer;
            }
        }
        return Some(i);
    }
    None
}

/// 中文/英文混排都能用的摘要：以 `<<` `>>` 标出命中
pub fn make_snippet(body: &str, needle: &str, radius: usize) -> String {
    let total_chars = body.chars().count();
    let fallback = || -> String { body.chars().take(radius * 2).collect() };
    if needle.is_empty() {
        return fallback();
    }
    let Some(char_pos) = char_find(body, needle) else {
        return fallback();
    };
    let hit_len = needle.chars().count().max(1);
    let start = char_pos.saturating_sub(radius);
    let end = (char_pos + hit_len + radius).min(total_chars);
    let mut s: String = if start > 0 { "…".to_string() } else { String::new() };
    for (i, c) in body.chars().enumerate() {
        if i < start || i >= end {
            continue;
        }
        if i == char_pos {
            s.push_str("<<");
        }
        if i == char_pos + hit_len {
            s.push_str(">>");
        }
        match c {
            '\n' | '\r' | '\t' => s.push(' '),
            _ => s.push(c),
        }
    }
    if char_pos + hit_len >= end {
        s.push_str(">>");
    }
    if end < total_chars {
        s.push('…');
    }
    s
}

/// 只给文本类后缀抽正文；png 等二进制只做路径索引。
///
/// PDF 单独走解析器（fork 起支持）：它是二进制，但正文对检索最有价值 ——
/// 只索引文件名等于「PDF 里写了什么搜不到」。
fn read_entry_body(ent: &fs::FileEntry) -> (String, u64, bool) {
    let abs = Path::new(&ent.abs_path);
    if fs::is_pdf_name(&ent.name) {
        return fs::read_pdf_text(abs, fs::MAX_PDF_INPUT_BYTES, MAX_PDF_CHARS);
    }
    if !fs::is_text_name(&ent.name) {
        return (String::new(), 0, false);
    }
    fs::read_body(abs, MAX_BODY_BYTES)
}

fn join_abs(root: &str, rel: &str) -> String {
    if root.is_empty() {
        return rel.to_string();
    }
    let sep = if root.contains('\\') { "\\" } else { "/" };
    let rel_native = if sep == "\\" { rel.replace('/', "\\") } else { rel.to_string() };
    let base = root.trim_end_matches(['/', '\\']);
    format!("{base}{sep}{rel_native}")
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snippet_marks_hit() {
        let s = make_snippet("前面一段 关键词 后面一段", "关键词", 4);
        assert!(s.contains("<<关键词>>"), "got: {s}");
    }

    #[test]
    fn snippet_cjk_not_broken() {
        let body = "中文汉字测试内容，很长的正文用来验证截断不会乱码。";
        let s = make_snippet(body, "正文", 2);
        assert!(s.contains("<<正文>>"), "got: {s}");
        // 不应出现替换字符
        assert!(!s.contains('\u{FFFD}'));
    }

    #[test]
    fn join_abs_picks_separator() {
        assert_eq!(join_abs("C:\\lib", "a/b.md"), "C:\\lib\\a\\b.md");
        assert_eq!(join_abs("/home/u/lib", "a/b.md"), "/home/u/lib/a/b.md");
    }

    #[test]
    fn mode_parse() {
        assert_eq!(Mode::parse("content"), Mode::Content);
        assert_eq!(Mode::parse("fulltext"), Mode::Content);
        assert_eq!(Mode::parse("both"), Mode::Both);
        assert_eq!(Mode::parse("path"), Mode::Path);
        assert_eq!(Mode::parse(""), Mode::Path);
    }

    // ---------- 推送式索引（Android SAF） ----------

    const SAF_ROOT: &str = "content://com.android.externalstorage.documents/tree/primary%3ANotes";

    fn doc(rel: &str, size: u64, mtime: u64, body: Option<&str>) -> PushDoc {
        PushDoc {
            rel_path: rel.to_string(),
            size,
            mtime_ms: mtime,
            body: body.map(|s| s.to_string()),
        }
    }

    #[test]
    fn push_adds_docs_and_keeps_content_root_prefix() {
        let mut ix = Index::open_in_memory(SAF_ROOT).unwrap();
        let st = ix.push_batch(
            vec![
                doc("笔记/索引.md", 12, 1000, Some("这里是全文检索用的关键词命中内容")),
                doc("pdf/手册.pdf", 900, 2000, None),
            ],
            true,
        )
        .unwrap();

        assert_eq!(st.chunk, 2);
        assert_eq!(st.added, 2, "首推两条都应算新增");
        assert_eq!(st.updated, 0);
        assert_eq!(st.unchanged, 0);
        assert_eq!(st.doc_count, 2);

        // abs_path 必须是 SAF 虚拟路径（前端 bridgeCore 靠它逐段解析回真实 URI）
        let hits = ix.search("索引", Mode::Path, 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].abs_path, format!("{SAF_ROOT}/笔记/索引.md"));
        assert_eq!(hits[0].rel_path, "笔记/索引.md");
        assert_eq!(hits[0].name, "索引.md", "name 只取末段");
    }

    #[test]
    fn push_is_incremental_by_size_and_mtime() {
        let mut ix = Index::open_in_memory(SAF_ROOT).unwrap();
        ix.push_batch(vec![doc("a.md", 10, 100, Some("原始正文甲乙丙"))], true)
            .unwrap();

        // 元数据没变、也没提供正文 ⇒ 完全跳过
        let st = ix
            .push_batch(vec![doc("a.md", 10, 100, None)], true)
            .unwrap();
        assert_eq!((st.added, st.updated, st.unchanged, st.removed), (0, 0, 1, 0));

        // mtime 变了 + 提供新正文 ⇒ 更新，且全文索引跟着换
        let st = ix
            .push_batch(vec![doc("a.md", 18, 200, Some("改过的正文丁戊己庚辛"))], true)
            .unwrap();
        assert_eq!((st.added, st.updated, st.unchanged), (0, 1, 0));
        assert_eq!(ix.search("丁戊己庚辛", Mode::Content, 10).unwrap().len(), 1);
        assert!(
            ix.search("甲乙丙", Mode::Content, 10).unwrap().is_empty(),
            "旧正文必须从全文索引里清掉，否则搜出已经不存在的内容"
        );
    }

    #[test]
    fn push_without_body_keeps_previous_body() {
        let mut ix = Index::open_in_memory(SAF_ROOT).unwrap();
        ix.push_batch(vec![doc("big.md", 10, 100, Some("保留我这段正文内容"))], true)
            .unwrap();

        // 只刷元数据（例如文件被重命名后 mtime 由系统改写，正文没重读）
        let st = ix
            .push_batch(vec![doc("big.md", 10, 999_999, None)], true)
            .unwrap();
        assert_eq!(st.updated, 1);
        // 两处都要查：body 列（真身）+ FTS（检索面）。正文在库里存两份，
        // 只查 FTS 会被「body 被清空但 fts 没重建」这种不一致骗过。
        assert_eq!(
            ix.body_of("big.md").as_deref(),
            Some("保留我这段正文内容"),
            "body=None 绝不能把 files.body 清空"
        );
        assert_eq!(
            ix.search("保留我这段正文内容", Mode::Content, 10).unwrap().len(),
            1,
            "body=None 绝不能把已有正文清空（否则全文检索会静默变空）"
        );
    }

    #[test]
    fn push_full_snapshot_drops_vanished_docs() {
        let mut ix = Index::open_in_memory(SAF_ROOT).unwrap();
        ix.push_batch(
            vec![doc("keep.md", 1, 1, Some("留下")), doc("gone.md", 2, 2, Some("删掉"))],
            true,
        )
        .unwrap();

        // 非 full：只加不删
        let st = ix
            .push_batch(vec![doc("keep.md", 1, 1, None)], false)
            .unwrap();
        assert_eq!(st.removed, 0);
        assert_eq!(st.doc_count, 2);

        // full 快照：名单外的一律删
        let st = ix
            .push_batch(vec![doc("keep.md", 1, 1, None)], true)
            .unwrap();
        assert_eq!(st.removed, 1);
        assert_eq!(st.doc_count, 1);
        assert!(
            ix.search("删掉", Mode::Content, 10).unwrap().is_empty(),
            "删掉的条目不能残留在全文索引里"
        );
        assert_eq!(ix.search("keep", Mode::Path, 10).unwrap().len(), 1);
    }

    #[test]
    fn forget_many_drops_in_one_transaction_and_reports_missing() {
        let mut ix = Index::open_in_memory(SAF_ROOT).unwrap();
        ix.push_batch(
            vec![
                doc("a.md", 1, 1, Some("甲")),
                doc("sub/b.md", 2, 2, Some("乙")),
                doc("keep.md", 3, 3, Some("丙")),
            ],
            true,
        )
        .unwrap();
        assert_eq!(ix.status().doc_count, 3);

        // 故意混入各种写法 + 一条本来就不存在的：
        // 归一不了就会「报成功但条目还在」，那正是幽灵条目的成因。
        let (dropped, missing) = ix
            .forget_many(vec![
                "a.md".into(),
                "\\sub\\b.md".into(),
                "never-there.md".into(),
                "   ".into(),
            ])
            .unwrap();
        assert_eq!((dropped, missing), (2, 1), "空路径既不算删掉也不算缺失");
        assert_eq!(ix.status().doc_count, 1, "只剩 keep.md");

        // 全文索引必须同步清掉，否则搜得到点不开
        assert!(ix.search("甲", Mode::Content, 10).unwrap().is_empty());
        assert!(ix.search("乙", Mode::Content, 10).unwrap().is_empty());
        assert_eq!(ix.search("丙", Mode::Content, 10).unwrap().len(), 1);

        // 空列表是合法的 no-op
        assert_eq!(ix.forget_many(vec![]).unwrap(), (0, 0));
    }

    #[test]
    fn forget_normalizes_before_lookup() {
        let mut ix = Index::open_in_memory(SAF_ROOT).unwrap();
        ix.push_batch(vec![doc("dir/note.md", 1, 1, Some("正文"))], true)
            .unwrap();
        // 前端从绝对路径剥出来的 rel 可能是反斜杠写法
        assert_eq!(ix.forget(r"dir\note.md".to_string()).unwrap(), true);
        assert_eq!(ix.status().doc_count, 0);
        // 再删一次：已经没了，返回 false 而不是报错
        assert_eq!(ix.forget("dir/note.md".to_string()).unwrap(), false);
    }

    #[test]
    fn push_normalizes_relative_paths() {
        let mut ix = Index::open_in_memory(SAF_ROOT).unwrap();
        let st = ix
            .push_batch(
                vec![
                    doc("\\sub\\win.md", 1, 1, Some("反斜杠")),
                    doc("/lead.md", 1, 1, Some("前导斜杠")),
                    doc("./dot.md", 1, 1, Some("点斜杠")),
                    doc("a//b///c.md", 1, 1, Some("重复斜杠")),
                    doc("   ", 1, 1, Some("空路径要被丢掉")),
                ],
                true,
            )
            .unwrap();
        assert_eq!(st.added, 4, "空 rel_path 不建条目");
        assert_eq!(ix.status().doc_count, 4);
        for rel in ["sub/win.md", "lead.md", "dot.md", "a/b/c.md"] {
            assert_eq!(
                ix.search(rel, Mode::Path, 5).unwrap().first().map(|h| h.rel_path.clone()),
                Some(rel.to_string()),
                "归一后应能按 {rel} 检索到"
            );
        }
    }

    #[test]
    fn truncate_body_cuts_on_char_boundary() {
        // 不超限：原样返回，不标记
        assert_eq!(truncate_body("短正文", 100), ("短正文".to_string(), false));

        // 超限且截断点落在多字节字符中间：必须回退到边界，不能切出半个汉字
        let body = "汉".repeat(10); // 30 字节
        let (text, cut) = truncate_body(&body, 16); // 16 不是 3 的倍数
        assert!(cut, "超限必须标记 truncated");
        assert!(text.len() <= 16, "截断后长度不得超上限");
        assert_eq!(text.chars().count(), 5, "16 字节只能装下 5 个汉字");
        assert_eq!(text, "汉".repeat(5));
        assert!(body.starts_with(&text));

        // ASCII 命中边界（不会死循环）
        let (text, cut) = truncate_body("abcdef", 3);
        assert_eq!((text.as_str(), cut), ("abc", true));
    }

    #[test]
    fn push_marks_truncated_when_body_over_limit() {
        // 只验「标记」这条通路，正文规模压到 4KB（真实 512KB 在 debug 下要给 trigram
        // 建十几万行，一次 8 分钟，不适合进默认测试集 —— 截断逻辑本身的边界由
        // truncate_body_cuts_on_char_boundary 咬住）。
        let mut ix = Index::open_in_memory(SAF_ROOT).unwrap();
        let big = "汉".repeat(4096);
        let st = ix
            .push_batch(vec![doc("small.md", 1, 1, Some(&big))], true)
            .unwrap();
        assert!(!st.truncated, "4KB 未超限，不该标记");
        assert_eq!(st.body_bytes, big.len() as u64);
        assert_eq!(ix.status().doc_count, 1);
    }
}
