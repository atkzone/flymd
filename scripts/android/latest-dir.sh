# 取"版本号最大的那个目录"（NDK、build-tools 都用）。
#
# 为什么不用 `sort -V | tail -1`：那是 coreutils 的 GNU 扩展，而 Windows 的
# `C:\WINDOWS\SYSTEM32\sort.exe` 不认识 `-V` —— 它会报「系统找不到指定的文件」，
# 退出码仍是 0、输出为空。后果极其隐蔽：
#   · BT_DIR 变空 ⇒ 报「找不到 apksigner」（看起来像 SDK 没装）
#   · NDK_DIR 变空 ⇒ 报「NDK 目录不存在」
# 而换一台 PATH 顺序不同的机器（Git Bash 里 /usr/bin 优先）又一切正常 —— 典型的
# "在本机能跑，换个 shell 就炸"。所以这里纯 bash 比较版本段，不调外部 sort。
#
# 用法（source 之后）：
#   dir="$(flymd_latest_dir "$ANDROID_HOME"/ndk/*)"
#   没有匹配时输出空串（调用方自己判断报错）。

# $1 > $2 ?（按点分数字段比较；"32.1.0-rc1" 这种带后缀的段只取数字前缀）
flymd_ver_gt() {
  local IFS=.
  # shellcheck disable=SC2206  # 故意按 . 分词
  local -a a=($1) b=($2)
  local i x y
  for i in 0 1 2 3; do
    x="${a[i]:-0}"; y="${b[i]:-0}"
    x="${x%%[!0-9]*}"; y="${y%%[!0-9]*}"
    x="${x:-0}"; y="${y:-0}"
    [ "$x" -gt "$y" ] && return 0
    [ "$x" -lt "$y" ] && return 1
  done
  return 1   # 相等不算更大
}

flymd_latest_dir() {
  local best="" d name best_name
  for d in "$@"; do
    d="${d//\\//}"
    [ -d "$d" ] || continue
    name="${d##*/}"
    if [ -z "$best" ]; then best="$d"; best_name="$name"; continue; fi
    if flymd_ver_gt "$name" "$best_name"; then best="$d"; best_name="$name"; fi
  done
  printf '%s' "$best"
}
