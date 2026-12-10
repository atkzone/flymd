// Android 外壳（状态栏安全区 + 返回键）门禁：
//   1. MainActivity.kt —— 真源码里必须真的补 insets padding、接管返回键；
//   2. mobileBack.ts   —— 层栈的优先级 / 消费语义 / 异常隔离都是行为断言；
//   3. mobileOverlays.ts —— 弹层清单：只关最内层、优先点关闭按钮、hidden 不算开；
//   4. 挂载点         —— 弹层 > FAB 菜单 > 抽屉，platform-integration 装了全局入口。
//
// 跑法：npm test（node --test tests/*.test.mjs）
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const ROOT = new URL('..', import.meta.url)
const read = (rel) => readFileSync(new URL(rel, ROOT), 'utf8')

/**
 * 加载 TS 模块（支持同仓库相对 import）。
 * 每次调用新建一个 loader ⇒ 模块级状态（返回键层栈）互不污染。
 */
function loadTs(relPath) {
  const cache = new Map()

  const resolveSpec = (fromFile, spec) => {
    if (!spec.startsWith('.')) throw new Error(`未预期的外部依赖: ${spec}`)
    const base = path.resolve(path.dirname(fromFile), spec)
    for (const cand of [base, `${base}.ts`, `${base}.js`, path.join(base, 'index.ts')]) {
      if (existsSync(cand) && statSync(cand).isFile()) return cand
    }
    throw new Error(`找不到模块: ${spec}（from ${fromFile}）`)
  }

  const load = (file) => {
    const cached = cache.get(file)
    if (cached) return cached.exports
    const mod = { exports: {} }
    cache.set(file, mod) // 先占位：循环依赖时拿到半成品也比死循环好
    const code = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText
    const sandbox = {
      exports: mod.exports,
      module: mod,
      require: (spec) => load(resolveSpec(file, spec)),
      console: { warn() {}, log() {}, error() {} },
      Promise,
      setTimeout,
      clearTimeout,
    }
    vm.runInNewContext(code, sandbox, { filename: file })
    return mod.exports
  }

  return load(fileURLToPath(new URL(relPath, ROOT)))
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

test('挂载点：弹层 > FAB 菜单 > 抽屉，且移动端启动时装了全局入口', () => {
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

  const overlayBlock = backSrc.match(/registerBackHandler\(\s*'overlay-layer'[\s\S]{0,400}?,\s*(\d+)\s*\)/)
  assert.ok(overlayBlock, '弹层没有登记返回处理（搜索/主题/对话框开着时按返回会直接退出）')
  const overlayPriority = Number(overlayBlock[1])

  assert.ok(fabPriority > drawerPriority, `FAB 菜单(${fabPriority}) 必须先于抽屉(${drawerPriority}) 关闭`)
  assert.ok(
    overlayPriority > fabPriority,
    `弹层(${overlayPriority}) 盖在 FAB 菜单(${fabPriority}) 之上，必须更先关闭`
  )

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

/** 只满足 classList 契约的最小节点（抽屉 / 遮罩用） */
function classNode(set) {
  return {
    classList: {
      contains: (token) => set.has(token),
      remove: (...tokens) => tokens.forEach((t) => set.delete(t)),
      add: (...tokens) => tokens.forEach((t) => set.add(t)),
    },
  }
}

function stubDom(open) {
  const panelClasses = new Set(open ? ['mobile-open'] : [])
  const overlayClasses = new Set(open ? ['show'] : [])
  return {
    doc: {
      // 真实节点 id 是 #library（#fileTreePanel 早已不存在）
      getElementById: (id) =>
        id === 'library' ? classNode(panelClasses) : id === 'drawerOverlay' ? classNode(overlayClasses) : null,
      querySelector: () => null, // 没有弹层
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
  assert.equal(opened.panelClasses.has('hidden'), true, '抽屉关掉后要补 hidden，否则横屏回桌面布局会露出来')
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

// ---------------------------------------------------------------------------
// 3. mobileOverlays.ts：返回键只关最内层那一个弹层
// ---------------------------------------------------------------------------

/**
 * 造一个只满足 mobileOverlays 契约的 DOM。
 * layers: [{ host, shownBy?: 'show'|'hidden'|'presence', open?: boolean, buttons?: { '#xxx-close': [] } }]
 * 记录每次 click 的目标，用来断言「关的是哪一个、是点按钮还是点遮罩」。
 * 关闭后的 class 变化按 shownBy 如实模拟（show 型只删 show、hidden 型加 hidden），
 * 否则「关掉之后还会不会继续消费返回键」这类缺陷会被桩掩盖。
 */
function overlayDom(layers) {
  const clicked = []
  const nodes = new Map()
  for (const layer of layers) {
    const shownBy = layer.shownBy || 'hidden'
    const open = layer.open !== false
    const classes = new Set()
    if (shownBy === 'show' && open) classes.add('show')
    if (shownBy === 'hidden' && !open) classes.add('hidden')

    const markClosed = () => {
      if (shownBy === 'show') classes.delete('show')
      if (shownBy === 'hidden') classes.add('hidden')
      if (shownBy === 'presence') nodes.delete(layer.host)
    }
    const children = {}
    for (const [sel, btnClasses] of Object.entries(layer.buttons || {})) {
      children[sel] = {
        classList: { contains: (t) => btnClasses.includes(t) },
        querySelector: () => null,
        click: () => {
          clicked.push(`${layer.host}${sel}`)
          markClosed()
        },
      }
    }
    if (!open && shownBy !== 'hidden') {
      // show 型「关着」= 元素还在但没 show；presence 型关着 = 根本没这个元素
      if (shownBy === 'presence') continue
    }
    nodes.set(layer.host, {
      classList: { contains: (t) => classes.has(t) },
      querySelector: (sel) => children[sel] || null,
      click: () => {
        clicked.push(layer.host)
        markClosed()
      },
    })
  }
  return { doc: { querySelector: (sel) => nodes.get(sel) || null }, clicked, nodes }
}

test('弹层：一次返回只关最内层，外面的层保持原样', () => {
  const mod = loadTs('src/fork/mobileOverlays.ts')
  const dom = overlayDom([
    { host: '.quick-search-overlay', shownBy: 'show' },
    { host: '#about-overlay', shownBy: 'hidden', buttons: { '#about-close': [] } },
  ])

  assert.equal(mod.closeTopOverlay(dom.doc), true)
  assert.deepEqual(dom.clicked, ['.quick-search-overlay'], '只该关搜索面板')
  assert.ok(dom.nodes.get('#about-overlay'), '关于面板不该被顺手关掉')
})

test('弹层：优先点关闭按钮（保留模块自己的清理逻辑）', () => {
  const mod = loadTs('src/fork/mobileOverlays.ts')
  const dom = overlayDom([
    { host: '#rename-overlay', buttons: { '#rename-cancel': [] } },
  ])

  assert.equal(mod.closeTopOverlay(dom.doc), true)
  assert.deepEqual(
    dom.clicked,
    ['#rename-overlay#rename-cancel'],
    '重命名对话框禁止遮罩关闭，必须点取消按钮（否则 Promise 挂住）'
  )
})

test('弹层：没有关闭按钮的走遮罩点击（target === host）', () => {
  const mod = loadTs('src/fork/mobileOverlays.ts')
  const dom = overlayDom([{ host: '#command-palette-overlay', shownBy: 'show' }])

  assert.equal(mod.closeTopOverlay(dom.doc), true)
  assert.deepEqual(dom.clicked, ['#command-palette-overlay'])
})

test('弹层：show 型关掉后只剩裸 class，不能再消费返回（否则要按两次才退出）', () => {
  const mod = loadTs('src/fork/mobileOverlays.ts')
  const dom = overlayDom([{ host: '.quick-search-overlay', shownBy: 'show' }])

  assert.equal(mod.closeTopOverlay(dom.doc), true)
  assert.equal(mod.closeTopOverlay(dom.doc), false, 'show 已移除，这一层不该还自称开着')
})

test('弹层：hidden / 没有 show 的不算开着，不能消费返回', () => {
  const mod = loadTs('src/fork/mobileOverlays.ts')

  // 关于面板靠 hidden 开关
  assert.equal(mod.closeTopOverlay(overlayDom([{ host: '#about-overlay', open: false }]).doc), false)
  // 搜索面板靠 show 开关
  assert.equal(mod.closeTopOverlay(overlayDom([{ host: '.quick-search-overlay', shownBy: 'show', open: false }]).doc), false)
  // 宿主根本不存在
  assert.equal(mod.closeTopOverlay(overlayDom([]).doc), false)
})

test('弹层：同步日志浮层盖在同步面板上，先关日志', () => {
  const mod = loadTs('src/fork/mobileOverlays.ts')
  const dom = overlayDom([
    { host: '#sync-overlay', buttons: { '#sync-close': [] } },
    { host: '#sync-log-overlay', buttons: { '#sync-log-close': [] } },
  ])

  assert.equal(mod.closeTopOverlay(dom.doc), true)
  assert.deepEqual(dom.clicked, ['#sync-log-overlay#sync-log-close'])
})

test('弹层：DOM 桩缺 querySelector 时不抛错（返回键不能让 App 卡住）', () => {
  const mod = loadTs('src/fork/mobileOverlays.ts')
  assert.equal(mod.closeTopOverlay(null), false)
  assert.equal(mod.closeTopOverlay(undefined), false)
  assert.equal(mod.closeTopOverlay({}), false)
})

test('弹层清单的宿主/开关方式必须对得上真实代码（防上游改名后静默失效）', () => {
  const mod = loadTs('src/fork/mobileOverlays.ts')
  assert.ok(mod.OVERLAY_LAYERS.length >= 10, '弹层清单明显少了东西')

  // 收集 src/ 下所有 .ts 的文本：改名的层会在这里立刻变红
  const files = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.ts')) files.push({ path: full, text: readFileSync(full, 'utf8') })
    }
  }
  walk(fileURLToPath(new URL('src', ROOT)))

  for (const layer of mod.OVERLAY_LAYERS) {
    const token = layer.host.replace(/^[.#]/, '')
    const btnToken = layer.button ? layer.button.replace(/^[.#]/, '') : null
    const candidates = files.filter((f) => f.text.includes(token))
    assert.ok(candidates.length > 0, `弹层 ${layer.name} 的宿主 ${layer.host} 在 src 里找不到`)
    // 同一个 id 会在 UI 模块和 main.ts 里各出现一次：优先挑带关闭按钮的那个文件
    const owner = (btnToken && candidates.find((f) => f.text.includes(btnToken))) || candidates[0]
    if (btnToken) {
      assert.ok(
        owner.text.includes(btnToken),
        `弹层 ${layer.name} 的关闭按钮 ${layer.button} 在 ${path.basename(owner.path)} 里不存在`
      )
    }

    // 开关方式是真的会写错的地方：sync-overlay 名字像 ext-overlay，实际是 upl-overlay + hidden
    if (layer.shownBy === 'presence') continue
    const lines = owner.text.split('\n')
    const windows = []
    lines.forEach((line, i) => {
      if (line.includes(token)) windows.push(lines.slice(i, i + 250).join('\n'))
    })
    const near = windows.join('\n')
    const want = `'${layer.shownBy}'`
    assert.ok(
      near.includes(want),
      `弹层 ${layer.name} 标成 ${layer.shownBy} 型，但 ${path.basename(owner.path)} 里 ${layer.host} 附近找不到 ${want}`
    )
  }
})

test('installAndroidBack：弹层开着时返回键不碰抽屉', () => {
  const mod = loadTs('src/fork/mobileBack.ts')
  const layers = overlayDom([
    { host: '#about-overlay', classes: [], buttons: { '#about-close': [] } },
  ])
  const panelClasses = new Set(['mobile-open'])
  const overlayClasses = new Set(['show'])
  const doc = {
    querySelector: layers.doc.querySelector,
    getElementById: (id) =>
      id === 'library' ? classNode(panelClasses) : id === 'drawerOverlay' ? classNode(overlayClasses) : null,
    body: { style: { overflow: 'hidden' } },
  }
  const win = {}
  mod.installAndroidBack(doc, win)

  assert.equal(win.__flymdAndroidBack(), true)
  assert.deepEqual(layers.clicked, ['#about-overlay#about-close'], '应该只关关于面板')
  assert.equal(panelClasses.has('mobile-open'), true, '弹层消费了这次返回，抽屉不能被顺手关掉')

  assert.equal(win.__flymdAndroidBack(), true)
  assert.equal(panelClasses.has('mobile-open'), false, '第二次返回才轮到抽屉')
})
