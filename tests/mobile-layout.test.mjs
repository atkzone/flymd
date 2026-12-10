// Android / 窄屏「界面跟随屏幕宽度」门禁。
//
// 断言的由来：上游 src/mobile.css 的 4 个媒体查询全部指向已废弃的 DOM
// （#fileTreePanel / .toolbar / .titlebar），规则一条都没命中，等于没适配，
// 而测试全绿 —— 因为没人核对「CSS 引用的节点在源码里到底存不存在」。
//
// 所以这里做两件事：
//   ① fork 样式里出现的每个 #id 必须能在这份仓库里找到（防止再指向死 DOM）；
//   ② 关键契约（抽屉层级 / 浮层满宽 / 键盘变量 / 覆盖上游死规则 / 挂载点）逐条钉死。
//
// 跑法：node --test tests/mobile-layout.test.mjs
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8')

/** 递归收集 src/ 下所有前端源码（跳过 node_modules / dist） */
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue
    const p = path.join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walk(p, out)
    else if (/\.(ts|tsx|js|mjs|html|css)$/.test(name)) out.push(p)
  }
  return out
}

const SOURCE_FILES = walk(path.join(ROOT, 'src')).concat([path.join(ROOT, 'index.html')])

/** 源码里真实出现过的 id：id="x" / .id = 'x' / getElementById('x') */
function declaredIds() {
  const ids = new Set()
  for (const f of SOURCE_FILES) {
    const src = readFileSync(f, 'utf8')
    for (const m of src.matchAll(/\bid\s*=\s*["']([A-Za-z][\w-]*)["']/g)) ids.add(m[1])
    for (const m of src.matchAll(/\.id\s*=\s*["']([A-Za-z][\w-]*)["']/g)) ids.add(m[1])
    for (const m of src.matchAll(/getElementById\(\s*["']([A-Za-z][\w-]*)["']\s*\)/g)) ids.add(m[1])
  }
  return ids
}

/** 去掉注释再扫，避免「注释里提到旧 id」被当成真的在用 */
const stripCssComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '')
const stripTsComments = (ts) => ts.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

/** 从 CSS 里抽出所有 #token（排除 #fff 这类颜色） */
function cssIds(css) {
  const out = new Set()
  for (const m of css.matchAll(/#([A-Za-z][\w-]*)/g)) {
    const token = m[1]
    if (/^[0-9a-fA-F]{3,8}$/.test(token)) continue // 颜色
    out.add(token)
  }
  return out
}

const LAYOUT_CSS = stripCssComments(read('src/fork/mobileLayout.css'))
const LAYOUT_TS = stripTsComments(read('src/fork/mobileLayout.ts'))

function ruleFor(css, selector) {
  // 选择器可能出现在「逗号分组」里（.ext-dialog,\n .theme-panel, ... {）
  // ⇒ 不能匹配 `${selector} {`，要先定位选择器再找紧随其后的声明块。
  const at = css.indexOf(selector)
  assert.ok(at >= 0, `mobileLayout.css 缺少 ${selector} 规则`)
  const open = css.indexOf('{', at)
  const end = css.indexOf('}', open)
  assert.ok(open > 0 && end > open, `${selector} 的声明块不完整`)
  return css.slice(open, end)
}

// ---------------------------------------------------------------------------
// 1. 反向核对：CSS 引用的节点必须真实存在
// ---------------------------------------------------------------------------

test('fork 布局样式引用的每个 #id 在源码里都存在（防止再指向已废弃 DOM）', () => {
  const known = declaredIds()
  const missing = [...cssIds(LAYOUT_CSS)].filter((id) => !known.has(id))
  assert.deepEqual(missing, [], `引用了不存在的节点: ${missing.join(', ')}`)
})

test('fork 样式不再出现已废弃的 #fileTreePanel / .toolbar', () => {
  assert.ok(!LAYOUT_CSS.includes('fileTreePanel'), '仍引用 #fileTreePanel（上游已改名 #library）')
  assert.ok(!/^\s*\.toolbar\b/m.test(LAYOUT_CSS), '仍引用 .toolbar（上游已无顶部工具栏）')
})

test('必须覆盖上游 mobile.css 的死规则（工具栏 48px / 100vh 高度）', () => {
  // 上游 mobile.css 里 #editor / #preview 的高度是 calc(100vh - 48px)，
  // 减的是早已不存在的顶部工具栏。fork 样式必须把它压回 100%（!important + 后导入）。
  for (const sel of ['#editor', '#preview']) {
    const rule = ruleFor(LAYOUT_CSS, sel)
    assert.match(rule, /height:\s*100% !important/, `${sel} 没有覆盖上游的 100vh-48px`)
  }
  // 上游 TS 会给 textarea 加内联 padding-bottom，必须用 !important 压回
  assert.match(ruleFor(LAYOUT_CSS, '.editor'), /padding-bottom:[^;]*!important/)

  // 加载顺序：fork 样式必须排在 mobile.css 之后（同优先级靠后者胜）
  const mainSrc = read('src/main.ts')
  const upstreamAt = mainSrc.indexOf("import './mobile.css'")
  const forkAt = mainSrc.indexOf("import './fork/mobileLayout.css'")
  assert.ok(upstreamAt >= 0, 'main.ts 里没有导入上游 mobile.css')
  assert.ok(forkAt > upstreamAt, 'fork 样式必须在 mobile.css 之后导入，否则覆盖不掉死规则')
})

// ---------------------------------------------------------------------------
// 2. 抽屉：全宽、能盖住遮罩、开关状态可查
// ---------------------------------------------------------------------------

test('库侧栏在窄屏是「移出屏幕的抽屉」，且层级高于遮罩', () => {
  const lib = ruleFor(LAYOUT_CSS, '#library')
  assert.match(lib, /position:\s*fixed/, '#library 必须 fixed 才不占编辑区宽度')
  assert.match(lib, /translateX\(-100%\)/, '关闭态应移出屏幕')
  assert.match(lib, /width:\s*min\(85vw,\s*320px\)/, '抽屉宽度应跟随屏幕而不是固定 240px')

  assert.match(ruleFor(LAYOUT_CSS, '#library.mobile-open'), /transform:\s*none/, '.mobile-open 必须把抽屉移回屏幕')
  // 上游按钮只摘 .hidden，不知道 mobile-open ⇒ 这条规则不能少
  assert.match(
    ruleFor(LAYOUT_CSS, '#library:not(.hidden)'),
    /transform:\s*none/,
    '上游摘了 .hidden 却不加 mobile-open 时，抽屉必须也在屏幕内'
  )

  const libZ = Number(lib.match(/z-index:\s*(\d+)/)[1])
  // 遮罩仍在（未改动的）上游 mobile.css 里，这里只能去那边取层级做比较
  const overlayZ = Number(
    ruleFor(stripCssComments(read('src/mobile.css')), '.drawer-overlay').match(/z-index:\s*(\d+)/)[1]
  )
  assert.ok(libZ > overlayZ, `抽屉(${libZ}) 必须盖在遮罩(${overlayZ}) 之上，否则点了看不到面板`)
})

test('openDrawer / closeDrawer 操作真实节点 #library', () => {
  assert.ok(LAYOUT_TS.includes("'library'"), 'fork 抽屉没有指向 #library')
  assert.ok(!LAYOUT_TS.includes('fileTreePanel'), 'fork 抽屉仍在用已废弃的 #fileTreePanel')

  const open = LAYOUT_TS.match(/export function openDrawer[\s\S]*?\n}/)
  assert.ok(open, '没有 openDrawer')
  assert.match(open[0], /classList\.remove\('hidden'\)/, '开抽屉必须去掉 hidden（否则 display:none 直接不渲染）')
  assert.match(open[0], /classList\.add\('mobile-open'\)/)

  const close = LAYOUT_TS.match(/export function closeDrawer[\s\S]*?\n}/)
  assert.ok(close, '没有 closeDrawer')
  assert.match(close[0], /classList\.add\('hidden'\)/, '关抽屉要复位 hidden')
})

test('返回键关抽屉时同步补 hidden（横屏不会露出半截面板）', () => {
  const back = read('src/fork/mobileBack.ts')
  assert.ok(back.includes("getElementById('library')"), 'closeLibraryDrawer 仍在查旧 id')
  const fn = back.match(/export function closeLibraryDrawer[\s\S]*?\n}/)
  assert.ok(fn, '没有 closeLibraryDrawer')
  assert.match(fn[0], /classList\.add\?\.\('hidden'\)/)
})

test('FAB「文件库」真的能把抽屉拉出来（上游那条链路查的是死节点）', () => {
  const libEntry = read('src/fork/androidLibrary.ts')
  assert.ok(libEntry.includes("from './mobileLayout'"), 'androidLibrary 没有引用 fork 抽屉')
  assert.match(libEntry, /openDrawer\(\)/, 'FAB 的 library 分支没有真正打开抽屉')
  // 挂载点仍在 platform-integration（上游唯一入口）
  assert.ok(read('src/platform-integration.ts').includes('initAndroidLibraryEntry()'))
})

// ---------------------------------------------------------------------------
// 3. 浮层满宽 + 键盘让位
// ---------------------------------------------------------------------------

test('桌面定宽浮层在窄屏全部改成跟屏幕宽度', () => {
  for (const sel of [
    '.ext-dialog',
    '.theme-panel',
    '.about-dialog',
    '.upl-dialog',
    '.lib-settings-dialog',
    '.plugin-menu-manager-dialog',
    '#find-replace-panel',
  ]) {
    const rule = ruleFor(LAYOUT_CSS, sel)
    assert.match(rule, /width:\s*calc\(100vw - 16px\)/, `${sel} 没有跟随屏幕宽度`)
  }
  // 340px 的 min-width 在 320dp 机型上会横向溢出
  assert.match(ruleFor(LAYOUT_CSS, '#find-replace-panel'), /min-width:\s*0/)
})

test('虚拟键盘改成收缩容器高度，不再给 textarea 塞 padding', () => {
  assert.match(LAYOUT_CSS, /--keyboard-height/, '样式没有消费 --keyboard-height')
  assert.ok(LAYOUT_TS.includes("setProperty('--keyboard-height'"), '没有写 --keyboard-height')
})

test('移动端会打上 body.platform-mobile，且由上游挂载点调用', () => {
  assert.ok(LAYOUT_TS.includes("classList.add('platform-mobile')"), '没有打 platform-mobile 标记')
  assert.ok(
    read('src/mobile.ts').includes('installForkMobileLayout()'),
    'mobile.ts 的 initMobileUI 没有调用 fork 布局'
  )
})
