# 给"自己不传 ANDROID_ABI"的 CMake 构建脚本兜底（aws-lc-sys 就是典型），
# 并让同一个文件同时服务 arm64 / armv7 / x86 / x86_64 四种 ABI。
#
# 背景：aws-lc-sys 0.34 的 configure_android() 只设置 CMAKE_SYSTEM_NAME/PROCESSOR，
# 不传 ANDROID_ABI；CMake 一旦走 Android 平台分支就会自动加载 NDK 工具链，
# 而 NDK 工具链在 ANDROID_ABI 缺失时默认 armeabi-v7a → 加 -march=armv7-a，
# 与 aws-lc-sys 自己加的 --target=aarch64-linux-android24 直接打架：
#   clang: error: unsupported argument 'armv7-a' to option '-march='
#
# 多 ABI 的难点：CMAKE_TOOLCHAIN_FILE 是**整次构建唯一**的环境变量，但 cargo 会为
# 每个 target 并行编译、环境变量不按 target 变。所以这里不写死 ABI，而是读
# rustc 给 build script 注入的 `TARGET`（如 armv7-linux-androideabi）—— 它天然是
# "当前正在编哪个架构"的唯一可信来源，且每个 crate 的构建目录各自独立（缓存不串）。
#
# ABI 来源优先级：TARGET → FLYMD_ANDROID_ABI（手工跑 cmake）→ arm64-v8a（本机历史默认）。
# TARGET 存在但不认识 ⇒ 直接 FATAL：那是配置错误，默默产出错架构的 .so 更糟。
#
# 用法（在跑 tauri android build 之前导出环境变量）：
#   export ANDROID_NDK=<ndk 目录>
#   export ANDROID_NDK_HOME=$ANDROID_NDK
#   export CMAKE_TOOLCHAIN_FILE=<本文件绝对路径>
#   export ANDROID_PLATFORM=android-24   # 与 gen/android/app/build.gradle.kts 的 minSdk 对齐

if(NOT DEFINED ENV{ANDROID_NDK})
  message(FATAL_ERROR "请先导出 ANDROID_NDK 指向 NDK 根目录")
endif()

include("${CMAKE_CURRENT_LIST_DIR}/abi-from-target.cmake")

set(_flymd_abi "")
if(DEFINED ENV{TARGET} AND NOT "$ENV{TARGET}" STREQUAL "")
  flymd_abi_for_target("$ENV{TARGET}" _flymd_abi)
  if(NOT _flymd_abi)
    message(FATAL_ERROR
      "未知的 Android target triple：$ENV{TARGET}\n"
      "支持：aarch64-linux-android / armv7-linux-androideabi / i686-linux-android / x86_64-linux-android")
  endif()
elseif(DEFINED ENV{FLYMD_ANDROID_ABI} AND NOT "$ENV{FLYMD_ANDROID_ABI}" STREQUAL "")
  set(_flymd_abi "$ENV{FLYMD_ANDROID_ABI}")
else()
  # 没有 TARGET 说明是手工跑 cmake（或某个工具清空了环境）：保持本机历史行为，
  # 不要因为读不到变量就把整个构建炸掉。
  set(_flymd_abi "arm64-v8a")
  message(WARNING "[android-toolchain] 没有 TARGET/FLYMD_ANDROID_ABI，ABI 回落到 arm64-v8a")
endif()

set(ANDROID_ABI "${_flymd_abi}" CACHE STRING "Android ABI (from cargo TARGET)" FORCE)
if(NOT DEFINED ANDROID_PLATFORM AND DEFINED ENV{ANDROID_PLATFORM})
  set(ANDROID_PLATFORM "$ENV{ANDROID_PLATFORM}" CACHE STRING "Android platform" FORCE)
endif()
set(ANDROID_NDK "$ENV{ANDROID_NDK}" CACHE PATH "Android NDK" FORCE)
message(STATUS "[android-toolchain] ABI=${ANDROID_ABI} (TARGET=$ENV{TARGET})")

include("$ENV{ANDROID_NDK}/build/cmake/android.toolchain.cmake")
