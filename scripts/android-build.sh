#!/usr/bin/env bash
# Android 出包一键脚本（Windows / Git Bash）。
#
# 解决三件本机必踩的事，避免每次都手敲：
#   1. NDK / JDK 路径与 ANDROID_PLATFORM 要和 gen/android 的 minSdk 对齐；
#   2. aws-lc-sys 不传 ANDROID_ABI → 走 scripts/android/aarch64-toolchain.cmake 兜底；
#   3. tauri 的 beforeBuildCommand 是 `vite build`，PATH 里必须有 node_modules/.bin。
#
# 用法：bash scripts/android-build.sh [额外 tauri 参数]
#   ANDROID_TARGETS="aarch64" bash scripts/android-build.sh   # 只出 arm64（快 4 倍，日常够用）
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ANDROID_HOME="${ANDROID_HOME:-C:/Users/Arthurs/AppData/Local/Android/Sdk}"
JDK_HOME="${JDK_HOME:-D:/jdk-17/jdk-17.0.20.1+1}"
# 取 NDK 目录下版本号最大的一个
NDK_DIR="$(ls -d "$ANDROID_HOME"/ndk/* 2>/dev/null | sort -V | tail -1)"
CMAKE_BIN_DIR="/c/Users/Arthurs/.workbuddy/binaries/python/envs/tools/Scripts"

export JAVA_HOME="$JDK_HOME"
export ANDROID_HOME
export ANDROID_NDK="$NDK_DIR"
export ANDROID_NDK_HOME="$NDK_DIR"
export ANDROID_PLATFORM="${ANDROID_PLATFORM:-android-24}"
# 必须用 Windows 路径（D:/...）传给 CMake；MSYS 的 /d/... 形式 CMake 读不到，
# 表现是工具链文件被静默忽略、ABI 回落到 armeabi-v7a。
TC_FILE="$REPO_ROOT/scripts/android/aarch64-toolchain.cmake"
if command -v cygpath >/dev/null 2>&1; then
  TC_FILE="$(cygpath -m "$TC_FILE")"
fi
export CMAKE_TOOLCHAIN_FILE="$TC_FILE"
# cmake-rs 在 Windows 默认选 Visual Studio 生成器，对 Android 交叉编译是死路
# （会在 project() 里去问 MSBuild 要 VCTargetsPath）。必须钉死 Ninja，
# 并把 SDK 自带的 ninja.exe 放进 PATH。
export CMAKE_GENERATOR="Ninja"
export PATH="$ANDROID_HOME/cmake/3.22.1/bin:$REPO_ROOT/node_modules/.bin:$CMAKE_BIN_DIR:$JAVA_HOME/bin:$PATH"
echo "[android-build] NDK=$ANDROID_NDK"
echo "[android-build] PLATFORM=$ANDROID_PLATFORM"
echo "[android-build] toolchain=$CMAKE_TOOLCHAIN_FILE"

cd "$REPO_ROOT"
# WorkDaddy 的 safe-delete shim 会通过 NODE_OPTIONS 注入 --require，
# 把 vite 清空 dist/ 的 rmSync 变成"丢回收站"，在构建里直接 ETIMEDOUT。
# 构建期间清掉，让 node 走原生 fs。
unset NODE_OPTIONS
node scripts/ensure-icons.cjs
# Tauri 生成的 4 个 Gradle 模块在 cargo registry（可能在 C: 盘）上：Kotlin 编译跨盘必崩、
# 且产物会写回只读 registry 目录。复制进工程再用 settings.gradle 覆盖目录。
bash "$REPO_ROOT/scripts/android/vendor-gradle-modules.sh"
# SAF 插件源码（gen/ 被 gitignore，真源码在 src-tauri/mobile/android/）
bash "$REPO_ROOT/scripts/android/install-saf-plugin.sh"
if [ "${FLYMD_CLEAN:-0}" = "1" ]; then
  rm -rf "$REPO_ROOT/src-tauri/gen/android/app/build" "$REPO_ROOT/src-tauri/gen/android/build" 2>/dev/null || true
fi
npx tauri android build --apk true ${ANDROID_TARGETS:+-t $ANDROID_TARGETS} "$@"
