#!/usr/bin/env bash
# 生成 Android **正式发布**用的 keystore，并把配置写到 scripts/android/release-keystore.properties。
#
# 为什么要这个脚本：正式签名不是「换个 -keystore 参数」那么简单，四个坑都得一次躲掉：
#   1. keystore 一旦丢了/换了，已装用户**永远无法升级**（签名不匹配只能卸载重装）；
#      ⇒ 所以文件默认落在 ~/.flymd-keys/ 而不是仓库里，且默认拒绝覆盖已有文件。
#   2. 密码不能是占位值（sign-apk.sh 会把 `android` 当成「没配好」直接报错）。
#      ⇒ 这里交互输入 + 至少 8 位 + 不允许等于 `android`。
#   3. properties 里必然是明文密码（Android Studio 也是这么存的），所以写完立刻 600，
#      并提醒它必须留在 .gitignore 里（仓库已忽略该文件名）。
#   4. 有效期太短会过期：Google Play 要求证书在 2033-10 之后仍有效，默认 10000 天。
#
# 用法：
#   bash scripts/android/make-release-keystore.sh                      # 交互式
#   bash scripts/android/make-release-keystore.sh -o ~/keys/flymd.jks -a flymd -d "CN=atkzone, O=..., C=CN"
#   FLYMD_STOREPASS=xxx FLYMD_KEYPASS=xxx bash scripts/android/make-release-keystore.sh   # 非交互
#
# 生成完直接出包即可：bash scripts/android-build.sh 会自动识别 properties 并走正式签名。
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
JDK_HOME="${JDK_HOME:-D:/jdk-17/jdk-17.0.20.1+1}"
OUT="${FLYMD_RELEASE_KEYSTORE:-$HOME/.flymd-keys/flymd-release.jks}"
ALIAS="flymd"
DNAME="CN=flymd, OU=fork, O=atkzone, C=CN"
DAYS=10000
FORCE=0
PROPS="${FLYMD_SIGN_PROPS:-$REPO_ROOT/scripts/android/release-keystore.properties}"

while [ $# -gt 0 ]; do
  case "$1" in
    -o) OUT="${2:?缺 -o 的值}"; shift 2 ;;
    -a) ALIAS="${2:?缺 -a 的值}"; shift 2 ;;
    -d) DNAME="${2:?缺 -d 的值}"; shift 2 ;;
    -v) DAYS="${2:?缺 -v 的值}"; shift 2 ;;
    -f) FORCE=1; shift ;;
    -h|--help) sed -n '2,26p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "[keystore] 未知参数: $1" >&2; exit 2 ;;
  esac
done

to_win() { cygpath -m "$1" 2>/dev/null || printf '%s' "$1"; }

KEYTOOL=""
for c in "${FLYMD_KEYTOOL:-}" "$JDK_HOME/bin/keytool" "$JDK_HOME/bin/keytool.exe"; do
  [ -n "$c" ] && [ -x "$c" ] && { KEYTOOL="$c"; break; }
done
if [ -z "$KEYTOOL" ]; then KEYTOOL="$(command -v keytool 2>/dev/null || true)"; fi
[ -n "$KEYTOOL" ] || { echo "[keystore] 找不到 keytool（设 JDK_HOME 或 FLYMD_KEYTOOL）" >&2; exit 1; }

if [ -f "$OUT" ] && [ "$FORCE" != "1" ]; then
  cat >&2 <<EOF
[keystore] 目标已存在：$OUT
[keystore] 覆盖它会**让已发布版本的升级链断掉**（签名不匹配，用户只能卸载重装）。
[keystore] 确实要重造请加 -f。原有文件建议先备份到离线介质。
EOF
  exit 1
fi

# 密码校验：短于 8 位或等于占位值的，一律不接受。
validate_pass() {
  local label="$1" v="$2"
  [ -n "$v" ] || { echo "[keystore] $label 为空" >&2; return 1; }
  [ "${#v}" -ge 8 ] || { echo "[keystore] $label 至少 8 位（当前 ${#v} 位）" >&2; return 1; }
  [ "$v" != "android" ] || { echo "[keystore] $label 不能用占位值 android" >&2; return 1; }
  return 0
}

STORE_PASS="${FLYMD_STOREPASS:-}"
KEY_PASS="${FLYMD_KEYPASS:-}"
if [ -z "$STORE_PASS" ]; then
  # -s：不回显；-r：不把 \ 当转义（密码里常有）
  read -r -s -p "[keystore] 库密码（≥8 位，不回显）: " STORE_PASS; echo
  read -r -s -p "[keystore] 再输一次: " STORE_PASS2; echo
  [ "$STORE_PASS" = "$STORE_PASS2" ] || { echo "[keystore] 两次输入不一致" >&2; exit 1; }
fi
if [ -z "$KEY_PASS" ]; then
  read -r -s -p "[keystore] 私钥密码（回车 = 与库密码相同）: " KEY_PASS; echo
  [ -n "$KEY_PASS" ] || KEY_PASS="$STORE_PASS"
fi
validate_pass 库密码 "$STORE_PASS" || exit 1
validate_pass 私钥密码 "$KEY_PASS" || exit 1

mkdir -p "$(dirname "$OUT")"
echo "[keystore] 生成: $OUT（alias=$ALIAS, 有效期=${DAYS}天）"
echo "[keystore] 主体: $DNAME"
"$KEYTOOL" -genkeypair \
  -keystore "$(to_win "$OUT")" -storetype PKCS12 -alias "$ALIAS" \
  -keyalg RSA -keysize 4096 -validity "$DAYS" \
  -storepass "$STORE_PASS" -keypass "$KEY_PASS" \
  -dname "$DNAME" -noprompt

# 立刻回读一次：生成成功但密码读不出来（比如 shell 吞了字符）是真实存在的失败模式，
# 光看 keytool 的退出码判断不够。
"$KEYTOOL" -list -keystore "$(to_win "$OUT")" -storepass "$STORE_PASS" >/dev/null \
  || { echo "[keystore] 生成后回读失败：密码对不上，keystore 不可用" >&2; exit 1; }

# properties 里写 `C:/...` 形式的绝对路径：sign-apk.sh 与 Gradle 都认这种写法
# （反斜杠在 properties 里是转义符，`/c/...` 则只有 MSYS 认识）。
WIN_OUT="$(cygpath -m "$OUT" 2>/dev/null || printf '%s' "$OUT" | tr '\\' '/')"
umask 077
cat > "$PROPS" <<EOF
# Android 正式签名配置（由 scripts/android/make-release-keystore.sh 生成）
# ⚠ 这是明文密码文件：不要提交（仓库 .gitignore 已忽略本文件名），不要贴到聊天/工单。
# ⚠ 换掉这个 keystore = 已装用户无法升级。务必备份到离线介质。
storeFile=$WIN_OUT
storePassword=$STORE_PASS
keyAlias=$ALIAS
keyPassword=$KEY_PASS
EOF
chmod 600 "$PROPS" 2>/dev/null || true

echo
echo "[keystore] 配置已写入: $PROPS"
echo "[keystore] 验证当前身份: bash scripts/android/sign-apk.sh --whoami"
echo "[keystore] 下一步出包:  bash scripts/android-build.sh"
echo "[keystore] ⚠ 现在把 $OUT 备份到离线介质 —— 丢了就再也发不了升级版。"
