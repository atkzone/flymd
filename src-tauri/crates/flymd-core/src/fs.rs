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

/// 可以读正文入库的后缀（pdf 只做文件名索引，不抽正文）
pub const TEXT_EXTS: &[&str] = &["md", "markdown", "mdown", "mkd", "txt"];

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

/// 是否可读正文
pub fn is_text_name(name: &str) -> bool {
    let e = ext_of(name);
    TEXT_EXTS.iter().any(|x| *x == e)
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
    fn rel_slash_uses_forward_slash() {
        let root = Path::new("/tmp/lib");
        let p = Path::new("/tmp/lib/a/b.md");
        assert_eq!(rel_slash(root, p), "a/b.md");
    }
}
