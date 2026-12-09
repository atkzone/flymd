// flymd 桌面端可执行入口（bin 目标）—— 故意保持极薄。
//
// 实现全部在 `lib.rs`（lib 目标，`flymd_lib`）。
// 这两个文件以前共用同一份 `path = "src/main.rs"`，于是同一个 crate 被编两遍：
// lib 一套 staticlib/cdylib/rlib、bin 一套可执行产物，release+LTO 下每套都要走
// 完整优化流水线，构建时间从 ~4.5min 涨到 ~15min。
//
// 所以这里只能有：Windows 子系统声明 + 一行 `run()` 调用。
// 不要往这个文件里加 `mod fork`、`tauri::Builder` 或任何业务代码 —— 那些属于 lib，
// 抄回来就把双编带回来了（`tests/build-shape.test.mjs` 会咬住行数与关键符号）。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
  flymd_lib::run();
}
