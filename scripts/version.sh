#!/usr/bin/env bash
# fork 版本号规则（唯一权威 = 仓库根 VERSION 文件）：
#
#   <上游基线> . Modify <YYMMDD> <两位序号>
#
#   上游基线 1.4.5 → 今天第 1 次编译 1.4.5.Modify26120701
#                    今天第 2 次编译 1.4.5.Modify26120702
#                    明天第 1 次编译 1.4.5.Modify26120801
#
# 用法：
#   bash scripts/version.sh get     # 打印当前完整版本号
#   bash scripts/version.sh next    # 取下一个版本号（写 VERSION/.release-seq，并同步基线到三处清单）
#   bash scripts/version.sh base    # 打印上游基线（= 合法 semver 部分）
#
# 为什么三处清单只写基线：Cargo.toml 与 tauri.conf.json 的 version 必须是**严格 semver**，
# `1.4.5.Modify26120702` 会被直接拒绝（Cargo: "unexpected character '.' after patch version"，
# tauri-build: "package > version must be a semver string"）。所以：
#   - 三处清单 = 基线（1.4.5），保证构建能过；
#   - 完整版号 = VERSION 文件 → build.rs 注入 FLYMD_FULL_VERSION → 应用内展示（ping/关于）
#               + 产物文件名（dist-port/flymd-<完整版号>-*.apk|exe）。
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# node/原生程序只认 Windows 路径：MSYS 的 /z/... 会被当成相对路径拼成 Z:z...
REPO_ROOT_WIN="$(cygpath -m "$REPO_ROOT" 2>/dev/null || echo "$REPO_ROOT")"
VERSION_FILE="$REPO_ROOT/VERSION"
SEQ_FILE="$REPO_ROOT/.release-seq"

read_base() {
  local v=""
  if [ -f "$VERSION_FILE" ]; then
    v="$(head -1 "$VERSION_FILE" | tr -d '[:space:]')"
  fi
  if [ -z "$v" ]; then
    # 没有 VERSION 时退回清单里的现行版本（首次引入本规则的那一次）
    v="$(grep -m1 '^version = ' "$REPO_ROOT/src-tauri/Cargo.toml" | sed -E 's/.*"([^"]+)".*/\1/')"
  fi
  echo "${v%%.Modify*}"
}

# 把基线写进三处清单（幂等；只改 version 行）
sync_manifests() {
  local base="$1"
  node - "$REPO_ROOT_WIN" "$base" <<'NODE'
const fs = require('fs')
const path = require('path')
const [root, base] = process.argv.slice(2)
const edits = [
  ['src-tauri/Cargo.toml', (s) => s.replace(/^version = "[^"]*"/m, `version = "${base}"`)],
  ['src-tauri/tauri.conf.json', (s) => s.replace(/"version":\s*"[^"]*"/, `"version": "${base}"`)],
  ['package.json', (s) => s.replace(/"version":\s*"[^"]*"/, `"version": "${base}"`)],
]
for (const [rel, fn] of edits) {
  const p = path.join(root, rel)
  const before = fs.readFileSync(p, 'utf8')
  const after = fn(before)
  if (after !== before) fs.writeFileSync(p, after)
}
NODE
}

next_version() {
  local base today last full
  base="$(read_base)"
  today="$(date +%y%m%d)"

  last=0
  if [ -f "$SEQ_FILE" ]; then
    last="$(node -e '
      try {
        const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))
        process.stdout.write(String(j.date === process.argv[2] ? Number(j.last) || 0 : 0))
      } catch { process.stdout.write("0") }
    ' "$REPO_ROOT_WIN/.release-seq" "$today")"
  fi
  last=$((last + 1))
  full="${base}.Modify${today}$(printf '%02d' "$last")"

  echo "$full" > "$VERSION_FILE"
  printf '{"date":"%s","last":%d}\n' "$today" "$last" > "$SEQ_FILE"
  sync_manifests "$base"
  echo "$full"
}

case "${1:-get}" in
  get)
    if [ -f "$VERSION_FILE" ]; then
      head -1 "$VERSION_FILE" | tr -d '[:space:]'
      echo
    else
      read_base
    fi
    ;;
  base) read_base; echo ;;
  # 只把基线同步进三处清单，不递增序号（构建前置兜底）
  sync)
    base="$(read_base)"
    sync_manifests "$base"
    echo "$base"
    ;;
  next) next_version ;;
  *)
    echo "用法: bash scripts/version.sh {get|next|base}" >&2
    exit 2
    ;;
esac
