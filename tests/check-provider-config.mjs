/**
 * provider 配置统一读取层回归（P2 Task 2）。
 *
 * 这一层被三家 provider 共用，所以每条断言都在守「某个 provider 抄漏了会怎样」的具体后果，
 * 而不是"函数能跑"。覆盖：
 *  1. 缺文件 / 坏 JSON / 非对象 → 一律 401（故障转移语义），文案给出路径与可操作提示；
 *  2. ⭐逆条件：错误文案与日志**绝不含文件内容**（文件里就是明文凭证）；
 *  3. configString：非字符串 / 空串 / 纯空白 → 回落；
 *  4. configBaseUrl：尾部**多个**斜杠都要去掉（漏一个就 404，且 404 不触发故障转移）；
 *  5. readErrorDetail：读失败返回空串、超长截断（防网关把请求头回显进日志）。
 *
 * 用法: node tests/check-provider-config.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  ProviderConfigError,
  configBaseUrl,
  configString,
  providerConfigPath,
  readConfigJson,
  readErrorDetail,
} from '../src/provider-config.ts'

let passed = 0
const failures = []
const queue = []
function test(name, fn) {
  queue.push([name, fn])
}

const SPEC = { fileName: 'demo.json', displayName: '演示服务', hint: '{"apiKey":"…"}' }
const SECRET = 'sk-sentinel-DO-NOT-LEAK-config-777'

/** 建一个隔离的 DSH_HOME，返回 web-login 目录；调用方负责 rmSync。 */
function makeHome() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-provider-config-'))
  const dir = join(root, 'web-login')
  mkdirSync(dir, { recursive: true })
  return { root, dir }
}

/** 在临时 home 下执行一次，结束后清目录（不删用户任何真实文件）。 */
function withHome(write, fn) {
  const { root, dir } = makeHome()
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = root
  try {
    if (write !== null) writeFileSync(join(dir, SPEC.fileName), write, 'utf8')
    return fn(dir)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    rmSync(root, { recursive: true, force: true })
  }
}

// ── 路径 ──────────────────────────────────────────────────────────────
test('配置路径统一落在 web-login 下，不进 settings/credentials', () => {
  const p = providerConfigPath(SPEC)
  assert.ok(p.endsWith(SPEC.fileName), '应以文件名结尾')
  assert.ok(p.includes('web-login'), '应与网页端账号库同目录')
  assert.ok(!p.includes('settings'), '不应写进 settings')
  assert.ok(!p.includes('credentials'), '不应写进 credentials')
})

// ── 缺失与损坏 ────────────────────────────────────────────────────────
test('缺文件 → 401（可故障转移），文案含路径、字段提示与「未配置」', () => {
  withHome(null, (dir) => {
    assert.throws(
      () => readConfigJson(SPEC),
      (err) => {
        assert.ok(err instanceof ProviderConfigError)
        assert.equal(err.status, 401, '缺配置必须是 401，否则故障转移不会落到下一家')
        assert.ok(err.message.includes('未配置'), '文案要说明是缺配置')
        assert.ok(err.message.includes(dir), '文案要给出可复制的绝对路径')
        assert.ok(err.message.includes(SPEC.hint), '文案要说明该写什么字段')
        return true
      },
    )
  })
})

test('⭐坏 JSON → 401，且文案不回显文件内容（防凭证进日志）', () => {
  // 坏 JSON 里故意夹一个哨兵：错误文案若把原文贴出来，这里就会命中。
  const broken = `{"apiKey":"${SECRET}",` // 少了右括号
  withHome(broken, () => {
    assert.throws(
      () => readConfigJson(SPEC),
      (err) => {
        assert.ok(err instanceof ProviderConfigError)
        assert.equal(err.status, 401)
        assert.ok(err.message.includes('JSON'), '要说明是 JSON 格式问题')
        assert.ok(!err.message.includes(SECRET), '🔴 文案泄露了文件内容')
        return true
      },
    )
  })
})

test('数组 / 字符串 / null 顶层 → 401（别让下游拿 `.apiKey` 拿到 undefined）', () => {
  for (const body of ['[]', '"just a string"', 'null']) {
    withHome(body, () => {
      assert.throws(
        () => readConfigJson(SPEC),
        (err) => {
          assert.ok(err instanceof ProviderConfigError)
          assert.equal(err.status, 401)
          return true
        },
        `${body} 应被拒`,
      )
    })
  }
})

test('合法 JSON 对象原样返回', () => {
  withHome(`{"apiKey":"x","model":"m"}`, () => {
    const raw = readConfigJson(SPEC)
    assert.equal(raw.apiKey, 'x')
    assert.equal(raw.model, 'm')
  })
})

// ── 字段取值 ──────────────────────────────────────────────────────────
test('configString：非字符串 / 空串 / 纯空白都回落默认', () => {
  assert.equal(configString({}, 'k', 'd'), 'd', '缺字段')
  assert.equal(configString({ k: 123 }, 'k', 'd'), 'd', '数字不算')
  assert.equal(configString({ k: '' }, 'k', 'd'), 'd', '空串')
  assert.equal(configString({ k: '   ' }, 'k', 'd'), 'd', '纯空白')
  assert.equal(configString({ k: '  v  ' }, 'k', 'd'), 'v', '要 trim')
})

test('configBaseUrl：尾部多个斜杠全部去掉（漏一个就 404，且 404 不触发故障转移）', () => {
  assert.equal(configBaseUrl({}, 'https://a.example'), 'https://a.example', '缺字段回落')
  assert.equal(configBaseUrl({ baseUrl: 'https://b.example/' }, 'x'), 'https://b.example')
  assert.equal(configBaseUrl({ baseUrl: 'https://c.example///' }, 'x'), 'https://c.example', '多斜杠')
  assert.equal(
    configBaseUrl({ baseUrl: 'https://d.example/v1/' }, 'x'),
    'https://d.example/v1',
    '路径前缀要保留',
  )
  assert.equal(configBaseUrl({ baseUrl: '  https://e.example/  ' }, 'x'), 'https://e.example')
})

// ── 错误体摘要 ────────────────────────────────────────────────────────
test('readErrorDetail：读失败返回空串，不抛', async () => {
  assert.equal(await readErrorDetail(null), '')
  assert.equal(await readErrorDetail({ text: async () => 'boom' }), 'boom')
  assert.equal(
    await readErrorDetail({
      text: async () => {
        throw new Error('stream closed')
      },
    }),
    '',
    '读失败要吞掉，不能让错误处理本身再抛一次',
  )
})

test('readErrorDetail：默认截断到 500 字符（网关可能回显整个请求头）', async () => {
  const long = 'x'.repeat(2000)
  const detail = await readErrorDetail({ text: async () => long })
  assert.equal(detail.length, 500)
  const custom = await readErrorDetail({ text: async () => long }, 10)
  assert.equal(custom.length, 10)
})

// ── 跑 ────────────────────────────────────────────────────────────────
for (const [name, fn] of queue) {
  try {
    await fn()
    passed++
    console.log(`ok ${name}`)
  } catch (err) {
    failures.push(name)
    console.log(`x  ${name}`)
    console.log(`   ${err?.message ?? err}`)
  }
}
console.log('')
if (failures.length > 0) {
  console.log(`失败 ${failures.length} 项 / 共 ${queue.length} 项`)
  process.exit(1)
}
console.log(`通过 ${passed} 项，全部通过 OK`)
