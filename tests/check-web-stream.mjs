/**
 * 网页版**事件流装配层**回归（src/web-stream.ts）。
 *
 * 这一层是"四家网页端各自实现"与"其实只有帧格式不同"之间的分界线。
 * 它守的是四件**漏一件就会静默出错**的事：
 *
 *   1. 块 index 单调递增，且同一块类型跨多次调用复用同一 index；
 *   2. 思考通道**不过**工具解析器（思考里的代码示例绝不能被当工具执行）；
 *   3. flush 的宽容边界（截断的调用能救就救，救不了**绝不凭空造参数**）；
 *   4. 按"有没有产生过工具调用"给 finish.reason。
 *
 * ⚠️ 写这份用例时踩到的两件事，都记在下面，因为它们是真实行为、不是 bug：
 *
 *   ▸ **正文是缓冲的**：`ToolCallStreamFilter` 逐个"行"处理，没有换行的文本
 *     会被一直扣住，直到 `finish()` 才吐出来。所以断言"text('a') 立刻有 delta"
 *     是错的 —— 必须消费到 finish 才能看到正文。这也是为什么下面几乎每个用例
 *     都把 `finish()` 一起收集。
 *
 *   ▸ **截断的调用不凭空造**：调用块吐到一半就断时，`parseSalvagedToolCallJson`
 *     要求 JSON 结构可配平；配不平就**当正文原样吐出**，而不是猜一个调用出来。
 *     这是对的：猜出来的参数会被真的拿去执行。
 *
 * 用法: node tests/check-web-stream.mjs
 */
import assert from 'node:assert/strict'
import { createWebStreamWriter } from '../src/web-stream.ts'

let passed = 0
const failures = []
const queue = []
function test(name, fn) {
  queue.push([name, fn])
}

const run = (iterable) => [...iterable]
const types = (events) => events.map((e) => e.type)
const textOf = (events) =>
  events
    .filter((e) => e.type === 'text-delta')
    .map((e) => e.text)
    .join('')
const reasoningOf = (events) =>
  events
    .filter((e) => e.type === 'reasoning-delta')
    .map((e) => e.text)
    .join('')
const finishOf = (events) => events.find((e) => e.type === 'finish')

/** 一个最简工具 schema（只声明名字与参数键）。 */
const weatherTool = {
  name: 'get_weather',
  parameters: { properties: { city: { type: 'string' }, unit: { type: 'string' } } },
}
const callJson = (city = '北京') =>
  `{"name":"get_weather","arguments":{"city":"${city}"}}`

/** 跑一段完整流（含 finish），返回全部事件。 */
function flow(fn, options = {}) {
  const writer = createWebStreamWriter(options)
  const events = []
  fn((gen) => events.push(...run(gen)))
  events.push(...run(writer.finish()))
  return events
}

// ── 正文 ────────────────────────────────────────────────────────────
test('正文：多段文本合并成一个 text 块，index 稳定', () => {
  const writer = createWebStreamWriter()
  const events = []
  events.push(...run(writer.text('春天')))
  events.push(...run(writer.text('来了')))
  events.push(...run(writer.finish()))

  const starts = events.filter((e) => e.type === 'block-start')
  assert.equal(starts.length, 1, '同一个块类型只开一次')
  assert.equal(starts[0].blockType, 'text')
  const deltas = events.filter((e) => e.type === 'text-delta')
  for (const d of deltas) assert.equal(d.index, starts[0].index, 'delta 必须复用块的 index')
  assert.equal(textOf(events), '春天来了')
})

test('⭐正文是缓冲的：中途不产出 delta，finish 时才吐（真实行为，别当 bug 修）', () => {
  const writer = createWebStreamWriter()
  const midway = run(writer.text('这段还没有换行'))
  assert.equal(
    midway.some((e) => e.type === 'text-delta'),
    false,
    'ToolCallStreamFilter 逐行处理，无换行的文本会扣到轮末',
  )
  const tail = run(writer.finish())
  assert.equal(tail.some((e) => e.type === 'text-delta'), true, 'finish 必须把它吐出来')
})

test('正文：空串不产出任何事件', () => {
  const writer = createWebStreamWriter()
  assert.deepEqual(run(writer.text('')), [])
  const events = run(writer.finish())
  assert.deepEqual(types(events), ['finish'], '空流只有 finish')
})

test('正文：带换行的段落能在中途就吐出来（缓冲按行走）', () => {
  const writer = createWebStreamWriter()
  const first = run(writer.text('第一行\n'))
  assert.equal(
    first.some((e) => e.type === 'text-delta'),
    true,
    '有换行时不必等到 finish —— 这是"逐行"的实际含义',
  )
  assert.equal(textOf(first), '第一行\n')
})

// ── 思考通道 ────────────────────────────────────────────────────────
test('思考：走独立块，且 index 排在正文之后', () => {
  const writer = createWebStreamWriter()
  const events = []
  events.push(...run(writer.text('正文\n')))
  events.push(...run(writer.reasoning('思考')))
  events.push(...run(writer.finish()))

  const blocks = events.filter((e) => e.type === 'block-start')
  assert.equal(blocks.length, 2)
  assert.equal(blocks[0].blockType, 'text')
  assert.equal(blocks[1].blockType, 'reasoning')
  assert.ok(blocks[1].index > blocks[0].index, 'index 必须单调递增')
  assert.equal(reasoningOf(events), '思考')
})

test('⭐思考：内容里的工具 JSON **不进**解析器（只上屏）', () => {
  // 最重要的一条：思考通道里模型常会"演练"一遍工具调用。
  // 如果它过了 ToolCallStreamFilter，就会**真的执行**那个调用。
  const writer = createWebStreamWriter({ tools: [weatherTool] })
  const smuggled = `我打算调用 ${callJson()}\n先想想…`
  const events = []
  events.push(...run(writer.reasoning(smuggled)))
  events.push(...run(writer.finish()))

  assert.equal(
    events.some((e) => e.type === 'tool-call-delta'),
    false,
    '思考里的 JSON 绝不能被当成工具调用',
  )
  assert.equal(reasoningOf(events), smuggled, '原文必须原样上屏')
  assert.deepEqual(finishOf(events).reason, { kind: 'stop' }, '不该说有工具调用')
})

test('思考：不产出 block-end（reasoning 块由宿主按 finish 收尾）', () => {
  const writer = createWebStreamWriter()
  const events = run(writer.reasoning('想'))
  assert.equal(events.some((e) => e.type === 'block-end'), false)
  assert.equal(events.some((e) => e.type === 'block-start' && e.blockType === 'reasoning'), true)
})

test('思考：空串不产出事件，也不提前开块', () => {
  const writer = createWebStreamWriter()
  assert.deepEqual(run(writer.reasoning('')), [])
})

// ── 工具调用 ────────────────────────────────────────────────────────
test('工具调用：正文里的裸 JSON 被解析成三件套', () => {
  const writer = createWebStreamWriter({ tools: [weatherTool] })
  const events = []
  events.push(...run(writer.text(callJson())))
  events.push(...run(writer.finish()))

  const callEvents = events.filter((e) =>
    ['block-start', 'tool-call-delta', 'block-end'].includes(e.type),
  )
  assert.deepEqual(
    callEvents.map((e) => e.type),
    ['block-start', 'tool-call-delta', 'block-end'],
  )
  assert.equal(callEvents[0].blockType, 'tool-call')
  assert.equal(callEvents[1].name, 'get_weather')
  assert.ok(callEvents[1].argumentsDelta.includes('北京'))
  assert.equal(typeof callEvents[1].id, 'string')
  assert.ok(callEvents[1].id.length > 0, '调用必须有 id（否则 result 回填找不到对应）')
  assert.equal(callEvents[2].block.type, 'tool-call')
  assert.equal(callEvents[2].block.name, 'get_weather')
})

test('工具调用：三处 index 相同（同一个块）', () => {
  const writer = createWebStreamWriter({ tools: [weatherTool] })
  const events = []
  events.push(...run(writer.text(callJson())))
  events.push(...run(writer.finish()))
  const callEvents = events.filter((e) =>
    ['block-start', 'tool-call-delta', 'block-end'].includes(e.type),
  )
  assert.equal(new Set(callEvents.map((e) => e.index)).size, 1)
})

test('工具调用：参数键名按 schema 收窄（幻觉字段被丢掉）', () => {
  const writer = createWebStreamWriter({ tools: [weatherTool] })
  const events = []
  events.push(
    ...run(
      writer.text(
        '{"name":"get_weather","arguments":{"city":"北京","hallucinated":"x","unit":"c"}}',
      ),
    ),
  )
  events.push(...run(writer.finish()))
  const end = events.find((e) => e.type === 'block-end')
  const args = JSON.parse(end.block.arguments)
  assert.equal(args.city, '北京')
  assert.equal(args.unit, 'c')
  assert.equal('hallucinated' in args, false, 'schema 里没有的键必须被丢掉')
})

test('工具调用：正文与调用块 index 依次递增，不重复', () => {
  const writer = createWebStreamWriter({ tools: [weatherTool] })
  const events = []
  events.push(...run(writer.text('我来查一下\n')))
  events.push(...run(writer.text(callJson())))
  events.push(...run(writer.finish()))

  const indexes = events.filter((e) => e.type === 'block-start').map((e) => e.index)
  assert.deepEqual(indexes, [...indexes].sort((a, b) => a - b), 'index 必须单调递增')
  assert.equal(new Set(indexes).size, indexes.length, 'index 不能重复')
})

test('finish：有过工具调用 → reason=tool-calls 且 callShape=bare', () => {
  const writer = createWebStreamWriter({ tools: [weatherTool] })
  run(writer.text(callJson()))
  const finish = finishOf(run(writer.finish()))
  assert.deepEqual(finish.reason, { kind: 'tool-calls' })
  assert.equal(finish.callShape, 'bare', '网页端是提示词注入的裸 JSON，不是围栏协议')
})

test('finish：没有工具调用 → reason=stop 且不带 callShape', () => {
  const writer = createWebStreamWriter()
  run(writer.text('就是一句话\n'))
  const finish = finishOf(run(writer.finish()))
  assert.deepEqual(finish.reason, { kind: 'stop' })
  assert.equal('callShape' in finish, false)
})

// ── flush 的边界（这里最容易想当然）─────────────────────────────────
test('⭐flush：JSON 配不平的截断调用 **不会** 被凭空救出来，而是当正文吐出', () => {
  // 这是实测出来的真实行为，也是正确的行为：
  // 猜一个参数出来，那个参数会被真的拿去执行。
  const writer = createWebStreamWriter({ tools: [weatherTool] })
  const truncated = '{"name":"get_weather","arguments":{"city":"北'
  const events = []
  events.push(...run(writer.text(truncated)))
  events.push(...run(writer.finish()))

  assert.equal(
    events.some((e) => e.type === 'tool-call-delta'),
    false,
    '结构配不平就不该造出调用',
  )
  assert.equal(textOf(events), truncated, '原样当正文吐出，不能吞掉')
  assert.deepEqual(finishOf(events).reason, { kind: 'stop' })
})

test('flush：有闭合结构但缺尾括号的调用能被救回来', () => {
  // 与上一条的分界：这里参数对象自身闭合了，只是外层少一个 `}`。
  // 这种"只差收尾"的情况属于可恢复，救回来是安全的。
  const writer = createWebStreamWriter({ tools: [weatherTool] })
  const events = []
  events.push(...run(writer.text('{"name":"get_weather","arguments":{"city":"北京"}')))
  events.push(...run(writer.finish()))

  const delta = events.find((e) => e.type === 'tool-call-delta')
  assert.ok(delta, '只差外层收尾时应当救回来')
  assert.equal(delta.name, 'get_weather')
  // 字段名是 `argumentsDelta`（与 adapter.ts / index.ts 的消费口径一致），不是 `arguments`
  assert.ok(delta.argumentsDelta.includes('北京'))
})

test('flush：没有调用的半截中文原样吐出，不吞', () => {
  const writer = createWebStreamWriter({ tools: [weatherTool] })
  const events = []
  events.push(...run(writer.text('这是一段没有结尾的中文')))
  events.push(...run(writer.finish()))
  assert.equal(textOf(events), '这是一段没有结尾的中文')
})

test('⚠️ 反向验证：不调 finish 就没有正文 —— 证明 flush 不是可选项', () => {
  const writer = createWebStreamWriter({ tools: [weatherTool] })
  const midway = run(writer.text('无换行的正文'))
  assert.equal(midway.some((e) => e.type === 'text-delta'), false, '未 finish 时正文还扣着')
  const tail = run(writer.finish())
  assert.equal(tail.some((e) => e.type === 'text-delta'), true, 'finish 之后才出来')
})

// ── usage ───────────────────────────────────────────────────────────
test('usage：setUsage 后由 finish 统一补发（带 serverTotal）', () => {
  const writer = createWebStreamWriter()
  run(writer.text('hi\n'))
  writer.setUsage({ inputTokens: 10, outputTokens: 20, reasoningTokens: 5 })
  const usage = run(writer.finish()).find((e) => e.type === 'usage')
  assert.deepEqual(usage.usage, {
    inputTokens: 10,
    outputTokens: 20,
    reasoningTokens: 5,
    serverTotal: true,
  })
})

test('usage：没设就不发（不要凭空造一个 0）', () => {
  const writer = createWebStreamWriter()
  run(writer.text('hi\n'))
  assert.equal(run(writer.finish()).some((e) => e.type === 'usage'), false)
})

test('usage 事件排在 finish 之前', () => {
  const writer = createWebStreamWriter()
  writer.setUsage({ inputTokens: 1, outputTokens: 2 })
  assert.deepEqual(types(run(writer.finish())), ['usage', 'finish'])
})

// ── 幂等 / 边界 ─────────────────────────────────────────────────────
test('finish 只能调一次：重复调用不产生第二批事件', () => {
  const writer = createWebStreamWriter()
  run(writer.text('hi\n'))
  const first = run(writer.finish())
  const second = run(writer.finish())
  assert.ok(first.length > 0)
  assert.deepEqual(second, [], '第二次 finish 必须什么都不产出（否则宿主的块状态会被打乱）')
})

test('finish 前没任何内容：仍然给出 stop', () => {
  const events = run(createWebStreamWriter().finish())
  assert.deepEqual(types(events), ['finish'])
  assert.deepEqual(events[0].reason, { kind: 'stop' })
})

test('延迟求值：不迭代生成器就什么都不发生', () => {
  const writer = createWebStreamWriter()
  const generator = writer.text('这段不该被消费')
  assert.equal(typeof generator[Symbol.iterator], 'function')
  assert.deepEqual(types(run(writer.finish())), ['finish'], '生成器不迭代就不该有副作用')
})

test('多轮混合：正文 / 思考 / 工具交替，index 全程单调且正文 index 唯一', () => {
  const writer = createWebStreamWriter({ tools: [weatherTool] })
  const events = []
  events.push(...run(writer.text('先说明一下\n')))
  events.push(...run(writer.reasoning('想一想')))
  events.push(...run(writer.text(callJson('上海'))))
  events.push(...run(writer.reasoning('再想想')))
  events.push(...run(writer.finish()))

  const starts = events.filter((e) => e.type === 'block-start').map((e) => e.index)
  assert.deepEqual(starts, [...starts].sort((a, b) => a - b))
  assert.equal(new Set(starts).size, starts.length)

  const textIndexes = events.filter((e) => e.type === 'text-delta').map((e) => e.index)
  assert.equal(new Set(textIndexes).size, 1, '正文只有一个块 index，跨多次 text() 不变')
  assert.equal(reasoningOf(events), '想一想再想想')
})

test('参数里的中文不被转义破坏（网页端拿到的是 JSON 字符串）', () => {
  const writer = createWebStreamWriter({ tools: [weatherTool] })
  const events = []
  events.push(...run(writer.text(callJson('乌鲁木齐'))))
  events.push(...run(writer.finish()))
  const end = events.find((e) => e.type === 'block-end')
  const args = JSON.parse(end.block.arguments)
  assert.equal(args.city, '乌鲁木齐')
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
