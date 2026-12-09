#!/usr/bin/env bash
# 冲突预算守卫：约束 fork 对「上游已有文件」的改动行数。
#
# 为什么要它：`main` 只做上游镜像（ff-only），自有改动都在 fork/* 分支。
# 一旦某个上游文件被大改，上游一变就必冲突，合并成本指数上升。
# 所以这里给每个上游文件设死线，超了就报红。
#
# 用法：
#   bash scripts/check-conflict-budget.sh                # 对比最近一个 baseline 标签
#   bash scripts/check-conflict-budget.sh <baseline-ref> # 指定基线
#   bash scripts/check-conflict-budget.sh --list         # 只列当前改动量
#
# 退出码：0 = 全部在预算内；1 = 有文件超预算（CI/提交前门禁）
set -uo pipefail

cd "$(dirname "$0")/.." || exit 1

LIST_ONLY=0
BASE=""
for a in "$@"; do
  case "$a" in
    --list) LIST_ONLY=1 ;;
    *) BASE="$a" ;;
  esac
done

if [ -z "$BASE" ]; then
  BASE="$(git tag -l 'baseline-*' | sort | tail -1)"
fi
if [ -z "$BASE" ]; then
  echo "!! 找不到 baseline 标签（如 baseline-605ca76f），请显式传入基线引用"
  exit 1
fi

# 预算表：上游文件 -> 允许的最大改动行数（增+删）
# 原则：新功能一律进新文件；对上游只留"挂载点"级改动。
declare -A BUDGET=(
  # lib.rs（原来的 main.rs）：搜索挂载点(8) + 移动端移植(27) —— 上游 Android 支持本身是桩，
  # 桌面独占的 window-state 插件 / set_focus / show / 桩函数里的 `let _ = 原名;`
  # 全部要就地打 cfg 或删掉，这些改动天然只能落在 crate root，故放宽到 60。
  # 1.4.5.Modify26121005 起该文件由 main.rs 改名为 lib.rs（bin 改成薄壳，见 MIGRATED_FROM）。
  ["src-tauri/src/lib.rs"]=60
  ["src-tauri/Cargo.toml"]=16
  ["src/ui/quickSearch.ts"]=40
  # main.ts：移动端落地点 —— fs 导入切桥(2) + 选库目录走平台入口(8)
  ["src/main.ts"]=24
  # libraryFs：只换 fs 来源（readDir/stat 从桥来），逻辑一行没改。
  # 1.4.5.Modify26120904 起放宽到 20：listAllFiles 必须能带 `fresh`（绕 SAF 目录缓存），
  # 否则外部改动轮询与索引预热永远读同一份旧快照。改动仍是「参数 + 透传」，无逻辑重写。
  ["src/core/libraryFs.ts"]=20
  # platform.ts：上游这份文件本身就是「Android 走 SAF」的空壳（android_* invoke 桩），
  # 我们的改动就是把它填实：选择器/读写/持久化授权全部改成真实 SAF 调用。
  ["src/platform.ts"]=70
  # mobile.ts：上游的移动端壳层（FAB / 抽屉 / 键盘适配）。返回键接管必须登记在
  # 「FAB 菜单开没开」这个状态所在文件里（状态是这里的局部变量，外部拿不到），
  # 全部逻辑仍在 src/fork/mobileBack.ts，这里只多一个 registerBackHandler 调用。
  ["src/mobile.ts"]=12
  # platform-integration.ts：移动端启动路径唯一的挂载点（isMobile 分支）。
  # 每接一个 fork 模块必然 +2 行（import + 调用），改动量随模块数线性增长，故给 12。
  ["src/platform-integration.ts"]=12
  # tauri.conf.json：原本 0（不含任何 fork 逻辑）。1.4.6 起给成 4 是因为**发版必改版本号**，
  # 每次发布就是 2 行（version 字段）。除此之外不许再往里加 fork 配置 —— 有配置需求请走
  # scripts/ 里的构建期注入或 fork 自有文件。
  ["src-tauri/tauri.conf.json"]=4
  # 版本号三件套（发版必改，改动天然只能落在构建入口）：
  # - build.rs：Cargo/tauri.conf 里只能放 semver 基线，完整版号（1.4.5.Modify26120702）
  #   必须在构建期从 VERSION 注入（cargo:rustc-env），没有第二个钩子可用。
  ["src-tauri/build.rs"]=16
  # - vite.config.ts：同一个完整版号要注入前端（define: __FLYMD_FULL_VERSION__），
  #   让关于页/ping 显示的版本与产物文件名一致，也只能在这里。
  ["vite.config.ts"]=22
  # - appInfo.ts：上游的版本常量出口，改 3 行让它优先用注入值。
  ["src/core/appInfo.ts"]=12
  # librarySettingsDialog.ts：两处必然改动，都在「库设置」这一个对话框里 ——
  #   1) 选库目录必须走平台入口 pickDirectory：上游写死的 open({directory:true}) 在 Android 上
  #      根本打不开 SAF 树选择器（选库这一步就废了），所以这里必然要换；
  #   2) 挂「索引」面板（状态 / 重建 / 清空 / 清理过期库）。整块 DOM 与全部逻辑在
  #      src/fork/indexSettings.ts，这里只有 import + 一行挂载。
  ["src/ui/librarySettingsDialog.ts"]=16
  # webdavSync.ts：Android 上必须让同步能跑 SAF 库。改动全部是「换 fs 来源 + 换路径形态」：
  #   - 7 个 fs 函数从 @tauri-apps/plugin-fs 换成 core/fsBridge（桥按 content:// 分流）；
  #   - 3 处 BaseDirectory.AppLocalData 改绝对路径（桥只吃绝对路径）；
  #   - 两处扫描 readDir 加 fresh（否则吃 SAF 目录缓存，扫不到外部新增）。
  # 同步算法、冲突策略、WebDAV 协议逻辑一行没动 —— 冲突面是可控的局部替换，给 50。
  ["src/extensions/webdavSync.ts"]=50
)
# 未列出的上游文件默认预算
DEFAULT_BUDGET=8
# 生成物：冲突不需要人工合（重跑工具即可再生），不计预算
EXEMPT_FILES=("src-tauri/Cargo.lock" "package-lock.json")
# fork 完全重写的文件：上游那个路径下的内容已经不在了，同步上游时要靠人把改动搬进
# 新位置（这里就是 lib.rs），所以按「上游文件改动行数」计预算没有意义。
FORK_OWNED_FILES=(
  # 上游 main.rs 是 2900 行的 crate root；fork 把它整体搬到 lib.rs，
  # main.rs 只剩 4 行薄壳（`#![windows_subsystem]` + `flymd_lib::run()`）。
  # 上游若改 main.rs，我们要手动搬进 lib.rs，这个成本已经体现在 lib.rs 的预算里。
  "src-tauri/src/main.rs"
)
# 允许整体新增/重写、不计预算的新文件前缀（fork 自有）
NEW_FILE_PREFIXES=("src/fork/" "src-tauri/src/fork/" "src-tauri/crates/" "scripts/check-conflict-budget.sh" "tests/fork-")

# 搬迁映射：当前路径 -> 基线里的原路径（内容来自哪儿）。
#
# 为什么不直接用 `git diff -M` 的 rename 配对：rename 检测只在「新增路径」和
# 「删除路径」之间配对。而这里原路径 main.rs **没有被删除**（它变成了薄壳），
# 于是 lib.rs 的新增行配不上任何删除行 —— 路径 diff 会报「main.rs 删 2876 行、
# lib.rs 增 2899 行」，全文件级别的假 FAIL。
#
# 所以这类文件改走「内容对内容」的比较：拿基线里的原文件与当前文件逐行 diff。
# 这恰好也是我们真正关心的数（相对上游改了多少行），不受路径变更影响。
declare -A MIGRATED_FROM=(
  ["src-tauri/src/lib.rs"]="src-tauri/src/main.rs"
)

# 内容级 churn：基线里的 $2 与工作区的 $1 之间有多少增删行。
content_churn() {
  local cur="$1" base_path="$2" tmp n
  tmp="$(mktemp 2>/dev/null)" || tmp="/tmp/.budget-churn.$$"
  if ! git show "${BASE}:${base_path}" > "$tmp" 2>/dev/null; then
    rm -f "$tmp"
    printf '0'
    return
  fi
  n="$(diff -u "$tmp" "$cur" 2>/dev/null | awk '/^--- /{next} /^\+\+\+ /{next} /^[+-]/{n++} END{print n+0}')"
  rm -f "$tmp"
  printf '%s' "${n:-0}"
}

# rename 在 `git diff --numstat` 里是压缩形态：
#   src-tauri/src/{main.rs => lib.rs}      目录相同
#   a/b/{x => y}/c.ts                     目录名被改
#   old/path.rs => new/path.rs             路径完全不同
# 三种都要还原成「新路径」，否则后面按路径查基线 / 查预算全部落空。
# （注意：bash 的 `[[ =~ ]]` 在这里不可靠，用纯字符串操作。）
expand_rename() {
  local f="$1" pre body new suf
  if [[ "$f" != *"=>"* ]]; then
    printf '%s' "$f"
    return
  fi
  if [[ "$f" == *"{"*"}"* ]]; then
    pre="${f%%\{*}"
    body="${f#*\{}"
    new="${body##*=>}"
    suf=""
    if [[ "$new" == *"}"* ]]; then
      suf="${new#*\}}"
      new="${new%%\}*}"
    fi
    new="${new#"${new%%[![:space:]]*}"}"
    new="${new%"${new##*[![:space:]]}"}"
    printf '%s%s%s' "$pre" "$new" "$suf"
  else
    new="${f##*=>}"
    new="${new#"${new%%[![:space:]]*}"}"
    new="${new%"${new##*[![:space:]]}"}"
    printf '%s' "$new"
  fi
}

total=0
violations=0
printf '%-52s %6s %6s %s\n' "文件" "增+删" "预算" "结论"
printf '%s\n' "--------------------------------------------------------------------------------"

while IFS=$'\t' read -r added deleted file; do
  [ -z "${file:-}" ] && continue
  # 二进制文件 numstat 是 "-"
  [ "$added" = "-" ] && added=0
  [ "$deleted" = "-" ] && deleted=0
  churn=$((added + deleted))

  # rename 的压缩路径先还原成新路径再查表
  file="$(expand_rename "$file")"

  # fork 完全重写的文件：不计预算（理由见 FORK_OWNED_FILES）
  fork_owned=0
  for e in "${FORK_OWNED_FILES[@]}"; do
    [ "$file" = "$e" ] && fork_owned=1
  done
  [ "$fork_owned" = "1" ] && continue

  # 搬迁文件走内容级比较（路径 diff 会把整文件算成删+增，见 MIGRATED_FROM）
  if [ -n "${MIGRATED_FROM[$file]:-}" ]; then
    baseline_path="${MIGRATED_FROM[$file]}"
    if ! git cat-file -e "${BASE}:${baseline_path}" 2>/dev/null; then
      continue
    fi
    churn="$(content_churn "$file" "$baseline_path")"
  else
    # 只关心「基线里已存在」的文件；新增文件不算冲突预算
    if ! git cat-file -e "${BASE}:${file}" 2>/dev/null; then
      continue
    fi
  fi
  skip=0
  for e in "${EXEMPT_FILES[@]}"; do
    [ "$file" = "$e" ] && skip=1
  done
  for p in "${NEW_FILE_PREFIXES[@]}"; do
    case "$file" in "$p"*) skip=1 ;; esac
  done
  [ "$skip" = "1" ] && continue

  budget="${BUDGET[$file]:-$DEFAULT_BUDGET}"
  total=$((total + churn))
  if [ "$churn" -gt "$budget" ]; then
    printf '%-52s %6d %6d %s\n' "$file" "$churn" "$budget" "FAIL 超预算"
    violations=$((violations + 1))
  else
    printf '%-52s %6d %6d %s\n' "$file" "$churn" "$budget" "ok"
  fi
  # 显式 -M 开 rename 检测：默认值受 user/CI 的 diff.renames 配置影响，
  # 关掉时 `src-tauri/src/{main.rs => lib.rs}` 会变成「删 2882 行 + 增 2903 行」，
  # 预算门禁当场误报 FAIL（lib.rs 是从 main.rs 改名而来，改动只有 48 行）。
done < <(git diff -M --numstat "$BASE" -- . 2>/dev/null)

echo "--------------------------------------------------------------------------------"
echo "基线: $BASE   上游文件改动合计: $total 行   超预算文件: $violations"

if [ "$LIST_ONLY" = "1" ]; then
  exit 0
fi
if [ "$violations" -gt 0 ]; then
  echo "结论: FAIL —— 请把改动挪到 src/fork/ 下的新文件，只在上游留挂载点"
  exit 1
fi
echo "结论: PASS"
exit 0
