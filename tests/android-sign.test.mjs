// Android 签名门禁：**真跑脚本**，不是读源码猜行为。
//
// 为什么必须真跑：这一层的失败模式全是「脚本能跑完、包也生成了，但签错了」——
//   · 正式配置缺一项 → 静默退回 debug keystore → 用户以为签了正式包
//   · 产物名不带渠道 → 两个包同名，发错一个就等于是把自测包发给用户
//   · properties 用 CRLF 存 → 密码多一个 \r → keytool 报「password was incorrect」
//   · 签完不 verify → 签名无效的包和没签一样装不上
// 读源码断言咬不住上面任何一条，所以这里用假 apksigner / 假 keytool 真跑一遍。
//
// 跑法：npm test（node --test tests/*.test.mjs）
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SIGN = path.join(ROOT, 'scripts', 'android', 'sign-apk.sh')
const MKKS = path.join(ROOT, 'scripts', 'android', 'make-release-keystore.sh')
const VERSION = readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim()

const FAKE_APKSIGNER = `#!/usr/bin/env bash
set -euo pipefail
echo "apksigner $*" >> "$FAKE_TOOL_LOG"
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
    echo "Number of signers: 1"
    ;;
  *) echo "fake apksigner: 未知子命令 \$cmd" >&2; exit 4 ;;
esac
`

const FAKE_KEYTOOL = `#!/usr/bin/env bash
set -euo pipefail
echo "keytool $*" >> "$FAKE_TOOL_LOG"
out=""
prev=""
for a in "\$@"; do
  if [ "\$prev" = "-keystore" ]; then out="\$a"; fi
  prev="\$a"
done
[ -n "\$out" ] || { echo "fake keytool: 缺 -keystore" >&2; exit 5; }
# -genkeypair 造文件；-list 回读只要求文件存在（make-release-keystore 会回读验证）
case "\${1:-}" in
  -genkeypair) printf 'fake-keystore' > "\$out" ;;
  -list) [ -f "\$out" ] || exit 6 ;;
esac
`

/** 一个隔离沙箱：假工具 + 假 unsigned apk + 独立输出目录 */
function sandbox({ withProps = false } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'flymd-sign-'))
  const log = path.join(dir, 'tools.log')
  writeFileSync(log, '')

  const apksigner = path.join(dir, 'apksigner')
  writeFileSync(apksigner, FAKE_APKSIGNER)
  chmodSync(apksigner, 0o755)

  const keytool = path.join(dir, 'keytool')
  writeFileSync(keytool, FAKE_KEYTOOL)
  chmodSync(keytool, 0o755)

  const outDir = path.join(dir, 'out')
  mkdirSync(outDir)

  const apk = path.join(dir, 'app-universal-release-unsigned.apk')
  writeFileSync(apk, 'unsigned-apk-bytes')

  const debugKeystore = path.join(dir, 'keys', 'flymd-debug.jks')
  const propsPath = path.join(dir, 'release-keystore.properties')
  const releaseKeystore = path.join(dir, 'keys', 'flymd-release.jks')
  if (withProps) {
    mkdirSync(path.dirname(releaseKeystore), { recursive: true })
    writeFileSync(releaseKeystore, 'fake-release-keystore')
  }

  return { dir, log, apksigner, keytool, outDir, apk, debugKeystore, propsPath, releaseKeystore }
}

const writeProps = (sb, lines, eol = '\n') =>
  writeFileSync(sb.propsPath, lines.join(eol) + eol)

const readLog = (sb) => readFileSync(sb.log, 'utf8')

function runSign(sb, args = [], extraEnv = {}) {
  const baseEnv = { ...process.env }
  // 父进程若恰好有这些变量会把测试结果带偏：先清干净再按用例注入
  for (const k of [
    'FLYMD_KEYSTORE', 'FLYMD_STOREPASS', 'FLYMD_KEYPASS', 'FLYMD_KEYALIAS',
    'FLYMD_SIGN_PROPS', 'FLYMD_DEBUG_KEYSTORE', 'FLYMD_APKSIGNER', 'FLYMD_KEYTOOL',
    'FLYMD_OUT_DIR', 'ANDROID_TARGETS',
  ]) delete baseEnv[k]

  const env = {
    ...baseEnv,
    FLYMD_OUT_DIR: sb.outDir,
    FLYMD_SIGN_PROPS: sb.propsPath,
    FLYMD_DEBUG_KEYSTORE: sb.debugKeystore,
    FLYMD_APKSIGNER: sb.apksigner,
    FLYMD_KEYTOOL: sb.keytool,
    FAKE_TOOL_LOG: sb.log,
    ANDROID_TARGETS: 'aarch64',
    ...extraEnv,
  }
  const r = spawnSync('bash', [SIGN, ...args], { env, encoding: 'utf8' })
  if (r.error) throw r.error
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '', all: `${r.stdout || ''}${r.stderr || ''}` }
}

const outputsOf = (sb) => (existsSync(sb.outDir) ? readdirSync(sb.outDir) : [])
/** 脚本会把路径转成 `C:/...` 交给原生工具，断言时两边都按正斜杠比 */
const slashed = (p) => String(p).replace(/\\/g, '/')

// ── sign-apk.sh ────────────────────────────────────────────────────────────

test('无正式配置 ⇒ debug 身份：产物带 debug-signed 后缀，且明确警告不可分发', () => {
  const sb = sandbox()
  const r = runSign(sb, [sb.apk])
  assert.equal(r.code, 0, r.all)

  const files = outputsOf(sb)
  const want = `flymd-${VERSION}-android-arm64-debug-signed.apk`
  assert.deepEqual(files, [want], `产物名必须是 ${want}，实际 ${JSON.stringify(files)}`)
  assert.ok(!files.includes(`flymd-${VERSION}-android-arm64-signed.apk`), 'debug 包不许占用正式包的名字')

  assert.match(r.all, /身份: debug/, '没有说明这次用的是哪种身份')
  assert.match(r.all, /debug-signed/, '产物名后缀没打出来')
  assert.match(r.all, /只能自测/, 'debug 包没有警告 —— 这种包能装能跑，不警告就会有人发出去')

  // debug 身份才自动生成 keystore；正式身份绝不自动生成
  assert.match(readLog(sb), /-genkeypair/, 'debug keystore 没有生成')
  assert.match(readLog(sb), /-dname CN=flymd Debug/)
})

test('properties 完整 ⇒ release 身份；CRLF 行尾的密码必须剥干净', () => {
  const sb = sandbox({ withProps: true })
  // Windows 记事本存出来的就是 CRLF：不处理会让密码多一个 \r，keytool 只报「密码错误」
  writeProps(sb, [
    '# comment',
    `storeFile=${sb.releaseKeystore}`,
    'storePassword=s3cr3tPass',
    'keyAlias=releases',
    'keyPassword=s3cr3tPass',
  ], '\r\n')

  const r = runSign(sb, [sb.apk])
  assert.equal(r.code, 0, r.all)

  const files = outputsOf(sb)
  const want = `flymd-${VERSION}-android-arm64-signed.apk`
  assert.deepEqual(files, [want], `release 产物名必须是 ${want}，实际 ${JSON.stringify(files)}`)
  assert.ok(!files.some((f) => f.includes('debug')), 'release 包不许带 debug 字样')

  assert.match(r.all, /身份: release/, '没有声明 release 身份')
  assert.match(r.all, /✓ 正式签名/, 'release 没有确认标记')

  const log = slashed(readLog(sb))
  assert.ok(!log.includes('-genkeypair'), 'release 身份不该自动生成 keystore（自动造出来的正式证书是自欺）')
  assert.ok(log.includes(`--ks ${slashed(sb.releaseKeystore)}`), `签名用的 keystore 不是配置里那个：\n${log}`)
  assert.ok(log.includes('--ks-pass pass:s3cr3tPass'), `密码带进了 \\r 之类的脏字符：\n${log}`)
  assert.ok(log.includes('--ks-key-alias releases'), `alias 没从 properties 读：\n${log}`)
})

test('properties 密码是占位 android ⇒ 直接报错，一个包都不出（不许静默退回 debug）', () => {
  const sb = sandbox({ withProps: true })
  writeProps(sb, [
    `storeFile=${sb.releaseKeystore}`,
    'storePassword=android',
    'keyAlias=flymd',
    'keyPassword=android',
  ])

  const r = runSign(sb, [sb.apk])
  assert.notEqual(r.code, 0, '占位密码必须报错，不能签出个包来')
  assert.match(r.all, /占位值 android/, '没说清报错原因')
  assert.deepEqual(outputsOf(sb), [], '报错了却还是产出了 apk')
  assert.ok(!readLog(sb).includes('apksigner'), '报错前不该调用 apksigner')
})

test('properties 缺 storeFile ⇒ 报错', () => {
  const sb = sandbox()
  writeProps(sb, ['storePassword=realpass123'])
  const r = runSign(sb, [sb.apk])
  assert.notEqual(r.code, 0)
  assert.match(r.all, /storeFile/)
  assert.deepEqual(outputsOf(sb), [])
})

test('properties 的 storeFile 不存在 ⇒ 报错，且不自动生成（正式证书只能人去造）', () => {
  const sb = sandbox()
  writeProps(sb, [
    `storeFile=${path.join(sb.dir, 'nope.jks')}`,
    'storePassword=realpass123',
  ])
  const r = runSign(sb, [sb.apk])
  assert.notEqual(r.code, 0)
  assert.match(r.all, /keystore 文件不存在/)
  assert.ok(!readLog(sb).includes('-genkeypair'), '正式身份下自动生成 keystore = 造了个假正式证书')
  assert.deepEqual(outputsOf(sb), [])
})

test('properties 空密码 ⇒ 报错（不能靠 keytool 的空串当密码）', () => {
  const sb = sandbox({ withProps: true })
  writeProps(sb, [`storeFile=${sb.releaseKeystore}`, 'storePassword=', 'keyAlias=flymd'])
  const r = runSign(sb, [sb.apk])
  assert.notEqual(r.code, 0)
  assert.match(r.all, /storePassword 为空/)
})

test('环境变量优先于 properties（换机器临时签时不必改文件）', () => {
  const sb = sandbox({ withProps: true })
  writeProps(sb, [`storeFile=${sb.releaseKeystore}`, 'storePassword=s3cr3tPass', 'keyAlias=flymd'])

  const otherKs = path.join(sb.dir, 'env.jks')
  writeFileSync(otherKs, 'env-keystore')

  const r = runSign(sb, [sb.apk], {
    FLYMD_KEYSTORE: otherKs,
    FLYMD_STOREPASS: 'envPass123',
    FLYMD_KEYALIAS: 'env-alias',
  })
  assert.equal(r.code, 0, r.all)
  const log = slashed(readLog(sb))
  assert.ok(log.includes(`--ks ${slashed(otherKs)}`), '没优先用环境变量里的 keystore')
  assert.ok(log.includes('pass:envPass123'))
  assert.ok(log.includes('--ks-key-alias env-alias'))
})

test('FLYMD_KEYSTORE=- ⇒ 显式走 debug（配置文件留着不动也能临时自测）', () => {
  const sb = sandbox({ withProps: true })
  writeProps(sb, [`storeFile=${sb.releaseKeystore}`, 'storePassword=s3cr3tPass'])
  const r = runSign(sb, [sb.apk], { FLYMD_KEYSTORE: '-' })
  assert.equal(r.code, 0, r.all)
  assert.match(r.all, /身份: debug/)
  assert.ok(outputsOf(sb).some((f) => f.endsWith('-debug-signed.apk')))
})

test('--whoami 只报身份，不出包（发版前先看这包会是谁签的）', () => {
  const sb = sandbox()
  const r = runSign(sb, ['--whoami'])
  assert.equal(r.code, 0, r.all)
  assert.match(r.all, /身份: debug/)
  assert.match(r.all, /产物名后缀: debug-signed/)
  assert.deepEqual(outputsOf(sb), [])
  assert.equal(readFileSync(sb.log, 'utf8'), '', '--whoami 不该调用任何签名工具')
})

test('签完必须 verify，并把证书 DN 打出来（"这包谁签的"唯一实据）', () => {
  const sb = sandbox()
  const r = runSign(sb, [sb.apk])
  assert.equal(r.code, 0, r.all)
  const log = readLog(sb)
  assert.match(log, /apksigner verify --print-certs/, '签完没有 verify —— 无效签名和没签一样装不上')
  assert.match(r.all, /CN=fake-signer/, '证书信息没打给用户看')
})

// ── make-release-keystore.sh ───────────────────────────────────────────────

function runMkks(sb, args = [], extraEnv = {}) {
  const baseEnv = { ...process.env }
  for (const k of ['FLYMD_STOREPASS', 'FLYMD_KEYPASS', 'FLYMD_SIGN_PROPS', 'FLYMD_RELEASE_KEYSTORE', 'FLYMD_KEYTOOL']) {
    delete baseEnv[k]
  }
  const env = {
    ...baseEnv,
    FLYMD_SIGN_PROPS: sb.propsPath,
    FLYMD_KEYTOOL: sb.keytool,
    FAKE_TOOL_LOG: sb.log,
    ...extraEnv,
  }
  const r = spawnSync('bash', [MKKS, ...args], { env, encoding: 'utf8' })
  if (r.error) throw r.error
  return { code: r.status, all: `${r.stdout || ''}${r.stderr || ''}` }
}

test('make-release-keystore：拒绝覆盖已有 keystore（覆盖=断了已发布版本的升级链）', () => {
  const sb = sandbox({ withProps: true })
  const r = runMkks(sb, ['-o', sb.releaseKeystore, '-a', 'flymd'], {
    FLYMD_STOREPASS: 'Passw0rd123',
    FLYMD_KEYPASS: 'Passw0rd123',
  })
  assert.notEqual(r.code, 0)
  assert.match(r.all, /升级链/)
  assert.equal(readFileSync(sb.releaseKeystore, 'utf8'), 'fake-release-keystore', '原文件被改了')
})

test('make-release-keystore：占位 / 过短密码一律拒绝', () => {
  const sb = sandbox()
  for (const bad of ['android', 'short', '']) {
    const target = path.join(sb.dir, `k-${bad || 'empty'}.jks`)
    const r = runMkks(sb, ['-o', target], { FLYMD_STOREPASS: bad, FLYMD_KEYPASS: bad })
    assert.notEqual(r.code, 0, `密码 "${bad}" 被接受了`)
    assert.ok(!existsSync(target), `密码 "${bad}" 被拒绝时不该留下 keystore`)
  }
})

test('make-release-keystore：生成后写出可直接用的 properties（正斜杠路径 + 真密码）', () => {
  const sb = sandbox()
  const target = path.join(sb.dir, 'keys', 'flymd-release.jks')
  const r = runMkks(sb, ['-o', target, '-a', 'flymd', '-v', '9999'], {
    FLYMD_STOREPASS: 'Passw0rd123',
    FLYMD_KEYPASS: 'Passw0rd123',
  })
  assert.equal(r.code, 0, r.all)
  assert.ok(existsSync(target), 'keystore 没生成')

  const props = readFileSync(sb.propsPath, 'utf8')
  assert.match(props, /^storeFile=.*flymd-release\.jks$/m, 'properties 缺 storeFile')
  assert.ok(!props.includes('\\'), 'properties 里的路径不能带反斜杠（在 properties 里是转义符）')
  assert.match(props, /^storePassword=Passw0rd123$/m)
  assert.match(props, /^keyAlias=flymd$/m)
  assert.match(props, /^keyPassword=Passw0rd123$/m)

  // 私钥长度与有效期要够：2048 已不够新机要求，Google Play 要求证书有效到 2033 之后
  const log = readLog(sb)
  assert.match(log, /-keysize 4096/)
  assert.match(log, /-validity 9999/)

  // 写完的配置必须能被 sign-apk.sh 认成 release
  const sr = runSign(sb, [sb.apk])
  assert.equal(sr.code, 0, sr.all)
  assert.match(sr.all, /身份: release/, '生成的 properties 没被 sign-apk.sh 认成正式配置')
})

// ── 版本目录选择：不能依赖 `sort -V` ───────────────────────────────────────

const LATEST_DIR_SH = path.join(ROOT, 'scripts', 'android', 'latest-dir.sh')

test('latest-dir：按点分数字比较（10.0.0 必须大于 9.0.0，纯字典序会判反）', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'flymd-latest-'))
  for (const v of ['9.0.0', '10.0.0', '32.0.0', '32.1.0-rc1', '7.99.99']) {
    mkdirSync(path.join(dir, v), { recursive: true })
  }
  const r = spawnSync('bash', [
    '-c',
    `. "${LATEST_DIR_SH}"; flymd_latest_dir "$1"/*`,
    'bash',
    dir,
  ], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(path.basename(r.stdout.trim()), '32.1.0-rc1', `选到了 ${r.stdout.trim()}，应为 32.1.0-rc1`)
})

test('PATH 里有 Windows 版 sort.exe（不认 -V）时，签名脚本仍能找到 apksigner', () => {
  // 真实踩过的坑：System32/sort.exe 对 `-V` 报错、退出码 0、输出为空 ⇒
  // `sort -V | tail -1` 得空串 ⇒ 报「找不到 apksigner」，换个 shell 又正常。
  const dir = mkdtempSync(path.join(os.tmpdir(), 'flymd-badsort-'))
  const sdk = path.join(dir, 'sdk')
  const log = path.join(dir, 'which.log')
  writeFileSync(log, '')

  // 两个版本的 build-tools，各自会把自己的版本号写进日志
  for (const v of ['9.0.0', '36.0.0']) {
    const bt = path.join(sdk, 'build-tools', v)
    mkdirSync(bt, { recursive: true })
    const p = path.join(bt, 'apksigner')
    writeFileSync(p, `#!/usr/bin/env bash
set -euo pipefail
echo "picked ${v}" >> "${log.replace(/\\/g, '/')}"
cmd="\${1:-}"; out=""; prev=""
for a in "\$@"; do if [ "\$prev" = "--out" ]; then out="\$a"; fi; prev="\$a"; done
case "\$cmd" in
  sign) cp "\${@: -1}" "\$out" ;;
  verify) echo "Signer #1 certificate DN: CN=fake-signer" ;;
esac
`)
    chmodSync(p, 0o755)
  }

  // 假的 Windows sort.exe：任何参数都退出 0、不输出
  const badbin = path.join(dir, 'badbin')
  mkdirSync(badbin)
  const badSort = path.join(badbin, 'sort')
  writeFileSync(badSort, '#!/usr/bin/env bash\nexit 0\n')
  chmodSync(badSort, 0o755)

  const outDir = path.join(dir, 'out')
  mkdirSync(outDir)
  const apk = path.join(dir, 'app-universal-release-unsigned.apk')
  writeFileSync(apk, 'unsigned')

  const env = { ...process.env }
  for (const k of ['FLYMD_KEYSTORE', 'FLYMD_STOREPASS', 'FLYMD_KEYPASS', 'FLYMD_KEYTOOL', 'ANDROID_TARGETS']) delete env[k]
  Object.assign(env, {
    PATH: `${badbin}${path.delimiter}${env.PATH || ''}`,
    ANDROID_HOME: sdk,
    FLYMD_OUT_DIR: outDir,
    FLYMD_SIGN_PROPS: path.join(dir, 'nope.properties'),
    FLYMD_DEBUG_KEYSTORE: path.join(dir, 'keys', 'debug.jks'),
    FLYMD_KEYTOOL: path.join(dir, 'keytool'),
  })
  writeFileSync(path.join(dir, 'keytool'), '#!/usr/bin/env bash\nexit 0\n')
  chmodSync(path.join(dir, 'keytool'), 0o755)

  const r = spawnSync('bash', [SIGN, apk], { env, encoding: 'utf8' })
  assert.equal(r.status, 0, `签名脚本失败（大概率是没找到 apksigner）：\n${r.stdout}${r.stderr}`)
  assert.match(readFileSync(log, 'utf8'), /picked 36\.0\.0/, '没有选到最高版本的 build-tools')
  assert.ok(readdirSync(outDir).length === 1, '没产出签名包')
})

test('pick-tool：.bat/.exe 没有执行位也算能跑（真实 apksigner.bat 是 -rw-r--r--）', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'flymd-picktool-'))
  const bat = path.join(dir, 'apksigner.bat')
  const exe = path.join(dir, 'ninja.exe')
  const plain = path.join(dir, 'tool')
  const misexe = path.join(dir, 'tool.exe')
  for (const p of [bat, exe, plain, misexe]) writeFileSync(p, 'x')

  // 前提自证：`.bat` 在这个环境里**确实没有** POSIX 执行位（.exe 通常有，所以不拿它当前提）。
  // 若哪天 .bat 也有了执行位，这条用例就变成"永远绿"的假门禁 —— 必须先证明前提成立。
  const xOf = (p) => spawnSync('bash', ['-c', '[ -x "$1" ] && echo yes || echo no', 'bash', p], { encoding: 'utf8' }).stdout.trim()
  assert.equal(xOf(bat), 'no', '前提不成立：.bat 有执行位，本用例咬不住真实现')

  const PICK = path.join(ROOT, 'scripts', 'android', 'pick-tool.sh')
  const run = (args) => spawnSync('bash', ['-c', `. "$1"; shift; pick_tool "$@"`, 'bash', PICK, ...args], { encoding: 'utf8' })

  // 1) 无后缀且无执行位 ⇒ 不算可跑（别把随便一个文件当命令）
  assert.notEqual(run(['', plain]).status, 0, '无执行位、无 Windows 后缀的文件被当成了命令')

  // 2) 候选里有 .bat ⇒ 选中它（旧实现在这里判假，直接报「找不到 apksigner」）
  const r = run(['', plain, bat])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout.trim(), bat)

  // 3) 显式覆盖也走同一判定
  assert.equal(run([misexe]).stdout.trim(), misexe)
})

// ── 源码守卫：接线不能被后来的改动悄悄摘掉 ─────────────────────────────────


test('android-build.sh 出包后仍会签名，且在签名失败时整体失败', () => {
  const src = readFileSync(path.join(ROOT, 'scripts', 'android-build.sh'), 'utf8')
  assert.match(src, /FLYMD_SIGN:-1/, '签名开关不见了')
  assert.match(src, /sign-apk\.sh/, '出包脚本不再调用 sign-apk.sh —— 产物会装不上')
  // set -e：签名失败必须让整条出包命令失败，不能出个未签名的包还报成功
  assert.match(src, /set -euo pipefail/)
})

test('.gitignore 挡住签名材料（keystore 与明文密码配置都不许入库）', () => {
  // 根 .gitignore 上游从未提交过（未跟踪），规则放那儿只保护本机。
  // 必须保护的是 scripts/android/ 下那份**被跟踪**的 .gitignore。
  const gi = readFileSync(path.join(ROOT, 'scripts', 'android', '.gitignore'), 'utf8')
  assert.match(gi, /^\*\.jks$/m, '*.jks 没被忽略 —— keystore 一旦入库就等于把签名私钥公开')
  assert.match(gi, /^release-keystore\.properties$/m, '明文密码配置没被忽略')
})

test('git 真的会忽略签名材料，且规则来自**被跟踪**的文件', () => {
  // 让 git 自己判，而不是我们读文件猜。两个条件：
  //   1. check-ignore 命中（add 时真的会被挡）；
  //   2. 命中来源必须是 scripts/android/.gitignore —— 根 .gitignore 在本机是未跟踪文件，
  //      它生效不代表克隆下来也生效。只看「被忽略」会让这条用例在本机永远绿、骗自己。
  for (const rel of ['scripts/android/release-keystore.properties', 'scripts/android/flymd-release.jks']) {
    const r = spawnSync('git', ['check-ignore', '-v', path.join(ROOT, rel)], { cwd: ROOT, encoding: 'utf8' })
    if (r.error || r.status === 128) return // 没装 git / 不在工作树里：别让签名门禁依赖 git
    assert.equal(r.status, 0, `git 没有忽略 ${rel}：\n${r.stdout}${r.stderr}`)
    assert.match(
      r.stdout,
      /scripts\/android\/\.gitignore:/,
      `${rel} 只是被本机未跟踪的根 .gitignore 挡住（克隆后失效），规则必须写进 scripts/android/.gitignore：\n${r.stdout}`,
    )
  }
})
