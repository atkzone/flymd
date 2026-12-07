fn main() {
  // 生成 Tauri 上下文（嵌入 tauri.conf.json 等）
  tauri_build::build();

  // fork：完整版本号（`1.4.5.Modify26120702`）不进 Cargo.toml —— 那里必须是严格 semver，
  // 三段式会被 cargo 直接拒（unexpected character '.' after patch version）。
  // 完整版号只存在仓库根 VERSION，由构建期注入供应用内展示（`fork_api` 的 ping / 关于页）。
  println!("cargo:rerun-if-changed=../VERSION");
  if let Ok(raw) = std::fs::read_to_string("../VERSION") {
    if let Some(v) = raw.lines().next().map(str::trim).filter(|s| !s.is_empty()) {
      println!("cargo:rustc-env=FLYMD_FULL_VERSION={v}");
    }
  }
}
