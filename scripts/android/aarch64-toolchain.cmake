# 给"自己不传 ANDROID_ABI"的 CMake 构建脚本兜底（aws-lc-sys 就是典型）。
#
# 背景：aws-lc-sys 0.34 的 configure_android() 只设置 CMAKE_SYSTEM_NAME/PROCESSOR，
# 不传 ANDROID_ABI；CMake 一旦走 Android 平台分支就会自动加载 NDK 工具链，
# 而 NDK 工具链在 ANDROID_ABI 缺失时默认 armeabi-v7a → 加 -march=armv7-a，
# 与 aws-lc-sys 自己加的 --target=aarch64-linux-android24 直接打架：
#   clang: error: unsupported argument 'armv7-a' to option '-march='
#
# 用法（在跑 tauri android build 之前导出环境变量）：
#   export ANDROID_NDK=<ndk 目录>
#   export ANDROID_NDK_HOME=$ANDROID_NDK
#   export CMAKE_TOOLCHAIN_FILE=<本文件绝对路径>
#   export ANDROID_PLATFORM=android-24   # 与 gen/android/app/build.gradle.kts 的 minSdk 对齐
#
# 本文件只做两件事：把 ABI/平台变量预置成正确值，再转交 NDK 官方工具链。

if(NOT DEFINED ENV{ANDROID_NDK})
  message(FATAL_ERROR "请先导出 ANDROID_NDK 指向 NDK 根目录")
endif()

set(ANDROID_ABI "arm64-v8a" CACHE STRING "Android ABI" FORCE)
if(NOT DEFINED ANDROID_PLATFORM AND DEFINED ENV{ANDROID_PLATFORM})
  set(ANDROID_PLATFORM "$ENV{ANDROID_PLATFORM}" CACHE STRING "Android platform" FORCE)
endif()
set(ANDROID_NDK "$ENV{ANDROID_NDK}" CACHE PATH "Android NDK" FORCE)

include("$ENV{ANDROID_NDK}/build/cmake/android.toolchain.cmake")
