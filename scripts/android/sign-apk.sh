#!/usr/bin/env bash
# 给 tauri android build 产出的「未签名」APK 签名。
#
# 为什么需要：Gradle 输出的是 *-unsigned.apk，未签名包在真机上装不上
# （`adb install` 报 INSTALL_PARSE_FAILED_NO_CERTIFICATES / 点击无反应）。
#
# 用的是**本机自测**的 debug keystore（第一次运行自动生成，之后复用）：
# 同一台机器上重复装同一包不会因签名变化被拒。正式发布请换自己的 release keystore：
#   FLYMD_KEYSTORE=/path/release.jks FLYMD_STOREPASS=xxx FLYMD_KEYPASS=xxx bash scripts/android/sign-apk.sh
#
# 用法：bash scripts/android/sign-apk.sh [apk 路径]   # 不带参数则取最新未签名包
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ANDROID_HOME="${ANDROID_HOME:-C:/Users/Arthurs/AppData/Local/Android/Sdk}"
JDK_HOME="${JDK_HOME:-D:/jdk-17/jdk-17.0.20.1+1}"
KEYSTORE="${FLYMD_KEYSTORE:-$HOME/.flymd-keys/flymd-debug.jks}"
STORE_PASS="${FLYMD_STOREPASS:-android}"
KEY_PASS="${FLYMD_KEYPASS:-android}"
ALIAS="${FLYMD_KEYALIAS:-flymd}"
OUT_DIR="${FLYMD_OUT_DIR:-$REPO_ROOT/dist-port}"

# keytool / apksigner 是原生 Windows 程序：**不能**喂 MSYS 的 /c/... 路径
# （keytool 会把 `/c/Users/...` 当成 `\c\Users\...` 报 FileNotFoundException）。
to_win() { cygpath -m "$1" 2>/dev/null || printf '%s' "$1"; }

# 取版本号最高的 build-tools（apksigner 随它走）
APKSIGNER="$(ls -d "$ANDROID_HOME"/build-tools/* 2>/dev/null | sort -V | tail -1)/apksigner.bat"
[ -f "$APKSIGNER" ] || { echo "[sign] 找不到 apksigner：$APKSIGNER" >&2; exit 1; }

search_apk() {
  # 不依赖 find -printf（不同环境的 find 未必支持），按 mtime 取最新
  find "$REPO_ROOT/src-tauri/gen/android/app/build/outputs/apk" \
    -name '*-unsigned.apk' -type f 2>/dev/null | xargs -r ls -t 2>/dev/null | head -1
}

APK="${1:-$(search_apk)}"
[ -n "${APK:-}" ] && [ -f "$APK" ] || {
  echo "[sign] 找不到未签名 APK（先跑 scripts/android-build.sh）" >&2
  exit 1
}

# 首次运行生成 debug keystore（有效期 10000 天，省得天天过期）
if [ ! -f "$KEYSTORE" ]; then
  mkdir -p "$(dirname "$KEYSTORE")"
  echo "[sign] 生成 debug keystore: $KEYSTORE"
  "$JDK_HOME/bin/keytool" -genkeypair \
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
case "${ANDROID_TARGETS:-}" in
  aarch64) SHORT="arm64" ;;
  armv7) SHORT="armv7" ;;
  x86_64) SHORT="x86_64" ;;
  i686) SHORT="x86" ;;
esac
OUT="$OUT_DIR/flymd-${VERSION}-android-${SHORT}-signed.apk"

echo "[sign] in : $APK"
echo "[sign] out: $OUT"
"$APKSIGNER" sign \
  --ks "$(to_win "$KEYSTORE")" --ks-key-alias "$ALIAS" \
  --ks-pass "pass:$STORE_PASS" --key-pass "pass:$KEY_PASS" \
  --out "$(to_win "$OUT")" "$(to_win "$APK")"

# 签完必验：签名无效的包和没签一样装不上
"$APKSIGNER" verify --print-certs "$(to_win "$OUT")" | head -6
echo "[sign] OK $(wc -c < "$OUT") bytes -> $OUT"
