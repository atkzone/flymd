#!/usr/bin/env bash
# 把 Tauri 生成的 4 个 Gradle 模块源码从 cargo registry 复制进工程，并让 settings.gradle 指过来。
#
# 为什么必须做（本机实测 2026-12-06）：
#   1. `:tauri-android:compileReleaseKotlin` 会把产物写回
#      C:\Users\...\.cargo\registry\src\...\tauri-2.9.3\mobile\android\build\ —— 那里是只读的
#      registry 目录（沙箱也拦），报 `error while writing ... (Permission denied)` → `拒绝访问。`
#   2. 源码在 C:、工程在 D: 时，Kotlin 增量编译算相对路径会抛
#      `IllegalArgumentException: this and base files have different roots`。
# 复制到工程盘后两个问题同时消失。幂等：已存在则只刷新，不做无谓拷贝。
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
GEN="$REPO_ROOT/src-tauri/gen/android"
CARGO_ROOT="${CARGO_ROOT:-$HOME/.cargo}"
REG_SRC="$CARGO_ROOT/registry/src"

find_crate_dir() {
  # $1 = 目录模式（相对 registry/src/<hash>/）
  local pat="$1" hit
  hit="$(ls -d "$REG_SRC"/*/$pat 2>/dev/null | sort -V | tail -1)"
  [ -n "$hit" ] || { echo "!! 找不到 cargo registry 目录：$pat" >&2; return 1; }
  printf '%s\n' "$hit"
}

# name -> registry 相对路径
declare -a NAMES=(tauri-android tauri-plugin-dialog tauri-plugin-fs tauri-plugin-opener)
declare -a SRCS=("tauri-*/mobile/android" "tauri-plugin-dialog-*/android" "tauri-plugin-fs-*/android" "tauri-plugin-opener-*/android")

mkdir -p "$GEN/vendor"
for i in "${!NAMES[@]}"; do
  name="${NAMES[$i]}"
  src="$(find_crate_dir "${SRCS[$i]}")"
  dst="$GEN/vendor/$name"
  # 只清理构建残留，源码按需刷新
  rm -rf "$dst/build" "$dst/.gradle" 2>/dev/null || true
  mkdir -p "$dst"
  # 用 tar 带排除复制：registry 里的 build/ 可能是失败编译留下的半成品，
  # 直接 `cp -a` 会把锁死的 class 文件一起搬过来，随后 rm 卡住。
  ( cd "$src" && tar -cf - --exclude=build --exclude=.gradle . ) | ( cd "$dst" && tar -xf - )
  echo "[vendor] $name <- $src"
done

# settings.gradle 里加一段覆盖：tauri.settings.gradle 仍然指向 C: 盘 registry，
# 这里在 include 之后把 projectDir 改到工程内副本（settings 阶段允许改）。
SETTINGS="$GEN/settings.gradle"
# Windows 原生 python 不认 MSYS 的 /d/... 形式，转成 D:/...
if command -v cygpath >/dev/null 2>&1; then
  SETTINGS="$(cygpath -m "$SETTINGS")"
fi
python - "$SETTINGS" <<'PY'
import sys
p = sys.argv[1]
s = open(p, encoding='utf-8').read()
marker = '// --- vendored gradle modules (scripts/android/vendor-gradle-modules.sh) ---'
block = marker + '''
// tauri.settings.gradle 把模块目录指向 cargo registry（可能在 C: 盘）。跨盘会让 Kotlin
// 编译崩在 relativeTo，并且产物会写回只读的 registry 目录。工程内已有副本就改指过来。
['tauri-android', 'tauri-plugin-dialog', 'tauri-plugin-fs', 'tauri-plugin-opener'].each { name ->
    def vendored = file("vendor/${name}")
    if (vendored.exists()) {
        project(":${name}").projectDir = vendored
    }
}
'''
if marker in s:
    s = s[:s.index(marker)].rstrip() + '\n' + block
else:
    s = s.rstrip() + '\n' + block
open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('[vendor] settings.gradle -> 已接上 vendor/ 覆盖')
PY
