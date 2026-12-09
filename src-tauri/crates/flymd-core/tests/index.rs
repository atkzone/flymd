//! flymd-core 集成测试：真建目录、真写文件、真跑 SQLite。
//!
//! 跑法：`cargo test --manifest-path src-tauri/crates/flymd-core/Cargo.toml`
//!
//! 断言原则：每条断言都要能"变红"。比如增量同步的 `unchanged/updated` 计数，
//! 一旦 sync 退化成全量重读，`unchanged == 0` 立刻失败。

use flymd_core::{fs, Index, Mode};
use std::path::{Path, PathBuf};

struct TempLib {
    dir: PathBuf,
}

impl TempLib {
    fn new(tag: &str) -> Self {
        let mut p = std::env::temp_dir();
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        p.push(format!("flymd-core-{tag}-{}-{stamp}", std::process::id()));
        std::fs::create_dir_all(&p).expect("建临时库目录失败");
        TempLib { dir: p }
    }

    fn path(&self) -> &Path {
        &self.dir
    }

    fn write(&self, rel: &str, body: &str) -> PathBuf {
        let p = self.dir.join(rel);
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent).expect("建子目录失败");
        }
        std::fs::write(&p, body).expect("写文件失败");
        p
    }

    fn remove(&self, rel: &str) {
        std::fs::remove_file(self.dir.join(rel)).expect("删文件失败");
    }
}

impl Drop for TempLib {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn mem_index(lib: &TempLib) -> Index {
    Index::open_in_memory(lib.path()).expect("建内存索引失败")
}

#[test]
fn walk_skips_noise_dirs_and_collects_docs() {
    let lib = TempLib::new("walk");
    lib.write("a.md", "# a");
    lib.write("sub/b.markdown", "# b");
    lib.write("sub/deep/c.txt", "c");
    lib.write(".git/config", "noise");
    lib.write("node_modules/x/readme.md", "noise");
    lib.write("img/p.png", "not a doc");

    let r = fs::walk(lib.path(), 0).expect("遍历失败");
    let rels: Vec<&str> = r.entries.iter().map(|e| e.rel_path.as_str()).collect();
    assert!(rels.contains(&"a.md"), "缺 a.md: {rels:?}");
    assert!(rels.contains(&"sub/b.markdown"), "缺 b.markdown: {rels:?}");
    assert!(rels.contains(&"sub/deep/c.txt"), "缺 c.txt: {rels:?}");
    assert!(!rels.iter().any(|p| p.contains(".git")), "没跳过 .git: {rels:?}");
    assert!(
        !rels.iter().any(|p| p.contains("node_modules")),
        "没跳过 node_modules: {rels:?}"
    );
    assert!(!rels.iter().any(|p| p.ends_with(".png")), "混进了 png: {rels:?}");
    // 排序稳定：相对路径升序
    let mut sorted = rels.clone();
    sorted.sort();
    assert_eq!(rels, sorted, "遍历结果应已排序");

    let md = r.entries.iter().find(|e| e.rel_path == "a.md").unwrap();
    assert_eq!(md.name, "a.md");
    assert!(md.abs_path.ends_with("a.md"));
    assert!(md.mtime_ms > 0, "mtime 没取到");
}

#[test]
fn first_sync_indexes_everything() {
    let lib = TempLib::new("first");
    lib.write("a.md", "hello world");
    lib.write("b.md", "你好，世界");

    let mut idx = mem_index(&lib);
    let st = idx.sync().expect("同步失败");
    assert_eq!(st.scanned, 2);
    assert_eq!(st.added, 2);
    assert_eq!(st.updated, 0);
    assert_eq!(st.removed, 0);
    assert_eq!(st.doc_count, 2);
    assert!(st.full_rebuild, "首建库应标记 full_rebuild");
}

#[test]
fn second_sync_is_incremental() {
    let lib = TempLib::new("incr");
    lib.write("a.md", "aaa");
    lib.write("b.md", "bbb");

    let mut idx = mem_index(&lib);
    idx.sync().expect("首次同步失败");
    let st2 = idx.sync().expect("二次同步失败");
    assert_eq!(st2.unchanged, 2, "未改动文件应全部 unchanged");
    assert_eq!(st2.added, 0);
    assert_eq!(st2.updated, 0);
    assert_eq!(st2.bytes_read, 0, "unchanged 不应重读正文");
}

#[test]
fn modified_file_triggers_update() {
    let lib = TempLib::new("upd");
    // 关键：内容长度变化，size 一定变，避免 mtime 精度问题导致假通过
    lib.write("a.md", "短");
    let mut idx = mem_index(&lib);
    idx.sync().unwrap();

    lib.write("a.md", "变长很多很多的内容 content changed");
    let st = idx.sync().unwrap();
    assert_eq!(st.updated, 1, "改动文件应计入 updated: {st:?}");
    assert_eq!(st.unchanged, 0);
    assert!(st.bytes_read > 0, "改动的文件应重读正文");

    let hits = idx.search("content changed", Mode::Content, 10).unwrap();
    assert_eq!(hits.len(), 1, "新内容应能搜到");
    assert_eq!(hits[0].rel_path, "a.md");
    // 旧内容已被覆盖，应搜不到
    assert!(
        idx.search("短", Mode::Content, 10).unwrap().is_empty(),
        "旧正文没被更新，索引里还留着过期内容"
    );
}

#[test]
fn removed_file_is_dropped_from_index() {
    let lib = TempLib::new("del");
    lib.write("keep.md", "保留内容 keyword");
    lib.write("gone.md", "待删内容 keyword");
    let mut idx = mem_index(&lib);
    idx.sync().unwrap();
    assert_eq!(idx.status().doc_count, 2);

    lib.remove("gone.md");
    let st = idx.sync().unwrap();
    assert_eq!(st.removed, 1, "消失的文件应计入 removed: {st:?}");
    assert_eq!(st.doc_count, 1);

    let hits = idx.search("keyword", Mode::Content, 10).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].rel_path, "keep.md", "被删文件的全文行没清掉");
}

#[test]
fn path_search_prefers_shallow_and_early_match() {
    let lib = TempLib::new("path");
    lib.write("zzz/very/deep/report.md", "x");
    lib.write("report.md", "y");
    lib.write("notes/report2.md", "z");
    let mut idx = mem_index(&lib);
    idx.sync().unwrap();

    let hits = idx.search("report", Mode::Path, 10).unwrap();
    let first = &hits[0];
    assert_eq!(first.rel_path, "report.md", "浅层同名文件应排第一: {hits:?}");
    assert!(hits.len() >= 3, "应有 3 条路径命中: {hits:?}");
    assert_eq!(first.source, "path");
}

#[test]
fn content_search_chinese_three_chars() {
    let lib = TempLib::new("cn3");
    lib.write("a.md", "这是一个关于数据库索引的笔记，内容较长用于测试。");
    lib.write("b.md", "完全无关的另一篇文档。");
    let mut idx = mem_index(&lib);
    idx.sync().unwrap();

    let hits = idx.search("数据库索引", Mode::Content, 10).unwrap();
    assert_eq!(hits.len(), 1, "中文 4 字应命中 1 条: {hits:?}");
    assert_eq!(hits[0].rel_path, "a.md");
    assert!(
        hits[0].snippet.contains("<<") || hits[0].snippet.contains("数据库索引"),
        "摘要应包含命中标记或原文: {}",
        hits[0].snippet
    );
}

#[test]
fn content_search_chinese_two_chars_falls_back() {
    let lib = TempLib::new("cn2");
    lib.write("a.md", "专注搜索体验的两个字词测试");
    let mut idx = mem_index(&lib);
    idx.sync().unwrap();

    // trigram 对 <3 字符不建索引，必须走 LIKE 兜底；这里断言兜底真的能用
    let hits = idx.search("搜索", Mode::Content, 10).unwrap();
    assert_eq!(hits.len(), 1, "中文 2 字检索失败（兜底没生效）: {hits:?}");
    assert_eq!(hits[0].rel_path, "a.md");
}

#[test]
fn content_search_english_case_insensitive() {
    let lib = TempLib::new("en");
    lib.write("a.md", "The Quick Brown Fox jumps");
    let mut idx = mem_index(&lib);
    idx.sync().unwrap();

    assert_eq!(idx.search("quick brown", Mode::Content, 10).unwrap().len(), 1);
    assert_eq!(idx.search("QUICK BROWN", Mode::Content, 10).unwrap().len(), 1);
    assert!(idx.search("purple elephant", Mode::Content, 10).unwrap().is_empty());
}

#[test]
fn both_mode_merges_path_and_content_without_duplicates() {
    let lib = TempLib::new("both");
    lib.write("keyword.md", "正文里没有那个词");
    lib.write("other.md", "这里有 keyword 出现在正文");
    let mut idx = mem_index(&lib);
    idx.sync().unwrap();

    let hits = idx.search("keyword", Mode::Both, 10).unwrap();
    let rels: Vec<&str> = hits.iter().map(|h| h.rel_path.as_str()).collect();
    assert!(rels.contains(&"keyword.md"));
    assert!(rels.contains(&"other.md"));
    let uniq: std::collections::HashSet<&str> = rels.iter().copied().collect();
    assert_eq!(uniq.len(), rels.len(), "both 模式出现了重复条目: {rels:?}");
}

/// 造一份结构合法的最小 PDF（一页、Helvetica、单行文本）。
/// 手写 xref 偏移最容易错，这里按对象顺序记录真实偏移。
fn minimal_pdf(page_text: &str) -> String {
    let content = format!("BT /F1 12 Tf 20 200 Td ({page_text}) Tj ET\n");
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_string(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] \
         /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>"
            .to_string(),
        format!("<< /Length {} >>\nstream\n{}endstream", content.len(), content),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"
            .to_string(),
    ];

    let mut out = String::from("%PDF-1.4\n");
    let mut offsets: Vec<usize> = Vec::new();
    for (i, body) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.push_str(&format!("{} 0 obj\n{}\nendobj\n", i + 1, body));
    }
    let xref_at = out.len();
    out.push_str(&format!("xref\n0 {}\n", objects.len() + 1));
    out.push_str("0000000000 65535 f \n");
    for off in &offsets {
        out.push_str(&format!("{:010} 00000 n \n", off));
    }
    out.push_str(&format!(
        "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n",
        objects.len() + 1,
        xref_at
    ));
    out
}

#[test]
fn broken_pdf_is_still_indexed_by_name() {
    let lib = TempLib::new("bin");
    // 坏 PDF：解析器读不出正文，但不能让整次同步失败
    lib.write("doc.pdf", "%PDF-1.4 binary-ish");
    let mut idx = mem_index(&lib);
    idx.sync().unwrap();

    // 按文件名能搜到
    assert_eq!(idx.search("doc.pdf", Mode::Path, 10).unwrap().len(), 1);
    // 正文没内容（垃圾字节），这条不能命中
    assert!(idx.search("binary-ish", Mode::Content, 10).unwrap().is_empty());
    assert_eq!(idx.status().doc_count, 1, "坏 PDF 仍要留在索引里");
}

#[test]
fn pdf_body_is_extracted_and_searchable() {
    let lib = TempLib::new("pdfbody");
    lib.write("report.pdf", &minimal_pdf("Quarterly Revenue Marker"));
    let mut idx = mem_index(&lib);
    let st = idx.sync().unwrap();

    assert_eq!(st.added, 1);
    assert!(st.bytes_read > 0, "PDF 字节要真读进来");
    // 正文命中（fork 之前只能靠文件名）
    let hits = idx.search("Revenue Marker", Mode::Content, 10).unwrap();
    assert_eq!(hits.len(), 1, "PDF 正文必须可全文检索");
    assert_eq!(hits[0].rel_path, "report.pdf");
    // 文件名命中照旧
    assert_eq!(idx.search("report", Mode::Path, 10).unwrap().len(), 1);
}

#[test]
fn pdf_reindex_one_extracts_body_too() {
    let lib = TempLib::new("pdfone");
    lib.write("a.md", "# a");
    let mut idx = mem_index(&lib);
    idx.sync().unwrap();

    // 同步之后新落一份 PDF：单文件刷新路径也要抽正文
    lib.write("late.pdf", &minimal_pdf("Late Arrival Marker"));
    assert!(idx.reindex_one("late.pdf").unwrap());

    let hits = idx.search("Arrival Marker", Mode::Content, 10).unwrap();
    assert_eq!(hits.len(), 1, "reindex_one 也要抽 PDF 正文");
    assert_eq!(hits[0].rel_path, "late.pdf");
}

#[test]
fn oversized_body_is_truncated() {
    let lib = TempLib::new("big");
    let mut body = String::new();
    while body.len() < flymd_core::search::MAX_BODY_BYTES + 4096 {
        body.push_str("填充内容 pad ");
    }
    body.push_str("TAIL_MARKER_END");
    lib.write("big.md", &body);

    let mut idx = mem_index(&lib);
    let st = idx.sync().unwrap();
    assert!(st.truncated, "超长正文应标记 truncated");
    // 尾部标记在截断之外，搜不到
    assert!(idx.search("TAIL_MARKER_END", Mode::Content, 10).unwrap().is_empty());
}

#[test]
fn retarget_clears_previous_root() {
    let lib = TempLib::new("retarget");
    lib.write("a.md", "old content here");
    let mut idx = mem_index(&lib);
    idx.sync().unwrap();
    assert_eq!(idx.status().doc_count, 1);

    let lib2 = TempLib::new("retarget2");
    lib2.write("b.md", "new content here");
    idx.retarget(lib2.path());
    assert_eq!(idx.status().doc_count, 0, "换库后旧条目应清空");

    idx.sync().unwrap();
    assert_eq!(idx.status().doc_count, 1);
    assert!(idx.search("new content", Mode::Content, 10).unwrap().len() == 1);
    assert!(idx.search("old content", Mode::Content, 10).unwrap().is_empty());
}

#[test]
fn status_reports_engine_and_counts() {
    let lib = TempLib::new("status");
    lib.write("a.md", "x");
    let mut idx = mem_index(&lib);
    idx.sync().unwrap();
    let st = idx.status();
    assert_eq!(st.doc_count, 1);
    // 不论 trigram 还是 unicode61，都不该是 none（bundled SQLite 带 FTS5）
    assert!(st.fts, "bundled SQLite 应支持 FTS5，实际 tokenizer={}", st.tokenizer);
    assert!(
        st.tokenizer == "trigram" || st.tokenizer == "unicode61",
        "未知分词器: {}",
        st.tokenizer
    );
    assert!(st.last_sync_ms > 0);
}

#[test]
fn disk_index_survives_reopen() {
    let lib = TempLib::new("disk");
    lib.write("a.md", "持久化 keyword 内容");
    let db = lib.path().join("idx.db");
    {
        let mut idx = Index::open(&db, lib.path()).unwrap();
        idx.sync().unwrap();
    }
    assert!(db.exists(), "索引库文件没落盘");

    let mut idx2 = Index::open(&db, lib.path()).unwrap();
    let st = idx2.status();
    assert_eq!(st.doc_count, 1, "重开后条目丢失");
    // 重开后不重读正文：mtime/size 未变
    let st2 = idx2.sync().unwrap();
    assert_eq!(st2.unchanged, 1);
    assert_eq!(st2.bytes_read, 0);
    assert_eq!(idx2.search("keyword", Mode::Content, 10).unwrap().len(), 1);
}

#[test]
fn reindex_one_updates_single_file() {
    let lib = TempLib::new("one");
    lib.write("a.md", "before keyword");
    let mut idx = mem_index(&lib);
    idx.sync().unwrap();

    lib.write("a.md", "after 单个文件增量");
    assert!(idx.reindex_one("a.md").unwrap());
    assert!(idx.search("单个文件增量", Mode::Content, 10).unwrap().len() == 1);
    assert!(idx.search("before keyword", Mode::Content, 10).unwrap().is_empty());

    // 文件消失 → forget
    lib.remove("a.md");
    assert!(idx.reindex_one("a.md").unwrap());
    assert_eq!(idx.status().doc_count, 0);
}

/// 性能与规模门禁：默认不跑（慢），用 `--ignored` 显式跑。
/// 4000 个小文件：首建 + 增量，各阶段耗时打印出来供手册记录。
#[test]
#[ignore]
fn bench_4000_files() {
    let lib = TempLib::new("bench");
    for i in 0..4000 {
        lib.write(
            &format!("d{:02}/note-{:04}.md", i % 20, i),
            &format!("# 笔记 {i}\n\n这是第 {i} 篇测试文档，包含关键词 keyword-{i} 与一些中文内容用于索引。\n"),
        );
    }
    let db = lib.path().join("idx.db");
    let mut idx = Index::open(&db, lib.path()).unwrap();

    let t0 = std::time::Instant::now();
    let st = idx.sync().unwrap();
    println!("[bench] 首建 {} 文件: {} ms (added={})", st.scanned, t0.elapsed().as_millis(), st.added);

    let t1 = std::time::Instant::now();
    let st2 = idx.sync().unwrap();
    println!(
        "[bench] 增量（无改动）: {} ms (unchanged={})",
        t1.elapsed().as_millis(),
        st2.unchanged
    );

    let t2 = std::time::Instant::now();
    let hits = idx.search("keyword-2000", Mode::Content, 20).unwrap();
    println!("[bench] 全文检索: {} ms, {} 命中", t2.elapsed().as_millis(), hits.len());
    assert_eq!(hits.len(), 1);

    let t3 = std::time::Instant::now();
    let ph = idx.search("note-1999", Mode::Path, 20).unwrap();
    println!("[bench] 路径检索: {} ms, {} 命中", t3.elapsed().as_millis(), ph.len());
    assert!(!ph.is_empty());

    let t4 = std::time::Instant::now();
    let cn = idx.search("中文内容", Mode::Content, 20).unwrap();
    println!("[bench] 中文检索: {} ms, {} 命中", t4.elapsed().as_millis(), cn.len());
    assert_eq!(cn.len(), 20, "中文子串应命中全部 4000 篇里的 20 条上限");

    println!("[bench] db_bytes = {}", idx.status().db_bytes);
}
