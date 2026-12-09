#!/usr/bin/env bash
# 给 tauri android build 产出的「未签名」APK 签名。
#
# 为什么需要：Gradle 输出的是 *-unsigned.apk，未签名包在真机上装不上
# （`adb install` 报 INSTALL_PARSE_FAILED_NO_CERTIFICATES / 点击无反应）。
#
# 两种签名身份，产物名不同，**不能混**（混了就会把只能自测的包当正式包发出去）：
#
#   正式（release）  flymd-<版号>-android-<abi>-signed.apk
#     凭据来源，优先级从高到低：
#       1. 环境变量 FLYMD_KEYSTORE / FLYMD_STOREPASS / FLYMD_KEYPASS / FLYMD_KEYALIAS
#       2. scripts/android/release-keystore.properties（Android Studio 同款键名：
#          storeFile / storePassword / keyAlias / keyPassword）
#     配置存在但不完整（缺 storeFile、文件不存在、密码为空或还是占位 `android`）⇒
#     **直接报错**，绝不静默退回 debug —— 静默降级的唯一后果是「以为签了正式包」。
#
#   自测（debug）    flymd-<版号>-android-<abi>-debug-signed.apk
#     本机 debug keystore（首次运行自动生成，之后复用）。同一台机器重复装同一包不会
#     因签名变化被拒。**上架、发给别人装，都不行。**
#
# 用法：bash scripts/android/sign-apk.sh [apk 路径]   # 不带参数则取最新未签名包
#   bash scripts/android/sign-apk.sh --whoami         # 只打印当前会用哪种身份（不出包）
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ANDROID_HOME="${ANDROID_HOME:-C:/Users/Arthurs/AppData/Local/Android/Sdk}"
JDK_HOME="${JDK_HOME:-D:/jdk-17/jdk-17.0.20.1+1}"
OUT_DIR="${FLYMD_OUT_DIR:-$REPO_ROOT/dist-port}"
PROPS="${FLYMD_SIGN_PROPS:-$REPO_ROOT/scripts/android/release-keystore.properties}"
DEBUG_KEYSTORE="${FLYMD_DEBUG_KEYSTORE:-$HOME/.flymd-keys/flymd-debug.jks}"
WHOAMI_ONLY=0
APK_ARG=""
for a in "$@"; do
  case "$a" in
    --whoami) WHOAMI_ONLY=1 ;;
    *) APK_ARG="$a" ;;
  esac
done

# keytool / apksigner 是原生 Windows 程序：**不能**喂 MSYS 的 /c/... 路径
# （keytool 会把 `/c/Users/...` 当成 `\c\Users\...` 报 FileNotFoundException）。
to_win() { cygpath -m "$1" 2>/dev/null || printf '%s' "$1"; }

# 找可执行文件：先看显式覆盖，再按候选顺序取第一个存在的。
# 不写死 `apksigner.bat` —— Linux/macOS/CI 上没有 .bat，写死就没法在那边跑；
# 同时让单测能把 FLYMD_APKSIGNER 指到假的可执行脚本上。
# `-x` 对 Windows 原生 .bat 判假的问题见 pick-tool.sh 顶部注释。
# shellcheck source=pick-tool.sh
. "$(dirname "${BASH_SOURCE[0]}")/pick-tool.sh"

# 取 SDK 里版本最大的 build-tools。
# 不用 `ls -d ... | sort -V | tail -1`：PATH 里若有 Windows 自带的 sort.exe（System32
# 优先于 Git 的 coreutils），它不认识 -V，报错但退出码 0、输出空 ⇒ BT_DIR 为空 ⇒
# 报「找不到 apksigner」，看起来像 SDK 没装。详见 latest-dir.sh 顶部注释。
# shellcheck source=latest-dir.sh
. "$(dirname "${BASH_SOURCE[0]}")/latest-dir.sh"
BT_DIR="$(flymd_latest_dir "$ANDROID_HOME"/build-tools/*)"
APKSIGNER="$(pick_tool "${FLYMD_APKSIGNER:-}" \
  "${BT_DIR:-/nonexistent}/apksigner" \
  "${BT_DIR:-/nonexistent}/apksigner.bat" \
  "$(command -v apksigner 2>/dev/null || true)")" || {
  echo "[sign] 找不到 apksigner（在 $ANDROID_HOME/build-tools/*/ 下）" >&2
  exit 1
}

KEYTOOL="$(pick_tool "${FLYMD_KEYTOOL:-}" \
  "$JDK_HOME/bin/keytool" \
  "$JDK_HOME/bin/keytool.exe" \
  "$(command -v keytool 2>/dev/null || true)")" || KEYTOOL=""

# 读 properties：只按 `key=value` 取白名单键。
# 不用 `source` —— 那等于执行文件里的任意 shell 代码（配置常是从别处拷来的），
# 而且 source 处理不了 CRLF：Windows 记事本存的行尾带 \r，密码会多一个字符，
# 报「keystore password was incorrect」时完全看不出是换行符的问题。
props_get() {
  local file="$1" want="$2" line k v
  [ -f "$file" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in ''|'#'*|'!'*) continue ;; esac
    case "$line" in *=*) ;; *) continue ;; esac
    k="${line%%=*}"
    v="${line#*=}"
    k="${k//[[:space:]]/}"
    if [ "$k" = "$want" ]; then printf '%s' "$v"; return 0; fi
  done < "$file"
}

# ── 身份判定：env > properties > 内置 debug ─────────────────────────────────
SIGN_KIND="debug"
SIGN_SOURCE="内置 debug keystore"
KEYSTORE=""
STORE_PASS=""
KEY_PASS=""
ALIAS="flymd"

if [ "${FLYMD_KEYSTORE:-}" = "-" ]; then
  # 显式要求自测签名：配置文件留在原处不动，这一次不出正式包。
  # 这个分支必须排在最前 —— 否则 properties 会把它接管回 release，
  # 「临时签个自测包」就变成了「以为在临时签，其实发了正式包」。
  SIGN_KIND="debug"
  SIGN_SOURCE="显式 FLYMD_KEYSTORE=-"
  KEYSTORE="$DEBUG_KEYSTORE"
  STORE_PASS="android"
  KEY_PASS="android"
elif [ -n "${FLYMD_KEYSTORE:-}" ]; then
  SIGN_KIND="release"
  SIGN_SOURCE="环境变量 FLYMD_KEYSTORE"
  KEYSTORE="$FLYMD_KEYSTORE"
  STORE_PASS="${FLYMD_STOREPASS:-}"
  KEY_PASS="${FLYMD_KEYPASS:-${FLYMD_STOREPASS:-}}"
  ALIAS="${FLYMD_KEYALIAS:-flymd}"
elif [ -f "$PROPS" ]; then
  SIGN_KIND="release"
  SIGN_SOURCE="$PROPS"
  KEYSTORE="$(props_get "$PROPS" storeFile)"
  STORE_PASS="$(props_get "$PROPS" storePassword)"
  KEY_PASS="$(props_get "$PROPS" keyPassword)"
  ALIAS="$(props_get "$PROPS" keyAlias)"
  [ -n "$KEY_PASS" ] || KEY_PASS="$STORE_PASS"
  [ -n "$ALIAS" ] || ALIAS="flymd"
else
  KEYSTORE="$DEBUG_KEYSTORE"
  STORE_PASS="android"
  KEY_PASS="android"
fi

# 正式渠道的完整性校验：任何一项不满足都**报错停下**。
# 「密码为空 / 还是 android」最危险 —— 那种配置要么 keystore 根本不存在，
# 要么用户没改过占位值，两种都不该被当成正式包。
if [ "$SIGN_KIND" = "release" ]; then
  FAIL=""
  [ -n "$KEYSTORE" ] || FAIL="没配 storeFile"
  if [ -z "$FAIL" ] && [ ! -f "$KEYSTORE" ]; then FAIL="keystore 文件不存在：$KEYSTORE"; fi
  if [ -z "$FAIL" ] && [ "$KEYSTORE" = "$DEBUG_KEYSTORE" ]; then FAIL="storeFile 指向 debug keystore"; fi
  if [ -z "${STORE_PASS//[[:space:]]/}" ]; then FAIL="storePassword 为空"; fi
  if [ -z "$FAIL" ] && [ "$STORE_PASS" = "android" ]; then FAIL="storePassword 还是占位值 android"; fi
  if [ -n "$FAIL" ]; then
    echo "[sign] 正式签名配置不完整（来源：$SIGN_SOURCE）：$FAIL" >&2
    echo "[sign] 生成正式 keystore：bash scripts/android/make-release-keystore.sh" >&2
    echo "[sign] 只想自测：删掉 $PROPS（或 FLYMD_KEYSTORE=- 显式走 debug）" >&2
    exit 1
  fi
fi

# 渠道决定产物名后缀：两种签名包内容一致、名字一致 ⇒ 只靠人记，一定会发错。
if [ "$SIGN_KIND" = "release" ]; then SUFFIX="signed"; else SUFFIX="debug-signed"; fi

if [ "$WHOAMI_ONLY" = "1" ]; then
  echo "[sign] 身份: $SIGN_KIND（来源：$SIGN_SOURCE）"
  echo "[sign] keystore: ${KEYSTORE:-<未配置>}"
  echo "[sign] alias: $ALIAS"
  echo "[sign] 产物名后缀: $SUFFIX"
  exit 0
fi

search_apk() {
  # 不依赖 find -printf（不同环境的 find 未必支持），按 mtime 取最新
  find "$REPO_ROOT/src-tauri/gen/android/app/build/outputs/apk" \
    -name '*-unsigned.apk' -type f 2>/dev/null | xargs -r ls -t 2>/dev/null | head -1 || true
}

APK="${APK_ARG:-$(search_apk)}"
[ -n "${APK:-}" ] && [ -f "$APK" ] || {
  echo "[sign] 找不到未签名 APK（先跑 scripts/android-build.sh）" >&2
  exit 1
}

# debug 身份：首次运行自动生成（有效期 10000 天，省得天天过期）。
# 正式 keystore 绝不自动生成 —— 自动造出来的「正式」证书等于自欺。
if [ "$SIGN_KIND" = "debug" ] && [ ! -f "$KEYSTORE" ]; then
  [ -n "$KEYTOOL" ] || { echo "[sign] 找不到 keytool，无法生成 debug keystore" >&2; exit 1; }
  mkdir -p "$(dirname "$KEYSTORE")"
  echo "[sign] 生成 debug keystore: $KEYSTORE"
  "$KEYTOOL" -genkeypair \
    -keystore "$(to_win "$KEYSTORE")" -storetype PKCS12 -alias "$ALIAS" \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -storepass "$STORE_PASS" -keypass "$KEY_PASS" \
    -dname "CN=flymd Debug, OU=fork, O=atykzone, L=Shenzhen, C=CN" \
    -noprompt
fi

mkdir -p "$OUT_DIR"
# 版本号唯一权威 = 仓库根 VERSION（`1.4.5.Modify26120702`）；三处清单里只有 semver 基线，
# 所以这里绝不能读 package.json 的 version（那只是 `1.4.5`，会把产物名退成无后缀）。
VERSION="$(bash "$REPO_ROOT/scripts/version.sh" get)"
BASE="$(basename "${APK%-unsigned.apk}")"          # app-universal-release
SHORT="$(echo "$BASE" | sed -E 's/^app-//; s/-release$//')"  # universal
# tauri 不管 -t 传了什么都把产物叫 universal；用 ANDROID_TARGETS 把真实 ABI 标进文件名，
# 免得装机时分不清这包是 arm64 还是全 ABI。
# 三种情况要分清（写错就等于是把「只支持 arm64」的包当成全机型包发出去）：
#   未设 ANDROID_TARGETS ⇒ tauri 全量 ABI ⇒ universal
#   一个 target           ⇒ 那个 ABI（arm64 / armv7 / x86_64 / x86）
#   多个 target           ⇒ multi（绝不挑其中一个冒充全包）
ABI_TARGETS=(${ANDROID_TARGETS:-})
case "${#ABI_TARGETS[@]}" in
  0) SHORT="universal" ;;
  1)
    case "${ABI_TARGETS[0]}" in
      aarch64) SHORT="arm64" ;;
      armv7) SHORT="armv7" ;;
      x86_64) SHORT="x86_64" ;;
      i686) SHORT="x86" ;;
      *) SHORT="${ABI_TARGETS[0]}" ;;
    esac
    ;;
  *) SHORT="multi" ;;
esac
OUT="$OUT_DIR/flymd-${VERSION}-android-${SHORT}-${SUFFIX}.apk"

echo "[sign] 身份: $SIGN_KIND（来源：$SIGN_SOURCE）"
echo "[sign] in : $APK"
echo "[sign] out: $OUT"
"$APKSIGNER" sign \
  --ks "$(to_win "$KEYSTORE")" --ks-key-alias "$ALIAS" \
  --ks-pass "pass:$STORE_PASS" --key-pass "pass:$KEY_PASS" \
  --out "$(to_win "$OUT")" "$(to_win "$APK")"

# 签完必验：签名无效的包和没签一样装不上。
# 把证书 DN 打出来 —— 这是「这包到底是谁签的」唯一的实据；debug 身份额外大声警告：
# 那种包能装能跑，唯一的问题是发给别人装不上（或与已装包签名冲突，只能先卸载）。
CERT_INFO="$("$APKSIGNER" verify --print-certs "$(to_win "$OUT")" 2>&1 | head -6)"
printf '%s\n' "$CERT_INFO"
if [ "$SIGN_KIND" = "debug" ]; then
  echo "[sign] ⚠ 这是本机 debug keystore 签的包（只能自测；上架/分发请配正式 keystore）"
else
  echo "[sign] ✓ 正式签名（$SIGN_SOURCE）"
fi
echo "[sign] OK $(wc -c < "$OUT") bytes -> $OUT"
