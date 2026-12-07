// fork 自有能力（搜索索引 / 后续 P2P）的 Tauri 命令入口。
//
// 设计：**只有一个** 注册到 `generate_handler!` 的命令 `fork_api`，
// 内部按 `method` 分发。好处：
// - 上游 `main.rs` 只多两行（`mod fork;` + handler 一项），合并上游时几乎不冲突；
// - 后续加 P2P 方法不用再改 main.rs；
// - 前端只需一个 `invoke('fork_api', { method, payload })` 封装。
pub mod api;
pub mod mobile;
