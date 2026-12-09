# 在候选路径里挑一个"能跑"的（apksigner / keytool / ninja 都走这里）。
#
# 为什么不直接用 `[ -x ]`：Windows 原生命令（.bat / .cmd / .exe）在 MSYS/Git Bash 里
# **通常没有 POSIX 执行位** —— 实测 SDK 的 apksigner.bat 是 `-rw-r--r--`，
# `[ -x ]` 判假 ⇒ 明明装了 build-tools 却报「找不到 apksigner」。
# 这个结果还取决于 shell 的 mount/ACL 设置，换台机器又能跑，极难复现。
#
# 规则：Windows 后缀（.bat/.cmd/.exe）只要求文件存在；其余按 POSIX 执行位判。
#
# 用法（source 之后）：
#   exe="$(pick_tool "${OVERRIDE:-}" a b c)" || echo 找不到

is_runnable() {
  local f="$1"
  [ -f "$f" ] || return 1
  case "$f" in
    *.bat|*.cmd|*.exe) return 0 ;;
  esac
  [ -x "$f" ]
}

# $1 = 显式覆盖（空表示不用），其余 = 按优先级排列的候选。挑到就打印并返回 0。
pick_tool() {
  local override="${1:-}"
  shift
  if [ -n "$override" ] && is_runnable "$override"; then printf '%s' "$override"; return 0; fi
  local c
  for c in "$@"; do
    [ -n "$c" ] || continue
    if is_runnable "$c"; then printf '%s' "$c"; return 0; fi
  done
  return 1
}
