// flymd fork core：与 UI/Tauri 无关的纯逻辑，便于单测与后续 P2P 复用。
//
// 分层约定：
// - `fs`     目录遍历 / 读文件（替代前端逐条 stat）
// - `search` SQLite + FTS5 本地索引与检索
// - 后续 `p2p` 局域网同步也放这里，保证可以脱离 Tauri 单测
pub mod fs;
pub mod search;
pub mod trash;

pub use fs::{FileEntry, WalkResult};
pub use search::{Hit, Index, Mode, PushDoc, PushStats, Status, SyncStats};
