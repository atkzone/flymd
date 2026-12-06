# FORK.md —— 本 fork 的改动说明与同步姿势

> 上游：`https://github.com/flyhunterl/flymd`
> 本 fork：`https://github.com/atkzone/flymd`
> 基线：上游 `main` @ `605ca76f`（tag `baseline-605ca76f`）

## 1. 分支拓扑（目的：上游更新能 ff-only 拉进来）

```
main          ← 只做上游镜像；只允许 fast-forward，禁止本地提交
fork/dev      ← 集成分支（搜索 + 未来的 P2P 汇到这里）
feat/search   ← 本地搜索索引（本文档所述功能）
mobile-port   ← (待开) Android SAF 真实实现的补丁线，独立于桌面功能
```

同步上游：

```bash
git remote add upstream https://github.com/flyhunterl/flymd   # 首次
git fetch upstream main
git checkout main && git merge --ff-only upstream/main
git checkout fork/dev && git rebase main                       # 或 merge main
```

> 本机 git smart HTTP 访问 github 不通时，可用 `codeload` 的 zip 覆盖导入源码后重建基线
> （见 commit `0970ce3`），但那样拿不到 commit 历史，只适合应急。

## 2. 硬约束：冲突预算

新增能力一律放进**新文件**，对上游文件只留"挂载点"。门禁：

```bash
bash scripts/check-conflict-budget.sh      # 超预算 → exit 1
```

当前上游文件改动（合计 86 行，门禁 `PASS`，2026-12-06 实测）：

| 文件 | 改动 | 预算 | 内容 |
|---|---|---|---|
| `src-tauri/src/main.rs` | 35 行 | 60 | `mod fork;` + `fork_api` 注册 + 移动端移植（桌面独占插件/`set_focus`/`show` 打 `cfg`、上游 Android 桩函数里多余的 `let _ =`） |
| `src-tauri/Cargo.toml` | 10 行 | 12 | path 依赖 `flymd-core`；`trash` 依赖下沉到 core |
| `src/main.ts` | 10 行 | 12 | `getLibraryRoot` 里预热索引 |
| `src/ui/quickSearch.ts` | 31 行 | 40 | `show()` 读索引清单；`runFulltextFast` 先查索引 |

> `main.rs` 预算从 20 放宽到 60：移动端移植只能落在这个文件，属结构性改动，不是功能蔓延。

## 3. 新增了什么

```
src-tauri/crates/flymd-core/     # 纯 Rust（无 tauri 依赖，可独立单测）
  src/fs.rs                      #   walkdir 一次遍历（替代前端逐条 stat）
  src/search.rs                  #   SQLite + FTS5 索引 / 增量同步 / 检索
  tests/index.rs                 #   16 条集成测试 + 4000 文件基准
src-tauri/src/fork/api.rs        # 单入口命令 fork_api(method, payload)
src/fork/{searchRank,forkApi,indexedSearch}.ts
tests/fork-search.test.mjs       #   10 条前端断言（含"必须能回退"契约）
scripts/check-conflict-budget.sh  # 冲突预算门禁
```

### fork_api 方法表

| method | payload | 返回 |
|---|---|---|
| `ping` | — | `{ok, engine, core, methods}` |
| `search.status` | `{root}` | 索引状态（docCount/fts/tokenizer/lastSyncMs/dbBytes） |
| `search.sync` | `{root}` | 增量同步统计 |
| `search.list` | `{root, limit=0}` | 索引内全部文档（替代 `listAllFiles`） |
| `search.query` | `{root, query, mode, limit}` | 命中列表（`mode: path/content/both`） |
| `search.reindex` | `{root, path}` | 单文件增量（供未来 watcher） |
| `search.forget` | `{root}` | 删句柄 + 删索引库文件 |
| `p2p.*` | — | **明确报"未实现"**，不假装成功 |

### 设计要点

- **索引位置**：`<app_local_data>/fork/search-<sha256(root)前8位>.db`（WAL）。
- **分词器**：优先 `trigram`（中文子串可搜），退化 `unicode61`；两者都不可用时纯 LIKE 兜底。
- **短词**：trigram 对 <3 字符不建索引 → 自动走 `instr(lower(body), lower(?))`。
- **增量**：按 `(size, mtime)` 判定，未变化的文件不重读正文。
- **降级契约**：前端任何失败（旧版本无命令 / 非本地路径 / 索引损坏）都返回 `null`，
  自动回退到上游原实现 —— 装了 fork 绝不能比原版更糟。

## 4. 已知限制

1. **首次建索引**：4000 文件约 1.8s（release）。启动时会预热，首次打开面板可能仍是原路径。
2. **PDF** 只索引文件名，不抽正文。
3. **Android 尚未打通**（本轮实测，四道墙已破三道）：
   - 上游无 lib 目标 → 已加 `[lib] path="src/main.rs"` + `run()`/`mobile_entry_point`（bin 行为不变）；
   - `--apk` 是布尔参数（`--apk true`）；`beforeBuildCommand` 需要 PATH 里有 `node_modules/.bin`；
   - **卡在 aws-lc-sys 交叉编译**：cmake 生成器/ABI 与 NDK toolchain 打架，env 版 `ANDROID_ABI` 不生效。
     要解开必须动依赖（换 rustls 的 `ring` 后端）或 fork aws-lc-sys 的 build.rs。
   - 另外 `main` 分支 SAF 命令仍是 `JNI implementation pending` 桩：即使编出 APK 也打不开本地文件，
     真实可用性属于 `mobile-port` 线。
4. **索引清理**：换库目录会各留一份 db，暂无过期清理。
5. P2P 只留了 `p2p.*` 命名空间，未实现。
6. **构建时间代价**：加了 `[lib]` 后 `flymd` crate 会编两遍（lib + bin），release+LTO 从 ~4.5min 涨到 ~15min。
   如果确定不做移动端，可以删掉 `[lib]` 段换来一半的构建时间。

## 5. 验证命令

```bash
# 核心（含 4000 文件基准，release）
cargo test --manifest-path src-tauri/crates/flymd-core/Cargo.toml
cargo test --release --manifest-path src-tauri/crates/flymd-core/Cargo.toml --test index bench_4000_files -- --ignored --nocapture

# 命令层
cd src-tauri && cargo test --release --bin flymd

# 前端
cd .. && npm test

# 冲突预算
bash scripts/check-conflict-budget.sh
```

构建前置（本机踩过的坑，详见 `程序调试运行手册/rust项目调度编译手册.md` 第 9 章）：

```bash
node scripts/ensure-icons.cjs                       # icons/ 被 gitignore，干净克隆必须先跑
export PATH="/c/Users/Arthurs/.workbuddy/binaries/python/envs/tools/Scripts:$PATH"   # aws-lc-sys 需要 cmake
cd /d/Users/Arthurs/.workbuddy/tmp/flymd            # 必须用 D: 真实路径（C:\...\workbuddy 是联接点）
```
