#!/usr/bin/env bash
# Windows 端出包（fork 版）：`tauri build --no-bundle` + 按完整版号命名落到 dist-port。
#
# 为什么单独成脚本：以前是手工三步（unset NODE_OPTIONS → CARGO_TARGET_DIR 指 ASCII → cp 改名），
# 每步忘一次就出一堆 `flymd-unknown-*.exe` 或干脆 ETIMEDOUT。
#
# 用法：bash scripts/win-build.sh
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${FLYMD_OUT_DIR:-$REPO_ROOT/dist-port}"

# NODE_OPTIONS 里的 safe-delete shim 会让 vite 清 dist 时 ETIMEDOUT（见 rust 编译手册）
unset NODE_OPTIONS

# 工程路径含中文（本机工作空间）：rustc/链接器按 GBK 转义会打不开对象文件，
# target 必须落在纯 ASCII 路径上（与 android-build.sh 同一条铁律）。
if printf '%s' "$REPO_ROOT" | grep -qP '[^\x00-\x7F]'; then
  export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-D:/Users/Arthurs/.workbuddy/tmp/flymd/src-tauri/target}"
  echo "[win-build] 仓库路径含非 ASCII，构建目录: $CARGO_TARGET_DIR"
fi

bash "$REPO_ROOT/scripts/version.sh" sync >/dev/null
VERSION="$(bash "$REPO_ROOT/scripts/version.sh" get)"
TARGET_DIR="${CARGO_TARGET_DIR:-$REPO_ROOT/src-tauri/target}"

cd "$REPO_ROOT"
# shellcheck disable=SC2086
npx tauri build --no-bundle ${FLYMD_EXTRA_ARGS:-}

EXE="$TARGET_DIR/release/flymd.exe"
[ -f "$EXE" ] || { echo "[win-build] 找不到产物: $EXE" >&2; exit 1; }
mkdir -p "$OUT_DIR"
OUT="$OUT_DIR/flymd-${VERSION}-win-x64.exe"
cp "$EXE" "$OUT"
echo "[win-build] version=$VERSION"
echo "[win-build] OK $(wc -c < "$OUT") bytes -> $OUT"
