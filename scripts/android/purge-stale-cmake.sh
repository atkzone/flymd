#!/usr/bin/env bash
# 清理"不可复用"的 CMake 缓存目录（aws-lc-sys 等用 cmake-rs 构建的 crate）。
#
# 三种失效情形，肉眼看报错都指向别处：
#   ① 仓库搬过家（target/ 一起搬过来）：缓存里记的 CMAKE_CACHEFILE_DIR ≠ 当前 build 目录
#      ⇒ cmake 报 "CMakeCache.txt directory ... is different than the directory ..."
#   ② 缓存里 CMAKE_TOOLCHAIN_FILE 指向的文件已不存在
#   ③ 最隐蔽的一种：CMakeCache 里的 CMAKE_TOOLCHAIN_FILE 已经是**新**路径（-D 会更新缓存），
#      但 CMakeFiles/*/CMakeSystem.cmake 是更早生成的、里面 include 的仍是**旧**文件名
#      ⇒ 重配时 "include could not find requested file"，而报错栈落在 project() 里，
#        看起来像源码有问题。（本机踩过：aarch64-toolchain.cmake 改名成 android-toolchain.cmake）
#      所以判据必须看 CMakeSystem.cmake 里 include 的那个文件在不在。
#
# 用法：
#   . purge-stale-cmake.sh
#   purge_stale_cmake "$CARGO_TARGET_DIR" aarch64-linux-android
#
# 注意：这里用 if 而不是 `a && b && stale=1` —— 调用方是 set -e，那种写法条件为假时
# 整条语句非零会直接退出脚本。
purge_stale_cmake() {
  local target_root="$1" triple="$2"
  local target_dir="${target_root%/}/$triple/release/build"
  [ -d "$target_dir" ] || return 0

  while IFS= read -r cache; do
    [ -n "$cache" ] || continue
    local stored actual sys inc stale=0

    stored="$(sed -n 's/^CMAKE_CACHEFILE_DIR:INTERNAL=//p' "$cache" | head -1 | tr '\\' '/' | tr 'A-Z' 'a-z')"
    actual="$(dirname "$cache" | tr '\\' '/' | tr 'A-Z' 'a-z')"
    if [ -n "$stored" ] && [ "$stored" != "$actual" ]; then stale=1; fi

    local tc
    tc="$(sed -n 's/^CMAKE_TOOLCHAIN_FILE:[^=]*=//p' "$cache" | head -1 | tr '\\' '/')"
    if [ -n "$tc" ] && [ ! -f "$tc" ]; then stale=1; fi

    for sys in "$(dirname "$cache")"/CMakeFiles/*/CMakeSystem.cmake; do
      [ -f "$sys" ] || continue
      inc="$(sed -n 's/^include("\([^"]*\)").*/\1/p' "$sys" | head -1 | tr '\\' '/')"
      if [ -n "$inc" ] && [ ! -f "$inc" ]; then stale=1; fi
    done

    if [ "$stale" = "1" ]; then
      local crate_dir
      crate_dir="$(dirname "$(dirname "$(dirname "$cache")")")"
      echo "[android-build] 清理失效的 CMake 缓存: $crate_dir"
      rm -rf "$crate_dir"
    fi
  done < <(find "$target_dir" -name CMakeCache.txt -type f 2>/dev/null)
}
