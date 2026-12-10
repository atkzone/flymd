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

## 2. 版本号规则（fork 统一）

```
<上游基线> . Modify <YYMMDD> <两位序号>
```

上游基线 `1.4.5` 时：今天第 1 次编译 → `1.4.5.Modify26120701`，第 2 次 → `1.4.5.Modify26120702`；
明天从 `1.4.5.Modify26120801` 重新从 01 起。**唯一权威是仓库根 `VERSION` 文件**，序号状态在 `.release-seq`。

| 位置 | 存什么 | 为什么 |
|---|---|---|
| `VERSION` / `.release-seq` | 完整版号 / 当日序号 | 唯一权威，提交进 git（换机器也能接着编） |
| `Cargo.toml`、`tauri.conf.json`、`package.json` | 只存 semver 基线 `1.4.5` | 这两个清单**必须是严格 semver**：`1.4.5.Modify...` 会被 cargo（`unexpected character '.' after patch version`）和 tauri-build（`package > version must be a semver string`）直接拒绝 |
| 产物文件名 | 完整版号 | `dist-port/flymd-1.4.5.Modify26120702-android-arm64-signed.apk` / `-win-x64.exe` |
| 应用内版本（关于页 / `fork_api` 的 `ping`） | 完整版号 | build.rs 注入 `FLYMD_FULL_VERSION`，vite 注入 `__FLYMD_FULL_VERSION__` |

```bash
bash scripts/version.sh get     # 打印当前完整版号
bash scripts/version.sh next    # 取下一个版号（递增当日序号并同步三处清单）
bash scripts/version.sh sync    # 只同步基线，不递增（构建脚本前置）
```

## 3. 硬约束：冲突预算
新增能力一律放进**新文件**，对上游文件只留"挂载点"。门禁：

```bash
bash scripts/check-conflict-budget.sh      # 超预算 → exit 1
```

当前上游文件改动（合计 311 行，门禁 `PASS`，2026-12-10 实测）：

| 文件 | 改动 | 预算 | 内容 |
|---|---|---|---|
| `src-tauri/src/lib.rs` | 48 行 | 60 | **crate 主体**（原 `main.rs` 改名而来）：`mod fork;` + `fork_api`/`android_fs` 注册 + 移动端移植（桌面独占插件/`set_focus`/`show` 打 `cfg`、上游 Android 桩函数里多余的 `let _ =`）。`main.rs` 已拆成薄壳，见「构建结构」节 |
| `src-tauri/Cargo.toml` | 16 行 | 16 | path 依赖 `flymd-core`；`trash` 依赖下沉到 core；`[lib] path` 指 `src/lib.rs` + `[[bin]]` 显式声明（否则双编） |
| `src/main.ts` | 21 行 | 24 | `getLibraryRoot` 预热索引；fs 导入切桥；选库目录走 `pickDirectory()` |
| `src/platform.ts` | 57 行 | 70 | 上游这份文件本身就是「Android 走 SAF」的空壳，这里把它填实 |
| `src/ui/quickSearch.ts` | 31 行 | 40 | `show()` 读索引清单；`runFulltextFast` 先查索引 |
| `src/fileTree.ts` | 3 行 | 8 | fs 导入切桥 |
| `src/core/fsSafe.ts` | 2 行 | 8 | fs 导入切桥 |
| `src/platform-integration.ts` | 10 行 | 12 | 移动端启动的唯一挂载点：库入口 + 索引自动同步 + 外部改动轮询（每接一个 fork 模块 +2 行） |
| `src/mobile.ts` | 10 行 | 12 | FAB 菜单开关状态是局部变量，返回键只能在这里登记（逻辑仍在 `mobileBack`） |
| `tests/library-regressions.test.mjs` | 5 行 | 8 | 回归断言追加 |
| `src/core/libraryFs.ts` | 16 行 | 20 | `listAllFiles` 加 `fresh` 透传（否则轮询/预热读旧缓存） |
| `src/extensions/webdavSync.ts` | 43 行 | 50 | 7 个 fs 函数换桥 + 3 处 baseDir 改绝对路径 + 2 处扫描 `fresh` |
| `src-tauri/build.rs` | 11 行 | 16 | 从 `VERSION` 注入 `FLYMD_FULL_VERSION`（完整版号带后缀，Cargo 里放不了） |
| `vite.config.ts` | 16 行 | 22 | 同一个完整版号注入前端（`__FLYMD_FULL_VERSION__`） |
| `src/core/appInfo.ts` | 10 行 | 12 | 版本常量优先取注入值 |
| `src/ui/librarySettingsDialog.ts` | 12 行 | 16 | 选库目录走 `pickDirectory()` + 挂「索引」面板（DOM/逻辑在 `src/fork/indexSettings.ts`） |

> `lib.rs` 预算 20 → 60、`platform.ts` 8 → 70：前者是移动端移植的唯一落点，后者上游写的就是 SAF 桩，
> 属结构性改动，不是功能蔓延。`main.ts`/`libraryFs` 的放宽只是「换 fs 来源」的一两行。
> `main.rs` 反向收紧到 8 行：它现在只是 4 行薄壳，任何业务代码出现在那里都意味着双编复活。

## 4. 新增了什么

```
src-tauri/crates/flymd-core/     # 纯 Rust（无 tauri 依赖，可独立单测）
  src/fs.rs                      #   walkdir 一次遍历（替代前端逐条 stat）
  src/search.rs                  #   SQLite + FTS5 索引 / 增量同步 / 检索
  src/trash.rs                   #   回收站（Android 上明确报不支持）
  tests/index.rs                 #   18 条集成测试 + 4000 文件基准
src-tauri/src/fork/api.rs        # 单入口命令 fork_api(method, payload)
src-tauri/src/fork/mobile.rs     # 单入口命令 android_fs(method, payload) + Kotlin 插件注册
src-tauri/mobile/android/…       #   SafPlugin.kt + MainActivity.kt 真源码（gen/ 被 gitignore，构建前同步）
src/fork/{searchRank,forkApi,indexedSearch,androidLibrary,mobileBack,mobileOverlays,libraryPoll,pdfText}.ts
src/core/{androidUri,bridgeCore,fsBridge,base64}.ts   # content:// 透明桥 + 二进制 base64 通道
tests/android-saf.test.mjs       #   22 条前端断言（虚拟路径 + 桥行为 + 二进制保真）
tests/android-shell.test.mjs     #   19 条（insets 源码守卫 + 返回键层栈 + 弹层清单）
tests/library-poll.test.mjs      #   15 条（外部改动轮询：换库/宽限/删除重建/读失败保基线）
tests/webdav-mobile.test.mjs     #   13 条（fresh 绕缓存 + opts 透传 + WebDAV 接桥形状）
tests/pdf-text.test.mjs          #   23 条（PDF 归一化 + 限页限字 + 超时兜底 + readFile 而非 readTextFile）
scripts/android-build.sh          # Android 一键构建
scripts/win-build.sh              # Windows 出包（ASCII target + 按完整版号命名）
scripts/version.sh                # 版本号：<基线>.Modify<YYMMDD><NN>（get/next/base/sync）
scripts/android/install-saf-plugin.sh          # Kotlin 源码同步进 gen/
scripts/android/sign-apk.sh                    # 未签名 APK → debug 签名（装机自测）
scripts/android/vendor-gradle-modules.sh       # Gradle 模块去跨盘
scripts/check-conflict-budget.sh  # 冲突预算门禁
```

### android_fs 方法表（Android SAF）

| method | payload | 返回 |
|---|---|---|
| `pickDirectory` | — | `{uri, name}`（ACTION_OPEN_DOCUMENT_TREE，取消时 `uri=null`） |
| `pickDocument` | — | `{uri, name}`（ACTION_OPEN_DOCUMENT） |
| `createDocument` | `{filename, mimeType}` | `{uri, name}`（ACTION_CREATE_DOCUMENT） |
| `listDir` | `{uri}` | `{entries: [{name, uri, isDir, size, mtimeMs}]}` |
| `stat` | `{uri}` | `{exists, isDir, name, size, mtimeMs}` |
| `exists` | `{uri}` | `{exists}` |
| `readText` / `writeText` | `{uri}` / `{uri, content}` | `{content}` / `{}` |
| `readBytes` / `writeBytes` | `{uri}` / `{uri, base64}` | `{base64, size}` / `{size}` |
| `createFile` / `mkdir` | `{parentUri, name, mime?}` | `{uri, name}` |
| `rename` / `remove` | `{uri, newName}` / `{uri}` | `{uri, name}` / `{}` |
| `persistPermission` | `{uri}` | `{}` |

### Android 外壳（系统栏安全区 + 返回键）

`MainActivity.kt`（真源码在 `src-tauri/mobile/android/`，由 `install-saf-plugin.sh` 同步进 gen）做两件事：

1. **系统栏安全区**：targetSdk 36 起 Android 强制 edge-to-edge，窗口不再自动让出系统栏，
   Tauri 模板只调了 `enableEdgeToEdge()`，于是 WebView 铺到状态栏下面、顶部工具栏被压住。
   这里给 WebView 宿主 `android.R.id.content` 设 `setOnApplyWindowInsetsListener`，
   padding 取 `systemBars() | displayCutout()` 的四边 —— 界面整体下移到系统栏与刘海下方，
   底部也避开了手势条；`onWindowFocusChanged` 再补一次请求（部分 OEM 首帧 insets 全 0）。
2. **返回键语义**：`TauriActivity` 把 `handleBackNavigation` 定为 false，返回键原本**直接退出 App**
   （抽屉开着也一样）。改用 `OnBackPressedDispatcher`：
   软键盘可见 → 只收键盘；否则调 `window.__flymdAndroidBack()` 问前端有没有层要关
   （`src/fork/mobileBack.ts` 的层栈，弹层 60 > FAB 菜单 30 > 文件库抽屉 20）；
   前端没消费 → `canGoBack()` 就回退历史 → 否则 `finish()`。

层栈**不用** `history.pushState/popstate`：WebView 历史与「当前开了哪些层」是两套状态，
层被按钮关掉后会留下幽灵历史条目，返回键就得按两次才退出。

**弹层清单**（`src/fork/mobileOverlays.ts`）不逐个改上游那 11 个模块（预算顶不住，且它们各自
有清理逻辑），只认 DOM 契约：宿主选择器 + 开关方式 + 关闭按钮。一次返回只关最内层的一层：

| 层 | 宿主 | 开关 | 关闭动作 |
|---|---|---|---|
| 确认框 | `.custom-dialog-overlay` | 元素在即开 | 点第一个按钮（取消） |
| 重命名 / 插入链接 / 上传 | `#rename-overlay` / `#link-overlay` / `#uploader-overlay` | `hidden` | `#rename-cancel` / `#link-cancel` / `#upl-close` |
| 同步日志 / 同步面板 | `#sync-log-overlay` / `#sync-overlay` | `hidden`（**不是** ext-overlay 的 show） | `#sync-log-close` / `#sync-close` |
| 扩展面板 | `#extensions-overlay` | `show` | `#ext-close` |
| 主题面板 | `#theme-panel` | `hidden` | `.theme-panel-close` |
| 快速搜索 / 命令面板 | `.quick-search-overlay` / `#command-palette-overlay` | `show` | 点遮罩自身 |
| 关于 | `#about-overlay` | `hidden` | `#about-close` |

开关方式（`show` / `hidden` / `presence`）必须显式标注 —— 同一个仓库里两种写法都有，
按名字猜必错：`sync-overlay` 的 class 是 `upl-overlay`，混进 `add('show')` 会让返回键永远关不掉它。
门禁里有一条会拿真实源码核对每个「宿主 + 开关方式」，配错立刻变红。

### Android 库路径模型（为什么不直接把 SAF URI 丢给上游代码）

SAF 的 document id 是 provider 自造的不透明串，前端拼不出子文件的 URI。所以：

- 库根记成**虚拟路径** `content://<authority>/tree/<treeDocId>[/<子目录>/<文件名>…]`，可拼接、可前缀比较；
- `bridgeCore` 维护「虚拟目录 → 子项(名字→真实 URI)」缓存，读写时逐段解析；
- 读写删改都在 `src/core/fsBridge.ts` 里按 `content://` 前缀分流，桌面路径仍原样交给 `plugin-fs`；
- 系统「打开单个文件」返回的树外 URI（`content://auth/document/…`）自动按透明 URI 处理，不走走查。

### fork_api 方法表

| method | payload | 返回 |
|---|---|---|
| `ping` | — | `{ok, engine, core, methods}` |
| `search.status` | `{root}` | 索引状态（docCount/fts/tokenizer/lastSyncMs/dbBytes） |
| `search.sync` | `{root}` | 增量同步统计 |
| `search.list` | `{root, limit=0}` | 索引内全部文档（替代 `listAllFiles`） |
| `search.query` | `{root, query, mode, limit}` | 命中列表（`mode: path/content/both`） |
| `search.reindex` | `{root, path}` | 单文件增量（供未来 watcher）；**非本地库会明确报错** |
| `search.push` | `{root, docs:[{rel_path,size,mtime_ms,body?}], full}` | 推送式索引：`content://` 库由前端读好后推过来建索引 |
| `search.drop` | `{root, paths:[rel_path]}` | 精确删条目（幽灵条目清理），返回 `{dropped, missing, doc_count}` |
| `search.sweep` | `{root, keep_days=30, dry_run}` | 清理过期索引库文件，返回 `{removed, kept, freed_bytes}` |
| `search.forget` | `{root}` | 删句柄 + 删索引库文件 |
| `p2p.*` | — | **明确报"未实现"**，不假装成功 |

### 设计要点

- **索引位置**：`<app_local_data>/fork/search-<sha256(root)前8位>.db`（WAL）。
- **分词器**：优先 `trigram`（中文子串可搜），退化 `unicode61`；两者都不可用时纯 LIKE 兜底。
- **短词**：trigram 对 <3 字符不建索引 → 自动走 `instr(lower(body), lower(?))`。
- **增量**：按 `(size, mtime)` 判定，未变化的文件不重读正文。
- **推送式索引（Android SAF）**：Rust 侧读不到 `content://`（必须过 Kotlin 的 `DocumentsContract`），
  所以 SAF 库的正文由前端 `src/fork/pushedIndex.ts` 遍历 + 读取后走 `search.push` 推过来，
  索引仍落在同一个 SQLite/FTS5 里 —— 搜索面板还是「一次 IPC」，不是全树扫描。
  两条硬契约：① `full=true`（全量快照，会删名单外条目）**只在遍历完整时**发；
  ② 正文读不出来就不传 `body`（后端保留旧正文），绝不传空串。
  保存后由 `src/core/fsWriteNotify.ts` 广播、`src/fork/indexAutoSync.ts` 防抖后单条重推。
- **外部改动感知（Android SAF）**：SAF 没有 inotify，别的 App 改了库里的笔记，
  索引和文件树都不会动。`src/fork/libraryPoll.ts` 在前台每 30s 走一次 `scanAllFiles`
  （`listDir` 自带 size + mtimeMs），和上一轮快照比 `(size, mtimeMs)`：
  - **首轮 / 换库只回填基线**，绝不把整库当「新增」刷一遍；
  - 自己刚写过的路径有 5s 宽限期（`indexAutoSync` 已经推过了，别重复读正文重推）；
  - **删除走 `search.drop` 精确删条目**（一次 SQL DELETE，不重读正文）；单轮删除 > 200 条、
    或后端不支持时才回退全量重建；单轮变更 > 20 条走重建；
  - 读库失败静默并保留旧快照 —— 不能把「读不到」当成「文件全没了」；
  - **有目录读失败时整轮跳过**（`scanAllFiles` 带回 `dirErrors`）：只读到一半的名单会把
    没读到的子树当「已删除」，一次 SAF 抽风就能清掉半个索引。

### 索引清理（幽灵条目 / 过期 db）

「删掉的文件还搜得到、点开打不开」有两个成因，分别堵在两处：

1. **空库不自愈**：库被清空 / 换成空目录时，`entries=[]` 曾经直接 return false，
   索引里的条目永远不会被删。现在**真空库（`entries=[]` 且 `dirErrors=0`）发一次
   `docs=[] full=true`** 把索引清零；读失败的空名单绝不发（否则一次权限丢失就清空索引）。
2. **超大库删不掉**：`full=true` 只在遍历完整时发，而遍历超过 `MAX_DOCS`（5000）会被截断 ⇒
   5000 篇以上的库永远发不了全量快照。现在删除改走 `search.drop` 逐条精确删，与遍历上限无关；
   后端 `Index::forget_many` 用一个事务合并 N 次删除（手机上 N 次 fsync → 1 次）。
   相对路径在前后端各归一一次（`norm_rel` / `norm_rel_path`），`a\b.md` 与 `a/b.md` 必须同一条；
   前端还做**严格前缀校验**（`strictRelUnder`）—— 剥不出库根前缀就丢掉，绝不按 basename 凑。

**过期 db 清理**：每个库一份 `search-<hash8>.db`，换库就多一份且永不再命中。
`src/fork/indexSweep.ts` 在启动后延迟 20s 调一次 `search.sweep`（默认 30 天保留期），
删除「久未访问且不是当前 / 在用库」的文件。安全边界在后端：`search.sweep` 会保护
当前 root + 注册表里所有还持有句柄的 root；`keep_days` 兜底最小 1 天（传 0 不会变成全清）。

### 索引设置面板（库设置 → 索引）

索引是搜索的全部依据，却一直是隐形的：搜不到刚写的笔记、删掉的笔记还搜得到时，
用户唯一的手段是重启碰运气。`src/fork/indexSettings.ts` 在「库设置」对话框里挂一节
（上游只有 import + 一行挂载，DOM 与逻辑全在本文件）：

- **状态行**：`共 N 篇 · 索引 X MB · 全文检索（trigram）`；空索引明确写「尚未建立索引 ·
  首次搜索时会自动建立」，不能让用户以为坏了。
- **重建索引**：SAF 库走 `warmPushedIndex(root, { force: true })`（Rust 读不到 `content://`），
  本地库走 `search.sync`。`force` 绕过 5 分钟成败缓存 —— 没有它「重建」按钮等于没点。
- **清空索引**：`search.forget` 删掉本库的索引文件（二次确认），下次搜索自动重建。
- **清理过期索引库**：先 `search.sweep` + `dry_run` 报「可清理 N 个 / 释放 X MB」，
  用户确认后才真删；没东西可清时不弹框。
- 三个动作**做完都回读 `search.status` 再报数**（不是操作前的快照）；清空后回读到非零
  会如实说「立刻又扫到 N 篇」，不假装干净。执行期间其余按钮 disabled，避免交叉写坏索引。

- **降级契约**：前端任何失败（旧版本无命令 / 非本地路径 / 索引损坏）都返回 `null`，
  自动回退到上游原实现 —— 装了 fork 绝不能比原版更糟。

### 首次建索引的进度提示

`src/fork/indexNotice.ts`。Android 首次进库要把整库正文读一遍再推给 Rust（4000 篇几秒~十几秒），
这段时间搜索面板还是上游的全树扫描 —— 用户只觉得「卡」+「搜不到刚写的笔记」，完全不知道后台在干嘛。

- **只在首次建索引时弹**（`search.status.docCount <= 0`）；已有索引的增量同步是毫秒级，弹了就是噪音。
- **快于 700ms 且成功 → 一次都不弹**；快于 700ms 但失败 → 仍然弹（否则用户以为建好了）。
- 进度来自 `warmPushedIndex` 的 `onProgress`（每批 `PUSH_CHUNK=64` 报一次 done/total）；
  桌面走 `search.sync` 拿不到分批进度，只显示「正在建立搜索索引…」。
- 文案：`正在建立搜索索引… 1200/4000` → `搜索索引就绪 · 4000 篇`；
  失败是 `索引建立失败 · 本次搜索改用全盘扫描`（红色，停留 6s）。
- 同一库共用一个提示（搜索面板反复打开会反复 `warmIndex`）；提示 `pointer-events:none`，
  不挡操作，也不登记进返回键层表。DOM 只用 `createElement/style/textContent`，没有额外 CSS 依赖。
- 回调抛错全部吞掉：提示层炸了绝不能让建索引跟着挂。

### WebDAV 同步在 Android 上怎么跑通

`src/extensions/webdavSync.ts` 是上游 3400 行的同步模块，原本直接 `import { readDir, stat, ... } from '@tauri-apps/plugin-fs'`。
桌面端没问题；Android 上库目录是 SAF（`content://`），plugin-fs 一律「路径不存在」——同步按下去必然失败。

改动只有三件事（算法、冲突策略、WebDAV 协议逻辑一行没动）：

1. **7 个 fs 函数改从 `core/fsBridge` 导入**（桥按 `content://` 分流到 Kotlin SafPlugin，桌面转发 plugin-fs，签名一致）；
2. **3 处 `{ baseDir: AppLocalData }` 改绝对路径**（桥只吃绝对路径）+ 缓存一次 `appLocalDataDir()`；
   顺手让桥的 desktop 分支透传 `opts`（`stat/readFile/readTextFile/exists` 原先吞掉 opts，相对路径必炸）；
3. **两处库扫描 `readDir(..., { fresh: true })`**，同步收尾 `fileTree.refresh()`。

HTTP 仍走 `plugin-http`（动态 import 优先，裸 `fetch` 只作兜底）—— Android WebView 的 fetch 过不了明文/自签。

### PDF 正文索引（两端各一套实现，语义对齐）

早期 PDF 只做文件名索引 —— PDF 里写了什么搜不到。现在两端的入口不同，但契约一致：

| | 桌面（本机目录） | Android（SAF `content://`） |
|---|---|---|
| 谁读文件 | Rust `walkdir` | WebView（Rust 读不到 SAF） |
| 谁解析 | `pdf-extract`（纯 Rust） | `pdfjs-dist`（懒加载，worker 按 `workerPort`→`workerSrc` 兜底） |
| 入口 | `fs::read_pdf_text` ← `read_entry_body` / `reindex_one` | `extractPdfText` ← `pushedIndex.readDocBody` |
| 上限 | 输入 32MB / 正文 17 万字符 | 输入 8MB / 正文 12 万字符 / 单文件 8s |

**归一化是这一轮的重点**：PDF 抽取器每行都硬换行，直接入库会让 `hello world` 变成两个词。
两端同一套规则（`fs::normalize_pdf_text` 与 `pdfText.normalizePdfText`）：
单换行 → 空格、连续空行 / 换页符 → 段落、行尾 `-` + 下一行字母 → 断词复原、控制字符清掉。

**失败面**：解析失败一律「没有正文」，不能抛错 —— 一条坏 PDF 不能让整次同步 / 整批推送失败，
也不能传空串（`body=''` 会把已有全文索引清空，后端 `body=None` 才是「保留原正文」）。

### Android 签名：两种身份，两个名字

签名错了的后果不是「装不上」——debug 包装得好好的，只是**别人装不上**、**上不了架**、
**升级时会因签名不匹配被系统拒绝**。所以不能靠人记，一律由产物名承担：

| 身份 | 产物名 | 凭据 | 用途 |
|---|---|---|---|
| release | `flymd-<版号>-android-<abi>-signed.apk` | `scripts/android/release-keystore.properties` 或 `FLYMD_KEYSTORE` 等环境变量 | 分发 / 上架 |
| debug | `flymd-<版号>-android-<abi>-debug-signed.apk` | `~/.flymd-keys/flymd-debug.jks`（首次自动生成） | 本机自测 |

**正式配置不完整就报错，绝不静默降级。** 判据：缺 `storeFile` / keystore 文件不存在 /
`storePassword` 为空或还是占位 `android` / 指向 debug keystore —— 命中任一条直接 `exit 1`，
一个包都不出。静默降级的唯一后果是「以为签了正式包」，那是发不出去才发现的事。

首次配正式签名：

```bash
bash scripts/android/make-release-keystore.sh      # 交互输入密码；拒绝覆盖已有 keystore
bash scripts/android/sign-apk.sh --whoami          # 确认下次出包会用哪种身份
```

`make-release-keystore.sh` 的几条硬约束：keystore 默认落 `~/.flymd-keys/`（不在仓库里，
避免被误提交）；已存在则拒绝覆盖（覆盖 = 已发布版本的升级链断掉，用户只能卸载重装）；
密码 ≥8 位且不许是 `android`；RSA 4096 + 10000 天（Google Play 要求证书在 2033 之后仍有效）；
生成后**回读一次**再写 properties（生成成功但密码读不出来是真实存在的失败模式）。

properties 用 `key=value` 白名单解析，**不用 `source`**：那等于执行文件里的任意 shell 代码，
而且 `source` 处理不了 CRLF —— Windows 记事本存出来的行尾带 `\r`，密码会多一个字符，
`keytool` 只报「password was incorrect」，完全看不出是换行符的问题。

签名材料的忽略规则在 `scripts/android/.gitignore`（**被跟踪**）：仓库根的 `.gitignore`
上游从没提交过，规则写在那儿只保护本机，克隆下来一条都不生效。

临时只想出个自测包、又不想动配置文件：`FLYMD_KEYSTORE=- bash scripts/android-build.sh`。

### 构建结构：lib 是实现，bin 是薄壳

Tauri 移动端要求 crate 暴露 lib 目标（`mobile_entry_point` 进 lib，Android 侧
`System.loadLibrary` 加载 `libflymd_lib.so`），桌面侧跑的是 bin。两者曾经共用
`path = "src/main.rs"`，于是**同一个 crate 被编两遍**：lib 一套 staticlib/cdylib/rlib、
bin 一套可执行，release+LTO 下每套都要走完整优化流水线 —— 4.5min 变 ~15min。

现在拆成两个文件：

| 文件 | 目标 | 内容 |
|---|---|---|
| `src-tauri/src/lib.rs` | `[lib] name = "flymd_lib"` | 全部实现 + `pub fn run()` + `#[cfg_attr(mobile, tauri::mobile_entry_point)]` |
| `src-tauri/src/main.rs` | `[[bin]] name = "flymd"` | `#![windows_subsystem]` + `flymd_lib::run()`，有效代码 3 行 |

三条不能破的线（`tests/build-shape.test.mjs` 咬住）：

1. **`main.rs` 不许长**：有效代码 ≤ 8 行，且不许出现 `tauri::Builder` / `mod fork` / `pub fn run`。
   业务代码一旦被抄回 bin，双编就回来了 —— 而这件事**编译能过、测试全绿、真机也能跑**，
   唯一表现是「出包怎么这么慢」。
2. **两个 path 不许相同**：`[lib] path` 与 bin path 相同，就是双编的判据本身。
3. **lib 名三方一致**：`[lib] name` / `main.rs` 的 `flymd_lib::run()` / Android 生成代码的
   `System.loadLibrary("flymd_lib")`。前两者不一致编译期就报错；**第三者不一致编译全过，
   装机启动才 `UnsatisfiedLinkError`** —— 只能靠静态断言咬（`gen/android` 未生成时跳过该侧）。

`windows_subsystem` 必须留在 `main.rs`（那是 bin 属性）：放 lib 里不生效，Windows release
会多出一个控制台窗口。

连带影响两处：

- crate root 的测试（`fork::api` / `fork::mobile` 共 12 条）现在挂在 lib 上，
  门禁命令从 `cargo test --bin flymd` 改成 `cargo test --lib`（`--bin` 只会跑薄壳，0 条）。
- 冲突预算门禁要能识别 rename：`git diff --numstat` 把改名报成 `dir/{old => new}`，
  不展开就查不到预算表，`lib.rs` 会被当成「新增文件」免费放过（`BASELINE_ALIAS` 记着
  `lib.rs ← main.rs`）。

## 5. 已知限制

1. **首次建索引**：4000 文件约 1.8s（release，桌面）。启动时会预热；索引为空时会弹进度提示
   （见下节），建完前搜索面板仍走上游全路径扫描 —— 这是设计上的降级，不是故障。
2. **PDF** 已抽正文（桌面走 Rust `pdf-extract`，Android 走 WebView 里的 pdfjs），但有边界：
   - 只抽前 40 页、最多 12 万字符（前端）/ 17 万字符（Rust，按 3 字节/字的 UTF-8 最坏宽度折算）；
   - **扫描件 / 图片型 PDF 抽不出字**（那是 OCR 的活，本轮不做）；
   - 单份 PDF 超过 32MB 不解析（结构被截断只会解出乱码），Android 上超过 8MB 不读；
   - 前端抽取单文件 8s 超时，超时按「没有正文」处理。
3. **Android**：APK 已能出（三 ABI 合一，`ANDROID_TARGETS="aarch64 armv7 x86_64"`），SAF 已真实实现（目录选择 / 列目录 / 文本+二进制读写 / 建删改名 / 持久化授权）。
   仍未做：
   - armv7 / x86_64 只验证到「编出来 + `.so` 在包里」，**没在真机/模拟器上装过**；
   - 签名已支持正式 keystore（见下节），但**还没在店里真正发布过**：占位证书、包名、
     隐私政策这些上线材料都不在本轮范围；
   - 文件监听在 Android 上是 30s 轮询（非实时，且只在 App 前台跑）；
   - WebDAV 同步已能在 SAF 库上跑（fs 调用走桥），但**未在真机验证**过冲突/删除语义；
4. **索引清理**：幽灵条目清理、过期 db 清理、手动「重建 / 清空 / 清理过期库」入口都已做
   （库设置 → 索引，见上节）；删掉的库需重启才回收内存句柄，属预期。
5. P2P 只留了 `p2p.*` 命名空间，未实现。
6. **构建时间代价**：已修（1.4.5.Modify26121005）。`main.rs` 现在是 4 行薄壳，
   release+LTO 不再把 2900 行编两遍 —— 机制见上节「构建结构：lib 是实现，bin 是薄壳」。
7. **窄屏布局**：`src/fork/mobileLayout.css` + `mobileLayout.ts`（1.4.5.Modify26121007）。
   上游 `src/mobile.css` 的 4 个媒体查询全部指向已废弃的 DOM（`#fileTreePanel` /
   `.toolbar` / `.titlebar`），等于没适配，而基线那份不能改（冲突预算只给 8 行），
   所以 fork 只在 `main.ts` 里加一行 import（**必须排在 `./mobile.css` 之后**），
   用同优先级 + `!important` 覆盖它的死结论：
   - 侧栏改成 `position: fixed` 的抽屉（`min(85vw, 320px)`，`z-index: 9999` 高于遮罩 9998）；
     注意上游「文件库」按钮只摘 `.hidden`、不知道 `mobile-open`，所以还得有
     `#library:not(.hidden) { transform: none }`；
   - 13 个写死像素宽的浮层（扩展市场 1280 / 主题 1100 / 库设置 760 …）统一 `calc(100vw - 16px)`；
   - 正文留白 24/20 → 12px，行号槽 56 → 32px，触摸目标 ≥44px，ribbon 允许竖滚；
   - 虚拟键盘改为收缩 `.container`（`--keyboard-height`），并用 `!important` 压掉
     上游给 textarea 加的内联 `padding-bottom`；
   - 浮层内部也要跟着走：WebDAV（`.upl-grid` 130px 标签列 → 单列、输入框 `min-width:0`、
     底部按钮换行）、扩展市场（`.ext-list` 三列 → 单列、搜索框去掉 160px 下限）、
     主题面板（两列开关 → 单列）；
   - **「最大化」= 收起左侧 ribbon**：Android 没有窗口最大化，fork 在 `#tabbar-row`
     最左侧插一个按钮（桌面隐藏），切换 `body.ribbon-hidden` 并写 localStorage。
     不复用 `#window-maximize`——它的点击已被上游绑成 `window.maximize()`，解不掉。
   `tests/mobile-layout.test.mjs` 会反向核对「CSS 里出现的每个 `#id` 在源码里都存在」——
   这一条就是上次 4 个选择器集体失效却全绿的漏洞。

## 6. 验证命令

```bash
# 核心（含 4000 文件基准，release）
cargo test --manifest-path src-tauri/crates/flymd-core/Cargo.toml
cargo test --release --manifest-path src-tauri/crates/flymd-core/Cargo.toml --test index bench_4000_files -- --ignored --nocapture

# 命令层（crate root 的测试都挂在这里；bin 已拆成薄壳，`--bin` 跑不到它们）
cd src-tauri && cargo test --release --lib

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
