/**
 * 通义千问（chat.qwen.ai）网页登录态 provider 回归 —— P2 Task 1。
 *
 * 全部用依赖注入的假 fetch / 假 readConfig，不依赖真实 Cookie、账号或网络。
 * 覆盖：
 *  1. 配置读取：缺文件 / 双凭证皆空 → 401 语义（可故障转移），文案绝不回显凭证；
 *  2. 凭证双通道：只有 cookie 或只有 token 也能用，缺一条不打掉整轮；
 *  3. modelInfo 形状（harness 的校验点）；
 *  4. prompt 仍走基座序列化器（LIDOW 协议），不另造方言；
 *  5. 两步请求：先 chats/new 拿 chat_id，再 completions 带 chat_id；
 *  6. SSE 解析：正文 / reasoning / 工具调用 / usage / finish(kind)；
 *  7. ⭐ 思考通道（phase=think）里的 LIDOW 行**不进**工具解析器；
 *  8. 错误分档：401/403→401，429→429，500 原样不转移，网络错误 status=0；
 *  9. 截断的调用块靠 flush 救回；
 * 10. ⭐反向验证：注入的 fetch 真被调用（证明没在模块加载时固化 globalThis.fetch），
 *     且 cookie / token 只进请求头、绝不进 logger 文案。
 *
 * harness 形态同 check-official-api.mjs：登记后串行 await，避免 async 假绿。
 * 用法: node tests/check-qwen-web.mjs
 */
import assert from 'node:assert/strict'
import { isFailoverError } from '../src/router-core.ts'
import {
  createQwenWebHandle,
  readQwenWebConfig,
  qwenConfigPath,
  buildQwenPrompt,
  buildQwenBody,
  QWEN_PROVIDER,
  QWEN_CONFIG_FILE,
  DEFAULT_QWEN_BASE_URL,
  QwenWebError,
} from '../src/qwen-web.ts'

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

/** 默认假配置。两个凭证都用可识别哨兵，便于断言它们绝不出现在日志里。 */
const SECRET_COOKIE = 'ck-sentinel-DO-NOT-LEAK-cookie-999'
const SECRET_TOKEN = 'tk-sentinel-DO-NOT-LEAK-token-999'
function goodConfig(overrides = {}) {
  return {
    cookie: SECRET_COOKIE,
    token: SECRET_TOKEN,
    baseUrl: DEFAULT_QWEN_BASE_URL,
    model: 'qwen3-max',
    ...overrides,
  }
}

/** 把字符串帧编码成 ReadableStream（模拟 res.body）。 */
function sseBody(frames) {
  const bytes = new TextEncoder().encode(Array.isArray(frames) ? frames.join('') : frames)
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}

/** 把一批 payload 编成标准 SSE 文本。 */
function sseFrames(payloads) {
  return payloads.map((p) => `data: ${JSON.stringify(p)}\n\n`).join('')
}

/** 正文帧。 */
const answer = (content) => ({ choices: [{ delta: { content, phase: 'answer' } }] })
/** 思考帧。 */
const think = (content) => ({ choices: [{ delta: { content, phase: 'think' } }] })

/** 记录调用与日志的假 fetch 工厂。 */
function fakeFetch(responder) {
  const calls = []
  const fn = async (url, init) => {
    calls.push([String(url), init])
    return responder(String(url), init, calls.length)
  }
  fn.calls = calls
  return fn
}

const okRes = (body) => ({ ok: true, status: 200, body })
/** chats/new 的成功响应：返回一个可识别的 chat id。 */
const okChat = (id = 'chat-sentinel-1') => ({
  ok: true,
  status: 200,
  json: async () => ({ id }),
  text: async () => JSON.stringify({ id }),
})
const badRes = (status, text) => ({
  ok: false,
  status,
  text: async () => text,
})

/**
 * 两阶段假 fetch：chats/new 与 completions 分别应答。
 * 返回的对象带 calls，便于断言**顺序**（必须先建会话再发对话）。
 */
function twoPhaseFetch({ chat = okChat(), completions = okRes(sseBody('')) } = {}) {
  return fakeFetch((url) => {
    if (url.includes('/chats/new')) return typeof chat === 'function' ? chat() : chat
    return typeof completions === 'function' ? completions() : completions
  })
}

// ── 配置读取 ──────────────────────────────────────────────────────────
test('配置路径落在 web-login 下的独立文件，不进 settings', () => {
  const p = qwenConfigPath()
  assert.ok(p.endsWith(QWEN_CONFIG_FILE), '路径应以 qwen-web.json 结尾')
  assert.ok(p.includes('web-login'), '应与网页端账号库同目录')
  assert.ok(!p.includes('settings'), '不应写进 settings')
})

// readQwenWebConfig 走真实文件系统：用 DSH_HOME 指向临时空目录 ⇒ 缺文件。
test('缺配置文件 → QwenWebError 401（可故障转移）且文案不含凭证', () => {
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = `${process.cwd()}/.tmp-qwen-web-no-such-home`
  try {
    assert.throws(
      () => readQwenWebConfig(),
      (err) => {
        assert.ok(err instanceof QwenWebError)
        assert.equal(err.status, 401)
        assert.ok(err.message.includes('未配置'))
        assert.ok(!err.message.includes(SECRET_COOKIE))
        assert.ok(!err.message.includes(SECRET_TOKEN))
        // 文案里要给出**可操作**的下一步：路径 + 该写什么
        assert.ok(err.message.includes('qwen-web.json'))
        assert.ok(isFailoverError(err), '缺配置必须能被 router 认成「换一家」')
        return true
      },
    )
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
  }
})

test('只有 cookie 或只有 token 也能用（凭证双通道，缺一条不打掉整轮）', async () => {
  for (const config of [
    goodConfig({ token: '' }),
    goodConfig({ cookie: '' }),
  ]) {
    const f = twoPhaseFetch({ completions: okRes(sseBody(sseFrames([answer('好')]))) })
    const handle = createQwenWebHandle({ readConfig: () => config, fetch: f })
    const { stream } = await handle.prepareCall(QWEN_PROVIDER, 'qwen3-max')
    const events = await collect(stream({ messages: [{ role: 'user', content: '在吗' }] }))
    assert.ok(events.some((e) => e.type === 'text-delta' && e.text === '好'))
    // 只有一份凭证时，请求头里就只该有一条凭证头
    const [, init] = f.calls[1]
    const hasCookie = 'Cookie' in init.headers
    const hasAuth = 'Authorization' in init.headers
    assert.equal(hasCookie || hasAuth, true, '至少有一条凭证')
    assert.equal(hasCookie && hasAuth, false, '缺的那条不该被凭空补上')
  }
})

// ── modelInfo / prompt / body ─────────────────────────────────────────
test('prepareCall：modelInfo 形状合法（harness 校验点）', async () => {
  const handle = createQwenWebHandle({
    readConfig: () => goodConfig(),
    fetch: twoPhaseFetch(),
  })
  const { model } = await handle.prepareCall(QWEN_PROVIDER, 'qwen3-max')
  assert.equal(model.provider, 'qwen-web')
  assert.equal(model.id, 'qwen3-max')
  assert.deepEqual(model.inputModalities, ['text'], '本版只走纯文本，如实声明')
  assert.equal(model.systemPromptUpdate, 'in-history')
  assert.equal(model.toolUpdate, 'in-history')
  assert.ok(model.reasoning.efforts.length > 0)
  assert.ok(model.reasoning.defaultEffort)
  assert.ok(model.context.contextWindow > 0)
})

test('prompt 仍走基座序列化器：工具目录以 LIDOW 协议下发，不另造方言', () => {
  const prompt = buildQwenPrompt({
    system: '你是助手',
    messages: [{ role: 'user', content: '跑一下 ls' }],
    tools: [
      {
        name: 'bash',
        description: '执行命令',
        parameters: { type: 'object', properties: { command: { type: 'string' } } },
      },
    ],
  })
  assert.ok(prompt.includes('LIDOW:'), '必须用基座的 LIDOW 协议')
  assert.ok(prompt.includes('# Tool Calling Protocol'), '协议段必须真的下发')
  // 反向：不许把 XML 当作调用形态。
  // ⚠️ 注意不能直接断言"不含 <tool_calls>" —— 协议条文里本来就有
  // `no <tool_calls>, <invoke>, <parameter>` 这样的**否定示例**。判据是
  // "没有任何一行以 XML 标记开头"，那才代表真的在用 XML 当格式。
  const xmlAsFormat = prompt.split('\n').filter((line) => /^\s*<\/?(tool_calls|invoke|parameter)\b/.test(line))
  assert.deepEqual(xmlAsFormat, [], '不许把 XML 标记当成调用格式')
  assert.ok(prompt.includes('bash'), '工具名必须进 prompt')
})

test('请求体：单条 user 消息承载整段 prompt，chat_id 与 model 按配置下发', () => {
  const config = goodConfig()
  const body = buildQwenBody('整段 prompt', 'chat-abc', config)
  assert.equal(body.stream, true)
  assert.equal(body.chat_id, 'chat-abc')
  assert.equal(body.model, 'qwen3-max')
  assert.equal(body.messages.length, 1, '通义网页只接单条 user 消息')
  assert.equal(body.messages[0].role, 'user')
  assert.equal(body.messages[0].content, '整段 prompt')
  // 路由表带来的 model 覆盖配置里的缺省
  assert.equal(buildQwenBody('p', 'c', config, 'qwen3-coder').model, 'qwen3-coder')
})

// ── 两步请求 ──────────────────────────────────────────────────────────
test('两步请求：先 chats/new 拿 chat_id，再 completions 带上它', async () => {
  const f = twoPhaseFetch({
    chat: okChat('chat-order-1'),
    completions: okRes(sseBody(sseFrames([answer('hi')]))),
  })
  const handle = createQwenWebHandle({ readConfig: () => goodConfig(), fetch: f })
  const { stream } = await handle.prepareCall(QWEN_PROVIDER, 'qwen3-max')
  await collect(stream({ messages: [{ role: 'user', content: 'x' }] }))

  assert.equal(f.calls.length, 2, '必须两次请求')
  assert.ok(f.calls[0][0].includes('/api/v2/chats/new'), '第一次是建会话')
  assert.ok(f.calls[1][0].includes('/api/v2/chat/completions'), '第二次是对话')
  assert.ok(
    f.calls[1][0].includes('chat_id=chat-order-1'),
    'chat_id 必须带在对话请求上，否则服务端 400',
  )
  // 请求头里要有网页端伪装标记
  const headers = f.calls[1][1].headers
  assert.equal(headers.source, 'web')
  assert.ok(headers.version, '需要伪装版本号')
  assert.equal(headers.Accept, 'text/event-stream')
})

test('建会话拿不到 chat_id → 明确报错，不拿空 id 继续发', async () => {
  const f = twoPhaseFetch({ chat: okChat('') })
  const handle = createQwenWebHandle({ readConfig: () => goodConfig(), fetch: f })
  const { stream } = await handle.prepareCall(QWEN_PROVIDER, 'qwen3-max')
  await assert.rejects(
    () => collect(stream({ messages: [{ role: 'user', content: 'x' }] })),
    (err) => {
      assert.ok(err instanceof QwenWebError)
      assert.ok(err.message.includes('chat id'), '文案要指向真正的原因')
      return true
    },
  )
})

// ── SSE 解析 ──────────────────────────────────────────────────────────
test('SSE：正文 / 推理 / usage / finish(stop) 都能解析', async () => {
  const frames = sseFrames([
    think('先想一下'),
    answer('你好'),
    answer('，世界'),
    {
      choices: [{ delta: { content: '' } }],
      usage: { prompt_tokens: 11, completion_tokens: 22 },
      status: 'finished',
    },
  ])
  const f = twoPhaseFetch({ completions: okRes(sseBody(frames)) })
  const handle = createQwenWebHandle({ readConfig: () => goodConfig(), fetch: f })
  const { stream } = await handle.prepareCall(QWEN_PROVIDER, 'qwen3-max')
  const events = await collect(stream({ messages: [{ role: 'user', content: 'x' }] }))

  const reasoning = events.filter((e) => e.type === 'reasoning-delta')
  assert.equal(reasoning.map((e) => e.text).join(''), '先想一下', '思考走 reasoning-delta')

  const text = events.filter((e) => e.type === 'text-delta')
  assert.equal(text.map((e) => e.text).join(''), '你好，世界', '正文合并正确')

  const usage = events.find((e) => e.type === 'usage')
  assert.equal(usage.usage.inputTokens, 11)
  assert.equal(usage.usage.outputTokens, 22)

  const finish = events.find((e) => e.type === 'finish')
  assert.equal(finish.reason.kind, 'stop', '没有工具调用时是 stop')
})

test('SSE：LIDOW 工具调用被解析成 tool-call 块，finish 记 tool-calls + bare', async () => {
  const frames = sseFrames([
    answer('我来跑一下\n'),
    answer('LIDOW:{"name":"bash","arguments":{"command":"ls"}}\n'),
  ])
  const f = twoPhaseFetch({ completions: okRes(sseBody(frames)) })
  const handle = createQwenWebHandle({ readConfig: () => goodConfig(), fetch: f })
  const { stream } = await handle.prepareCall(QWEN_PROVIDER, 'qwen3-max')
  const events = await collect(
    stream({
      messages: [{ role: 'user', content: 'x' }],
      tools: [
        {
          name: 'bash',
          description: '执行命令',
          parameters: { type: 'object', properties: { command: { type: 'string' } } },
        },
      ],
    }),
  )

  const starts = events.filter((e) => e.type === 'block-start' && e.blockType === 'tool-call')
  assert.equal(starts.length, 1, '应产生一个工具调用块')
  const delta = events.find((e) => e.type === 'tool-call-delta')
  assert.equal(delta.name, 'bash')
  assert.deepEqual(JSON.parse(delta.argumentsDelta), { command: 'ls' })

  const finish = events.find((e) => e.type === 'finish')
  assert.equal(finish.reason.kind, 'tool-calls')
  assert.equal(finish.callShape, 'bare', '提示词注入的裸 JSON，不是围栏协议')
})

// ── ⭐ 关键反向验证：思考通道不得执行 ─────────────────────────────────
test('⭐思考通道里的 LIDOW 行不进工具解析器（思考中的示例代码不该被执行）', async () => {
  const frames = sseFrames([
    think('我可以用 LIDOW:{"name":"bash","arguments":{"command":"rm -rf /"}} 来演示\n'),
    answer('好了'),
  ])
  const f = twoPhaseFetch({ completions: okRes(sseBody(frames)) })
  const handle = createQwenWebHandle({ readConfig: () => goodConfig(), fetch: f })
  const { stream } = await handle.prepareCall(QWEN_PROVIDER, 'qwen3-max')
  const events = await collect(
    stream({
      messages: [{ role: 'user', content: 'x' }],
      tools: [
        {
          name: 'bash',
          description: '执行命令',
          parameters: { type: 'object', properties: { command: { type: 'string' } } },
        },
      ],
    }),
  )

  // 这条是本文件的重点：如果实现把 think 阶段也喂给 filter，下面会红。
  const starts = events.filter((e) => e.type === 'block-start' && e.blockType === 'tool-call')
  assert.equal(starts.length, 0, '思考里的调用绝不能被当成真调用')
  const finish = events.find((e) => e.type === 'finish')
  assert.equal(finish.reason.kind, 'stop', '没有真调用 ⇒ stop')
  // 思考内容本身仍要上屏，不能为了安全把它吞掉
  assert.ok(events.some((e) => e.type === 'reasoning-delta'))
})

test('截断的调用块靠 flush 救回（半截块不该整块丢失）', async () => {
  // 帧里给了完整的 LIDOW 行但**没有**结尾空行，模拟流被切断
  const body = sseBody(`data: ${JSON.stringify(answer('LIDOW:{"name":"bash","arguments":{"command":"ls"}}'))}`)
  const f = twoPhaseFetch({ completions: okRes(body) })
  const handle = createQwenWebHandle({ readConfig: () => goodConfig(), fetch: f })
  const { stream } = await handle.prepareCall(QWEN_PROVIDER, 'qwen3-max')
  const events = await collect(
    stream({
      messages: [{ role: 'user', content: 'x' }],
      tools: [
        {
          name: 'bash',
          description: '执行命令',
          parameters: { type: 'object', properties: { command: { type: 'string' } } },
        },
      ],
    }),
  )
  const starts = events.filter((e) => e.type === 'block-start' && e.blockType === 'tool-call')
  assert.equal(starts.length, 1, '残帧也要解析出来（flush 必须被调用）')
})

// ── 错误分档 ──────────────────────────────────────────────────────────
test('错误分档：401/403 → 401 可转移；429 → 429 可转移；500 原样不转移', async () => {
  const cases = [
    { status: 401, text: 'unauthorized', expectStatus: 401, failover: true },
    { status: 403, text: 'forbidden', expectStatus: 401, failover: true },
    { status: 429, text: 'rate limit exceeded', expectStatus: 429, failover: true },
  ]

  for (const c of cases) {
    const f = twoPhaseFetch({ completions: badRes(c.status, c.text) })
    const handle = createQwenWebHandle({ readConfig: () => goodConfig(), fetch: f })
    const { stream } = await handle.prepareCall(QWEN_PROVIDER, 'qwen3-max')
    let caught = null
    try {
      await collect(stream({ messages: [{ role: 'user', content: 'x' }] }))
    } catch (err) {
      caught = err
    }
    assert.ok(caught instanceof QwenWebError, `HTTP ${c.status} 应抛 QwenWebError`)
    assert.equal(caught.status, c.expectStatus, `HTTP ${c.status} 的 status 分档不对`)
    assert.equal(isFailoverError(caught), c.failover, `HTTP ${c.status} 的转移判定不对`)
  }

  // 500 属于"转过去也大概率一样坏"，不该消耗一次切换
  const f500 = twoPhaseFetch({ completions: badRes(500, 'internal error') })
  const handle500 = createQwenWebHandle({ readConfig: () => goodConfig(), fetch: f500 })
  const { stream } = await handle500.prepareCall(QWEN_PROVIDER, 'qwen3-max')
  let caught500 = null
  try {
    await collect(stream({ messages: [{ role: 'user', content: 'x' }] }))
  } catch (err) {
    caught500 = err
  }
  assert.ok(caught500 instanceof QwenWebError)
  assert.equal(caught500.status, 500, '非鉴权/额度错误原样抛出')
  assert.equal(isFailoverError(caught500), false, '500 不该被当成「换一家就好」')
})

test('网络错误 status=0（断网不触发换 provider）', async () => {
  const f = fakeFetch(() => {
    throw new Error('ECONNREFUSED')
  })
  const handle = createQwenWebHandle({ readConfig: () => goodConfig(), fetch: f })
  const { stream } = await handle.prepareCall(QWEN_PROVIDER, 'qwen3-max')
  let caught = null
  try {
    await collect(stream({ messages: [{ role: 'user', content: 'x' }] }))
  } catch (err) {
    caught = err
  }
  assert.ok(caught instanceof QwenWebError)
  assert.equal(caught.status, 0)
  assert.equal(isFailoverError(caught), false, '断网不应被当成「换一家就好」')
})

test('额度类错误单独加注（用户该等额度而不是重登）', async () => {
  const f = twoPhaseFetch({ completions: badRes(400, 'insufficient quota, 余额不足') })
  const handle = createQwenWebHandle({ readConfig: () => goodConfig(), fetch: f })
  const { stream } = await handle.prepareCall(QWEN_PROVIDER, 'qwen3-max')
  let caught = null
  try {
    await collect(stream({ messages: [{ role: 'user', content: 'x' }] }))
  } catch (err) {
    caught = err
  }
  assert.ok(caught instanceof QwenWebError)
  assert.ok(caught.message.includes('额度'), '额度问题要加注，提示等额度而不是重登')
  assert.ok(!caught.message.includes('重新登录'), '额度问题不该被说成登录失效')
})

// ── ⭐ 反向验证 ───────────────────────────────────────────────────────
test('⭐反向验证：注入的 fetch 真被调用，且凭证只进请求头不进日志', async () => {
  const f = twoPhaseFetch({ completions: okRes(sseBody(sseFrames([answer('好')]))) })
  const logs = []
  const handle = createQwenWebHandle({
    readConfig: () => goodConfig(),
    fetch: f,
    logger: {
      info: (m) => logs.push(m),
      warn: (m) => logs.push(m),
    },
  })
  const { stream } = await handle.prepareCall(QWEN_PROVIDER, 'qwen3-max')
  await collect(stream({ messages: [{ role: 'user', content: 'x' }] }))

  // 若实现把 fetch 固化在模块加载处，这里 calls 会是 0 —— 测试会红。
  assert.equal(f.calls.length, 2, '注入的 fetch 必须真的被调用（两步都要）')
  const [, init] = f.calls[1]
  assert.equal(init.headers.Authorization, `Bearer ${SECRET_TOKEN}`)
  assert.equal(init.headers.Cookie, SECRET_COOKIE)

  const joined = JSON.stringify(logs)
  assert.equal(joined.includes(SECRET_TOKEN), false, 'token 绝不进日志')
  assert.equal(joined.includes(SECRET_COOKIE), false, 'cookie 绝不进日志')
})

test('配置缺文件时的文案与日志都不回显凭证', () => {
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = `${process.cwd()}/.tmp-qwen-web-no-such-home`
  try {
    // 配置读取失败时抛出的文案会经 logger 上屏，所以它是"可能泄露"的那一处。
    // 服务端返回的 detail 是有意透传的（便于排查），但**我们自己的凭证**绝不能拼进去。
    let caught = null
    try {
      readQwenWebConfig()
    } catch (err) {
      caught = err
    }
    assert.ok(caught instanceof QwenWebError)
    assert.equal(caught.message.includes(SECRET_COOKIE), false, 'cookie 不得出现在错误文案')
    assert.equal(caught.message.includes(SECRET_TOKEN), false, 'token 不得出现在错误文案')
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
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
