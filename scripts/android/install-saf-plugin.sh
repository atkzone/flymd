#!/usr/bin/env bash
# 把 fork 自有的 Kotlin 源码装进 Tauri 生成的 Android 工程。
#
# 为什么要这层：`src-tauri/gen/` 被 .gitignore 忽略（它是 `tauri android init` 的产物），
# 直接往 gen/android 里写 Kotlin 等于把代码丢掉。真源码放 src-tauri/mobile/android/，
# 每次构建前同步进去 —— 幂等：内容一致就跳过，避免让 Gradle 反复重编。
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SRC="$REPO_ROOT/src-tauri/mobile/android/app/src/main/java"
DST="$REPO_ROOT/src-tauri/gen/android/app/src/main/java"

if [ ! -d "$DST" ]; then
  echo "[saf] 未找到 $DST —— 请先跑一次 'npx tauri android init' 生成工程"
  exit 1
fi

copied=0
while IFS= read -r rel; do
  src="$SRC/$rel"
  dst="$DST/$rel"
  if [ -f "$dst" ] && cmp -s "$src" "$dst"; then
    continue
  fi
  mkdir -p "$(dirname "$dst")"
  cp "$src" "$dst"
  copied=$((copied + 1))
  echo "[saf] 已同步 $rel"
done < <(cd "$SRC" && find . -name '*.kt' -not -path './com/flymd/generated/*' | sed 's|^\./||')

if [ "$copied" = "0" ]; then
  echo "[saf] Kotlin 源码已是最新（0 个文件变化）"
fi
