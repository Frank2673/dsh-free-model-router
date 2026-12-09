/**
 * 浏览器指纹一致性层回归（src/web-fingerprint.ts）。
 *
 * 这一层存在的理由：**头写歪了，服务端会说是"限流"**。
 * 所以测试的重点不是"函数能跑"，而是"生成出来的头彼此自洽，且歪了会被发现"。
 *
 * 覆盖：
 *  1. web / electron 两种形态的 UA、Referer 差异（这两个必须同时变，拆开就被识破）；
 *  2. ⭐UA / sec-ch-ua / sec-ch-ua-platform 三处的版本与平台互相印证；
 *  3. ⭐GREASE 假品牌 `Not.A/Brand;v="8"` 不参与版本比对（它是固定塞进去的）；
 *  4. auditFingerprint 的五类问题都能被抓到（**每条都做了反向验证**）；
 *  5. composeHeaders 的覆盖顺序（档案 < 站点头 < 凭证）；
 *  6. cookieHeader 跳过含 `;` / 换行的值。
 *
 * 用法: node tests/check-web-fingerprint.mjs
 */
import assert from 'node:assert/strict'
import {
  buildFingerprintHeaders,
  auditFingerprint,
  composeHeaders,
  cookieHeader,
} from '../src/web-fingerprint.ts'

let passed = 0
const failures = []
const queue = []
function test(name, fn) {
  queue.push([name, fn])
}

// ── 两份基准档案 ────────────────────────────────────────────────────
const webProfile = () => ({
  id: 'plain-web',
  chromeVersion: 131,
  chromeFullVersion: '131.0.6778.86',
  platform: 'Windows',
  shape: { kind: 'web', origin: 'https://example.com' },
})

const electronProfile = () => ({
  id: 'app-desktop',
  chromeVersion: 147,
  chromeFullVersion: '147.0.0.0',
  platform: 'Windows',
  shape: {
    kind: 'electron',
    appToken: 'SamanthaDoubao/2.31.4',
    origin: 'https://www.doubao.com',
    appReferer: 'chrome://doubao-chat/',
  },
})

// ── 形态差异 ────────────────────────────────────────────────────────
test('web 形态：UA 是标准 Chrome 串，没有客户端尾巴', () => {
  const headers = buildFingerprintHeaders(webProfile())
  assert.ok(headers['User-Agent'].startsWith('Mozilla/5.0 (Windows NT 10.0; Win64; x64)'))
  assert.ok(headers['User-Agent'].includes('Chrome/131.0.6778.86'))
  // 尾巴只能是 Safari/537.36，不能多出别的东西
  assert.ok(headers['User-Agent'].endsWith('Safari/537.36'))
})

test('web 形态：Referer 用站点首页（http/https）', () => {
  const headers = buildFingerprintHeaders(webProfile())
  assert.equal(headers.Referer, 'https://example.com/')
  assert.equal(headers.Origin, 'https://example.com')
})

test('⭐electron 形态：UA 尾巴与协议 scheme Referer **必须同时存在**', () => {
  const headers = buildFingerprintHeaders(electronProfile())
  assert.ok(
    headers['User-Agent'].endsWith('SamanthaDoubao/2.31.4'),
    '缺 UA 尾巴 ⇒ 服务端报「限流」但根本没受理',
  )
  assert.equal(headers.Referer, 'chrome://doubao-chat/', 'https 的 Referer 等于自证「我是浏览器」')
})

test('⚠️ 反向验证：把 electron 的 Referer 改成 https，audit 必须报错', () => {
  const profile = electronProfile()
  profile.shape.appReferer = 'https://www.doubao.com/'
  const problems = auditFingerprint(profile)
  assert.ok(problems.length > 0, 'electron 形态配 https 的 Referer 必须被抓到')
  assert.ok(
    problems.some((p) => p.includes('协议 scheme')),
    `应当明确指出 scheme 问题，实际：${problems.join('; ')}`,
  )
})

test('⚠️ 反向验证：electron 形态缺 appToken（没有 UA 尾巴），audit 必须报错', () => {
  const profile = electronProfile()
  delete profile.shape.appToken
  const problems = auditFingerprint(profile)
  assert.ok(
    problems.some((p) => p.includes('客户端标识')),
    `缺 UA 尾巴必须被抓到，实际：${problems.join('; ')}`,
  )
})

// ── 三处版本/平台互相印证 ───────────────────────────────────────────
test('⭐UA / sec-ch-ua / sec-ch-ua-platform 三处一致', () => {
  const headers = buildFingerprintHeaders(electronProfile())
  assert.ok(headers['User-Agent'].includes('Chrome/147.0.0.0'))
  assert.ok(headers['sec-ch-ua'].includes('"Chromium";v="147"'))
  assert.equal(headers['sec-ch-ua-platform'], '"Windows"')
  assert.equal(headers['sec-ch-ua-mobile'], '?0')
})

test('⭐GREASE 假品牌 v="8" 不参与版本比对（否则会假报警）', () => {
  const headers = buildFingerprintHeaders(electronProfile())
  // 头里确实有 8，但 audit 不该因为 147/8/147 而报错
  assert.ok(headers['sec-ch-ua'].includes('v="8"'), 'GREASE 段是真实存在的')
  assert.deepEqual(
    auditFingerprint(electronProfile()),
    [],
    '把固定 GREASE 段当版本号会造成永远在响的假警报',
  )
})

test('平台串按档案走：macOS 用固定 10_15_7（Chrome 的既有行为）', () => {
  const headers = buildFingerprintHeaders({
    ...webProfile(),
    platform: 'macOS',
  })
  assert.ok(headers['User-Agent'].includes('Mac OS X 10_15_7'))
  assert.equal(headers['sec-ch-ua-platform'], '"macOS"')
  assert.ok(headers['sec-ch-ua'].includes('"Google Inc. (Apple)"'))
})

test('平台串按档案走：Linux', () => {
  const headers = buildFingerprintHeaders({
    ...webProfile(),
    platform: 'Linux',
  })
  assert.ok(headers['User-Agent'].includes('X11; Linux x86_64'))
  assert.equal(headers['sec-ch-ua-platform'], '"Linux"')
})

test('⚠️ 反向验证：UA 版本与档案不符时 audit 报错', () => {
  const profile = electronProfile()
  profile.chromeFullVersion = '131.0.6778.86' // 与 chromeVersion=147 打架
  const problems = auditFingerprint(profile)
  assert.ok(
    problems.some((p) => p.includes('UA 的 Chrome 主版本')),
    `UA 版本漂移必须被抓到，实际：${problems.join('; ')}`,
  )
})

test('⚠️ 反向验证：平台头缺引号时 audit 报错', () => {
  // 直接伪造一份有问题的档案：平台值不是合法的三选一，
  // 会让 PLATFORM_HEADER 查表得到 undefined ⇒ 头是 "undefined"
  const profile = { ...webProfile(), platform: 'SpriteOS' }
  const problems = auditFingerprint(profile)
  assert.ok(
    problems.some((p) => p.includes('sec-ch-ua-platform') || p.includes('平台')),
    `非法平台必须被抓到，实际：${problems.join('; ')}`,
  )
})

test('⚠️ 反向验证：web 形态配了协议 scheme 的 Referer，audit 报错', () => {
  const profile = webProfile()
  profile.shape.appReferer = 'chrome://whatever/'
  // web 形态下 buildFingerprintHeaders 会忽略 appReferer，所以这里换个角度：
  // 直接构造一份 web 形态但 origin 是协议 scheme 的档案
  const weird = { ...webProfile(), shape: { kind: 'web', origin: 'chrome-extension://abc' } }
  const headers = buildFingerprintHeaders(weird)
  assert.ok(headers.Referer.startsWith('chrome-extension://'))
  // 这种档案在真实场景里是错的，audit 应当指出 Referer 不是 http(s)
  const problems = auditFingerprint(weird)
  assert.ok(
    problems.some((p) => p.includes('http(s)')),
    `web 形态配非 http(s) 的 Referer 必须被抓到，实际：${problems.join('; ')}`,
  )
})

// ── 头合成顺序 ──────────────────────────────────────────────────────
test('composeHeaders：调用方可以覆盖档案头（站点需要时）', () => {
  const profile = webProfile()
  const headers = composeHeaders(profile, { 'x-custom': 'v' })
  assert.equal(headers['x-custom'], 'v')
  assert.ok(headers['User-Agent'], '档案头仍然在')
})

test('composeHeaders：`undefined` 与空串被跳过（方便写 `{cookie: maybe}`）', () => {
  const headers = composeHeaders(webProfile(), { 'x-a': undefined, 'x-b': '', 'x-c': 'ok' })
  assert.equal('x-a' in headers, false)
  assert.equal('x-b' in headers, false)
  assert.equal(headers['x-c'], 'ok')
})

test('composeHeaders：凭证头最后写，不被档案覆盖', () => {
  // 档案头里没有 cookie；调用方给的 cookie 就是最终值
  const headers = composeHeaders(webProfile(), { cookie: 'sessionid=abc' })
  assert.equal(headers.cookie, 'sessionid=abc')
})

test('指纹头不含任何凭证类字段（凭证与指纹必须分开看）', () => {
  const headers = buildFingerprintHeaders(electronProfile())
  const names = Object.keys(headers).map((k) => k.toLowerCase())
  for (const banned of ['cookie', 'authorization', 'x-api-key', 'token']) {
    assert.equal(
      names.some((n) => n === banned || n.includes(banned)),
      false,
      `指纹头里不该出现 ${banned}`,
    )
  }
})

// ── cookie 序列化 ───────────────────────────────────────────────────
test('cookieHeader：正常值拼成 `k=v; k2=v2`', () => {
  assert.equal(cookieHeader({ a: '1', b: '2' }), 'a=1; b=2')
})

test('cookieHeader：值里含 `;` 的条目被跳过（否则整条头会坏）', () => {
  const header = cookieHeader({ good: 'v1', bad: 'a;b', good2: 'v2' })
  assert.equal(header, 'good=v1; good2=v2')
})

test('cookieHeader：值里含换行的条目被跳过', () => {
  const header = cookieHeader({ good: 'v1', bad: 'a\nb', bad2: 'a\rb' })
  assert.equal(header, 'good=v1')
})

test('cookieHeader：空值 / 空名被跳过', () => {
  assert.equal(cookieHeader({ a: '1', b: '', '': 'x' }), 'a=1')
})

test('cookieHeader：全空时返回 undefined（调用方据此决定要不要写这个头）', () => {
  assert.equal(cookieHeader({}), undefined)
  assert.equal(cookieHeader(undefined), undefined)
  assert.equal(cookieHeader({ bad: 'a;b' }), undefined)
})

// ── 自检本身的健全性 ────────────────────────────────────────────────
test('⚠️ 关键：audit 对两份基准档案都必须返回空数组（否则它就是在制造噪声）', () => {
  assert.deepEqual(auditFingerprint(webProfile()), [])
  assert.deepEqual(auditFingerprint(electronProfile()), [])
})

test('自检返回的是可读中文，不是内部代码', () => {
  const problems = auditFingerprint({ ...webProfile(), chromeFullVersion: '1.2.3' })
  assert.ok(problems.length > 0)
  for (const p of problems) {
    assert.ok(p.length > 5, '每条都要是一句人话')
    assert.equal(/undefined|null/.test(p), false, `不该漏出内部值：${p}`)
  }
})

async function runAll() {
  for (const [name, fn] of queue) {
    try {
      await fn()
      passed += 1
    } catch (error) {
      failures.push(`x ${name}: ${error?.message ?? error}`)
    }
  }
}

await runAll()
console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : '，全部通过 OK'}`)
for (const f of failures) console.log('  ' + f)
if (failures.length) process.exitCode = 1
