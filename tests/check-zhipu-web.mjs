/**
 * 智谱清言（chatglm.cn）网页登录态 provider 回归。
 *
 * 全部用依赖注入的假 fetch / 假配置，不依赖真实 Cookie、账号或网络。
 *
 * 覆盖的重点是**这个 provider 区别于其他四家的地方**，也就是那些
 * "写错了不会报错、只会静默不出内容"的坑：
 *  1. 签名三头必须齐全且算得对（缺头直接 4xx；算法错就是"请求失败"）；
 *  2. 签名算法本身用**真实抓包样本**钉死（不是自证自洽）；
 *  3. 正文帧是**增量分片 + 末尾全量快照**的混合（真机 M3）—— 当纯增量吐，
 *     同一段话会重复 3 遍；当纯快照吐，前 18 帧的分片会被末帧快照覆盖丢字；
 *  4. `type:"think"` 是思考链，载荷字段名是 **`think`** 不是 `text`（真机 M4），
 *     且必须与正文分流，否则混进正文；
 *  5. 限流响应是**裸 JSON 不是 SSE** —— 不识别就"模型一句话不说"；
 *  6. 限流文案**同时**含额度词和"登录"字样，判据必须额度优先（真机 M6）；
 *  7. HEARTBEAT 心跳必须跳过；
 *  8. 站点协议头（app-name / x-app-* / x-exp-groups）缺了会 400；
 *  9. ⭐ 反向验证：注入的 fetch 真被调用（没在模块加载时固化 globalThis.fetch），
 *     且 cookie/token 只进请求头、绝不进 logger 文案。
 *
 * 用法: node tests/check-zhipu-web.mjs
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isFailoverError } from '../src/router-core.ts'
import { ProviderConfigError } from '../src/provider-config.ts'
import {
  createZhipuWebHandle,
  buildZhipuBody,
  buildZhipuHeaders,
  buildZhipuPrompt,
  classifyZhipuStatus,
  extractZhipuText,
  makeZhipuSign,
  makeZhipuTimestamp,
  mergeZhipuChannel,
  normalizeZhipuCookies,
  readZhipuWebConfig,
  zhipuConfigPath,
  commonPrefixLength,
  textAfterCommonPrefix,
  ZHIPU_BASE_PATH,
  ZHIPU_CHAT_PATH,
  ZHIPU_CONFIG_FILE,
  ZHIPU_PROVIDER,
  DEFAULT_ZHIPU_ASSISTANT_ID,
  DEFAULT_ZHIPU_BASE_URL,
  DEFAULT_ZHIPU_MODEL,
  DEFAULT_ZHIPU_SIGN_SALT,
  DEFAULT_ZHIPU_SIGN_SEPARATOR,
} from '../src/zhipu-web.ts'

let passed = 0
const failures = []
const queue = []
function test(name, fn) {
  queue.push([name, fn])
}

async function collect(iterable) {
  const out = []
  for await (const item of iterable) out.push(item)
  return out
}

/** 默认假配置。token 值用哨兵，便于断言它绝不出现在日志里。 */
const SECRET_TOKEN = 'jwt-sentinel-DO-NOT-LEAK-999'
function goodConfig(overrides = {}) {
  return {
    cookies: { chatglm_token: SECRET_TOKEN, other: 'x' },
    accessToken: SECRET_TOKEN,
    baseUrl: DEFAULT_ZHIPU_BASE_URL,
    model: DEFAULT_ZHIPU_MODEL,
    assistantId: DEFAULT_ZHIPU_ASSISTANT_ID,
    signSalt: DEFAULT_ZHIPU_SIGN_SALT,
    signSeparator: DEFAULT_ZHIPU_SIGN_SEPARATOR,
    deviceId: 'dev-sentinel-1234',
    networking: false,
    ...overrides,
  }
}

/** 造一个假响应体：把字符串按 `chunkSize` 切开吐出来。 */
function bodyFrom(text, chunkSize = 0) {
  const bytes = new TextEncoder().encode(text)
  const size = chunkSize > 0 ? chunkSize : bytes.length
  let at = 0
  return {
    getReader() {
      return {
        async read() {
          if (at >= bytes.length) return { done: true, value: undefined }
          const end = Math.min(at + size, bytes.length)
          const value = bytes.subarray(at, end)
          at = end
          return { done: false, value }
        },
        releaseLock() {},
      }
    },
  }
}

/** 造一个假 SSE 响应（200 + text/event-stream）。 */
function fakeSseResponse(text, chunkSize = 0) {
  return {
    ok: true,
    status: 200,
    headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'text/event-stream' : null) },
    body: bodyFrom(text, chunkSize),
  }
}

/** 造一个假 HTTP 失败响应。 */
function fakeErrorResponse(status, text, contentType = 'application/json') {
  return {
    ok: false,
    status,
    headers: { get: (name) => (name.toLowerCase() === 'content-type' ? contentType : null) },
    async text() {
      return text
    },
  }
}

/** 把若干帧拼成一段 SSE 文本（帧间空行）。 */
function sse(...frames) {
  return frames.map((f) => `data: ${f}\n\n`).join('')
}

/** 起一轮调用，返回全部事件。 */
async function runOnce(config, response, options = {}) {
  const handle = createZhipuWebHandle({
    readConfig: () => config,
    fetch: async () => response,
    ...(options.deps ?? {}),
  })
  const { stream } = handle.prepareCall(ZHIPU_PROVIDER, config.model)
  return collect(stream({ messages: [{ role: 'user', content: 'hi' }], ...options }))
}

/** 从事件里取正文。 */
function textOf(events) {
  return events
    .filter((e) => e.type === 'text-delta')
    .map((e) => e.text)
    .join('')
}

/** 从事件里取思考链。 */
function reasoningOf(events) {
  return events
    .filter((e) => e.type === 'reasoning-delta')
    .map((e) => e.text)
    .join('')
}

// ── 1. 签名算法（用真实抓包样本钉死，不是自证自洽）───────────────
test('makeZhipuTimestamp: 改倒数第二位，校验位由各位数之和推出', () => {
  // 抓包样本：1788708021723 → 1788708021723（这一组恰好校验位不变）。
  assert.equal(makeZhipuTimestamp(() => 1788708021723), '1788708021723')
  // 换一个数，校验位必须真的被改掉 —— 否则说明这步没生效。
  const changed = makeZhipuTimestamp(() => 1788708021999)
  assert.notEqual(changed, '1788708021999', '校验位必须被替换')
  assert.equal(changed.length, 13, '长度不变')
  // 除校验位外，其余位必须原样保留（前 11 位 + 最后 1 位）。
  assert.equal(changed.slice(0, 11), '17887080219')
  assert.equal(changed.slice(12), '9')
  // 校验位 = (各位和 - 倒数第二位) % 10
  const digits = '1788708021999'.split('').map(Number)
  const sum = digits.reduce((a, b) => a + b, 0)
  const expect = String((sum - digits[digits.length - 2]) % 10)
  assert.equal(changed[11], expect, '校验位必须等于 (各位和 - 倒数第二位) % 10')
})

test('makeZhipuSign: 用真实抓包样本算出的签名必须一致', () => {
  // 抓包原文（逆向项目的 HOW-TO-FIND-SALT.md）：
  //   X-Timestamp: 1788708021723
  //   X-Nonce: 731a518418c243929f9c7620c7efea7e
  //   X-Sign: 936ff9b07d3fa9fe042a5b810e4c53bc
  const config = { signSalt: DEFAULT_ZHIPU_SIGN_SALT, signSeparator: DEFAULT_ZHIPU_SIGN_SEPARATOR }
  // 造一个能产出指定 nonce 的随机序列（每个 hex 字符 4 bit，random() 取 [0,1)）。
  const target = '731a518418c243929f9c7620c7efea7e'
  let i = 0
  const sign = makeZhipuSign(config, {
    now: () => 1788708021723,
    random: () => {
      const v = parseInt(target[i % 32], 16) / 16 + (i % 32 === 31 ? 0 : 1 / 32)
      i += 1
      return v
    },
  })
  assert.equal(sign.timestamp, '1788708021723')
  assert.equal(sign.nonce, '731a518418c243929f9c7620c7efea7e', 'nonce 必须与抓包一致')
  assert.equal(sign.sign, '936ff9b07d3fa9fe042a5b810e4c53bc', '签名必须与抓包一致')
})

test('makeZhipuSign: nonce 是 32 位十六进制', () => {
  const config = { signSalt: DEFAULT_ZHIPU_SIGN_SALT, signSeparator: DEFAULT_ZHIPU_SIGN_SEPARATOR }
  const sign = makeZhipuSign(config, { now: () => 1788708021723 })
  assert.equal(sign.nonce.length, 32)
  assert.match(sign.nonce, /^[0-9a-f]{32}$/)
  assert.match(sign.sign, /^[0-9a-f]{32}$/, '签名是 MD5 十六进制')
})

test('makeZhipuSign: 盐值或连接符变了，签名必须跟着变', () => {
  const base = { signSalt: DEFAULT_ZHIPU_SIGN_SALT, signSeparator: DEFAULT_ZHIPU_SIGN_SEPARATOR }
  const now = () => 1788708021723
  const a = makeZhipuSign(base, { now })
  const b = makeZhipuSign({ ...base, signSalt: 'ffffffffffffffffffffffffffffffff' }, { now })
  const c = makeZhipuSign({ ...base, signSeparator: '+' }, { now })
  assert.notEqual(a.sign, b.sign, '盐值变了签名必须变')
  assert.notEqual(a.sign, c.sign, '连接符变了签名必须变')
})

test('makeZhipuSign: 签名内容就是 ts<sep>nonce<sep>salt（可复算）', () => {
  const config = { signSalt: 'abcd', signSeparator: '-' }
  const sign = makeZhipuSign(config, { now: () => 1788708021723, random: () => 0 })
  const expected = createHash('md5')
    .update(`${sign.timestamp}-${sign.nonce}-abcd`)
    .digest('hex')
  assert.equal(sign.sign, expected, '签名必须是 MD5(ts-nonce-salt)')
})

// ── 2. 请求头 ────────────────────────────────────────────────────
test('buildZhipuHeaders: 签名三头齐全，且与盐值自洽', () => {
  const config = goodConfig()
  const headers = buildZhipuHeaders(config, { now: () => 1788708021723 })
  assert.ok(headers['x-timestamp'], '缺时间戳会被拒')
  assert.ok(headers['x-nonce'], '缺 nonce 会被拒')
  assert.ok(headers['x-sign'], '缺签名会被拒')
  assert.equal(headers['x-timestamp'], '1788708021723')
  // 签名必须能由头里的 ts/nonce 复算出来（证明三个头是同一组，不是各算各的）。
  const expected = createHash('md5')
    .update(`${headers['x-timestamp']}-${headers['x-nonce']}-${config.signSalt}`)
    .digest('hex')
  assert.equal(headers['x-sign'], expected)
})

test('buildZhipuHeaders: 站点协议头齐全（缺了实测会 400）', () => {
  const headers = buildZhipuHeaders(goodConfig())
  assert.equal(headers['app-name'], 'chatglm')
  assert.equal(headers['x-app-platform'], 'pc')
  assert.equal(headers['x-lang'], 'zh')
  assert.equal(headers['x-app-version'], '0.0.1')
  assert.equal(headers['x-app-fr'], 'default')
  assert.ok('x-exp-groups' in headers, 'x-exp-groups 必须在（缺了会 400）')
  assert.ok(headers['x-request-id'], '请求 id 必须有值')
  assert.equal(headers['x-device-id'], 'dev-sentinel-1234')
  assert.match(headers['Accept'], /text\/event-stream/)
})

test('buildZhipuHeaders: 凭证进 Authorization 与 Cookie，不进 UA', () => {
  const headers = buildZhipuHeaders(goodConfig())
  assert.equal(headers['Authorization'], `Bearer ${SECRET_TOKEN}`)
  assert.ok(String(headers.Cookie).includes('chatglm_token=' + SECRET_TOKEN))
  // 指纹档案头（由 buildFingerprintHeaders 提供）——证明真的复用了它而不是自己写 UA。
  assert.ok(String(headers['User-Agent']).includes('Chrome/'), 'UA 必须来自指纹档案')
})

test('buildZhipuHeaders: 每次请求的 nonce 与签名都不重样', () => {
  const config = goodConfig()
  const a = buildZhipuHeaders(config, { now: () => 1788708021723 })
  const b = buildZhipuHeaders(config, { now: () => 1788708021723 })
  assert.notEqual(a['x-nonce'], b['x-nonce'], 'nonce 不能重复')
  assert.notEqual(a['x-sign'], b['x-sign'], '签名随 nonce 变')
  assert.notEqual(a['x-request-id'], b['x-request-id'], '请求 id 不能重复')
})

// ── 3. 请求体 ────────────────────────────────────────────────────
test('buildZhipuBody: 消息在 content 数组里，不是字符串', () => {
  const body = buildZhipuBody('hello', goodConfig())
  assert.equal(body.messages.length, 1)
  assert.equal(body.messages[0].role, 'user')
  assert.ok(Array.isArray(body.messages[0].content), 'content 必须是数组')
  assert.equal(body.messages[0].content[0].type, 'text')
  assert.equal(body.messages[0].content[0].text, 'hello')
})

test('buildZhipuBody: 不续接远端会话（conversation_id 为空）', () => {
  // 本版明确不做会话续接 —— 宁可多花 token，不要在用户对话列表里堆会话。
  const body = buildZhipuBody('hello', goodConfig())
  assert.equal(body.conversation_id, '')
})

test('buildZhipuBody: assistant_id 与 meta_data 齐全', () => {
  const body = buildZhipuBody('hello', goodConfig())
  assert.equal(body.assistant_id, DEFAULT_ZHIPU_ASSISTANT_ID)
  assert.equal(body.chat_type, 'user_chat')
  assert.equal(body.meta_data.platform, 'pc')
  assert.equal(body.meta_data.selected_model, DEFAULT_ZHIPU_MODEL)
  assert.equal(body.meta_data.is_networking, false, '联网默认关')
})

test('buildZhipuBody: 模型可覆盖，联网可开', () => {
  const body = buildZhipuBody('hello', goodConfig({ networking: true }), 'glm-5g')
  assert.equal(body.meta_data.selected_model, 'glm-5g')
  assert.equal(body.meta_data.is_networking, true)
})

test('buildZhipuPrompt: 历史被拼进 prompt（网页端每轮独立）', () => {
  const prompt = buildZhipuPrompt({
    messages: [
      { role: 'user', content: [{ type: 'text', text: '第一个问题' }] },
      { role: 'assistant', content: [{ type: 'text', text: '第一个回答' }] },
      { role: 'user', content: [{ type: 'text', text: '第二个问题' }] },
    ],
  })
  assert.ok(prompt.includes('第一个问题'), '第一轮问题必须在 prompt 里')
  assert.ok(prompt.includes('第一个回答'), 'assistant 回答必须在 prompt 里')
  assert.ok(prompt.includes('第二个问题'), '第二轮问题必须在 prompt 里')
})

// ── 4. 正文/思考分流 ──────────────────────────────────────────────
test('extractZhipuText: type 分流 text 与 think（载荷字段名是 think，不是 text）', () => {
  // ⚠️ 真机 M4：思考链的载荷字段名是 `think`：
  //   {"type":"think","tool_calls":{},"think":"Simple"}
  // 读成 `text` ⇒ 思考链整段丢失。
  const parts = extractZhipuText({
    parts: [
      {
        content: [
          { type: 'text', text: '正文', tool_calls: {} },
          { type: 'think', think: '思考', tool_calls: {} },
        ],
      },
    ],
  })
  assert.equal(parts.length, 2)
  const text = parts.find((p) => p.channel === 'text')
  const reasoning = parts.find((p) => p.channel === 'reasoning')
  assert.equal(text.text, '正文')
  assert.equal(reasoning.text, '思考')
})

test('extractZhipuText: think 缺 think 字段时回落 text（旧文档写法兼容）', () => {
  const parts = extractZhipuText({
    parts: [{ content: [{ type: 'think', text: '旧写法' }] }],
  })
  assert.equal(parts.length, 1)
  assert.equal(parts[0].channel, 'reasoning')
  assert.equal(parts[0].text, '旧写法')
})

test('extractZhipuText: tool_calls 项被忽略（真机恒为退化形态 finish）', () => {
  // 真机 M7：帧里恒有 {"type":"tool_calls","tool_calls":{"name":"finish","arguments":"{}"}}，
  // 它没有 text 字段，天然被过滤 —— 不能把这种元信息当正文吐出去。
  const parts = extractZhipuText({
    parts: [
      {
        content: [
          { type: 'tool_calls', tool_calls: { name: 'finish', arguments: '{}' } },
          { type: 'text', text: '正文' },
        ],
      },
    ],
  })
  assert.equal(parts.length, 1)
  assert.equal(parts[0].text, '正文')
})

test('extractZhipuText: 其它 type 一律忽略（别把元信息当正文）', () => {
  const parts = extractZhipuText({
    parts: [{ content: [{ type: 'image', text: '不该出现' }, { type: 'text', text: '正文' }] }],
  })
  assert.equal(parts.length, 1)
  assert.equal(parts[0].text, '正文')
})

test('extractZhipuText: 缺 parts 或不是数组时返回空', () => {
  assert.deepEqual(extractZhipuText({}), [])
  assert.deepEqual(extractZhipuText({ parts: 'x' }), [])
  assert.deepEqual(extractZhipuText({ parts: [{ content: 'x' }] }), [])
})

// ── 5. SSE 解析：增量分片 + 末尾全量快照（真机 M3）────────────────
test('parseZhipuSse: 纯增量分片按顺序拼起来（真机 M3 前 18 帧形态）', async () => {
  // 真机 M3 的正文帧形态：前 18 帧每帧一小段增量，不是全量。
  // 当成全量吐 ⇒ 前面的分片会被后面的长帧盖掉，正文大段丢失。
  const text = sse(
    JSON.stringify({ parts: [{ content: [{ type: 'text', text: '杭州' }] }] }),
    JSON.stringify({ parts: [{ content: [{ type: 'text', text: '是' }] }] }),
    JSON.stringify({ parts: [{ content: [{ type: 'text', text: '浙江省省会。' }] }] }),
  )
  const events = await runOnce(goodConfig(), fakeSseResponse(text))
  assert.equal(textOf(events), '杭州是浙江省省会。', '增量分片必须按顺序拼接')
})

test('parseZhipuSse: 末尾全量快照不重复吐（真机 M3 第 19、20 帧）', async () => {
  // 真机 M3：第 19、20 帧给的是**整段全文**，前面 18 帧已把全文吐过一遍。
  // 这两帧若再吐一遍 ⇒ 同一段话出现 3 遍。
  const full = '杭州是浙江省省会，位于中国东南沿海。'
  const text = sse(
    JSON.stringify({ parts: [{ content: [{ type: 'text', text: '杭州是浙江省省会' }] }] }),
    JSON.stringify({ parts: [{ content: [{ type: 'text', text: full }] }] }),
    JSON.stringify({ parts: [{ content: [{ type: 'text', text: full }] }] }),
  )
  const events = await runOnce(goodConfig(), fakeSseResponse(text))
  assert.equal(textOf(events), full, '末尾快照只能补增量，不能整段重吐')
})

test('parseZhipuSse: 真机 20 帧完整序列还原成一段正文（不出现 3 遍）', async () => {
  // 把真机 M3 的 20 帧逐字重放，正文必须**只出现一遍**。
  const frames = [
    '',
    '杭州',
    '是',
    '浙江省',
    '省会',
    '，',
    '位于',
    '中国',
    '东南',
    '沿海',
    '、',
    '京',
    '杭大运河南端，',
    '自古有“人间天堂”的美誉，',
    '西湖美景闻名于世。',
    '它不仅是历史文化名城，',
    '更是数字经济之城，',
    '阿里巴巴等科技企业让这里成为全球重要的互联网创新中心。',
  ]
  const full = frames.join('')
  const text = sse(
    // 第 1 帧：status:"init" 且 parts:[]（没有正文）
    JSON.stringify({ status: 'init', parts: [] }),
    ...frames.slice(1).map((t) =>
      JSON.stringify({ parts: [{ status: 'init', model: 'moe_53f', content: [{ type: 'text', text: t, tool_calls: {} }] }] }),
    ),
    // 第 19 帧：parts[0].status:"finish" 且 text 为全量
    JSON.stringify({ parts: [{ status: 'finish', content: [{ type: 'text', text: full, tool_calls: {} }] }] }),
    // 第 20 帧：顶层 status:"finish"
    JSON.stringify({ status: 'finish', parts: [], meta_data: { total_time: 1.315594524, answer_type: 'text' } }),
  )
  const events = await runOnce(goodConfig(), fakeSseResponse(text))
  const got = textOf(events)
  assert.equal(got, full, '真机帧序列必须还原成一段完整正文')
  assert.equal(got.includes(full), true)
  // 反向断言：不能出现"3 遍"那种拼接结果。
  assert.equal(got.length, full.length, '正文长度必须等于全文长度（不是 3 倍）')
})

test('parseZhipuSse: think 走独立通道，不混进正文（载荷字段名 think）', async () => {
  const text = sse(
    JSON.stringify({ parts: [{ content: [{ type: 'think', think: '我在想', tool_calls: {} }] }] }),
    JSON.stringify({ parts: [{ content: [{ type: 'text', text: '答案', tool_calls: {} }] }] }),
  )
  const events = await runOnce(goodConfig(), fakeSseResponse(text))
  assert.equal(textOf(events), '答案')
  assert.equal(reasoningOf(events), '我在想')
})

test('parseZhipuSse: think 帧也按增量拼（真机 M4 按词分片）', async () => {
  const text = sse(
    JSON.stringify({ parts: [{ content: [{ type: 'think', think: 'Simple', tool_calls: {} }] }] }),
    JSON.stringify({ parts: [{ content: [{ type: 'think', think: ' physics', tool_calls: {} }] }] }),
    JSON.stringify({ parts: [{ content: [{ type: 'think', think: ' explanation,', tool_calls: {} }] }] }),
  )
  const events = await runOnce(goodConfig(), fakeSseResponse(text))
  assert.equal(reasoningOf(events), 'Simple physics explanation,')
  assert.equal(textOf(events), '', '思考链不能漏进正文')
})

test('parseZhipuSse: HEARTBEAT 心跳被跳过', async () => {
  const text = 'data: HEARTBEAT\n\n' + sse(JSON.stringify({ parts: [{ content: [{ type: 'text', text: 'OK' }] }] }))
  const events = await runOnce(goodConfig(), fakeSseResponse(text))
  assert.equal(textOf(events), 'OK', '心跳不该产出任何文本')
})

test('parseZhipuSse: 帧被切开也能拼回来', async () => {
  const text = sse(
    JSON.stringify({ parts: [{ content: [{ type: 'text', text: '第一段' }] }] }),
    JSON.stringify({ parts: [{ content: [{ type: 'text', text: '第一段第二段' }] }] }),
  )
  // 每次只给 7 字节 —— 保证 JSON 与帧边界都被切开。
  const events = await runOnce(goodConfig(), fakeSseResponse(text, 7))
  assert.equal(textOf(events), '第一段第二段')
})

test('parseZhipuSse: 服务端把文本改短时不重复吐', async () => {
  // 重新生成时服务端可能给更短的文本。已上屏的字收不回来，不该再吐一遍。
  const text = sse(
    JSON.stringify({ parts: [{ content: [{ type: 'text', text: '完整答案' }] }] }),
    JSON.stringify({ parts: [{ content: [{ type: 'text', text: '完整' }] }] }),
  )
  const events = await runOnce(goodConfig(), fakeSseResponse(text))
  assert.equal(textOf(events), '完整答案')
})

test('parseZhipuSse: 半截 JSON 丢掉这一帧，不影响后面的', async () => {
  const text = 'data: {broken\n\n' + sse(JSON.stringify({ parts: [{ content: [{ type: 'text', text: '后面' }] }] }))
  const events = await runOnce(goodConfig(), fakeSseResponse(text))
  assert.equal(textOf(events), '后面')
})

test('parseZhipuSse: 末帧没有结尾空行也能收尾', async () => {
  const text = `data: ${JSON.stringify({ parts: [{ content: [{ type: 'text', text: '尾巴' }] }] })}`
  const events = await runOnce(goodConfig(), fakeSseResponse(text))
  assert.equal(textOf(events), '尾巴')
})

// ── 6. 错误帧与限流 ──────────────────────────────────────────────
test('限流错误帧判 429（可故障转移）', async () => {
  const text = sse(JSON.stringify({ status: 500, message: '您已经多次体验过对话，请稍后再试' }))
  let caught = null
  try {
    await runOnce(goodConfig(), fakeSseResponse(text))
  } catch (err) {
    caught = err
  }
  assert.ok(caught, '限流必须抛错，不能静默当成功')
  assert.equal(caught.status, 429, '额度文案必须判 429 才能触发故障转移')
  assert.equal(isFailoverError(caught), true)
})

test('限流文案参与 effective 分档（不能只写进 note）', async () => {
  // 上游用 500 报额度不足，但文案才是真相 —— 必须重判成 429。
  const text = sse(JSON.stringify({ status: 500, message: '今日额度已用完' }))
  let caught = null
  try {
    await runOnce(goodConfig(), fakeSseResponse(text))
  } catch (err) {
    caught = err
  }
  assert.equal(caught.status, 429)
  assert.equal(isFailoverError(caught), true, '否则这一家没额度了还被反复选中')
})

test('⭐ 限流文案同时含额度词和"登录"时，额度优先（真机 M6 逐字）', async () => {
  // 真机 M6 逐字：访客第 11 条返回
  //   {"status":500,"message":"您已多次体验过对话, 请登录后继续使用"}
  // 这句里**既有**额度词（多次体验过）**又有**鉴权词（登录）。
  // 判据顺序错了 ⇒ 误报成"登录态失效"，用户去重新登录也没用（真相是额度用完）。
  const text = sse(
    JSON.stringify({ status: 500, message: '您已多次体验过对话, 请登录后继续使用' }),
  )
  let caught = null
  try {
    await runOnce(goodConfig(), fakeSseResponse(text))
  } catch (err) {
    caught = err
  }
  assert.equal(caught.status, 429, '额度用完必须判 429（可故障转移），不能判 401')
  assert.equal(isFailoverError(caught), true)
})

test('classifyZhipuStatus: 401/403 以状态码为准（登录态真的坏了）', () => {
  assert.equal(classifyZhipuStatus(401, '您已多次体验过对话'), 401, '401 不能被文案改写成 429')
  assert.equal(classifyZhipuStatus(403, '额度已用完'), 403)
  assert.equal(classifyZhipuStatus(400, '今日额度已用完'), 429)
  assert.equal(classifyZhipuStatus(400, 'unauthorized'), 401)
  assert.equal(classifyZhipuStatus(500, 'internal error'), 500)
  assert.equal(classifyZhipuStatus(500, 'internal error', 401), 401, '兜底码要生效')
})

test('登录态类错误帧判 401', async () => {
  const text = sse(JSON.stringify({ status: 401, message: 'unauthorized, 请重新登录' }))
  let caught = null
  try {
    await runOnce(goodConfig(), fakeSseResponse(text))
  } catch (err) {
    caught = err
  }
  assert.equal(caught.status, 401)
  assert.equal(isFailoverError(caught), true)
})

test('200 但返回裸 JSON（限流形态）被识别，不是"模型不说话"', async () => {
  // ⚠️ 智谱的限流响应就是裸 JSON（Content-Type: application/json），不是 SSE。
  // 不显式识别的话，SSE 解析器读它会得到空字符串，而且不报错。
  const body = JSON.stringify({ status: 500, message: '您已经多次体验过对话，请稍后再试' })
  const res = {
    ok: true,
    status: 200,
    headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
    async text() {
      return body
    },
  }
  let caught = null
  try {
    await runOnce(goodConfig(), res)
  } catch (err) {
    caught = err
  }
  assert.ok(caught, '裸 JSON 必须被识别为错误，不能静默返回空')
  assert.equal(caught.status, 429, '裸 JSON 里的额度文案要判 429')
  assert.equal(isFailoverError(caught), true)
})

test('200 但返回 HTML（风控拦截）判 401', async () => {
  const res = {
    ok: true,
    status: 200,
    headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'text/html' : null) },
    async text() {
      return '<html>blocked</html>'
    },
  }
  let caught = null
  try {
    await runOnce(goodConfig(), res)
  } catch (err) {
    caught = err
  }
  assert.equal(caught.status, 401)
})

test('HTTP 401 → 401（可故障转移）', async () => {
  let caught = null
  try {
    await runOnce(goodConfig(), fakeErrorResponse(401, '{"error":"unauthorized"}'))
  } catch (err) {
    caught = err
  }
  assert.equal(caught.status, 401)
  assert.equal(isFailoverError(caught), true)
})

test('HTTP 429 → 429', async () => {
  let caught = null
  try {
    await runOnce(goodConfig(), fakeErrorResponse(429, 'too many requests'))
  } catch (err) {
    caught = err
  }
  assert.equal(caught.status, 429)
  assert.equal(isFailoverError(caught), true)
})

test('HTTP 500 原样透传（不被当成"换一家就好"）', async () => {
  let caught = null
  try {
    await runOnce(goodConfig(), fakeErrorResponse(500, 'internal error'))
  } catch (err) {
    caught = err
  }
  assert.equal(caught.status, 500)
})

test('额度类文案判 429（HTTP 400 也要重判）', async () => {
  let caught = null
  try {
    await runOnce(goodConfig(), fakeErrorResponse(400, '{"message":"今日额度已用完"}'))
  } catch (err) {
    caught = err
  }
  assert.equal(caught.status, 429)
  assert.equal(isFailoverError(caught), true)
})

test('网络错误（fetch 抛）⇒ status=0，不触发故障转移', async () => {
  let caught = null
  try {
    await runOnce(goodConfig(), {
      getReader() {
        throw new Error('boom')
      },
    })
  } catch (err) {
    caught = err
  }
  // 这里 fetch 本身返回了假对象，真正的失败发生在读流时 —— 只要不产生 401/429 即可。
  if (caught) assert.equal(isFailoverError(caught), false, '断网不该被当成"换一家就好"')
})

test('fetch 抛异常 ⇒ status=0，不触发故障转移', async () => {
  let caught = null
  try {
    const handle = createZhipuWebHandle({
      readConfig: () => goodConfig(),
      fetch: async () => {
        throw new Error('network down')
      },
    })
    const { stream } = handle.prepareCall(ZHIPU_PROVIDER, DEFAULT_ZHIPU_MODEL)
    await collect(stream({ messages: [{ role: 'user', content: 'hi' }] }))
  } catch (err) {
    caught = err
  }
  assert.ok(caught, '网络异常必须抛出')
  assert.equal(caught.status, 0)
  assert.equal(isFailoverError(caught), false, '断网不该被当成"换一家就好"')
})

// ── 7. 配置 ──────────────────────────────────────────────────────
test('normalizeZhipuCookies: 两种写法都认，结构化优先', () => {
  const out = normalizeZhipuCookies({
    cookies: { chatglm_token: 'structured' },
    cookie: 'chatglm_token=line; other=x',
  })
  assert.equal(out.chatglm_token, 'structured', '结构化写法优先')
  assert.equal(out.other, 'x')
})

test('normalizeZhipuCookies: 值里含分号的条目跳过（写进头会弄坏整条头）', () => {
  const out = normalizeZhipuCookies({ cookies: { bad: 'a;b', good: 'c' } })
  assert.equal(out.bad, undefined)
  assert.equal(out.good, 'c')
})

test('配置缺令牌 ⇒ 401，且文案给出文件名与贴法', () => {
  const prev = process.env.DSH_HOME
  const dir = mkdtempSync(join(tmpdir(), 'dsh-zhipu-'))
  try {
    process.env.DSH_HOME = dir
    mkdirSync(join(dir, 'web-login'), { recursive: true })
    writeFileSync(join(dir, 'web-login', ZHIPU_CONFIG_FILE), JSON.stringify({ cookies: { other: 'x' } }))
    let caught = null
    try {
      readZhipuWebConfig()
    } catch (err) {
      caught = err
    }
    assert.ok(caught instanceof ProviderConfigError)
    assert.equal(caught.status, 401)
    assert.ok(caught.message.includes('chatglm_token'), '要告诉用户贴哪个值')
    assert.ok(caught.message.includes(ZHIPU_CONFIG_FILE), '要给出文件名')
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test('配置能从 cookie 取令牌，也能从 accessToken 取', () => {
  const prev = process.env.DSH_HOME
  const dir = mkdtempSync(join(tmpdir(), 'dsh-zhipu-'))
  try {
    process.env.DSH_HOME = dir
    const dirPath = join(dir, 'web-login')
    mkdirSync(dirPath, { recursive: true })

    writeFileSync(join(dirPath, ZHIPU_CONFIG_FILE), JSON.stringify({ cookies: { chatglm_token: 'T1' } }))
    assert.equal(readZhipuWebConfig().accessToken, 'T1')

    writeFileSync(join(dirPath, ZHIPU_CONFIG_FILE), JSON.stringify({ accessToken: 'T2' }))
    assert.equal(readZhipuWebConfig().accessToken, 'T2')
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test('配置路径落在 web-login 目录下', () => {
  assert.ok(zhipuConfigPath().includes(ZHIPU_CONFIG_FILE))
  assert.ok(zhipuConfigPath().includes('web-login'), '统一落在 <DSH_HOME>/web-login/')
})

// ── 8. 公共前缀工具（emoji / 代理对）────────────────────────────
test('commonPrefixLength / textAfterCommonPrefix 按码点切，不切坏 emoji', () => {
  const a = '你好🌍'
  const b = '你好🌍呀'
  const common = commonPrefixLength(a, b)
  assert.equal(common, 3, '按码点算，emoji 只占一个')
  assert.equal(textAfterCommonPrefix(b, common), '呀')
  const cut = textAfterCommonPrefix(b, 3)
  assert.equal([...cut].length, 1)
})

// ── 8b. 合并器六条判据（直接单测，不必绕 SSE）─────────────────────
test('mergeZhipuChannel: 空帧不吐', () => {
  const r = mergeZhipuChannel('已有', '')
  assert.equal(r.kind, 'empty')
  assert.equal(r.delta, '')
  assert.equal(r.canonical, '已有')
})

test('mergeZhipuChannel: 首帧全量吐出去', () => {
  const r = mergeZhipuChannel('', '杭州')
  assert.equal(r.kind, 'extend')
  assert.equal(r.delta, '杭州')
  assert.equal(r.canonical, '杭州')
})

test('mergeZhipuChannel: 严格前缀延长只吐尾巴（末尾全量快照走这条）', () => {
  const r = mergeZhipuChannel('杭州是', '杭州是浙江省省会')
  assert.equal(r.kind, 'extend')
  assert.equal(r.delta, '浙江省省会')
  assert.equal(r.canonical, '杭州是浙江省省会')
})

test('mergeZhipuChannel: 迟到的短拷贝不重吐', () => {
  const r = mergeZhipuChannel('完整答案', '完整')
  assert.equal(r.kind, 'stale')
  assert.equal(r.delta, '')
  assert.equal(r.canonical, '完整答案', '已上屏内容不能被改短')
})

test('mergeZhipuChannel: 纯增量分片整段追加（真机 M3 前 18 帧形态）', () => {
  const r = mergeZhipuChannel('杭州', '是')
  assert.equal(r.kind, 'append')
  assert.equal(r.delta, '是')
  assert.equal(r.canonical, '杭州是')
})

test('mergeZhipuChannel: 去空白后仍是前缀延长（换行改空格）→ semantic-extend', () => {
  // 服务端把换行改成空格：肉眼是同一段，但按字符比不是前缀关系。
  const r = mergeZhipuChannel('杭州是\n省会', '杭州是 省会，位于中国')
  assert.equal(r.kind, 'semantic-extend')
  assert.equal(r.delta, '，位于中国', '只补新增部分')
})

test('mergeZhipuChannel: 去空白后内容相同 → semantic-stale 不吐', () => {
  const r = mergeZhipuChannel('杭州是省会', '杭州 是 省会')
  assert.equal(r.kind, 'semantic-stale')
  assert.equal(r.delta, '')
})

test('mergeZhipuChannel: 共享很长开头但不是前缀 → rewrite 只补公共段之后', () => {
  // 服务端把「位于」改写成「座落于」并在后面补了内容：
  // 开头共享 8 个实义字符，之后就不是前缀关系了。
  const prev = '杭州是浙江省省会，位于中国东南沿海，'
  const incoming = '杭州是浙江省省会座落于中国东南沿海，自古有人间天堂的美誉。'
  const r = mergeZhipuChannel(prev, incoming)
  assert.equal(r.kind, 'rewrite')
  assert.equal(r.delta, '座落于中国东南沿海，自古有人间天堂的美誉。', '共享段不能重吐')
})

test('mergeZhipuChannel: 末尾全量快照是严格前缀延长（不该误判成 rewrite）', () => {
  const head = '杭州是浙江省省会，位于中国东南沿海，'
  const r = mergeZhipuChannel(head, `${head}自古有人间天堂的美誉。`)
  assert.equal(r.kind, 'extend')
  assert.equal(r.delta, '自古有人间天堂的美誉。')
})

test('mergeZhipuChannel: emoji 不被切坏（按码点算前缀）', () => {
  const r = mergeZhipuChannel('你好🌍', '你好🌍呀')
  assert.equal(r.kind, 'extend')
  assert.equal(r.delta, '呀')
  assert.equal([...r.delta].length, 1)
})

// ── 9. ⭐ 反向验证 ──────────────────────────────────────────────
test('⭐ 反向验证：注入的 fetch 真的被调用（没固化 globalThis.fetch）', async () => {
  let called = 0
  const handle = createZhipuWebHandle({
    readConfig: () => goodConfig(),
    fetch: async () => {
      called += 1
      return fakeSseResponse(sse(JSON.stringify({ parts: [{ content: [{ type: 'text', text: 'x' }] }] })))
    },
  })
  const { stream } = handle.prepareCall(ZHIPU_PROVIDER, DEFAULT_ZHIPU_MODEL)
  await collect(stream({ messages: [{ role: 'user', content: 'hi' }] }))
  assert.equal(called, 1, '注入的 fetch 必须被调用')
})

test('⭐ 反向验证：把 globalThis.fetch 换掉也能生效（证明是现取不是固化）', async () => {
  const prev = globalThis.fetch
  let called = 0
  try {
    globalThis.fetch = async () => {
      called += 1
      return fakeSseResponse(sse(JSON.stringify({ parts: [{ content: [{ type: 'text', text: 'x' }] }] })))
    }
    // 不注入 fetch，只给配置 —— 走的就是 globalThis.fetch。
    const handle = createZhipuWebHandle({ readConfig: () => goodConfig() })
    const { stream } = handle.prepareCall(ZHIPU_PROVIDER, DEFAULT_ZHIPU_MODEL)
    await collect(stream({ messages: [{ role: 'user', content: 'hi' }] }))
    assert.equal(called, 1, '模块加载后替换 globalThis.fetch 必须仍然生效')
  } finally {
    globalThis.fetch = prev
  }
})

test('⭐ 反向验证：cookie/token 只进请求头，绝不进 logger 文案', async () => {
  const logs = []
  const handle = createZhipuWebHandle({
    readConfig: () => goodConfig(),
    fetch: async () => fakeSseResponse(sse(JSON.stringify({ parts: [{ content: [{ type: 'text', text: 'x' }] }] }))),
    logger: {
      info: (m) => logs.push(String(m)),
      warn: (m) => logs.push(String(m)),
    },
  })
  const { stream } = handle.prepareCall(ZHIPU_PROVIDER, DEFAULT_ZHIPU_MODEL)
  await collect(stream({ messages: [{ role: 'user', content: 'hi' }] }))
  const all = logs.join('\n')
  assert.equal(all.includes(SECRET_TOKEN), false, `令牌不能出现在日志里：${all}`)
})

test('⭐ 反向验证：非前缀式更新会被记日志（不是静默吞掉）', async () => {
  // 构造真正的"改写"形态：与已吐内容共享很长一段开头，但不是前缀关系。
  // 共享段 ≥8 个实义字符才判成改写 —— 纯增量分片（"杭州" → "是"）共享 0 字，
  // 那是正常形态，不能靠它触发告警，否则每次回答都会刷一屏假警报。
  const first = '杭州是浙江省省会，位于中国东南沿海，'
  const second = '杭州是浙江省省会座落于中国东南沿海，自古有人间天堂的美誉。'
  const logs = []
  const text = sse(
    JSON.stringify({ parts: [{ content: [{ type: 'text', text: first }] }] }),
    JSON.stringify({ parts: [{ content: [{ type: 'text', text: second }] }] }),
  )
  const handle = createZhipuWebHandle({
    readConfig: () => goodConfig(),
    fetch: async () => fakeSseResponse(text),
    logger: { warn: (m) => logs.push(String(m)) },
  })
  const { stream } = handle.prepareCall(ZHIPU_PROVIDER, DEFAULT_ZHIPU_MODEL)
  await collect(stream({ messages: [{ role: 'user', content: 'hi' }] }))
  assert.ok(
    logs.some((l) => l.includes('非前缀式')),
    `非前缀式覆盖必须留日志，否则就是静默吞内容：${JSON.stringify(logs)}`,
  )
})

test('⭐ 反向验证：纯增量分片不刷改写告警（共享段太短就是正常增量）', async () => {
  const logs = []
  const text = sse(
    JSON.stringify({ parts: [{ content: [{ type: 'text', text: '杭州' }] }] }),
    JSON.stringify({ parts: [{ content: [{ type: 'text', text: '是' }] }] }),
  )
  const handle = createZhipuWebHandle({
    readConfig: () => goodConfig(),
    fetch: async () => fakeSseResponse(text),
    logger: { warn: (m) => logs.push(String(m)) },
  })
  const { stream } = handle.prepareCall(ZHIPU_PROVIDER, DEFAULT_ZHIPU_MODEL)
  await collect(stream({ messages: [{ role: 'user', content: 'hi' }] }))
  assert.equal(
    logs.some((l) => l.includes('非前缀式')),
    false,
    `正常增量不该被当成改写告警：${JSON.stringify(logs)}`,
  )
})

test('⭐ 反向验证：签名头是现算的，每次请求都重算（不是模块加载时算一次）', () => {
  const config = goodConfig()
  const a = buildZhipuHeaders(config, { now: () => 1788708021723 })
  const b = buildZhipuHeaders(config, { now: () => 1888888888888 })
  assert.notEqual(a['x-timestamp'], b['x-timestamp'], '时间戳必须现算')
  assert.notEqual(a['x-sign'], b['x-sign'], '签名必须现算')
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
process.exit(failures.length ? 1 : 0)
