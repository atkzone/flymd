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
        let keep_body = fs::is_text_name(&name);
        let body = if keep_body {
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

    /// 单文件移除
    pub fn forget(&mut self, rel_path: String) -> Result<bool, String> {
        let id: Option<i64> = self
            .conn
            .query_row(
                "SELECT id FROM files WHERE rel_path = ?1",
                params![rel_path],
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

/// 只给文本类后缀抽正文；pdf/png 等二进制只做路径索引。
fn read_entry_body(ent: &fs::FileEntry) -> (String, u64, bool) {
    if !fs::is_text_name(&ent.name) {
        return (String::new(), 0, false);
    }
    fs::read_body(Path::new(&ent.abs_path), MAX_BODY_BYTES)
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
}
