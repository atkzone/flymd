// 构建形态门禁：守住「实现只在 lib、bin 只有薄壳」这条线。
//
// 为什么值得单独设门禁：`[lib]` 与 bin 只要指向同一个 path，同一个 crate 就会被编两遍
// （lib 一套 staticlib/cdylib/rlib + bin 一套可执行），release+LTO 下每套都要走完整优化
// 流水线 —— 实测 4.5min 变 15min。这个代价**编译能过、测试全绿、真机也能跑**，
// 唯一暴露方式是有人抱怨「出包怎么这么慢」。所以只能靠静态断言咬住。
//
// 第二个咬点更隐蔽：`[lib] name`（`flymd_lib`）被三处引用 ——
//   Cargo.toml 的 lib.name、main.rs 的 `flymd_lib::run()`、Android 生成代码的
//   `System.loadLibrary("flymd_lib")`。
// 只改一处：改 Cargo.toml → 编译期就报错（好）；改生成代码或漏改 loadLibrary →
// **编译全过，装机启动就 UnsatisfiedLinkError**（坏）。后者必须静态咬。
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = new URL('..', import.meta.url)
const REPO = fileURLToPath(new URL('..', import.meta.url))
const read = (rel) => readFileSync(new URL(rel, ROOT), 'utf8')
const exists = (rel) => existsSync(new URL(rel, ROOT))

const CARGO = 'src-tauri/Cargo.toml'
const MAIN = 'src-tauri/src/main.rs'
const LIB = 'src-tauri/src/lib.rs'

/** 取 `[lib]` / `[[bin]]` 这种段落的正文（段头本身不含） */
function tomlSection(src, header) {
  const want = header.trim()
  const out = []
  let inside = false
  for (const raw of src.split(/\r?\n/)) {
    const t = raw.trim()
    const isHeader = /^\[\[?[^\]]+\]\]?$/.test(t)
    if (isHeader) {
      inside = t === want
      continue
    }
    if (inside) out.push(t)
  }
  return out
}

/** 段里某个 key 的值（去掉引号与行内注释） */
function tomlValue(lines, key) {
  for (const line of lines) {
    const m = line.match(new RegExp(`^${key}\\s*=\\s*(.+)$`))
    if (m) return m[1].replace(/#.*$/, '').trim().replace(/^["']|["']$/g, '')
  }
  return null
}

/** 有效行：去掉空行与整行注释。注释写多少都不该算「这个文件有多大」 */
function codeLines(src) {
  return src
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('//'))
}

/**
 * 剥掉注释后的源码。
 * 符号检查必须跑在这上面 —— 注释里写「不要在这里加 tauri::Builder」是好心提示，
 * 不应该让「禁止出现 tauri::Builder」的断言变红（那是把文档当成代码）。
 */
function stripComments(src) {
  return src
    .split(/\r?\n/)
    .map((l) => l.replace(/(^|[^:])\/\/.*$/, '$1')) // 保留 http:// 之类，不给 URL 挖坑
    .join('\n')
}

test('bin 是薄壳：main.rs 只有 windows_subsystem + 一行 run()', () => {
  assert.ok(exists(MAIN), 'src-tauri/src/main.rs 不存在 —— bin 入口没了')
  const src = read(MAIN)
  const code = stripComments(src)
  const lines = codeLines(src)

  assert.ok(
    lines.length <= 8,
    `main.rs 有效代码 ${lines.length} 行（上限 8）：\n${lines.join('\n')}\n` +
      'bin 一旦长起来，说明业务代码被抄回了 main.rs —— 那会把「lib/bin 双编」带回来，' +
      'release+LTO 构建时间翻 3 倍（4.5min → 15min），且编译/测试全绿看不出来。',
  )

  // 这几个符号是「实现搬进 bin」的铁证，比行数更直接
  for (const sym of ['tauri::Builder', 'mod fork', 'pub fn run', 'use tauri']) {
    assert.ok(!code.includes(sym), `main.rs 的代码里出现了 "${sym}" —— 实现属于 lib.rs，不该在 bin 里`)
  }

  assert.match(code, /fn\s+main\s*\(\s*\)/, 'main.rs 连 main() 都没有？')
  assert.match(code, /\bflymd_lib::run\s*\(\s*\)/, 'main.rs 必须调 flymd_lib::run()')
})

test('lib.rs 是实现本体：run() + mobile_entry_point + mod fork 都在', () => {
  assert.ok(exists(LIB), 'src-tauri/src/lib.rs 不存在')
  const src = read(LIB)
  assert.match(src, /pub\s+fn\s+run\s*\(/, 'lib.rs 里没有 pub fn run() —— Tauri 移动端进不来')
  assert.match(
    src,
    /#\[cfg_attr\(mobile,\s*tauri::mobile_entry_point\)\]/,
    'lib.rs 缺 mobile_entry_point —— Android 上没人调 run()，App 起来就是白屏',
  )
  assert.match(src, /^mod fork;/m, 'lib.rs 没有 mod fork（fork 能力全部在 src/fork/ 下）')

  // 这两个是 bin 专属，出现在 lib 里说明又回到「一份文件两个目标」
  assert.ok(
    !src.includes('windows_subsystem'),
    'lib.rs 里有 windows_subsystem —— 那是 bin 的属性，放 lib 等于没生效（会出控制台窗口）',
  )
  assert.ok(!/^fn\s+main\s*\(/m.test(src), 'lib.rs 里有 fn main() —— 入口该在 main.rs')
})

test('Cargo.toml：[lib] 与 bin 指向不同文件（双编的唯一判据）', () => {
  const src = read(CARGO)
  const libLines = tomlSection(src, '[lib]')
  const binLines = tomlSection(src, '[[bin]]')

  const libPath = tomlValue(libLines, 'path')
  const binPath = tomlValue(binLines, 'path') ?? 'src/main.rs' // 不写 path 时 cargo 默认 src/main.rs

  assert.equal(libPath, 'src/lib.rs', `[lib] path 应为 src/lib.rs，实际 ${libPath}`)
  assert.equal(binPath, 'src/main.rs', `bin path 应为 src/main.rs，实际 ${binPath}`)
  assert.notEqual(
    libPath,
    binPath,
    '[lib] 与 bin 指向同一个文件 —— 这就是双编（release+LTO 构建时间翻 3 倍）',
  )

  // crate-type 是 Android 的硬要求：staticlib/cdylib 缺一个，Tauri 移动端链接就断
  const types = tomlValue(libLines, 'crate-type') ?? ''
  for (const t of ['staticlib', 'cdylib']) {
    assert.ok(types.includes(t), `[lib] crate-type 缺 ${t} —— Tauri 移动端需要它`)
  }

  // 路径必须真的存在（改名后漏更新 Cargo.toml 会在这里当场红，而不是等到编译）
  assert.ok(exists('src-tauri/' + libPath), `[lib] path=${libPath} 文件不存在`)
  assert.ok(exists('src-tauri/' + binPath), `bin path=${binPath} 文件不存在`)
  assert.ok(statSync(new URL('src-tauri/' + libPath, ROOT)).isFile())
})

test('lib 名三方一致：Cargo.toml / main.rs / Android loadLibrary', (t) => {
  const libName = tomlValue(tomlSection(read(CARGO), '[lib]'), 'name')
  assert.equal(libName, 'flymd_lib', `[lib] name 应为 flymd_lib，实际 ${libName}`)

  // 1) main.rs 的调用必须用这个名（不一致 = 编译期报错，还算友好，但早点咬）
  assert.ok(
    read(MAIN).includes(`${libName}::run()`),
    `main.rs 没调 ${libName}::run() —— 改了 lib name 却漏改调用`,
  )

  // 2) Android 生成代码里的 System.loadLibrary 必须同名。这一侧不一致编译全过，
  //    装机启动才 UnsatisfiedLinkError（DLL/so 名对不上）。
  const ktFiles = [
    'src-tauri/gen/android/app/src/main/java/com/flymd/generated/Ipc.kt',
    'src-tauri/gen/android/app/src/main/java/com/flymd/generated/WryActivity.kt',
    'src-tauri/gen/android/app/src/main/java/com/flymd/generated/RustWebViewClient.kt',
  ]
  let checked = 0
  for (const rel of ktFiles) {
    if (!exists(rel)) continue // gen/ 是 gitignore 的，没跑过 android-build 就不存在
    const src = read(rel)
    for (const m of src.matchAll(/loadLibrary\(\s*"([^"]+)"\s*\)/g)) {
      assert.equal(
        m[1],
        libName,
        `${rel} 加载 "${m[1]}"，但 [lib] name 是 "${libName}" —— 编译能过，真机启动直接 UnsatisfiedLinkError`,
      )
      checked += 1
    }
  }
  if (checked === 0) {
    t.diagnostic('跳过 Android 侧校验：gen/android 还没生成（先跑一次 android-build 才会出现）')
  } else {
    t.diagnostic(`已校验 ${checked} 处 System.loadLibrary 与 [lib] name 一致`)
  }
})

test('预算门禁认得出这次搬迁（改名后不能把上游文件的改动当"新文件"免费放过）', () => {
  const sh = read('scripts/check-conflict-budget.sh')

  // lib.rs 的内容来自基线里的 main.rs：不登记搬迁映射，这个文件的 60 行预算就等于不存在
  assert.match(
    sh,
    /MIGRATED_FROM=\([\s\S]*\["src-tauri\/src\/lib\.rs"\]="src-tauri\/src\/main\.rs"/,
    '预算门禁没有登记 lib.rs←main.rs 的搬迁映射 —— 改名后这个文件会被当成新增文件跳过，' +
      '等于把它的冲突预算悄悄扔了',
  )
  assert.match(sh, /\["src-tauri\/src\/lib\.rs"\]=60/, 'lib.rs 的预算条目丢了')

  // 搬迁文件必须走「内容对内容」的比较：路径 diff 会把整文件算成删 2876 + 增 2899，
  // rename 配对又配不上（main.rs 没被删除，它变成了薄壳）。
  assert.match(sh, /content_churn\(\)/, '预算门禁没有内容级 churn 函数（搬迁文件需要）')
  assert.match(sh, /churn="\$\(content_churn "\$file" "\$baseline_path"\)"/, '搬迁文件没走 content_churn')

  // main.rs 现在是 fork 完全重写的薄壳，按「上游改动行数」计预算没有意义
  assert.match(
    sh,
    /FORK_OWNED_FILES=\([\s\S]*"src-tauri\/src\/main\.rs"/,
    'main.rs 没进 fork 自有名单 —— 它相对基线的 diff 是「删 2876 行」，会永远超预算',
  )
  assert.doesNotMatch(sh, /\["src-tauri\/src\/main\.rs"\]=/, 'main.rs 不该还挂在预算表里')

  // `git diff --numstat` 对 rename 给的是 `dir/{old => new}` 压缩路径。
  // 不展开就查不到预算表 → 静默跳过。
  assert.match(sh, /expand_rename\(\)/, '预算门禁没有 rename 路径展开函数')
  assert.match(sh, /file="\$\(expand_rename "\$file"\)"/, 'numstat 的路径没有过 expand_rename')
})

test('预算门禁真的把 lib.rs 算进去了（行为，不是读源码）', (t) => {
  // 上面那条只证明「代码里写了别名/展开」，这条证明「它们确实生效」。
  // 两者必须都有：光有条目但分支没接上，静态断言照样绿。
  const tags = spawnSync('git', ['tag', '-l', 'baseline-*'], { cwd: REPO, encoding: 'utf8' })
  if (tags.error || tags.status !== 0 || !tags.stdout.trim()) {
    t.diagnostic('跳过：没有 baseline-* 标签（干净克隆或还没打基线）')
    return
  }

  const r = spawnSync('bash', ['scripts/check-conflict-budget.sh', '--list'], {
    cwd: REPO,
    encoding: 'utf8',
    shell: false,
  })
  if (r.error || r.status !== 0) {
    t.diagnostic(`跳过：门禁脚本跑不起来（${r.error?.message || r.status}）`)
    return
  }

  const out = r.stdout + r.stderr
  assert.match(
    out,
    /^src-tauri\/src\/lib\.rs\s+\d+\s+60\s/m,
    `预算清单里没有 lib.rs（预算 60）—— 搬迁映射没生效，这个上游文件被当"新文件"免费放过了。\n` +
      `实际输出：\n${out}`,
  )
  // main.rs 现在是薄壳，不该再按「上游改动行数」出现在预算里
  // （否则它相对基线是「删 2876 行」，门禁永远红）
  assert.doesNotMatch(
    out,
    /^src-tauri\/src\/main\.rs\s+\d+/m,
    `预算清单里出现了 main.rs —— 它是 fork 重写的薄壳，按上游行数计会永远超预算。\n实际输出：\n${out}`,
  )
  assert.doesNotMatch(
    out,
    /^src-tauri\/src\/\{.*=>.*\}/m,
    '预算清单里出现了未展开的 rename 压缩路径 —— expand_rename 没生效',
  )

  // churn 必须是「内容级」的数字，不是「路径级」的整文件计数。
  // 这一条咬的是最危险的失败模式：churn 恒为 0 时 0 < 任何预算，门禁永远绿。
  const m = out.match(/^src-tauri\/src\/lib\.rs\s+(\d+)\s+\d+\s/m)
  const churn = Number(m[1])
  assert.ok(Number.isFinite(churn), '没能从清单里读出 lib.rs 的 churn')
  assert.ok(
    churn < 1000,
    `lib.rs 的 churn 报 ${churn} 行 —— 这是「整文件删 + 整文件增」的路径级计数（~2900），` +
      '不是内容级比较。content_churn 没生效。',
  )

  // 内容确实变了就必须 > 0（没变则 0 是正确答案，所以这条只在有改动时要求）
  const base = tags.stdout.trim().split('\n').sort().pop()
  const baseMain = spawnSync('git', ['show', `${base}:src-tauri/src/main.rs`], {
    cwd: REPO,
    encoding: 'utf8',
  })
  if (baseMain.status === 0 && baseMain.stdout !== read('src-tauri/src/lib.rs')) {
    assert.ok(
      churn > 0,
      `lib.rs 相对基线 main.rs 有改动，churn 却是 0 —— 这个文件从此不受预算约束（永远 PASS）`,
    )
  }
})
