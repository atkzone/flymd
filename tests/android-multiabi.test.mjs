// 多 ABI 门禁：**真跑 cmake 和真跑签名脚本**，不读源码猜行为。
//
// 为什么必须真跑：多 ABI 的失败模式全是「构建跑完了、包也出来了，但只支持一种架构」
//   · CMAKE_TOOLCHAIN_FILE 是整次构建唯一的环境变量 ⇒ 写死 arm64 时，
//     armv7/x86_64 的 aws-lc-sys 会被要求编成 arm64，clang 报 unsupported -march
//   · 产物名沿用 `arm64` ⇒ 用户把只支持 arm64 的包当全机型包发出去
//   · 多个 target 只取第一个做文件名 ⇒ 同上，且更隐蔽
//
// 跑法：npm test（node --test tests/*.test.mjs）
import assert from 'node:assert/strict'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const ABI_CMAKE = path.join(ROOT, 'scripts', 'android', 'abi-from-target.cmake')
const TOOLCHAIN = path.join(ROOT, 'scripts', 'android', 'android-toolchain.cmake')
const BUILD_SH = path.join(ROOT, 'scripts', 'android-build.sh')
const SIGN_SH = path.join(ROOT, 'scripts', 'android', 'sign-apk.sh')
const VERSION = readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim()

// cmake 不在 PATH 里（本机只装在 Android SDK 下）——按构建脚本同样的优先级找。
function findCmake() {
  if (process.env.FLYMD_CMAKE && existsSync(process.env.FLYMD_CMAKE)) return process.env.FLYMD_CMAKE
  const sdk = process.env.ANDROID_HOME || 'C:/Users/Arthurs/AppData/Local/Android/Sdk'
  const fromSdk = path.join(sdk, 'cmake')
  if (existsSync(fromSdk)) {
    const versions = readdirSync(fromSdk).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).reverse()
    for (const v of versions) {
      const cand = path.join(fromSdk, v, 'bin', 'cmake.exe')
      if (existsSync(cand)) return cand
    }
  }
  const r = spawnSync('cmake', ['--version'], { encoding: 'utf8' })
  return r.status === 0 ? 'cmake' : ''
}

const CMAKE = findCmake()

/**
 * 在纯 ASCII 临时目录里跑 `cmake -P`。
 * 不用仓库里的原始路径：本机工作空间名带中文，cmake 读中文路径有编码风险；
 * 复制过去测的是文件内容本身，反而更贴「独立可跑」的诉求。
 */
function runCmakeScript(lines) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'flymd-cmake-'))
  const abiFile = path.join(dir, 'abi-from-target.cmake')
  cpSync(ABI_CMAKE, abiFile)
  const probe = path.join(dir, 'probe.cmake')
  writeFileSync(probe, lines.join('\n') + '\n')
  const r = spawnSync(CMAKE, ['-P', probe], { encoding: 'utf8' })
  if (r.error) throw r.error
  return { code: r.status, all: `${r.stdout || ''}${r.stderr || ''}` }
}

// ── triple → ABI 映射 ───────────────────────────────────────────────────────

test('四种 android triple 都映射到 NDK 正确 ABI 名（映射表就是多 ABI 的地基）', (t) => {
  if (!CMAKE) {
    t.diagnostic('cmake 不可用（PATH 与 Android SDK 都没找到），ABI 映射无法真跑；设 FLYMD_CMAKE 可指定')
    return
  }
  const cases = [
    ['aarch64-linux-android', 'arm64-v8a'],
    ['aarch64-linux-android24', 'arm64-v8a'],
    ['armv7-linux-androideabi', 'armeabi-v7a'],
    ['armv7a-linux-androideabi', 'armeabi-v7a'],
    ['thumbv7neon-linux-androideabi', 'armeabi-v7a'],
    ['i686-linux-android', 'x86'],
    ['x86_64-linux-android', 'x86_64'],
    ['x86_64-linux-android24', 'x86_64'],
  ]
  const lines = ['include("${CMAKE_CURRENT_LIST_DIR}/abi-from-target.cmake")']
  for (const [triple] of cases) {
    lines.push(`flymd_abi_for_target("${triple}" _abi)`, `message("MAP ${triple}=\${_abi}")`)
  }
  // 不认识的 triple 必须给空串（由 toolchain 决定是 FATAL 还是回落），绝不能瞎猜一个
  lines.push('flymd_abi_for_target("mips-linux-android" _bad)', 'message("MAP mips-linux-android=${_bad}")')

  const r = runCmakeScript(lines)
  assert.equal(r.code, 0, r.all)
  for (const [triple, abi] of cases) {
    assert.match(r.all, new RegExp(`MAP ${triple}=${abi}$`, 'm'), `${triple} 应映射到 ${abi}：\n${r.all}`)
  }
  assert.match(r.all, /^MAP mips-linux-android=$/m, '未知 triple 必须映射成空串，不能回落成某个 ABI')
})

test('工具链不再写死 arm64：ABI 由 TARGET 决定（否则 armv7/x86_64 会编成 arm64）', () => {
  const src = readFileSync(TOOLCHAIN, 'utf8')
  assert.ok(
    !/set\(\s*ANDROID_ABI\s+"arm64-v8a"/.test(src),
    'android-toolchain.cmake 里还写死 arm64-v8a —— 多 ABI 构建会在链接期报架构不匹配',
  )
  assert.match(src, /ENV\{TARGET\}/, '没读 cargo 的 TARGET 变量，无法区分当前在编哪个架构')
  assert.match(src, /abi-from-target\.cmake/, '没有复用统一的映射表（映射抄第二份必然会漂）')
  assert.match(src, /FATAL_ERROR/, '未知 triple 必须报错，不能默默产出错架构的 .so')
})

test('构建脚本：引用新工具链名，且把多 target 作为一组传给 tauri', () => {
  const src = readFileSync(BUILD_SH, 'utf8')
  assert.ok(!src.includes('aarch64-toolchain.cmake'), '还在引用已改名的 aarch64-toolchain.cmake')
  assert.match(src, /scripts\/android\/android-toolchain\.cmake/, '没指向新的多 ABI 工具链')
  assert.match(src, /-t "\$\{TARGETS\[@\]\}"|--target/, '多 target 没有整组传给 tauri')

  // 四个架构的陈旧 CMake 缓存都要清：漏一个，搬家后那条 ABI 的构建就报
  // "CMakeCache.txt directory ... is different"
  for (const triple of ['aarch64-linux-android', 'armv7-linux-androideabi', 'i686-linux-android', 'x86_64-linux-android']) {
    assert.match(src, new RegExp(`purge_stale_cmake[^\\n]*${triple}\\b`), `没有清理 ${triple} 的陈旧 CMake 缓存`)
  }
})

// ── 陈旧 CMake 缓存清理 ────────────────────────────────────────────────────

const PURGE_SH = path.join(ROOT, 'scripts', 'android', 'purge-stale-cmake.sh')

/** 造一个 cmake-rs 的构建目录：<root>/<triple>/release/build/<crate>/out/build/CMakeCache.txt
 *  cacheToolchain / includePath 可以不同 —— 本机真实踩到的就是"缓存里已是新路径、
 *  但 CMakeSystem.cmake 里 include 的还是旧文件名"，只有分开传才测得到那个判据。 */
function makeCmakeCache(root, triple, crate, { includePath, cacheToolchain = includePath, cacheDirLine = true }) {
  const buildDir = path.join(root, triple, 'release', 'build', crate, 'out', 'build')
  const sysDir = path.join(buildDir, 'CMakeFiles', '3.22.1-x')
  mkdirSync(sysDir, { recursive: true })
  const cache = path.join(buildDir, 'CMakeCache.txt')
  const lines = ['# fake cache']
  if (cacheDirLine) lines.push(`CMAKE_CACHEFILE_DIR:INTERNAL=${buildDir.replace(/\\/g, '/')}`)
  lines.push(`CMAKE_TOOLCHAIN_FILE:UNINITIALIZED=${cacheToolchain}`)
  writeFileSync(cache, lines.join('\n') + '\n')
  writeFileSync(path.join(sysDir, 'CMakeSystem.cmake'), `include("${includePath}")\n`)
  return { buildDir, crateDir: path.join(root, triple, 'release', 'build', crate) }
}

const runPurge = (root, triple) =>
  spawnSync('bash', ['-c', `. "$1"; purge_stale_cmake "$2" "$3"`, 'bash', PURGE_SH, root, triple], { encoding: 'utf8' })

test('工具链改名后遗留的缓存会被清掉（否则 cmake 报 include 找不到文件，看着像源码问题）', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'flymd-purge-'))
  // 真实情形：-D 已把 CMAKE_TOOLCHAIN_FILE 更新成新路径（文件存在），
  // 但 CMakeSystem.cmake 是上一轮生成的，include 的还是改名前的旧文件（不存在）。
  const newTc = path.join(root, 'scripts', 'android-toolchain.cmake')
  mkdirSync(path.dirname(newTc), { recursive: true })
  writeFileSync(newTc, '# new toolchain')
  const oldTc = path.join(root, 'scripts', 'aarch64-toolchain.cmake') // 故意不创建
  const { crateDir } = makeCmakeCache(root, 'aarch64-linux-android', 'aws-lc-sys-deadbeef', {
    includePath: oldTc,
    cacheToolchain: newTc,
  })

  const r = runPurge(root, 'aarch64-linux-android')
  assert.equal(r.status, 0, r.stderr)
  assert.ok(!existsSync(crateDir), 'CMakeSystem.cmake include 的 toolchain 已不存在，缓存却仍被复用')
  assert.match(r.stdout, /清理失效的 CMake 缓存/)
})

test('健康的缓存不会被清（否则每次出包都重编 aws-lc，白等 20 分钟）', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'flymd-purge-ok-'))
  const tcDir = path.join(root, 'scripts')
  mkdirSync(tcDir, { recursive: true })
  const tc = path.join(tcDir, 'android-toolchain.cmake')
  writeFileSync(tc, '# real toolchain')
  const { crateDir } = makeCmakeCache(root, 'armv7-linux-androideabi', 'aws-lc-sys-cafe', { includePath: tc })

  const r = runPurge(root, 'armv7-linux-androideabi')
  assert.equal(r.status, 0, r.stderr)
  assert.ok(existsSync(crateDir), '健康的缓存被误删了 —— 多 ABI 出包的代价就是每架构重编一遍')
  assert.doesNotMatch(r.stdout, /清理失效/, r.stdout)
})

test('构建脚本已把清理逻辑交给共用文件（三处判据只有一份实现）', () => {
  const src = readFileSync(BUILD_SH, 'utf8')
  assert.match(src, /purge-stale-cmake\.sh/, '没有引用可测的清理脚本')
  assert.ok(!/purge_stale_cmake\(\)\s*\{/.test(src), '函数体又被复制回构建脚本，测试就咬不住了')
})

// ── 产物命名：真跑 sign-apk.sh ──────────────────────────────────────────────


const FAKE_APKSIGNER = `#!/usr/bin/env bash
set -euo pipefail
cmd="\${1:-}"
out=""
prev=""
for a in "\$@"; do
  if [ "\$prev" = "--out" ]; then out="\$a"; fi
  prev="\$a"
done
case "\$cmd" in
  sign)
    [ -n "\$out" ] || { echo "fake apksigner: 缺 --out" >&2; exit 3; }
    cp "\${@: -1}" "\$out"
    ;;
  verify)
    echo "Signer #1 certificate DN: CN=fake-signer"
    ;;
  *) echo "fake apksigner: 未知子命令 \$cmd" >&2; exit 4 ;;
esac
`

function signSandbox() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'flymd-multiabi-'))
  const apksigner = path.join(dir, 'apksigner')
  writeFileSync(apksigner, FAKE_APKSIGNER)
  chmodSync(apksigner, 0o755)
  const keytool = path.join(dir, 'keytool')
  writeFileSync(keytool, '#!/usr/bin/env bash\nexit 0\n')
  chmodSync(keytool, 0o755)
  const outDir = path.join(dir, 'out')
  mkdirSync(outDir)
  const apk = path.join(dir, 'app-universal-release-unsigned.apk')
  writeFileSync(apk, 'unsigned-apk-bytes')
  return { dir, outDir, apk, apksigner, keytool }
}

function runSign(sb, targets) {
  const env = { ...process.env }
  for (const k of ['FLYMD_KEYSTORE', 'FLYMD_STOREPASS', 'FLYMD_KEYPASS', 'FLYMD_SIGN_PROPS', 'ANDROID_TARGETS']) {
    delete env[k]
  }
  Object.assign(env, {
    FLYMD_OUT_DIR: sb.outDir,
    FLYMD_SIGN_PROPS: path.join(sb.dir, 'no-such.properties'),
    FLYMD_DEBUG_KEYSTORE: path.join(sb.dir, 'keys', 'debug.jks'),
    FLYMD_APKSIGNER: sb.apksigner,
    FLYMD_KEYTOOL: sb.keytool,
  })
  if (targets !== undefined) env.ANDROID_TARGETS = targets
  const r = spawnSync('bash', [SIGN_SH, sb.apk], { env, encoding: 'utf8' })
  if (r.error) throw r.error
  return { code: r.status, all: `${r.stdout || ''}${r.stderr || ''}` }
}

const outputsOf = (sb) => readdirSync(sb.outDir)

test('单个 target ⇒ 产物名叫那个 ABI（armv7 不能叫 arm64）', () => {
  const sb = signSandbox()
  const r = runSign(sb, 'armv7')
  assert.equal(r.code, 0, r.all)
  const want = `flymd-${VERSION}-android-armv7-debug-signed.apk`
  assert.deepEqual(outputsOf(sb), [want], `实际产物：${JSON.stringify(outputsOf(sb))}`)
})

test('多个 target ⇒ 产物名写 multi（绝不挑第一个冒充全部）', () => {
  const sb = signSandbox()
  const r = runSign(sb, 'aarch64 armv7 x86_64')
  assert.equal(r.code, 0, r.all)
  const files = outputsOf(sb)
  const want = `flymd-${VERSION}-android-multi-debug-signed.apk`
  assert.deepEqual(files, [want], `多 ABI 的包不能只标一个架构名：${JSON.stringify(files)}`)
  assert.ok(!files.some((f) => f.includes('arm64')), '多 ABI 包被标成了单一架构')
})

test('未设 ANDROID_TARGETS ⇒ 产物名叫 universal（tauri 默认全量）', () => {
  const sb = signSandbox()
  const r = runSign(sb, undefined)
  assert.equal(r.code, 0, r.all)
  const want = `flymd-${VERSION}-android-universal-debug-signed.apk`
  assert.deepEqual(outputsOf(sb), [want], `实际产物：${JSON.stringify(outputsOf(sb))}`)
})
