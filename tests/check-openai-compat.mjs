/**
 * OpenAI-compatible 协议层回归（P2 Task 2）。
 *
 * 这一层是「新接一家 API = 只写配置」的前提，所以断言全部压在**协议细节**上：
 * 任何一条抄错，现象都是"服务端 400 但看不出哪错"。覆盖：
 *  1. blockText：字符串 / blocks / 非文本块 / 非法入参；
 *  2. toOpenAiTool：两种入参形状、无名丢弃、缺 parameters 补默认；
 *  3. toOpenAiMessages：developer→system 折并、tool 的 tool_call_id、assistant 的
 *     arguments **必须是字符串**（对象直接塞会 400）、空 tool 输出补占位；
 *  4. buildOpenAiChatBody：白名单命中/落空、空白名单=不设限、extra 的 undefined 要剔除、
 *     ⭐不下发 reasoningEffort（带上去官方 API 直接 400）；
 *  5. parseOpenAiCompatSse：文本/推理各只开一个块、工具分片按 index 累积并在收尾统一
 *     block-end、usage 归一、finish.kind 与 callShape；
 *  6. describeHttpFailure：只有**确认**额度问题才加「额度」二字（否则 400 会被误判成换家）。
 *
 * 用法: node tests/check-openai-compat.mjs
 */
import assert from 'node:assert/strict'
import {
  blockText,
  buildOpenAiChatBody,
  describeHttpFailure,
  parseOpenAiCompatSse,
  toOpenAiMessages,
  toOpenAiTool,
} from '../src/openai-compat.ts'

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

/** 造一个 OpenAI 风格的 SSE 帧。 */
const frame = (delta, extra = {}) =>
  `data: ${JSON.stringify({ choices: [{ delta, ...extra }] })}\n\n`

// ── blockText ─────────────────────────────────────────────────────────
test('blockText：字符串原样、blocks 只取 text 类型、其余给空串', () => {
  assert.equal(blockText('hi'), 'hi')
  assert.equal(
    blockText([
      { type: 'text', text: 'a' },
      { type: 'image', url: 'x' },
      { type: 'text', text: 'b' },
    ]),
    'ab',
    '图片块要忽略，别把 URL 当正文',
  )
  assert.equal(blockText(null), '')
  assert.equal(blockText(123), '')
  assert.equal(blockText([{ type: 'text' }]), '', 'text 字段不是字符串要跳过')
})

// ── toOpenAiTool ──────────────────────────────────────────────────────
test('toOpenAiTool：两种形状都认，缺 parameters 补 object 默认', () => {
  const nested = toOpenAiTool({
    type: 'function',
    function: { name: 'a', description: 'd', parameters: { type: 'object' } },
  })
  assert.equal(nested.function.name, 'a')
  assert.equal(nested.function.description, 'd')

  const flat = toOpenAiTool({ name: 'b', description: 'e' })
  assert.equal(flat.type, 'function')
  assert.equal(flat.function.name, 'b')
  assert.deepEqual(flat.function.parameters, { type: 'object', properties: {} }, '缺参数要补默认')

  assert.equal(toOpenAiTool(null), null)
  assert.equal(toOpenAiTool({}), null, '无名丢弃')
  assert.equal(toOpenAiTool({ type: 'function', function: {} }), null, '嵌套无名也要丢')
})

// ── toOpenAiMessages ──────────────────────────────────────────────────
test('toOpenAiMessages：system 前置、developer 折成 system、空 system 丢弃', () => {
  const out = toOpenAiMessages({
    system: 'SYS',
    messages: [
      { role: 'developer', content: 'DEV' },
      { role: 'developer', content: '   ' },
      { role: 'user', content: 'U' },
    ],
  })
  assert.deepEqual(
    out.map((m) => [m.role, m.content]),
    [
      ['system', 'SYS'],
      ['system', 'DEV'],
      ['user', 'U'],
    ],
    'developer 官方 API 不认，必须折成 system；空白 developer 直接丢',
  )
})

test('toOpenAiMessages：assistant 的 tool_calls.arguments 必须是字符串', () => {
  const out = toOpenAiMessages({
    messages: [
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '想想' },
          { type: 'tool-call', id: 'c1', name: 'bash', arguments: { command: 'ls' } },
          { type: 'tool-call', id: 'c2', name: 'read', arguments: '{"path":"a"}' },
        ],
      },
    ],
  })
  const msg = out[0]
  assert.equal(msg.role, 'assistant')
  assert.equal(msg.content, '想想')
  assert.equal(msg.tool_calls.length, 2)
  assert.equal(
    typeof msg.tool_calls[0].function.arguments,
    'string',
    '🔴 对象直接塞会被服务端 400',
  )
  assert.equal(msg.tool_calls[0].function.arguments, '{"command":"ls"}')
  assert.equal(msg.tool_calls[1].function.arguments, '{"path":"a"}', '已是字符串要原样保留')
})

test('toOpenAiMessages：tool 返回带 tool_call_id，空输出补占位', () => {
  const out = toOpenAiMessages({
    messages: [
      { role: 'tool', toolCallId: 'c1', content: '' },
      { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: 'ok' }] },
    ],
  })
  assert.equal(out[0].tool_call_id, 'c1')
  assert.equal(out[0].content, '(no output)', '空串部分网关判无效')
  assert.equal(out[1].content, 'ok')
})

test('toOpenAiMessages：无工具调用的 assistant 不带 tool_calls 键', () => {
  const out = toOpenAiMessages({ messages: [{ role: 'assistant', content: 'plain' }] })
  assert.ok(!('tool_calls' in out[0]), '空数组会让部分网关 400')
})

// ── buildOpenAiChatBody ───────────────────────────────────────────────
test('buildOpenAiChatBody：白名单内沿用请求模型，表外回落默认', () => {
  const opts = { model: 'deepseek-reasoner', messages: [] }
  assert.equal(
    buildOpenAiChatBody(opts, {
      fallbackModel: 'fallback',
      modelWhitelist: ['deepseek-chat', 'deepseek-reasoner'],
    }).model,
    'deepseek-reasoner',
  )
  assert.equal(
    buildOpenAiChatBody({ model: 'gpt-4', messages: [] }, {
      fallbackModel: 'fallback',
      modelWhitelist: ['deepseek-chat'],
    }).model,
    'fallback',
    '白名单外的模型不能透传',
  )
})

test('buildOpenAiChatBody：空/缺白名单 = 不设限（网页端风格）', () => {
  assert.equal(
    buildOpenAiChatBody({ model: 'anything', messages: [] }, { fallbackModel: 'f' }).model,
    'anything',
  )
  assert.equal(
    buildOpenAiChatBody({ model: 'anything', messages: [] }, {
      fallbackModel: 'f',
      modelWhitelist: [],
    }).model,
    'anything',
  )
  assert.equal(
    buildOpenAiChatBody({ messages: [] }, { fallbackModel: 'f' }).model,
    'f',
    '请求里没模型就用默认',
  )
})

test('⭐buildOpenAiChatBody：不下发 reasoningEffort / thinking（带上官方 API 直接 400）', () => {
  const body = buildOpenAiChatBody(
    { model: 'deepseek-chat', messages: [], reasoningEffort: 'high', thinking: { type: 'x' } },
    { fallbackModel: 'f' },
  )
  assert.equal(body.reasoningEffort, undefined)
  assert.equal(body.thinking, undefined)
  assert.equal(body.stream, true)
})

test('buildOpenAiChatBody：extra 并入但 undefined 值要剔除', () => {
  const body = buildOpenAiChatBody(
    { messages: [] },
    {
      fallbackModel: 'f',
      extra: { temperature: 0.2, top_p: undefined, stop: null },
    },
  )
  assert.equal(body.temperature, 0.2)
  assert.ok(!('top_p' in body), 'undefined 不能下发明文键')
  assert.equal(body.stop, null, 'null 是显式语义，要保留')
})

test('buildOpenAiChatBody：无工具时不下发 tools 键', () => {
  const body = buildOpenAiChatBody({ messages: [], tools: [] }, { fallbackModel: 'f' })
  assert.ok(!('tools' in body))
  const withTools = buildOpenAiChatBody(
    { messages: [], tools: [{ name: 't' }, { bad: true }] },
    { fallbackModel: 'f' },
  )
  assert.equal(withTools.tools.length, 1, '无效工具要滤掉')
})

// ── parseOpenAiCompatSse ──────────────────────────────────────────────
test('SSE：正文增量只开一个块，index 复用', async () => {
  const events = await collect(
    parseOpenAiCompatSse(sseBody([frame({ content: 'he' }), frame({ content: 'llo' })])),
  )
  const starts = events.filter((e) => e.type === 'block-start')
  assert.equal(starts.length, 1, '同一段正文不能开两个块')
  assert.equal(starts[0].blockType, 'text')
  assert.equal(
    events.filter((e) => e.type === 'text-delta').map((e) => e.text).join(''),
    'hello',
  )
})

test('SSE：reasoning_content 单独成块，且与正文 index 不冲突', async () => {
  const events = await collect(
    parseOpenAiCompatSse(
      sseBody([frame({ reasoning_content: '想' }), frame({ content: '答' })]),
    ),
  )
  const starts = events.filter((e) => e.type === 'block-start')
  assert.equal(starts.length, 2)
  assert.equal(starts[0].blockType, 'reasoning')
  assert.equal(starts[1].blockType, 'text')
  assert.notEqual(starts[0].index, starts[1].index, '两个块 index 必须不同')
})

test('⭐SSE：工具分片按 index 累积，收尾才统一 block-end', async () => {
  const events = await collect(
    parseOpenAiCompatSse(
      sseBody([
        frame({
          tool_calls: [{ index: 0, id: 'c1', function: { name: 'bash', arguments: '{"comm' } }],
        }),
        frame({ tool_calls: [{ index: 0, function: { arguments: 'and":"ls"}' } }] }),
      ]),
    ),
  )
  const ends = events.filter((e) => e.type === 'block-end')
  assert.equal(ends.length, 1, '分片要合并成一个工具块')
  assert.equal(ends[0].block.name, 'bash')
  assert.equal(ends[0].block.arguments, '{"command":"ls"}', '参数必须拼完整，否则半截 JSON')
  const finish = events.find((e) => e.type === 'finish')
  assert.deepEqual(finish.reason, { kind: 'tool-calls' })
  assert.equal(finish.callShape, 'bare')
})

test('SSE：多个工具调用按服务端 index 各自成块', async () => {
  const events = await collect(
    parseOpenAiCompatSse(
      sseBody([
        frame({
          tool_calls: [
            { index: 0, id: 'a', function: { name: 'x', arguments: '{}' } },
            { index: 1, id: 'b', function: { name: 'y', arguments: '{}' } },
          ],
        }),
      ]),
    ),
  )
  const ends = events.filter((e) => e.type === 'block-end')
  assert.equal(ends.length, 2)
  assert.deepEqual(
    ends.map((e) => e.block.name),
    ['x', 'y'],
    '顺序要保持服务端下发顺序',
  )
  assert.notEqual(ends[0].index, ends[1].index)
})

test('SSE：usage 归一（含 reasoning_tokens），无工具时 finish 为 stop', async () => {
  const events = await collect(
    parseOpenAiCompatSse(
      sseBody([
        frame({ content: 'x' }),
        `data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 11,
            completion_tokens: 22,
            completion_tokens_details: { reasoning_tokens: 5 },
          },
        })}\n\n`,
      ]),
    ),
  )
  const usage = events.find((e) => e.type === 'usage')
  assert.equal(usage.usage.inputTokens, 11)
  assert.equal(usage.usage.outputTokens, 22)
  assert.equal(usage.usage.reasoningTokens, 5)
  assert.equal(usage.usage.serverTotal, true)
  assert.deepEqual(events.find((e) => e.type === 'finish').reason, { kind: 'stop' })
})

test('SSE：无 reasoning_tokens 时不下发该字段（避免显示 0 个思考 token）', async () => {
  const events = await collect(
    parseOpenAiCompatSse(
      sseBody([
        `data: ${JSON.stringify({
          choices: [{ delta: {} }],
          usage: { prompt_tokens: 1, completion_tokens: 2 },
        })}\n\n`,
      ]),
    ),
  )
  const usage = events.find((e) => e.type === 'usage')
  assert.ok(!('reasoningTokens' in usage.usage))
})

test('SSE：坏帧 / [DONE] / 非 data 行都不影响后续解析', async () => {
  const events = await collect(
    parseOpenAiCompatSse(
      sseBody([
        ': comment\n\n',
        'data: {not json}\n\n',
        'data: [DONE]\n\n',
        frame({ content: 'ok' }),
      ]),
    ),
  )
  assert.equal(events.filter((e) => e.type === 'text-delta').map((e) => e.text).join(''), 'ok')
})

test('SSE：\\r\\n 帧尾也能解析（Windows 侧桩件常见）', async () => {
  const events = await collect(
    parseOpenAiCompatSse(
      sseBody([`data: ${JSON.stringify({ choices: [{ delta: { content: 'w' } }] })}\r\n\r\n`]),
    ),
  )
  assert.equal(events.filter((e) => e.type === 'text-delta').length, 1)
})

test('SSE：响应体不是可读流 → 抛错（不能静默返回空流）', async () => {
  await assert.rejects(async () => collect(parseOpenAiCompatSse({})), /可读流/)
})

// ── describeHttpFailure ───────────────────────────────────────────────
test('describeHttpFailure：只有确认额度问题才加「额度」二字', () => {
  const quota = describeHttpFailure('X', 402, 'Insufficient Balance')
  assert.equal(quota.quotaish, true)
  assert.ok(quota.message.includes('额度'), '文案要带语义钩子给 isFailoverError')

  for (const detail of ['Bad Request', 'invalid model', '']) {
    const plain = describeHttpFailure('X', 400, detail)
    assert.equal(plain.quotaish, false, `「${detail}」不该被判成额度问题`)
    assert.ok(!plain.message.includes('额度'), '普通 400 加「额度」会被误判成换家')
  }
})

test('describeHttpFailure：状态码原样透传，detail 拼进文案', () => {
  const out = describeHttpFailure('演示', 429, 'rate limit exceeded')
  assert.equal(out.status, 429)
  assert.ok(out.message.startsWith('演示 返回 429'))
  assert.ok(out.message.includes('rate limit exceeded'))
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
