#!/usr/bin/env bash
# Android 出包一键脚本（Windows / Git Bash）。
#
# 解决三件本机必踩的事，避免每次都手敲：
#   1. NDK / JDK 路径与 ANDROID_PLATFORM 要和 gen/android 的 minSdk 对齐；
#   2. aws-lc-sys 不传 ANDROID_ABI → 走 scripts/android/android-toolchain.cmake 兜底
#      （该文件按 cargo 的 TARGET 变量逐架构决定 ABI，所以同一个文件能服务多 ABI）；
#   3. tauri 的 beforeBuildCommand 是 `vite build`，PATH 里必须有 node_modules/.bin。
#
# 用法：bash scripts/android-build.sh [额外 tauri 参数]
#   ANDROID_TARGETS="aarch64"                bash scripts/android-build.sh  # 只出 arm64（最快）
#   ANDROID_TARGETS="aarch64 armv7"          bash scripts/android-build.sh  # 老机型也覆盖
#   ANDROID_TARGETS="aarch64 armv7 x86_64"   bash scripts/android-build.sh  # + 模拟器
#   不设 ANDROID_TARGETS ⇒ tauri 默认全量 4 个 ABI（最慢，首次要重编 aws-lc）
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ANDROID_HOME="${ANDROID_HOME:-C:/Users/Arthurs/AppData/Local/Android/Sdk}"
JDK_HOME="${JDK_HOME:-D:/jdk-17/jdk-17.0.20.1+1}"
# 环境里 ANDROID_HOME 可能是 Windows 形式（C:\... 或 C:/...）：
# 直接拼进 PATH 会变成 `C:/.../Sdk/cmake/3.22.1/bin`，**bash 按 POSIX 语义找不到这个目录**
# （`command -v ninja` 直接为空），于是 cmake 报
# "CMake was unable to find a build program corresponding to Ninja"。
# ⇒ PATH 一律用 cygpath -u 转成 /c/... 形式；传给 CMake 的参数仍用 Windows 形式（见 TC_FILE）。
ANDROID_HOME="${ANDROID_HOME:-C:/Users/Arthurs/AppData/Local/Android/Sdk}"
JDK_HOME="${JDK_HOME:-D:/jdk-17/jdk-17.0.20.1+1}"
ANDROID_HOME="${ANDROID_HOME//\\//}"
JDK_HOME="${JDK_HOME//\\//}"
to_msys() { cygpath -u "$1" 2>/dev/null || printf '%s' "$1"; }
ANDROID_HOME_MSYS="$(to_msys "$ANDROID_HOME")"
JDK_HOME_MSYS="$(to_msys "$JDK_HOME")"
# 取 NDK 目录下版本号最大的一个
# 取 NDK 目录下版本号最大的一个。
# 不用 `sort -V`：PATH 里 Windows 自带的 sort.exe 不认识这个开关（报错、退出码 0、
# 输出空）⇒ NDK_DIR 为空 ⇒ 构建在「NDK 不存在」上莫名失败。见 latest-dir.sh。
# shellcheck source=android/latest-dir.sh
. "$REPO_ROOT/scripts/android/latest-dir.sh"
# shellcheck source=android/pick-tool.sh
. "$REPO_ROOT/scripts/android/pick-tool.sh"
NDK_DIR="$(flymd_latest_dir "$ANDROID_HOME"/ndk/*)"
CMAKE_BIN_DIR="/c/Users/Arthurs/.workbuddy/binaries/python/envs/tools/Scripts"

export JAVA_HOME="$JDK_HOME"
export ANDROID_HOME
export ANDROID_NDK="$NDK_DIR"
export ANDROID_NDK_HOME="$NDK_DIR"
export ANDROID_PLATFORM="${ANDROID_PLATFORM:-android-24}"
# 必须用 Windows 路径（D:/...）传给 CMake；MSYS 的 /d/... 形式 CMake 读不到，
# 表现是工具链文件被静默忽略、ABI 回落到 armeabi-v7a。
TC_FILE="$REPO_ROOT/scripts/android/android-toolchain.cmake"
if command -v cygpath >/dev/null 2>&1; then
  TC_FILE="$(cygpath -m "$TC_FILE")"
fi
export CMAKE_TOOLCHAIN_FILE="$TC_FILE"
# ⚠️ 仓库路径里含中文（本机工作空间叫 `10_github找MD笔记`）时，Android 侧会**链接失败**：
# rustc 把 `--version-script=<target>/.../list` 这类参数按系统代码页（GBK）传给 ld.lld，
# 中文目录被转成 `\xd5\xd2MD\xb1\xca\xbc\xc7` 这种转义，lld 报
# `cannot open Z:\...\xd5\xd2...` / `Non-UTF-8 output`。
# 规避：构建产物全部落到纯 ASCII 目录（源码位置不变）。
if [ -z "${CARGO_TARGET_DIR:-}" ]; then
  CARGO_TARGET_DIR="Z:/wdDaily/_build/flymd-target"
fi
export CARGO_TARGET_DIR
echo "[android-build] CARGO_TARGET_DIR=$CARGO_TARGET_DIR"
# cmake-rs 在 Windows 默认选 Visual Studio 生成器，对 Android 交叉编译是死路
# （会在 project() 里去问 MSBuild 要 VCTargetsPath）。必须钉死 Ninja，
# 并把 SDK 自带的 ninja.exe 放进 PATH。
export CMAKE_GENERATOR="Ninja"
# 用 SDK 里**最新** cmake 自带的 ninja（写死 3.22.1 的话 SDK 一升级就失效），
# 并用 is_runnable 判存在：Windows 原生 exe 在 MSYS 里未必有执行位。
CMAKE_SDK_DIR="$(flymd_latest_dir "$ANDROID_HOME_MSYS/cmake"/*)"
NINJA_BIN="${CMAKE_SDK_DIR:-$ANDROID_HOME_MSYS/cmake/3.22.1}/bin"
is_runnable "$NINJA_BIN/ninja.exe" || echo "[android-build] 警告：$NINJA_BIN/ninja.exe 不存在，Ninja 生成器会失败" >&2
export PATH="$NINJA_BIN:$REPO_ROOT/node_modules/.bin:$CMAKE_BIN_DIR:$JDK_HOME_MSYS/bin:$PATH"
echo "[android-build] NDK=$ANDROID_NDK"
echo "[android-build] PLATFORM=$ANDROID_PLATFORM"
echo "[android-build] toolchain=$CMAKE_TOOLCHAIN_FILE"
echo "[android-build] cmake=$(command -v cmake || echo MISSING) ninja=$(command -v ninja || echo MISSING)"

cd "$REPO_ROOT"
# WorkDaddy 的 safe-delete shim 会通过 NODE_OPTIONS 注入 --require，
# 把 vite 清空 dist/ 的 rmSync 变成"丢回收站"，在构建里直接 ETIMEDOUT。
# 构建期间清掉，让 node 走原生 fs。
unset NODE_OPTIONS
node scripts/ensure-icons.cjs
# Tauri 生成的 4 个 Gradle 模块在 cargo registry（可能在 C: 盘）上：Kotlin 编译跨盘必崩、
# 且产物会写回只读 registry 目录。复制进工程再用 settings.gradle 覆盖目录。
bash "$REPO_ROOT/scripts/android/vendor-gradle-modules.sh"

# 仓库搬过家（target/ 一起搬过来）时，crate 的 CMakeCache.txt 里还写着旧绝对路径，
# cmake 会报 "CMakeCache.txt directory ... is different than the directory ..." 后失败。
# 判据照抄 cmake 自己那一条：缓存里记的 CMAKE_CACHEFILE_DIR ≠ 当前 build 目录 ⇒ 删掉整个 crate 构建目录重配。
purge_stale_cmake() {
  local target_dir="$CARGO_TARGET_DIR/$1/release/build"
  [ -d "$target_dir" ] || return 0
  while IFS= read -r cache; do
    [ -n "$cache" ] || continue
    local stored actual
    stored="$(sed -n 's/^CMAKE_CACHEFILE_DIR:INTERNAL=//p' "$cache" | head -1 | tr '\\' '/' | tr 'A-Z' 'a-z')"
    actual="$(dirname "$cache" | tr '\\' '/' | tr 'A-Z' 'a-z')"
    if [ -n "$stored" ] && [ "$stored" != "$actual" ]; then
      local crate_dir
      crate_dir="$(dirname "$(dirname "$(dirname "$cache")")")"
      echo "[android-build] 清理路径失效的 CMake 缓存: $crate_dir"
      rm -rf "$crate_dir"
    fi
  done < <(find "$target_dir" -name CMakeCache.txt -type f 2>/dev/null)
}
purge_stale_cmake aarch64-linux-android
purge_stale_cmake armv7-linux-androideabi
purge_stale_cmake i686-linux-android
purge_stale_cmake x86_64-linux-android

# SAF 插件源码（gen/ 被 gitignore，真源码在 src-tauri/mobile/android/）
bash "$REPO_ROOT/scripts/android/install-saf-plugin.sh"

# fork 版本号：三处清单必须是 semver 基线（1.4.5），完整版号（1.4.5.Modify26120702）
# 只在 VERSION 文件里 —— 出包前同步一次，免得手工改漏导致版本与产物名对不上。
bash "$REPO_ROOT/scripts/version.sh" sync >/dev/null
echo "[android-build] version=$(bash "$REPO_ROOT/scripts/version.sh" get) (baseline $(bash "$REPO_ROOT/scripts/version.sh" base))"

# AGP 默认拒绝「工程路径含非 ASCII 字符」（`Your project path contains non-ASCII characters`），
# 本机工作空间目录名带中文 ⇒ 直接把这条检查关掉。gen/android 被 gitignore，所以要在这里补。
GRADLE_PROPS="$REPO_ROOT/src-tauri/gen/android/gradle.properties"
if [ -f "$GRADLE_PROPS" ] && ! grep -q '^android.overridePathCheck=' "$GRADLE_PROPS"; then
  printf '\n# 工程路径含中文（本机工作空间），关掉 AGP 的 ASCII 路径检查\nandroid.overridePathCheck=true\n' >> "$GRADLE_PROPS"
  echo "[android-build] gradle.properties: added android.overridePathCheck=true"
fi
if [ "${FLYMD_CLEAN:-0}" = "1" ]; then
  rm -rf "$REPO_ROOT/src-tauri/gen/android/app/build" "$REPO_ROOT/src-tauri/gen/android/build" 2>/dev/null || true
fi
# ANDROID_TARGETS 可能是空格分隔的多个值（`aarch64 armv7`）。不加引号靠 word splitting
# 恰好也能跑，但空值/重复空格会让 `-t ""` 直接变成 "unknown target"；显式切数组更稳，
# 并且先打印实际会构建哪些 ABI —— 多 ABI 出包慢，用户得知道自己在等什么。
TARGETS=(${ANDROID_TARGETS:-})
if [ "${#TARGETS[@]}" -gt 0 ]; then
  echo "[android-build] targets=${TARGETS[*]}"
  npx tauri android build --apk true -t "${TARGETS[@]}" "$@"
else
  echo "[android-build] targets=all（未设 ANDROID_TARGETS ⇒ tauri 默认全量 ABI，最慢）"
  npx tauri android build --apk true "$@"
fi

# 出的是 *-unsigned.apk，未签名包真机装不上；出包即签（FLYMD_SIGN=0 可跳过）
if [ "${FLYMD_SIGN:-1}" = "1" ]; then
  bash "$REPO_ROOT/scripts/android/sign-apk.sh"
fi
