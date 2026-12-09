//! 目录遍历与条目元数据。
//!
//! 动机：flymd 原实现（`src/core/libraryFs.ts:listAllFiles`）在 JS 侧递归
//! `readDir` + 对每个条目再 `stat`，每个文件至少 2 次 IPC；一万个文件就是两万次
//! 跨进程调用，且全部串行。这里改成 Rust 侧一次 `walkdir` 走完整棵树，
//! 前端只收一次结果。

use serde::{Deserialize, Serialize};
use std::path::Path;
use walkdir::WalkDir;

/// 索引条目。`rel_path` 统一用 `/` 分隔，方便跨平台比较与前端展示。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileEntry {
    /// 相对 root 的路径（`/` 分隔）
    pub rel_path: String,
    /// 绝对路径（原样，Windows 下仍是 `\`）
    pub abs_path: String,
    /// 文件名（含后缀）
    pub name: String,
    /// 字节数
    pub size: u64,
    /// 修改时间（epoch 毫秒）
    pub mtime_ms: u64,
}

/// 遍历结果
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct WalkResult {
    pub entries: Vec<FileEntry>,
    /// 达到 max_files 上限被截断（用于前端提示“索引不完整”）
    pub truncated: bool,
    /// 被跳过的目录数量
    pub dirs_skipped: usize,
}

/// 库侧栏认可的文档后缀（与 `libraryFs.isSupportedDoc` 对齐，多了 markdown 变体）
pub const DOC_EXTS: &[&str] = &["md", "markdown", "mdown", "mkd", "txt", "pdf"];

/// 纯文本后缀：直接按字节读成字符串
pub const TEXT_EXTS: &[&str] = &["md", "markdown", "mdown", "mkd", "txt"];

/// PDF：二进制，但要抽正文（fork 起支持，早期只索引文件名）
pub const PDF_EXT: &str = "pdf";

/// PDF 解析的输入上限：整份读进内存再交给 pdf_extract。
/// 超过就宁可不抽正文 —— 手机上解析一份 50MB 的扫描件能把内存打爆。
pub const MAX_PDF_INPUT_BYTES: usize = 32 * 1024 * 1024;

/// 默认单次遍历的文件上限：防止误选到盘根导致卡死
pub const DEFAULT_MAX_FILES: usize = 200_000;

fn ext_of(name: &str) -> String {
    match name.rsplit_once('.') {
        Some((_, e)) => e.trim().to_ascii_lowercase(),
        None => String::new(),
    }
}

/// 后缀是否属于待索引文档
pub fn is_doc_name(name: &str) -> bool {
    let e = ext_of(name);
    DOC_EXTS.iter().any(|x| *x == e)
}

/// 是否可读正文（纯文本）
pub fn is_text_name(name: &str) -> bool {
    let e = ext_of(name);
    TEXT_EXTS.iter().any(|x| *x == e)
}

/// 是否是 PDF（正文要单独解析，不能按文本读）
pub fn is_pdf_name(name: &str) -> bool {
    ext_of(name) == PDF_EXT
}

/// 跳过这些目录名：版本库、构建产物、缓存、系统目录。
/// 另外所有以 `.` 开头的目录一律跳过（.git/.obsidian/.trash/.vscode …）。
pub fn skip_dir_name(name: &str) -> bool {
    let n = name.trim().to_ascii_lowercase();
    if n.is_empty() || n.starts_with('.') {
        return true;
    }
    matches!(
        n.as_str(),
        "node_modules"
            | "target"
            | "dist"
            | "build"
            | "ebwebview"
            | "code cache"
            | "gpucache"
            | "service worker"
            | "system volume information"
            | "$recycle.bin"
            | "__pycache__"
    )
}

fn mtime_ms(md: &std::fs::Metadata) -> u64 {
    md.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn rel_slash(root: &Path, p: &Path) -> String {
    let rel = p.strip_prefix(root).unwrap_or(p);
    rel.components()
        .map(|c| c.as_os_str().to_string_lossy().to_string())
        .collect::<Vec<_>>()
        .join("/")
}

fn file_name_of(p: &Path) -> String {
    p.file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default()
}

/// 一次遍历整棵树，返回所有文档条目（按相对路径排序，保证结果稳定）。
///
/// - 不跟随软链/联接点（`follow_links(false)`），避免环路与越界；
/// - `max_files` 用尽即停止并置 `truncated`；
/// - 无权限的子目录会被静默跳过（walkdir 的 Err 分支）。
pub fn walk(root: &Path, max_files: usize) -> Result<WalkResult, String> {
    if !root.exists() {
        return Err(format!("根目录不存在: {}", root.display()));
    }
    if !root.is_dir() {
        return Err(format!("根路径不是目录: {}", root.display()));
    }
    let limit = if max_files == 0 { DEFAULT_MAX_FILES } else { max_files };
    let skipped = std::cell::Cell::new(0usize);

    let walker = WalkDir::new(root).follow_links(false).sort_by_file_name();
    let iter = walker.into_iter().filter_entry(|e| {
        if e.depth() == 0 {
            return true;
        }
        if e.file_type().is_dir() {
            if skip_dir_name(&e.file_name().to_string_lossy()) {
                skipped.set(skipped.get() + 1);
                return false;
            }
        }
        true
    });

    let mut entries: Vec<FileEntry> = Vec::new();
    let mut truncated = false;

    for item in iter {
        if entries.len() >= limit {
            truncated = true;
            break;
        }
        let item = match item {
            Ok(v) => v,
            // 权限/瞬时错误：跳过这一个，不影响整棵树
            Err(_) => continue,
        };
        if item.depth() == 0 || item.file_type().is_dir() {
            continue;
        }
        let name = file_name_of(item.path());
        if !is_doc_name(&name) {
            continue;
        }
        let md = match item.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        entries.push(FileEntry {
            rel_path: rel_slash(root, item.path()),
            abs_path: item.path().to_string_lossy().to_string(),
            name,
            size: md.len(),
            mtime_ms: mtime_ms(&md),
        });
    }

    entries.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(WalkResult {
        entries,
        truncated,
        dirs_skipped: skipped.get(),
    })
}

/// 只读前 `max_bytes` 个字节；返回 (字节, 是否被截断)
pub fn read_limited(abs: &Path, max_bytes: usize) -> std::io::Result<(Vec<u8>, bool)> {
    use std::io::Read;
    let f = std::fs::File::open(abs)?;
    let mut buf = Vec::with_capacity(4096);
    f.take(max_bytes as u64 + 1).read_to_end(&mut buf)?;
    let truncated = buf.len() > max_bytes;
    if truncated {
        buf.truncate(max_bytes);
    }
    Ok((buf, truncated))
}

/// 取正文（截断到 max_bytes；含 NUL 视为二进制，返回空串）
pub fn read_body(abs: &Path, max_bytes: usize) -> (String, u64, bool) {
    let (bytes, cut) = match read_limited(abs, max_bytes) {
        Ok(v) => v,
        Err(_) => return (String::new(), 0, false),
    };
    let n = bytes.len() as u64;
    let probe = bytes.len().min(4096);
    if bytes[..probe].contains(&0u8) {
        return (String::new(), n, cut);
    }
    // 非法 UTF-8 用替换字符兜底，不丢整份文件
    (String::from_utf8_lossy(&bytes).to_string(), n, cut)
}

/// 按字符边界截断（不切坏 UTF-8），返回 (文本, 是否被截断)
pub fn truncate_chars(text: &str, max_chars: usize) -> (String, bool) {
    if text.chars().count() <= max_chars {
        return (text.to_string(), false);
    }
    (text.chars().take(max_chars).collect(), true)
}

/// 把 PDF 抽出的原始文本归一化成「适合全文索引」的正文。
///
/// PDF 抽取器的输出特点：**每行都硬换行**、页与页之间是 `\f`、经常夹控制字符。
/// 不处理的话英文词组永远搜不到（"hello world" 被换行拆成两行），
/// 所以这里的规则与前端 `src/fork/pdfText.ts` 的 `normalizePdfText` 对齐：
/// - `\f` / 连续空行 = 段落边界（保留，snippet 才不会变成一整段）；
/// - 单个换行 = 空格（把被硬换行切开的句子接回去）；
/// - 行尾 `-` 且下一行以字母开头 = 英文断词，直接拼接；
/// - 控制字符 / 各种窄空格折叠成普通空格。
pub fn normalize_pdf_text(raw: &str) -> String {
    // 换页符 = 页边界 = 段落边界，先替换成两个换行（单换行会被合并成空格）
    let pages = raw.replace('\u{000c}', "\n\n");
    let cleaned: String = pages
        .chars()
        .map(|c| match c {
            '\r' => '\n',
            '\u{00a0}' | '\u{2007}' | '\u{202f}' | '\u{200b}' => ' ',
            c if c.is_control() && c != '\n' && c != '\t' => ' ',
            c => c,
        })
        .collect();

    fn join_lines(lines: &[String]) -> String {
        let mut out = String::new();
        for (i, line) in lines.iter().enumerate() {
            if i == 0 {
                out.push_str(line);
                continue;
            }
            let next_starts_alpha = line
                .chars()
                .next()
                .map(|c| c.is_ascii_alphabetic())
                .unwrap_or(false);
            if out.ends_with('-') && next_starts_alpha {
                out.pop();
                out.push_str(line);
            } else {
                out.push(' ');
                out.push_str(line);
            }
        }
        out
    }

    let mut paragraphs: Vec<String> = Vec::new();
    let mut cur: Vec<String> = Vec::new();
    for line in cleaned.split('\n') {
        let t = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if t.is_empty() {
            if !cur.is_empty() {
                paragraphs.push(join_lines(&cur));
                cur.clear();
            }
            continue;
        }
        cur.push(t);
    }
    if !cur.is_empty() {
        paragraphs.push(join_lines(&cur));
    }
    paragraphs.join("\n\n")
}

/// 抽 PDF 正文：`max_input` 限制送进解析器的字节数，`max_chars` 限制入库字符数。
///
/// 返回 (正文, 实际读入字节数, 是否被截断)。任何解析失败都返回空正文 ——
/// 调用方据此退回「只索引文件名」，不能让一个坏 PDF 让整次同步失败。
pub fn read_pdf_text(abs: &Path, max_input: usize, max_chars: usize) -> (String, u64, bool) {
    let (bytes, input_cut) = match read_limited(abs, max_input) {
        Ok(v) => v,
        Err(_) => return (String::new(), 0, false),
    };
    let n = bytes.len() as u64;
    // 被截断的 PDF 结构是坏的（xref 全错），解析出来多半是乱码，不如不抽
    if input_cut {
        return (String::new(), n, true);
    }
    let raw = match pdf_extract::extract_text_from_mem(&bytes) {
        Ok(t) => t,
        Err(_) => return (String::new(), n, false),
    };
    let text = normalize_pdf_text(&raw);
    let (out, cut) = truncate_chars(&text, max_chars);
    (out, n, cut)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skip_rules() {
        assert!(skip_dir_name(".git"));
        assert!(skip_dir_name("node_modules"));
        assert!(skip_dir_name("Target"));
        assert!(!skip_dir_name("notes"));
        assert!(!skip_dir_name("工作"));
    }

    #[test]
    fn ext_rules() {
        assert!(is_doc_name("a.md"));
        assert!(is_doc_name("a.MARKDOWN"));
        assert!(is_doc_name("a.pdf"));
        assert!(!is_doc_name("a.png"));
        assert!(is_text_name("a.md"));
        assert!(!is_text_name("a.pdf"));
    }

    #[test]
    fn pdf_ext_is_not_text() {
        // 两者必须分开判断：PDF 是二进制，按文本读只会拿到 NUL 串
        assert!(is_pdf_name("a.pdf"));
        assert!(is_pdf_name("报告.PDF"));
        assert!(!is_pdf_name("a.md"));
        assert!(!is_pdf_name("pdf"));
        assert!(is_doc_name("a.pdf") && !is_text_name("a.pdf"));
    }

    #[test]
    fn normalize_pdf_text_joins_hard_wrapped_lines() {
        // PDF 每行都硬换行：不合并的话 "hello world" 在全文索引里永远是两个词
        assert_eq!(normalize_pdf_text("hello\nworld"), "hello world");
        assert_eq!(
            normalize_pdf_text("第一行\n第二行"),
            "第一行 第二行",
            "中文也按行合并"
        );
    }

    #[test]
    fn normalize_pdf_text_keeps_paragraphs() {
        let raw = "段落一第一行\n段落一第二行\n\n\n段落二";
        assert_eq!(normalize_pdf_text(raw), "段落一第一行 段落一第二行\n\n段落二");
    }

    #[test]
    fn normalize_pdf_text_rejoins_hyphenated_words() {
        // 英文 PDF 的词尾断词：inter-\nesting → interesting
        assert_eq!(normalize_pdf_text("inter-\nesting"), "interesting");
        // 中文行尾的连字符不是断词，原样保留
        assert_eq!(normalize_pdf_text("项目-\n完成"), "项目- 完成");
    }

    #[test]
    fn normalize_pdf_text_strips_control_and_formfeed() {
        let raw = "第一页\u{0}\u{1}内容\u{c}第二页";
        let out = normalize_pdf_text(raw);
        assert!(!out.contains('\u{0}'), "控制字符必须清掉");
        assert!(!out.contains('\u{c}'), "换页符必须清掉");
        assert_eq!(out, "第一页 内容\n\n第二页", "换页符当段落边界");
    }

    #[test]
    fn truncate_chars_respects_boundary() {
        assert_eq!(truncate_chars("汉字", 5), ("汉字".to_string(), false));
        let (t, cut) = truncate_chars("汉字内容", 2);
        assert_eq!(t, "汉字");
        assert!(cut);
    }

    /// 造一份结构合法的最小 PDF（一页、Helvetica、单行文本）。
    ///
    /// 手写 xref 偏移最容易被写错，所以这里按顺序拼对象并记录真实偏移 ——
    /// 这样测试同时也在验证「解析器能读我们产出的标准 PDF」。
    fn minimal_pdf(page_text: &str) -> Vec<u8> {
        let content = format!("BT /F1 12 Tf 20 200 Td ({page_text}) Tj ET\n");
        let objects = [
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] \
             /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>"
                .to_string(),
            format!(
                "<< /Length {} >>\nstream\n{}endstream",
                content.len(),
                content
            ),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica \
             /Encoding /WinAnsiEncoding >>"
                .to_string(),
        ];

        let mut out: Vec<u8> = Vec::new();
        out.extend_from_slice(b"%PDF-1.4\n");
        let mut offsets: Vec<usize> = Vec::new();
        for (i, body) in objects.iter().enumerate() {
            offsets.push(out.len());
            out.extend_from_slice(format!("{} 0 obj\n{}\nendobj\n", i + 1, body).as_bytes());
        }
        let xref_at = out.len();
        out.extend_from_slice(format!("xref\n0 {}\n", objects.len() + 1).as_bytes());
        out.extend_from_slice(b"0000000000 65535 f \n");
        for off in &offsets {
            out.extend_from_slice(format!("{:010} 00000 n \n", off).as_bytes());
        }
        out.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n",
                objects.len() + 1,
                xref_at
            )
            .as_bytes(),
        );
        out
    }

    fn temp_file(name: &str, bytes: &[u8]) -> std::path::PathBuf {
        let mut p = std::env::temp_dir();
        p.push(format!(
            "flymd-fs-{name}-{}-{}.bin",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::write(&p, bytes).expect("写临时文件失败");
        p
    }

    #[test]
    fn read_pdf_text_extracts_real_pdf() {
        let pdf = minimal_pdf("Hello Index");
        let path = temp_file("ok", &pdf);
        let (text, n, cut) = read_pdf_text(&path, MAX_PDF_INPUT_BYTES, 10_000);
        let _ = std::fs::remove_file(&path);

        assert!(n > 0, "应该读到字节");
        assert!(!cut);
        assert!(
            text.contains("Hello Index"),
            "PDF 正文必须抽出来，实际: {text:?}"
        );
    }

    #[test]
    fn read_pdf_text_respects_char_limit() {
        let pdf = minimal_pdf("Hello Index");
        let path = temp_file("cut", &pdf);
        let (text, _, cut) = read_pdf_text(&path, MAX_PDF_INPUT_BYTES, 3);
        let _ = std::fs::remove_file(&path);

        assert!(cut, "超上限必须标记截断");
        assert_eq!(text.chars().count(), 3);
    }

    #[test]
    fn read_pdf_text_returns_empty_for_garbage() {
        // 坏文件不能 panic，也不能把整次同步带崩
        let path = temp_file("bad", b"not a pdf at all");
        let (text, n, _) = read_pdf_text(&path, MAX_PDF_INPUT_BYTES, 10_000);
        let _ = std::fs::remove_file(&path);
        assert!(text.is_empty(), "解析失败要返回空正文");
        assert!(n > 0);
    }

    #[test]
    fn read_pdf_text_skips_oversized_input() {
        let pdf = minimal_pdf("Hello Index");
        let path = temp_file("big", &pdf);
        // 输入上限设得比文件小 → 结构被截断，不解析
        let (text, _, cut) = read_pdf_text(&path, 32, 10_000);
        let _ = std::fs::remove_file(&path);
        assert!(text.is_empty(), "被截断的 PDF 不抽正文");
        assert!(cut);
    }

    #[test]
    fn rel_slash_uses_forward_slash() {
        let root = Path::new("/tmp/lib");
        let p = Path::new("/tmp/lib/a/b.md");
        assert_eq!(rel_slash(root, p), "a/b.md");
    }
}
