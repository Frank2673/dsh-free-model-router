/**
 * 官方 DeepSeek API provider 回归（P1 Task 5）。
 *
 * 全部用依赖注入的假 fetch / 假 readConfig，不依赖任何真实 Key、账号或网络。
 * 覆盖：
 *  1. 配置读取：缺文件 / 空 key → 401 语义（可故障转移），文案绝不回显 key；
 *  2. messages 映射：system / user / assistant+tool-calls / tool 返回 → 原生 messages；
 *  3. tools 映射：DSH ToolSchemaLike → OpenAI function（含已是 function 形状）；
 *  4. model 白名单：白名单内沿用、否则回落配置默认；
 *  5. SSE 解析：文本 + reasoning + 工具分片累积 + usage + finish(kind)；
 *  6. 错误 status：401/429/额度文案透传给 router-core.isFailoverError；网络错误不误判；
 *  7. ⭐反向验证：注入的 fetch 真的被调用（证明没在模块加载时固化 globalThis.fetch），
 *     且 apiKey 只进请求头、绝不进 logger 文案。
 *
 * harness 形态同 check-router-core.mjs：登记后串行 await，避免 async 假绿。
 * 用法: node tests/check-official-api.mjs
 */
import assert from 'node:assert/strict'
import { isFailoverError } from '../src/router-core.ts'
import {
  createOfficialApiHandle,
  readOfficialApiConfig,
  officialApiConfigPath,
  OFFICIAL_API_CONFIG_FILE,
  DEFAULT_OFFICIAL_BASE_URL,
  OfficialApiError,
} from '../src/official-api.ts'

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

/** 默认假配置。key 用一个可识别的哨兵值，便于断言它绝不出现在日志里。 */
const SECRET = 'sk-sentinel-DO-NOT-LEAK-12345'
function goodConfig(overrides = {}) {
  return {
    apiKey: SECRET,
    baseUrl: DEFAULT_OFFICIAL_BASE_URL,
    model: 'deepseek-chat',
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

/** 记录调用与日志的假 fetch 工厂。 */
function fakeFetch(responder) {
  const calls = []
  const fn = async (url, init) => {
    calls.push([url, init])
    return responder(url, init, calls.length)
  }
  fn.calls = calls
  return fn
}

const okRes = (body) => ({ ok: true, status: 200, body })

// ── 配置读取 ──────────────────────────────────────────────────────────
test('配置路径落在 web-login 下的独立文件，不进 settings/credentials', () => {
  const p = officialApiConfigPath()
  assert.ok(p.endsWith(OFFICIAL_API_CONFIG_FILE), '路径应以 official-api.json 结尾')
  assert.ok(p.includes('web-login'), '应与网页端账号库同目录')
  assert.ok(!p.includes('settings'), '不应写进 settings')
})

// readOfficialApiConfig 走真实文件系统：用 DSH_HOME 指向临时空目录 ⇒ 缺文件。
test('缺配置文件 → OfficialApiError 401（可故障转移）且文案不含 key', () => {
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = `${process.cwd()}/.tmp-official-api-no-such-home`
  try {
    assert.throws(
      () => readOfficialApiConfig(),
      (err) => {
        assert.ok(err instanceof OfficialApiError)
        assert.equal(err.status, 401)
        assert.ok(!String(err.message).includes(SECRET))
        assert.ok(err.message.includes('未配置'))
        return true
      },
    )
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
  }
})

// ── messages / tools / model 映射 ──────────────────────────────────────
test('prepareCall：modelInfo 形状合法（harness 校验点）', async () => {
  const handle = createOfficialApiHandle({ readConfig: () => goodConfig(), fetch: fakeFetch(() => okRes(sseBody(''))) })
  const { model } = await handle.prepareCall('deepseek-official', 'deepseek-chat')
  assert.equal(model.provider, 'deepseek-official')
  assert.equal(model.id, 'deepseek-chat')
  assert.equal(model.systemPromptUpdate, 'in-history')
  assert.equal(model.toolUpdate, 'in-history')
  assert.deepEqual(model.inputModalities, ['text'])
  assert.ok(model.reasoning.efforts.length > 0)
  assert.ok(model.reasoning.defaultEffort)
})

test('请求体：system/user/assistant+tool_calls/tool 正确映射，model 白名单生效', async () => {
  let body
  const f = fakeFetch((url, init) => {
    body = JSON.parse(init.body)
    return okRes(sseBody(''))
  })
  const handle = createOfficialApiHandle({ readConfig: () => goodConfig(), fetch: f })
  const { stream } = await handle.prepareCall('deepseek-official', 'deepseek-reasoner')
  await collect(
    stream({
      model: 'deepseek-reasoner',
      system: '你是助手',
      messages: [
        { role: 'user', content: [{ type: 'text', text: '查天气' }] },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: '' },
            {
              type: 'tool-call',
              id: 'call_1',
              name: 'get_weather',
              arguments: '{"city":"上海"}',
            },
          ],
        },
        { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: '晴 25℃' }] },
      ],
      tools: [{ name: 'get_weather', description: '查天气', parameters: { type: 'object' } }],
    }),
  )
  assert.equal(body.model, 'deepseek-reasoner')
  assert.equal(body.stream, true)
  assert.deepEqual(body.messages[0], { role: 'system', content: '你是助手' })
  assert.deepEqual(body.messages[1], { role: 'user', content: '查天气' })
  assert.equal(body.messages[2].role, 'assistant')
  assert.equal(body.messages[2].tool_calls[0].id, 'call_1')
  assert.equal(body.messages[2].tool_calls[0].function.name, 'get_weather')
  assert.deepEqual(body.messages[3], {
    role: 'tool',
    tool_call_id: 'call_1',
    content: '晴 25℃',
  })
  assert.equal(body.tools[0].type, 'function')
  assert.equal(body.tools[0].function.name, 'get_weather')
})

test('请求体：非白名单 model 回落配置默认；已是 function 形状的工具不重复包裹', async () => {
  let body
  const f = fakeFetch((url, init) => {
    body = JSON.parse(init.body)
    return okRes(sseBody(''))
  })
  const handle = createOfficialApiHandle({
    readConfig: () => goodConfig({ model: 'deepseek-chat' }),
    fetch: f,
  })
  const { stream } = await handle.prepareCall('deepseek-official', 'something-else')
  await collect(
    stream({
      model: 'something-else',
      tools: [
        {
          type: 'function',
          function: { name: 'ping', description: 'd', parameters: { type: 'object' } },
        },
      ],
    }),
  )
  assert.equal(body.model, 'deepseek-chat', '非白名单 model 应回落配置默认')
  assert.equal(body.tools[0].function.name, 'ping')
  assert.equal(body.tools[0].type, 'function')
})

// ── SSE 解析 ──────────────────────────────────────────────────────────
test('SSE：文本 + reasoning + 工具分片累积 + usage + finish(tool-calls)', async () => {
  const frames = [
    'data: ' + JSON.stringify({ choices: [{ delta: { content: '你' } }] }) + '\n\n',
    'data: ' + JSON.stringify({ choices: [{ delta: { content: '好' } }] }) + '\n\n',
    'data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: '想想' } }] }) + '\n\n',
    'data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'f', arguments: '{"a":' } }] } }] }) + '\n\n',
    'data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] } }] }) + '\n\n',
    'data: ' + JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 5, completion_tokens_details: { reasoning_tokens: 3 } } }) + '\n\n',
    'data: [DONE]\n\n',
  ]
  const handle = createOfficialApiHandle({
    readConfig: () => goodConfig(),
    fetch: fakeFetch(() => okRes(sseBody(frames))),
  })
  const { stream } = await handle.prepareCall('deepseek-official', 'deepseek-chat')
  const events = await collect(stream({}))
  const types = events.map((e) => e.type)
  assert.ok(types.includes('block-start'))
  assert.ok(types.includes('text-delta'))
  assert.ok(types.includes('reasoning-delta'))
  assert.ok(types.includes('tool-call-delta'))
  assert.ok(types.includes('block-end'))
  assert.ok(types.includes('usage'))
  assert.ok(types.includes('finish'))

  const texts = events.filter((e) => e.type === 'text-delta').map((e) => e.text).join('')
  assert.equal(texts, '你好')
  const reasoning = events.filter((e) => e.type === 'reasoning-delta').map((e) => e.text).join('')
  assert.equal(reasoning, '想想')
  const end = events.find((e) => e.type === 'block-end' && e.block?.type === 'tool-call')
  assert.equal(end.block.id, 'c1')
  assert.equal(end.block.name, 'f')
  assert.equal(end.block.arguments, '{"a":1}', '工具参数分片应累积后统一输出')
  const usage = events.find((e) => e.type === 'usage')
  assert.equal(usage.usage.inputTokens, 10)
  assert.equal(usage.usage.outputTokens, 5)
  assert.equal(usage.usage.reasoningTokens, 3)
  const finish = events.find((e) => e.type === 'finish')
  assert.equal(finish.reason.kind, 'tool-calls')
})

test('SSE：纯文本收尾 finish(stop)，无工具块', async () => {
  const frames = [
    'data: ' + JSON.stringify({ choices: [{ delta: { content: 'hi' }, finish_reason: 'stop' }] }) + '\n\n',
    'data: [DONE]\n\n',
  ]
  const handle = createOfficialApiHandle({
    readConfig: () => goodConfig(),
    fetch: fakeFetch(() => okRes(sseBody(frames))),
  })
  const { stream } = await handle.prepareCall('deepseek-official', 'deepseek-chat')
  const events = await collect(stream({}))
  assert.equal(events.find((e) => e.type === 'finish').reason.kind, 'stop')
  assert.ok(!events.some((e) => e.type === 'block-end'))
})

// ── 错误 status 透传 ──────────────────────────────────────────────────
test('HTTP 401/429/额度文案 → isFailoverError 认得出', async () => {
  for (const [status, detail, expect] of [
    [401, 'unauthorized', true],
    [429, 'rate limited', true],
    [400, 'insufficient balance', true],
    [400, '额度不足', true],
    [500, 'internal error', false],
  ]) {
    const handle = createOfficialApiHandle({
      readConfig: () => goodConfig(),
      fetch: fakeFetch(() => ({
        ok: false,
        status,
        text: async () => detail,
      })),
    })
    const { stream } = await handle.prepareCall('deepseek-official', 'deepseek-chat')
    let caught
    try {
      await collect(stream({}))
    } catch (err) {
      caught = err
    }
    assert.ok(caught, `status=${status} 应抛错`)
    assert.equal(caught.status, status)
    assert.equal(isFailoverError(caught), expect, `status=${status} detail=${detail} 的转移判定`)
    if (status !== 500) assert.ok(!String(caught.message).includes(SECRET), '错误文案不含 key')
  }
})

test('网络错误 status=0 → 不误判为故障转移', async () => {
  const handle = createOfficialApiHandle({
    readConfig: () => goodConfig(),
    fetch: fakeFetch(() => {
      throw new Error('ECONNRESET')
    }),
  })
  const { stream } = await handle.prepareCall('deepseek-official', 'deepseek-chat')
  let caught
  try {
    await collect(stream({}))
  } catch (err) {
    caught = err
  }
  assert.ok(caught instanceof OfficialApiError)
  assert.equal(caught.status, 0)
  assert.equal(isFailoverError(caught), false, '断网不应被当成「换一家就好」')
})

// ── ⭐反向验证 ────────────────────────────────────────────────────────
test('反向验证：注入的 fetch 真被调用，且 apiKey 只进请求头不进日志', async () => {
  const f = fakeFetch(() => okRes(sseBody('')))
  const logs = []
  const handle = createOfficialApiHandle({
    readConfig: () => goodConfig(),
    fetch: f,
    logger: {
      info: (m) => logs.push(m),
      warn: (m) => logs.push(m),
    },
  })
  const { stream } = await handle.prepareCall('deepseek-official', 'deepseek-chat')
  await collect(stream({}))
  // 若实现把 fetch 固化在模块加载处，这里 calls 会是 0 —— 测试会红。
  assert.equal(f.calls.length, 1, '注入的 fetch 必须真的被调用一次')
  const [, init] = f.calls[0]
  assert.equal(init.headers.Authorization, `Bearer ${SECRET}`)
  assert.equal(JSON.stringify(init.headers).includes(SECRET), true, 'key 应在请求头里')
  assert.equal(JSON.stringify(logs).includes(SECRET), false, 'key 绝不进日志')
})

/**
 * ⭐ 反向验证（补）：`?? globalThis.fetch` 这条兜底路径。
 *
 * 上一版测试全都显式传了 deps.fetch，所以"工厂创建时把 fetch 固化下来"这个 bug
 * 不会被任何断言抓住（注入 bug 后仍然 10/10 —— 实测过）。
 * 这里改成：先建 handle（此时 globalThis.fetch 是占位 A）→ 再换成 B → 调用。
 * 固化写法会用 A（sendBody 记录到 wrongCalls），现取写法用 B。
 */
test('反向验证：不注入 fetch 时，每次现取 globalThis.fetch（不在建 handle 时固化）', async () => {
  const wrongCalls = []
  const rightCalls = []
  const originalFetch = globalThis.fetch
  const frame = (text) => [
    'data: ' + JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] }) + '\n\n',
    'data: [DONE]\n\n',
  ]
  try {
    // A：建 handle 时可见的 fetch —— 固化写法会记住它。
    globalThis.fetch = async (url, init) => {
      wrongCalls.push([url, init])
      return okRes(sseBody(frame('不该被用到')))
    }
    const handle = createOfficialApiHandle({ readConfig: () => goodConfig() })
    const { stream } = await handle.prepareCall('deepseek-official', 'deepseek-chat')

    // B：调用前替换。现取写法必须用这个。
    globalThis.fetch = async (url, init) => {
      rightCalls.push([url, init])
      return okRes(sseBody(frame('现取的 fetch 生效')))
    }

    const chunks = await collect(stream({}))
    assert.equal(wrongCalls.length, 0, '建 handle 之后替换的 fetch 必须生效（说明没有固化）')
    assert.equal(rightCalls.length, 1, '应调用调用时刻的 globalThis.fetch')
    const text = chunks
      .filter((c) => c.type === 'text-delta')
      .map((c) => c.text)
      .join('')
    assert.match(text, /现取的 fetch 生效/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

async function runAll() {  for (const [name, fn] of queue) {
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
