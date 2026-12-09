# rustc target triple → NDK ABI 名。**唯一权威**，不要别处再抄一份。
#
# 为什么单拎一个文件：这是纯映射（无 NDK 依赖），所以能用 `cmake -P` 直接跑
# 并通过测试逐条断言（tests/android-multiabi.test.mjs）。写在 android-toolchain.cmake
# 里就没法单独验证 —— 那个文件第一行就 include NDK 官方工具链。
#
# 用法：
#   include("abi-from-target.cmake")
#   flymd_abi_for_target("${triple}" out_var)   # 不认识的 triple ⇒ out_var 为空串
function(flymd_abi_for_target triple out_var)
  set(_abi "")
  if(triple MATCHES "^aarch64-linux-android")
    set(_abi "arm64-v8a")
  elseif(triple MATCHES "^(armv7|armv7a|thumbv7neon)-linux-androideabi")
    set(_abi "armeabi-v7a")
  elseif(triple MATCHES "^x86_64-linux-android")
    set(_abi "x86_64")
  elseif(triple MATCHES "^i686-linux-android")
    set(_abi "x86")
  endif()
  set(${out_var} "${_abi}" PARENT_SCOPE)
endfunction()
