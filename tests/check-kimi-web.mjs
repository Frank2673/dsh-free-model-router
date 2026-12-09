/**
 * Kimi（www.kimi.com）网页登录态 provider 回归。
 *
 * 全部用依赖注入的假 fetch / 假配置，不依赖真实 Cookie、账号或网络。
 *
 * 覆盖的重点是**这个 provider 区别于其他四家的地方**，也就是那些
 * "写错了不会报错、只会静默不出内容"的坑：
 *  1. 帧编码端序：大端四字节长度，写反了服务端读不出来；
 *  2. 分帧解析：帧被切开 / 一次给两帧 / 压缩标记帧 / 非法长度；
 *  3. `op=set` 是覆盖不是追加 —— 搞反会让正文重复；
 *  4. `mask` 分通道：`block.think` 进 reasoning，`block.text` 进正文；
 *  5. 没有原生 function calling ⇒ 工具调用必须走正文提示词注入 + 解析器，
 *     并且 `caps.tools` 必须如实为 false；
 *  6. 非帧流（风控返回 HTML/JSON）要显式识别为 401，不能当帧解析；
 *  7. 错误分档：401/403→401，429→429，5xx 原样，网络错误 status=0；
 *  8. ⭐ 反向验证：注入的 fetch 真被调用（没在模块加载时固化 globalThis.fetch），
 *     且 cookie 只进请求头、绝不进 logger 文案。
 *
 * 用法: node tests/check-kimi-web.mjs
 */
import assert from 'node:assert/strict'
import { isFailoverError } from '../src/router-core.ts'
import { ProviderConfigError } from '../src/provider-config.ts'
import {
  createKimiWebHandle,
  buildKimiBody,
  buildKimiHeaders,
  encodeConnectFrame,
  kimiConfigPath,
  KIMI_CHAT_PATH,
  KIMI_CONFIG_FILE,
  KIMI_PROVIDER,
  KimiWebError,
  DEFAULT_KIMI_BASE_URL,
  DEFAULT_KIMI_SCENARIO,
  readKimiWebConfig,
  commonPrefixLength,
  textAfterCommonPrefix,
} from '../src/kimi-web.ts'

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

/** 默认假配置。cookie 值用哨兵，便于断言它绝不出现在日志里。 */
const SECRET_COOKIE = 'ck-sentinel-DO-NOT-LEAK-999'
function goodConfig(overrides = {}) {
  return {
    cookies: { 'kimi-auth': SECRET_COOKIE, other: 'x' },
    baseUrl: DEFAULT_KIMI_BASE_URL,
    model: 'kimi-k2',
    scenario: DEFAULT_KIMI_SCENARIO,
    thinking: false,
    ...overrides,
  }
}

/** 把一个事件对象编成 Connect 帧。 */
function frame(obj, flags = 0) {
  const payload = new TextEncoder().encode(JSON.stringify(obj))
  const out = new Uint8Array(5 + payload.length)
  out[0] = flags
  out[1] = (payload.length >>> 24) & 0xff
  out[2] = (payload.length >>> 16) & 0xff
  out[3] = (payload.length >>> 8) & 0xff
  out[4] = payload.length & 0xff
  out.set(payload, 5)
  return out
}

/** 把若干 Uint8Array 拼成一个字节数组。 */
function concat(...chunks) {
  const total = chunks.reduce((n, c) => n + c.length, 0)
  const out = new Uint8Array(total)
  let at = 0
  for (const c of chunks) {
    out.set(c, at)
    at += c.length
  }
  return out
}

/**
 * 造一个假响应体：把字节数组按 `chunkSize` 切开吐出来。
 *
 * 用 chunkSize 控制"帧被切开"这件事 —— 这正是分帧解析最容易错的地方。
 */
function bodyFrom(bytes, chunkSize = 0) {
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

/** 造一个假 fetch 响应（200 + 帧流）。 */
function fakeFrameResponse(bytes, chunkSize = 0) {
  return {
    ok: true,
    status: 200,
    headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'application/connect+json' : null) },
    body: bodyFrom(bytes, chunkSize),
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

/** 起一轮调用，返回全部事件。 */
async function runOnce(config, response, options = {}) {
  const handle = createKimiWebHandle({
    readConfig: () => config,
    fetch: async () => response,
  })
  const { stream } = handle.prepareCall(KIMI_PROVIDER, config.model)
  return collect(stream({ messages: [{ role: 'user', content: 'hi' }], ...options }))
}

// ── 1. 帧编码端序 ────────────────────────────────────────────────
test('encodeConnectFrame: 大端四字节长度，头部 5 字节', () => {
  const bytes = encodeConnectFrame({ a: 1 })
  const json = JSON.stringify({ a: 1 })
  const expectedLen = new TextEncoder().encode(json).length
  assert.equal(bytes.length, 5 + expectedLen)
  assert.equal(bytes[0], 0, 'flags 必须是 0')
  const length = (bytes[1] << 24) | (bytes[2] << 16) | (bytes[3] << 8) | bytes[4]
  assert.equal(length, expectedLen, '长度必须是大端')
})

test('encodeConnectFrame: 长度跨过 65535 时高字节正确', () => {
  // 要钉住 >>>16 与 >>>24 两位，载荷必须真的超过 65535 字节。
  // 400 字节只能让 >>>8 非零，>>>16 本来就应该是 0 —— 拿它断言"高字节非零"是错的。
  const payload = { text: 'x'.repeat(70_000) }
  const bytes = encodeConnectFrame(payload)
  const expectedLen = new TextEncoder().encode(JSON.stringify(payload)).length
  assert.ok(expectedLen > 65535, '样例必须真的跨过 65535')
  const length = (bytes[1] << 24) | (bytes[2] << 16) | (bytes[3] << 8) | bytes[4]
  assert.equal(length, expectedLen)
  assert.notEqual(bytes[2], 0, '>>>16 位必须非零 —— 若写成小端，非零字节会落在别处')
  // 反过来确认端序：bytes[1]（最高字节）应为 0，因为长度还不到 16M。
  assert.equal(bytes[1], 0, '最高字节应为 0')
})

// ── 2. 请求体与请求头 ────────────────────────────────────────────
test('buildKimiBody: 没有 messages 字段，对话压进 blocks[0].text.content', () => {
  const body = buildKimiBody('你好', goodConfig())
  assert.equal(body.messages, undefined, '不能发 messages —— 服务端根本不看它')
  assert.equal(body.message.blocks[0].text.content, '你好')
  assert.equal(body.message.role, 'user')
  assert.equal(body.scenario, DEFAULT_KIMI_SCENARIO)
  assert.deepEqual(body.tools, [], '本版不发任何服务端内置工具')
})

test('buildKimiBody: thinking 开关映射到 options.thinking', () => {
  assert.equal(buildKimiBody('x', goodConfig({ thinking: true })).options.thinking, true)
  assert.equal(buildKimiBody('x', goodConfig({ thinking: false })).options.thinking, false)
})

test('buildKimiHeaders: Connect 必需头齐全，cookie 在头里', () => {
  const headers = buildKimiHeaders(goodConfig())
  assert.equal(headers['Content-Type'], 'application/connect+json')
  assert.equal(headers['Connect-Protocol-Version'], '1', '缺这个头会直接 4xx')
  assert.equal(headers['X-Msh-Platform'], 'web')
  assert.ok(headers['X-Msh-Device-Id'], '设备头必须有值')
  assert.ok(headers['X-Msh-Session-Id'], '会话头必须有值')
  assert.equal(headers['R-Timezone'], 'Asia/Shanghai')
  assert.ok(headers.Cookie.includes('kimi-auth=' + SECRET_COOKIE))
  // 指纹档案头（由 buildFingerprintHeaders 提供）——证明真的复用了它而不是自己写 UA。
  assert.ok(String(headers['User-Agent']).includes('Chrome/'), 'UA 必须来自指纹档案')
})

// ── 3. 分帧解析 ──────────────────────────────────────────────────
test('parseKimiFrames: 单帧正文', async () => {
  const events = await runOnce(goodConfig(), fakeFrameResponse(frame({ mask: 'block.text', op: 'append', block: { text: { content: '你好' } } })))
  const deltas = events.filter((e) => e.type === 'text-delta').map((e) => e.text)
  assert.equal(deltas.join(''), '你好')
})

test('parseKimiFrames: 帧被逐字节切开也能拼回来', async () => {
  const bytes = concat(
    frame({ mask: 'block.text', op: 'append', block: { text: { content: 'AAA' } } }),
    frame({ mask: 'block.text', op: 'append', block: { text: { content: 'BBB' } } }),
  )
  // chunkSize=1 ⇒ 每个字节单独到达，最极端的分块情况。
  const events = await runOnce(goodConfig(), fakeFrameResponse(bytes, 1))
  const text = events.filter((e) => e.type === 'text-delta').map((e) => e.text).join('')
  assert.equal(text, 'AAABBB')
})

test('parseKimiFrames: 一次给多帧', async () => {
  const bytes = concat(
    frame({ mask: 'block.text', op: 'append', block: { text: { content: 'one' } } }),
    frame({ mask: 'block.text', op: 'append', block: { text: { content: 'two' } } }),
    frame({ mask: 'block.text', op: 'append', block: { text: { content: 'three' } } }),
  )
  const events = await runOnce(goodConfig(), fakeFrameResponse(bytes))
  assert.equal(events.filter((e) => e.type === 'text-delta').map((e) => e.text).join(''), 'onetwothree')
})

test('parseKimiFrames: flags & 0x80 的标记帧被跳过', async () => {
  const bytes = concat(
    frame({ mask: 'block.text', op: 'append', block: { text: { content: 'A' } } }),
    // 这个帧带 0x80：内容是垃圾也不该被解析。
    frame({ mask: 'block.text', op: 'append', block: { text: { content: 'SHOULD-NOT-APPEAR' } } }, 0x80),
    frame({ mask: 'block.text', op: 'append', block: { text: { content: 'B' } } }),
  )
  const events = await runOnce(goodConfig(), fakeFrameResponse(bytes))
  const text = events.filter((e) => e.type === 'text-delta').map((e) => e.text).join('')
  assert.equal(text, 'AB')
  assert.equal(text.includes('SHOULD-NOT-APPEAR'), false)
})

test('parseKimiFrames: done 帧之后不再解析后续帧', async () => {
  const bytes = concat(
    frame({ mask: 'block.text', op: 'append', block: { text: { content: 'A' } } }),
    frame({ done: true }),
    frame({ mask: 'block.text', op: 'append', block: { text: { content: 'AFTER-DONE' } } }),
  )
  const events = await runOnce(goodConfig(), fakeFrameResponse(bytes))
  const text = events.filter((e) => e.type === 'text-delta').map((e) => e.text).join('')
  assert.equal(text, 'A', 'done 之后的内容不该再吐')
})

// ── 4. set / append 语义 ─────────────────────────────────────────
test('op=append 是追加', async () => {
  const bytes = concat(
    frame({ mask: 'block.text', op: 'append', block: { text: { content: '你' } } }),
    frame({ mask: 'block.text', op: 'append', block: { text: { content: '好' } } }),
  )
  const events = await runOnce(goodConfig(), fakeFrameResponse(bytes))
  assert.equal(events.filter((e) => e.type === 'text-delta').map((e) => e.text).join(''), '你好')
})

test('⭐ op=set 以已吐内容为前缀时只补尾巴', async () => {
  // 服务端用 set 回吐全量："你好" → "你好世界"。只该多吐"世界"。
  const bytes = concat(
    frame({ mask: 'block.text', op: 'set', block: { text: { content: '你好' } } }),
    frame({ mask: 'block.text', op: 'set', block: { text: { content: '你好世界' } } }),
  )
  const events = await runOnce(goodConfig(), fakeFrameResponse(bytes))
  const text = events.filter((e) => e.type === 'text-delta').map((e) => e.text).join('')
  assert.equal(text, '你好世界', '若把 set 当 append 会变成"你你好好世界"')
})

test('⭐ op=set 重复同一份全量时不重复吐', async () => {
  const same = { mask: 'block.text', op: 'set', block: { text: { content: '一样的' } } }
  const events = await runOnce(goodConfig(), fakeFrameResponse(concat(frame(same), frame(same))))
  const text = events.filter((e) => e.type === 'text-delta').map((e) => e.text).join('')
  assert.equal(text, '一样的')
})

test('op=set 非前缀式改写：只补公共前缀之后，并告警', async () => {
  const warnings = []
  const bytes = concat(
    frame({ mask: 'block.text', op: 'set', block: { text: { content: 'ABCD' } } }),
    // 服务端把前文改了：ABCD → ABXY。已上屏的 ABCD 收不回来，只能补 XY。
    frame({ mask: 'block.text', op: 'set', block: { text: { content: 'ABXY' } } }),
  )
  const handle = createKimiWebHandle({
    readConfig: () => goodConfig(),
    fetch: async () => fakeFrameResponse(bytes),
    logger: { info() {}, warn: (m) => warnings.push(m) },
  })
  const { stream } = handle.prepareCall(KIMI_PROVIDER, 'kimi-k2')
  const events = await collect(stream({ messages: [{ role: 'user', content: 'x' }] }))
  const text = events.filter((e) => e.type === 'text-delta').map((e) => e.text).join('')
  assert.equal(text, 'ABCDXY')
  assert.equal(warnings.length, 1, '这种改写必须有且只有一条告警')
  assert.ok(warnings[0].includes('覆盖'), '告警要说明发生了什么')
})

// ── 5. mask 分通道 ───────────────────────────────────────────────
test('mask: block.think 进 reasoning，不进正文', async () => {
  const bytes = concat(
    frame({ mask: 'block.think', op: 'append', block: { think: { content: '思考中' } } }),
    frame({ mask: 'block.text', op: 'append', block: { text: { content: '答案' } } }),
  )
  const events = await runOnce(goodConfig(), fakeFrameResponse(bytes))
  const text = events.filter((e) => e.type === 'text-delta').map((e) => e.text).join('')
  const reasoning = events.filter((e) => e.type === 'reasoning-delta').map((e) => e.text).join('')
  assert.equal(text, '答案')
  assert.equal(reasoning, '思考中')
})

test('mask 缺失时按字段兜底分通道', async () => {
  const bytes = concat(
    frame({ op: 'append', block: { think: { content: '想' } } }),
    frame({ op: 'append', block: { text: { content: '说' } } }),
  )
  const events = await runOnce(goodConfig(), fakeFrameResponse(bytes))
  assert.equal(events.filter((e) => e.type === 'reasoning-delta').map((e) => e.text).join(''), '想')
  assert.equal(events.filter((e) => e.type === 'text-delta').map((e) => e.text).join(''), '说')
})

test('两个通道的 block 下标单调递增且互不干扰', async () => {
  const bytes = concat(
    frame({ mask: 'block.text', op: 'append', block: { text: { content: 'A' } } }),
    frame({ mask: 'block.think', op: 'append', block: { think: { content: 'B' } } }),
    frame({ mask: 'block.text', op: 'append', block: { text: { content: 'C' } } }),
  )
  const events = await runOnce(goodConfig(), fakeFrameResponse(bytes))
  const starts = events.filter((e) => e.type === 'block-start')
  assert.equal(starts.length, 2, '两个通道各开一次块')
  assert.ok(starts[1].index > starts[0].index, 'index 必须单调递增')
})

// ── 6. 工具调用走正文注入 ────────────────────────────────────────
test('⭐ 工具调用经正文解析器识别（没有原生 function calling）', async () => {
  // 模型按提示词约定吐一个调用块：它必须被 web-stream 的解析器捞出来。
  const callText = '```dsh-tool\n{"name":"read_file","arguments":{"path":"a.txt"}}\n```'
  const bytes = frame({ mask: 'block.text', op: 'append', block: { text: { content: callText } } })
  const events = await runOnce(goodConfig(), fakeFrameResponse(bytes))
  const call = events.find((e) => e.type === 'block-end' && e.block?.type === 'tool-call')
  assert.ok(call, '工具调用块必须被解析出来')
  assert.equal(call.block.name, 'read_file')
  assert.equal(call.block.arguments, '{"path":"a.txt"}')
  // 基座 ToolCallStreamFilter 会把围栏头尾（` ```dsh-tool\n ` / ` ``` `）留在正文里，
  // 这是**共享层**的既有行为（豆包同款），不是 Kimi provider 的缺陷。
  // 真正要钉住的是：调用的参数 JSON 绝不能泄漏进正文 —— 那会让模型把工具调用
  // 又当正文念一遍。
  const text = events.filter((e) => e.type === 'text-delta').map((e) => String(e.text)).join('')
  assert.equal(text.includes('read_file'), false, '工具名不该泄漏进正文')
  assert.equal(text.includes('"path"'), false, '工具参数不该泄漏进正文')
  assert.deepEqual(events.find((e) => e.type === 'finish').reason, { kind: 'tool-calls' })
})

test('modelInfo 如实声明 caps：tools=false，context/efforts 齐全', () => {
  const handle = createKimiWebHandle({ readConfig: () => goodConfig(), fetch: async () => ({}) })
  const { model } = handle.prepareCall(KIMI_PROVIDER, 'kimi-k2')
  assert.equal(model.provider, KIMI_PROVIDER)
  assert.equal(model.inputModalities.length, 1)
  assert.equal(model.inputModalities[0], 'text')
  assert.ok(model.context.contextWindow > 0)
  assert.ok(model.defaultMaxTokens > 0)
  assert.equal(model.systemPromptUpdate, 'in-history')
  assert.equal(model.toolUpdate, 'in-history')
  // 没有原生 function calling ⇒ 这条必须在注册表的 caps 里是 false。
  // （modelInfo 不带 caps，caps 在 web-providers.ts 登记，见 check-bundle。）
  assert.ok(Array.isArray(model.reasoning.efforts))
  assert.ok(model.reasoning.efforts.some((e) => e.id === 'on'))
  assert.ok(model.reasoning.efforts.some((e) => e.id === 'off'))
})

// ── 7. 非帧流与错误分档 ──────────────────────────────────────────
test('⭐ 200 但返回 HTML（风控拦截）要识别成 401，不能当帧解析', async () => {
  const handle = createKimiWebHandle({
    readConfig: () => goodConfig(),
    fetch: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'text/html; charset=utf-8' },
      body: bodyFrom(new TextEncoder().encode('<html>blocked</html>')),
      async text() {
        return '<html>blocked</html>'
      },
    }),
  })
  const { stream } = handle.prepareCall(KIMI_PROVIDER, 'kimi-k2')
  let caught = null
  try {
    await collect(stream({ messages: [{ role: 'user', content: 'x' }] }))
  } catch (err) {
    caught = err
  }
  assert.ok(caught instanceof KimiWebError, '必须抛 KimiWebError')
  assert.equal(caught.status, 401, '风控拦截要能触发故障转移')
  assert.equal(isFailoverError(caught), true)
})

test('错误分档：401/403→401，429→429，500 原样，网络错误 status=0', async () => {
  const cases = [
    [fakeErrorResponse(401, '{"error":"login required"}'), 401],
    [fakeErrorResponse(403, 'forbidden'), 401],
    [fakeErrorResponse(429, 'too many requests'), 429],
    [fakeErrorResponse(503, 'service unavailable'), 503],
    [fakeErrorResponse(400, 'bad request'), 400],
  ]
  for (const [response, expected] of cases) {
    const handle = createKimiWebHandle({ readConfig: () => goodConfig(), fetch: async () => response })
    const { stream } = handle.prepareCall(KIMI_PROVIDER, 'kimi-k2')
    let caught = null
    try {
      await collect(stream({ messages: [{ role: 'user', content: 'x' }] }))
    } catch (err) {
      caught = err
    }
    assert.ok(caught instanceof KimiWebError, `status ${response.status} 必须抛 KimiWebError`)
    assert.equal(caught.status, expected, `status ${response.status} 应归为 ${expected}`)
    assert.equal(caught.message.includes(SECRET_COOKIE), false, '错误文案不得回显 cookie')
  }
})

test('网络错误（fetch 抛）⇒ status=0，不触发故障转移', async () => {
  const handle = createKimiWebHandle({
    readConfig: () => goodConfig(),
    fetch: async () => {
      throw new Error('ECONNRESET')
    },
  })
  const { stream } = handle.prepareCall(KIMI_PROVIDER, 'kimi-k2')
  let caught = null
  try {
    await collect(stream({ messages: [{ role: 'user', content: 'x' }] }))
  } catch (err) {
    caught = err
  }
  assert.ok(caught instanceof KimiWebError)
  assert.equal(caught.status, 0)
  assert.equal(isFailoverError(caught), false, '断网不该被当成"换一家就好"')
})

test('额度类文案判 429（可转移）', async () => {
  const handle = createKimiWebHandle({
    readConfig: () => goodConfig(),
    fetch: async () => fakeErrorResponse(400, '{"message":"今日额度已用完"}'),
  })
  const { stream } = handle.prepareCall(KIMI_PROVIDER, 'kimi-k2')
  let caught = null
  try {
    await collect(stream({ messages: [{ role: 'user', content: 'x' }] }))
  } catch (err) {
    caught = err
  }
  assert.equal(caught.status, 429)
  assert.equal(isFailoverError(caught), true)
})

// ── 8. 反向验证 ──────────────────────────────────────────────────
test('⭐ 反向验证：注入的 fetch 真的被调用（没固化 globalThis.fetch）', async () => {
  let called = 0
  let seenUrl = ''
  const handle = createKimiWebHandle({
    readConfig: () => goodConfig(),
    fetch: async (url) => {
      called += 1
      seenUrl = String(url)
      return fakeFrameResponse(frame({ mask: 'block.text', op: 'append', block: { text: { content: 'ok' } } }))
    },
  })
  const { stream } = handle.prepareCall(KIMI_PROVIDER, 'kimi-k2')
  await collect(stream({ messages: [{ role: 'user', content: 'x' }] }))
  assert.equal(called, 1, '注入的 fetch 必须被调用一次')
  assert.ok(seenUrl.endsWith(KIMI_CHAT_PATH), `必须打到 ${KIMI_CHAT_PATH}，实际 ${seenUrl}`)
})

test('⭐ 反向验证：把 globalThis.fetch 换掉也能生效（证明是现取不是固化）', async () => {
  const original = globalThis.fetch
  let called = 0
  globalThis.fetch = async () => {
    called += 1
    return fakeFrameResponse(frame({ mask: 'block.text', op: 'append', block: { text: { content: 'g' } } }))
  }
  try {
    // 不传 fetch ⇒ 走 globalThis.fetch。
    const handle = createKimiWebHandle({ readConfig: () => goodConfig() })
    const { stream } = handle.prepareCall(KIMI_PROVIDER, 'kimi-k2')
    const events = await collect(stream({ messages: [{ role: 'user', content: 'x' }] }))
    assert.equal(called, 1)
    assert.equal(events.filter((e) => e.type === 'text-delta').map((e) => e.text).join(''), 'g')
  } finally {
    globalThis.fetch = original
  }
})

test('⭐ 反向验证：cookie 只进请求头，绝不进 logger 文案', async () => {
  const logs = []
  const handle = createKimiWebHandle({
    readConfig: () => goodConfig(),
    fetch: async () =>
      fakeFrameResponse(
        concat(
          frame({ mask: 'block.text', op: 'append', block: { text: { content: 'A' } } }),
          frame({ mask: 'block.text', op: 'set', block: { text: { content: 'Z' } } }),
        ),
      ),
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
  })
  const { stream } = handle.prepareCall(KIMI_PROVIDER, 'kimi-k2')
  await collect(stream({ messages: [{ role: 'user', content: 'x' }] }))
  assert.ok(logs.length > 0, '应有日志（证明 logger 真的接线了）')
  for (const line of logs) {
    assert.equal(String(line).includes(SECRET_COOKIE), false, '日志里不得出现 cookie')
  }
})

// ── 9. 配置读取 ──────────────────────────────────────────────────
test('缺配置文件 ⇒ 401，且文案指明期望的写法', () => {
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = 'Z:\\__no_such_dir__\\__kimi_test__'
  try {
    let caught = null
    try {
      readKimiWebConfig()
    } catch (err) {
      caught = err
    }
    // 缺文件时 readConfigJson 先抛基类 ProviderConfigError（KimiWebError 的父类），
    // 两者都带 status=401 ⇒ 故障转移判据一致。断言父类即可，别钉死子类。
    assert.ok(caught instanceof ProviderConfigError, '缺配置必须抛 ProviderConfigError 或其子类')
    assert.equal(caught.status, 401, '缺登录态相当于这家用不了')
    assert.equal(isFailoverError(caught), true)
    assert.ok(caught.message.includes('kimi-auth'), '要告诉用户贴哪个 cookie')
    assert.ok(caught.message.includes(KIMI_CONFIG_FILE), '要给出文件名')
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
  }
})

test('配置路径落在 web-login 目录下', () => {
  assert.ok(kimiConfigPath().includes(KIMI_CONFIG_FILE))
  assert.ok(kimiConfigPath().includes('web-login'), '统一落在 <DSH_HOME>/web-login/')
})

// ── 10. 公共前缀工具（emoji / 代理对）────────────────────────────
test('commonPrefixLength / textAfterCommonPrefix 按码点切，不切坏 emoji', () => {
  const a = '你好🌍'
  const b = '你好🌍呀'
  const common = commonPrefixLength(a, b)
  assert.equal(common, 3, '按码点算，emoji 只占一个')
  assert.equal(textAfterCommonPrefix(b, common), '呀')
  // 若按 UTF-16 码元切，🌍 会被从中间切断变成乱码；这里断言没有半个代理对。
  const cut = textAfterCommonPrefix(b, 3)
  assert.equal([...cut].length, 1)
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
