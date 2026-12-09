// Android 外壳（状态栏安全区 + 返回键）门禁：
//   1. MainActivity.kt —— 真源码里必须真的补 insets padding、接管返回键；
//   2. mobileBack.ts   —— 层栈的优先级 / 消费语义 / 异常隔离都是行为断言；
//   3. 挂载点         —— mobile.ts 的 fab-menu 优先级高于抽屉，platform-integration 装了全局入口。
//
// 跑法：npm test（node --test tests/*.test.mjs）
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const ROOT = new URL('..', import.meta.url)
const read = (rel) => readFileSync(new URL(rel, ROOT), 'utf8')

/** 每次调用都新建 tm 上下文，模块级状态（层栈）互不污染 */
function loadTs(relPath) {
  const file = new URL(relPath, ROOT)
  const code = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const exportsObj = {}
  const sandbox = {
    exports: exportsObj,
    module: { exports: exportsObj },
    require: (id) => {
      throw new Error(`未预期的外部依赖: ${id}`)
    },
    console: { warn() {}, log() {}, error() {} },
    Promise,
  }
  vm.runInNewContext(code, sandbox, { filename: fileURLToPath(file) })
  return sandbox.exports
}

// ---------------------------------------------------------------------------
// 1. Android 侧源码守卫（gen/ 被 gitignore，只认 src-tauri/mobile 里这份）
// ---------------------------------------------------------------------------

test('MainActivity：系统栏 insets 会让界面整体下移', () => {
  const src = read('src-tauri/mobile/android/app/src/main/java/com/flymd/MainActivity.kt')

  // 仍保留 edge-to-edge（Android 15+ 强制，不能退回老行为），但必须自己补 padding
  assert.ok(src.includes('enableEdgeToEdge()'), '应保留 enableEdgeToEdge')
  assert.ok(src.includes('setOnApplyWindowInsetsListener'), '缺少 insets 监听')
  assert.ok(src.includes('WindowInsetsCompat.Type.systemBars()'), '缺少状态栏/导航栏 insets')
  assert.ok(src.includes('WindowInsetsCompat.Type.displayCutout()'), '缺少刘海 insets')
  assert.match(src, /setPadding\(\s*bars\.left,\s*bars\.top,\s*bars\.right,\s*bars\.bottom\s*\)/)

  // padding 必须挂在 WebView 宿主（android.R.id.content）上，否则 WebView 仍在系统栏下面
  assert.match(src, /findViewById<View>\(android\.R\.id\.content\)/)
  // 首帧的 insets 可能还没分发，必须主动请求一次
  assert.ok(src.includes('requestApplyInsets'))
})

test('MainActivity：返回键先收键盘、再问前端、最后才回退/退出', () => {
  const src = read('src-tauri/mobile/android/app/src/main/java/com/flymd/MainActivity.kt')

  assert.ok(src.includes('onBackPressedDispatcher.addCallback'), '没用 OnBackPressedDispatcher（手势返回也能接管）')
  assert.ok(src.includes('__flymdAndroidBack'), '缺少前端消费入口')
  // WebView 引用来自 onWebViewCreate（Tauri 在 super.onCreate 之后异步创建）
  assert.ok(src.includes('onWebViewCreate'))
  assert.ok(src.includes('evaluateJavascript'))
  assert.ok(src.includes('canGoBack()'))

  // 顺序契约：软键盘优先（返回 = 收键盘），不能被 evaluateJavascript 抢在前面
  const imeAt = src.indexOf('if (imeVisible())')
  const jsAt = src.indexOf('evaluateJavascript')
  assert.ok(imeAt > 0, '缺少「先收软键盘」分支')
  assert.ok(imeAt < jsAt, '软键盘判断必须在问前端之前')
})

test('构建脚本会把 MainActivity.kt 同步进 gen/（真源码不能只躺在 gen 里）', () => {
  const sh = read('scripts/android/install-saf-plugin.sh')
  // 同步范围 = 所有非 generated 的 .kt，必须覆盖 com/flymd 根目录下的 MainActivity
  assert.match(sh, /find \. -name '\*\.kt' -not -path '\.\/com\/flymd\/generated\/\*'/)
  assert.ok(sh.includes('cp "$src" "$dst"'))
})

test('挂载点：fab-menu 优先级高于抽屉，且移动端启动时装了全局入口', () => {
  const mobileSrc = read('src/mobile.ts')
  assert.ok(
    mobileSrc.includes("from './fork/mobileBack'"),
    'mobile.ts 没有引用 mobileBack'
  )
  const fabBlock = mobileSrc.match(/registerBackHandler\(\s*'fab-menu'[\s\S]{0,400}?,\s*(\d+)\s*\)/)
  assert.ok(fabBlock, 'mobile.ts 没有登记 fab-menu 的返回处理')
  const fabPriority = Number(fabBlock[1])

  const backSrc = read('src/fork/mobileBack.ts')
  const drawerBlock = backSrc.match(/registerBackHandler\(\s*'library-drawer'[\s\S]{0,400}?,\s*(\d+)\s*\)/)
  assert.ok(drawerBlock, '抽屉没有登记返回处理')
  const drawerPriority = Number(drawerBlock[1])

  assert.ok(fabPriority > drawerPriority, `FAB 菜单(${fabPriority}) 必须先于抽屉(${drawerPriority}) 关闭`)

  const integration = read('src/platform-integration.ts')
  assert.ok(integration.includes('installAndroidBack()'), '启动时没有安装返回键入口')
})

// ---------------------------------------------------------------------------
// 2. mobileBack.ts 行为
// ---------------------------------------------------------------------------

test('返回键层栈：优先级大的先问，同优先级按注册先后', () => {
  const mod = loadTs('src/fork/mobileBack.ts')
  const calls = []
  mod.registerBackHandler('low', () => { calls.push('low'); return false }, 0)
  mod.registerBackHandler('high', () => { calls.push('high'); return false }, 100)
  mod.registerBackHandler('high2', () => { calls.push('high2'); return false }, 100)

  assert.equal(mod.handleAndroidBack(), false)
  assert.deepEqual(calls, ['high', 'high2', 'low'])
})

test('返回键层栈：任意一层返回 true 就停止派发', () => {
  const mod = loadTs('src/fork/mobileBack.ts')
  const calls = []
  mod.registerBackHandler('outer', () => { calls.push('outer'); return false }, 0)
  mod.registerBackHandler('inner', () => { calls.push('inner'); return true }, 10)
  mod.registerBackHandler('topmost', () => { calls.push('topmost'); return true }, 20)

  assert.equal(mod.handleAndroidBack(), true)
  assert.deepEqual(calls, ['topmost'], '已经消费的返回不能再传给后面的层')
})

test('返回键层栈：注销后不再参与；handler 抛错不卡死返回键', () => {
  const mod = loadTs('src/fork/mobileBack.ts')
  const off = mod.registerBackHandler('gone', () => true, 100)
  off()

  let reached = false
  mod.registerBackHandler('boom', () => { throw new Error('炸了') }, 50)
  mod.registerBackHandler('tail', () => { reached = true; return true }, 10)

  assert.equal(mod.handleAndroidBack(), true)
  assert.equal(reached, true, '前一个 handler 抛错后，后面的层仍要被问到')
})

function stubDom(open) {
  const panelClasses = new Set(open ? ['mobile-open'] : [])
  const overlayClasses = new Set(open ? ['show'] : [])
  const el = (set) => ({
    classList: {
      contains: (token) => set.has(token),
      remove: (...tokens) => tokens.forEach((t) => set.delete(t)),
    },
  })
  return {
    doc: {
      getElementById: (id) =>
        id === 'fileTreePanel' ? el(panelClasses) : id === 'drawerOverlay' ? el(overlayClasses) : null,
      body: { style: { overflow: 'hidden' } },
    },
    panelClasses,
    overlayClasses,
  }
}

test('文件库抽屉：开着才消费返回，关掉后同步清 body.overflow', () => {
  const mod = loadTs('src/fork/mobileBack.ts')

  const closed = stubDom(false)
  assert.equal(mod.closeLibraryDrawer(closed.doc), false)

  const opened = stubDom(true)
  assert.equal(mod.closeLibraryDrawer(opened.doc), true)
  assert.equal(opened.panelClasses.has('mobile-open'), false)
  assert.equal(opened.overlayClasses.has('show'), false)
  assert.equal(opened.doc.body.style.overflow, '', '抽屉关闭后必须还原滚动')
})

test('installAndroidBack：挂全局入口，重复安装不会重复登记', () => {
  const mod = loadTs('src/fork/mobileBack.ts')
  const dom = stubDom(true)
  const win = {}

  mod.installAndroidBack(dom.doc, win)
  assert.equal(typeof win.__flymdAndroidBack, 'function')
  assert.equal(win.__flymdAndroidBackInstalled, true)

  // 重复安装（热重载 / 重复初始化）只应保留一份抽屉 handler
  mod.installAndroidBack(dom.doc, win)
  assert.equal(win.__flymdAndroidBack(), true)
  assert.equal(win.__flymdAndroidBack(), false, '抽屉只应被关一次，说明 handler 没有重复登记')
})

test('installAndroidBack：没有任何层时返回 false（交给原生去回退/退出）', () => {
  const mod = loadTs('src/fork/mobileBack.ts')
  const dom = stubDom(false)
  const win = {}
  mod.installAndroidBack(dom.doc, win)
  assert.equal(win.__flymdAndroidBack(), false)
})
