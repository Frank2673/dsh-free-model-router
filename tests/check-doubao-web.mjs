/**
 * 豆包（www.doubao.com）网页登录态 provider 回归。
 *
 * 全部用依赖注入的假 fetch / 临时 DSH_HOME，不依赖真实 Cookie、账号或网络。
 * 覆盖：
 *  1. 配置读取：缺文件 / cookie 为空 → 401 语义（可故障转移），文案绝不回显凭证；
 *  2. 两种 cookie 写法（xdpool 的 `cookies:{…}` 与 DevTools 的 `cookie:"a=b; c=d"`）都认，
 *     且结构化形式优先；值里含 `;` 的条目跳过；
 *  3. ⭐模型 id 原样透传：`seed-lite-7b` 是 slug、`3`/`5` 是枚举，**都在 JSON 里是字符串**，
 *     parse 成 number 就会被服务端当另一个模型；
 *  4. ⭐`reasoning_effort` 在两处类型不同（option 是字符串 / model_config 是数字）；
 *  5. 指纹档案：electron 形态的 UA 尾巴与 `chrome://doubao-chat/` Referer 必须同时存在；
 *  6. ⭐两条取文本路径都要认（STREAM_MSG_NOTIFY 的 `content.content_block` 与
 *     STREAM_CHUNK 的 `patch_op[].patch_value.content_block`）——只认一种会**静默丢内容**；
 *  7. ⭐三行帧格式：`event:` 行决定语义，只读 `data:` 的解析器会丢全部内容；
 *  8. 心跳 `{}` / 半截 JSON / 收尾无空行的残帧；
 *  9. ⭐错误分档：`710022004` 判 **401（配置问题）** 而不是 429（配额问题）——
 *     判 429 会触发故障转移，把"指纹写歪了"这个真因永久藏起来；
 * 10. ⭐反向验证：注入的 fetch 真被调用（证明没在模块加载时固化 globalThis.fetch），
 *     且 cookie 只进请求头、绝不进 logger 文案。
 *
 * harness 形态同 check-qwen-web.mjs：登记后串行 await，避免 async 假绿。
 * 用法: node tests/check-doubao-web.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isFailoverError } from '../src/router-core.ts'
import {
  createDoubaoWebHandle,
  readDoubaoWebConfig,
  doubaoConfigPath,
  doubaoFingerprint,
  buildDoubaoBody,
  buildDoubaoHeaders,
  extractDoubaoText,
  parseDoubaoSse,
  DOUBAO_PROVIDER,
  DOUBAO_CONFIG_FILE,
  DEFAULT_DOUBAO_BASE_URL,
  DEFAULT_DOUBAO_MODEL,
  DOUBAO_MODELS,
  DoubaoWebError,
} from '../src/doubao-web.ts'
import { auditFingerprint } from '../src/web-fingerprint.ts'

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

// ── 隔离 DSH_HOME：每个用例自己建临时目录，绝不碰用户真实的 web-login ──
function withHome(files, fn) {
  return async () => {
    const prev = process.env.DSH_HOME
    const home = mkdtempSync(join(tmpdir(), 'dsh-doubao-'))
    mkdirSync(join(home, 'web-login'), { recursive: true })
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(home, 'web-login', name), content, 'utf8')
    }
    process.env.DSH_HOME = home
    try {
      await fn()
    } finally {
      if (prev === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prev
      rmSync(home, { recursive: true, force: true })
    }
  }
}

// ── 假数据 ──────────────────────────────────────────────────────────
const SECRET = 'ck-sentinel-DO-NOT-LEAK-777'
const goodRaw = () => ({ cookies: { sessionid: SECRET, uid_tt: 'u-1' } })

/** 把字符串帧编成 ReadableStream（模拟 res.body）。 */
function sseBody(text) {
  const bytes = new TextEncoder().encode(text)
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}

/** 直接拼三行帧。 */
const frame = (event, payload) =>
  `id: 1\nevent: ${event}\ndata: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`

/** 正文块（STREAM_CHUNK 的 patch_op 形状）。 */
const chunkText = (text, blockType = 10000) =>
  frame('STREAM_CHUNK', {
    patch_op: [
      {
        patch_value: {
          content_block: [
            { block_type: blockType, content: { text_block: { text } } },
          ],
        },
      },
    ],
  })

/** 正文块（STREAM_MSG_NOTIFY 的 content.content_block 形状）。 */
const notifyText = (text, blockType = 10000) =>
  frame('STREAM_MSG_NOTIFY', {
    content: {
      content_block: [{ block_type: blockType, content: { text_block: { text } } }],
    },
  })

/** 记录调用与日志的假 fetch。 */
function fakeFetch(responder) {
  const calls = []
  const fn = async (url, init) => {
    calls.push([String(url), init])
    return responder(String(url), init, calls.length)
  }
  fn.calls = calls
  return fn
}

/** 成功的流式响应。 */
const okStream = (text) => ({
  ok: true,
  status: 200,
  headers: { get: () => 'text/event-stream' },
  body: sseBody(text),
})

/** 非事件流（风控返回 HTML 的典型形状）。 */
const htmlRes = (html = '<html><body>blocked</body></html>') => ({
  ok: true,
  status: 200,
  headers: { get: () => 'text/html; charset=utf-8' },
  text: async () => html,
  body: sseBody(''),
})

const errRes = (status, text) => ({
  ok: false,
  status,
  headers: { get: () => 'application/json' },
  text: async () => text,
})

// ── 配置读取 ────────────────────────────────────────────────────────
test('配置路径落在 web-login 下的独立文件，不进 settings', () => {
  const p = doubaoConfigPath()
  assert.ok(p.endsWith(DOUBAO_CONFIG_FILE), '路径应以 doubao-web.json 结尾')
  assert.ok(p.includes('web-login'), '应与网页端账号库同目录')
  assert.ok(!p.includes('settings'), '不应写进 settings')
})

test(
  '缺配置文件 → 401（可转移），且文案不回显任何凭证',
  withHome({}, () => {
    let caught = null
    try {
      readDoubaoWebConfig()
    } catch (err) {
      caught = err
    }
    assert.ok(caught instanceof DoubaoWebError, '应当是 DoubaoWebError')
    assert.equal(caught.status, 401, '缺配置是 401，让故障转移落到下一家')
    // 关键：401 必须真的被判成"可转移"，否则这条分档只是好看
    assert.equal(isFailoverError(caught), true, '401 应当触发故障转移')
  }),
)

test(
  'cookie 为空对象 → 401，并指出该往哪个文件写',
  withHome({ [DOUBAO_CONFIG_FILE]: JSON.stringify({ cookies: {} }) }, () => {
    let caught = null
    try {
      readDoubaoWebConfig()
    } catch (err) {
      caught = err
    }
    assert.ok(caught instanceof DoubaoWebError)
    assert.equal(caught.status, 401)
    assert.ok(caught.message.includes(DOUBAO_CONFIG_FILE), '文案要给出文件名')
  }),
)

test(
  '坏 JSON → 401，且不把文件内容当错误信息吐出来',
  withHome({ [DOUBAO_CONFIG_FILE]: `{ ${SECRET} oops }` }, () => {
    let caught = null
    try {
      readDoubaoWebConfig()
    } catch (err) {
      caught = err
    }
    assert.ok(caught instanceof DoubaoWebError)
    assert.equal(caught.status, 401)
    assert.equal(caught.message.includes(SECRET), false, '坏 JSON 的内容不得回显')
  }),
)

test(
  '两种 cookie 写法都认：xdpool 的 cookies 对象',
  withHome({ [DOUBAO_CONFIG_FILE]: JSON.stringify(goodRaw()) }, () => {
    const cfg = readDoubaoWebConfig()
    assert.equal(cfg.cookies.sessionid, SECRET)
    assert.equal(cfg.cookies.uid_tt, 'u-1')
  }),
)

test(
  '两种 cookie 写法都认：DevTools 复制的 `a=b; c=d` 字符串',
  withHome(
    { [DOUBAO_CONFIG_FILE]: JSON.stringify({ cookie: 'sessionid=abc; uid_tt=def; ttwid=ghi' }) },
    () => {
      const cfg = readDoubaoWebConfig()
      assert.equal(cfg.cookies.sessionid, 'abc')
      assert.equal(cfg.cookies.uid_tt, 'def')
      assert.equal(cfg.cookies.ttwid, 'ghi')
    },
  ),
)

test(
  '两种写法并存时以结构化 cookies 为准（它没有分割歧义）',
  withHome(
    {
      [DOUBAO_CONFIG_FILE]: JSON.stringify({
        cookies: { sessionid: 'from-object' },
        cookie: 'sessionid=from-string; extra=x',
      }),
    },
    () => {
      const cfg = readDoubaoWebConfig()
      assert.equal(cfg.cookies.sessionid, 'from-object', '结构化形式优先')
      assert.equal(cfg.cookies.extra, 'x', '字符串里独有的键仍要收进来')
    },
  ),
)

test(
  '值里含 `;` 的 cookie 条目被跳过（写进头只会把整条头弄坏）',
  withHome(
    { [DOUBAO_CONFIG_FILE]: JSON.stringify({ cookies: { good: 'v1', bad: 'a;b' } }) },
    () => {
      const cfg = readDoubaoWebConfig()
      assert.equal(cfg.cookies.good, 'v1')
      assert.equal(cfg.cookies.bad, undefined, '含分号的值必须丢弃')
    },
  ),
)

test(
  'baseUrl 尾斜杠被去掉（漏了会 404，而 404 不触发转移）',
  withHome(
    { [DOUBAO_CONFIG_FILE]: JSON.stringify({ ...goodRaw(), baseUrl: 'https://www.doubao.com/' }) },
    () => {
      const cfg = readDoubaoWebConfig()
      assert.equal(cfg.baseUrl, 'https://www.doubao.com')
      assert.equal(cfg.baseUrl.endsWith('/'), false)
    },
  ),
)

test(
  '缺省值与模型回落：不写 model 就用「豆包快速」',
  withHome({ [DOUBAO_CONFIG_FILE]: JSON.stringify(goodRaw()) }, () => {
    const cfg = readDoubaoWebConfig()
    assert.equal(cfg.model, DEFAULT_DOUBAO_MODEL)
    assert.equal(cfg.model, '0', '缺省必须是实测免费的快速档')
    assert.equal(cfg.baseUrl, DEFAULT_DOUBAO_BASE_URL)
    assert.equal(cfg.thinking, 'off', '深度思考默认关闭')
  }),
)

test(
  '无效的 thinking 值回落到 off（不能把坏值传下去）',
  withHome(
    { [DOUBAO_CONFIG_FILE]: JSON.stringify({ ...goodRaw(), thinking: 'turbo' }) },
    () => {
      assert.equal(readDoubaoWebConfig().thinking, 'off')
    },
  ),
)

// ── 指纹 ────────────────────────────────────────────────────────────
test('豆包指纹档案自检通过（UA / sec-ch-ua / Referer 三处互相印证）', () => {
  const profile = doubaoFingerprint({ baseUrl: DEFAULT_DOUBAO_BASE_URL, version: '2.31.4' })
  const problems = auditFingerprint(profile)
  assert.deepEqual(problems, [], `档案自检不该有问题，实际：${problems.join('; ')}`)
})

test('指纹是 electron 形态：UA 带 SamanthaDoubao，Referer 是 chrome:// 协议', () => {
  const profile = doubaoFingerprint({ baseUrl: DEFAULT_DOUBAO_BASE_URL, version: '2.31.4' })
  assert.equal(profile.shape.kind, 'electron')
  const headers = buildDoubaoHeaders({
    cookies: { sessionid: SECRET },
    baseUrl: DEFAULT_DOUBAO_BASE_URL,
    model: '0',
    botId: 'b',
    version: '2.31.4',
    thinking: 'off',
  })
  assert.ok(
    headers['User-Agent'].endsWith('SamanthaDoubao/2.31.4'),
    'UA 末尾必须是客户端标识，否则服务端回 710022004',
  )
  assert.equal(headers.Referer, 'chrome://doubao-chat/', 'https 的 Referer 会被当浏览器拒掉')
  assert.equal(headers['sec-ch-ua-platform'], '"Windows"')
  // 版本号三处必须一致
  assert.ok(headers['User-Agent'].includes('Chrome/147'))
  assert.ok(headers['sec-ch-ua'].includes('v="147"'))
})

test('站点头与凭证头都在：agw-js-conv 与 cookie', () => {
  const headers = buildDoubaoHeaders({
    cookies: { sessionid: SECRET },
    baseUrl: DEFAULT_DOUBAO_BASE_URL,
    model: '0',
    botId: 'b',
    version: '2.31.4',
    thinking: 'off',
  })
  assert.equal(headers['agw-js-conv'], 'str', '缺这个头服务端按浏览器直连处理')
  assert.equal(headers.cookie, `sessionid=${SECRET}`)
})

// ── 请求体 ──────────────────────────────────────────────────────────
test('请求体：模型 id 原样透传，绝不 parse 成 number', () => {
  const config = {
    cookies: {},
    baseUrl: DEFAULT_DOUBAO_BASE_URL,
    model: '0',
    botId: 'b',
    version: '2.31.4',
    thinking: 'off',
  }
  for (const id of ['seed-lite-7b', '3', '5', '9']) {
    const body = buildDoubaoBody('hi', config, id)
    assert.equal(body.option.model_config.model_item_key, id)
    assert.equal(typeof body.option.model_config.model_item_key, 'string')
    assert.equal(body.option.conversation_init_ext.model_item_key, id)
    assert.equal(body.option.aggregate_params.model_item_key, id)
  }
})

test('请求体：reasoning_effort 在 option 里是字符串、model_config 里是数字', () => {
  const config = {
    cookies: {},
    baseUrl: DEFAULT_DOUBAO_BASE_URL,
    model: '0',
    botId: 'b',
    version: '2.31.4',
    thinking: 'high',
  }
  const body = buildDoubaoBody('hi', config, '0')
  assert.equal(body.option.model_config.reasoning_effort, 5, 'model_config 是数字')
  assert.equal(typeof body.option.model_config.reasoning_effort, 'number')
  assert.equal(body.option.conversation_init_ext.reasoning_effort, '5', 'option 是字符串')
  assert.equal(typeof body.option.conversation_init_ext.reasoning_effort, 'string')
})

test('请求体：thinking=off 时 need_deep_think 为 0', () => {
  const config = {
    cookies: {},
    baseUrl: DEFAULT_DOUBAO_BASE_URL,
    model: '0',
    botId: 'b',
    version: '2.31.4',
    thinking: 'off',
  }
  const body = buildDoubaoBody('hi', config, '0')
  assert.equal(body.option.need_deep_think, 0)
  assert.equal(body.ext.use_deep_think, '0')
})

test('请求体：正文走 text_block，不是 OpenAI 的 messages[].content', () => {
  const config = {
    cookies: {},
    baseUrl: DEFAULT_DOUBAO_BASE_URL,
    model: '0',
    botId: 'b',
    version: '2.31.4',
    thinking: 'off',
  }
  const body = buildDoubaoBody('你好', config, '0')
  const block = body.messages[0].content_block[0]
  assert.equal(block.block_type, 10000)
  assert.equal(block.content.text_block.text, '你好')
  // 每次都要新 id，否则服务端会当成重发同一条
  assert.equal(typeof body.messages[0].local_message_id, 'string')
  assert.ok(body.messages[0].local_message_id.length > 10)
  assert.notEqual(body.option.unique_key, body.messages[0].local_message_id)
})

// ── 取文本 ──────────────────────────────────────────────────────────
test('取文本：STREAM_MSG_NOTIFY 的 content.content_block', () => {
  const parts = extractDoubaoText({
    content: { content_block: [{ block_type: 10000, content: { text_block: { text: '春天' } } }] },
  })
  assert.deepEqual(parts, [{ text: '春天', channel: 'text' }])
})

test('取文本：STREAM_CHUNK 的 patch_op[].patch_value.content_block', () => {
  const parts = extractDoubaoText({
    patch_op: [
      {
        patch_value: {
          content_block: [{ block_type: 10000, content: { text_block: { text: '来了' } } }],
        },
      },
    ],
  })
  assert.deepEqual(parts, [{ text: '来了', channel: 'text' }])
})

test('取文本：block_type 10040 走 reasoning 通道，不进正文', () => {
  const parts = extractDoubaoText({
    content: { content_block: [{ block_type: 10040, content: { text_block: { text: '思考中' } } }] },
  })
  assert.deepEqual(parts, [{ text: '思考中', channel: 'reasoning' }])
})

test('取文本：其他 block_type（图片/搜索引用）一律忽略', () => {
  const parts = extractDoubaoText({
    content: {
      content_block: [
        { block_type: 10000, content: { text_block: { text: '正文' } } },
        { block_type: 2074, content: { text_block: { text: '这不该出现' } } },
        { block_type: 2001, content: { image_block: { url: 'x' } } },
      ],
    },
  })
  assert.deepEqual(parts, [{ text: '正文', channel: 'text' }])
})

test('取文本：没有 text_block 的块被跳过（不是抛错）', () => {
  assert.deepEqual(extractDoubaoText({ content: { content_block: [{}] } }), [])
  assert.deepEqual(extractDoubaoText({}), [])
})

// ── SSE 解析 ────────────────────────────────────────────────────────
test('SSE：三行帧按 event 分流，拼出完整正文', async () => {
  const text =
    frame('SSE_HEARTBEAT', '{}') +
    frame('SSE_ACK', { ack_client_meta: {} }) +
    notifyText('春天') +
    chunkText('来了') +
    chunkText('，') +
    chunkText('柳树发芽了') +
    chunkText('。') +
    frame('SSE_REPLY_END', { end_type: 1, msg_finish_attr: { brief: '春天来了，柳树发芽了。' } })
  const events = await collect(parseDoubaoSse(sseBody(text), {}))
  const answer = events
    .filter((e) => e.type === 'text-delta')
    .map((e) => e.text)
    .join('')
  assert.equal(answer, '春天来了，柳树发芽了。')
  assert.equal(events.at(-1).type, 'finish')
})

test('SSE：心跳的 `{}` 不产出任何事件', async () => {
  const events = await collect(parseDoubaoSse(sseBody(frame('SSE_HEARTBEAT', '{}')), {}))
  // 只剩 finish
  assert.deepEqual(
    events.map((e) => e.type),
    ['finish'],
  )
})

test('SSE：`SSE_REPLY_END` 的 brief 不用来当正文（它会截断，且会掩盖拼装 bug）', async () => {
  const events = await collect(
    parseDoubaoSse(
      sseBody(frame('SSE_REPLY_END', { msg_finish_attr: { brief: '这段不该出现' } })),
      {},
    ),
  )
  const answer = events
    .filter((e) => e.type === 'text-delta')
    .map((e) => e.text)
    .join('')
  assert.equal(answer, '', '结束帧不得产出正文')
})

test('SSE：半截 JSON 丢掉这一帧，不影响后续帧', async () => {
  const text =
    'id: 1\nevent: STREAM_CHUNK\ndata: {"patch_op":[{"patch_val\n\n' +
    chunkText('活下来了')
  const events = await collect(parseDoubaoSse(sseBody(text), {}))
  const answer = events
    .filter((e) => e.type === 'text-delta')
    .map((e) => e.text)
    .join('')
  assert.equal(answer, '活下来了')
})

test('SSE：最后一帧没有结尾空行也能解析出来', async () => {
  const text =
    chunkText('前面') +
    'id: 9\nevent: STREAM_CHUNK\ndata: ' +
    JSON.stringify({
      patch_op: [
        { patch_value: { content_block: [{ block_type: 10000, content: { text_block: { text: '尾巴' } } }] } },
      ],
    })
  const events = await collect(parseDoubaoSse(sseBody(text), {}))
  const answer = events
    .filter((e) => e.type === 'text-delta')
    .map((e) => e.text)
    .join('')
  assert.equal(answer, '前面尾巴', '收尾残帧必须补一个空行再解析')
})

test('SSE：多字节字符被切断也能拼回来（stream:true 解码）', async () => {
  const full = '中文测试'
  const bytes = new TextEncoder().encode(chunkText(full))
  // 在字符中间切开
  const cut = Math.floor(bytes.length / 2)
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, cut))
      controller.enqueue(bytes.slice(cut))
      controller.close()
    },
  })
  const events = await collect(parseDoubaoSse(body, {}))
  const answer = events
    .filter((e) => e.type === 'text-delta')
    .map((e) => e.text)
    .join('')
  assert.equal(answer, full)
})

// ── handle ──────────────────────────────────────────────────────────
function makeHandle({ config = null, fetch }) {
  return createDoubaoWebHandle({
    readConfig: () => ({
      cookies: { sessionid: SECRET },
      baseUrl: DEFAULT_DOUBAO_BASE_URL,
      model: '0',
      botId: 'b',
      version: '2.31.4',
      thinking: 'off',
      ...config,
    }),
    fetch,
  })
}

test('handle：modelInfo 形状符合 harness 校验点', () => {
  const handle = makeHandle({
    fetch: fakeFetch(() => okStream('')),
  })
  const prepared = handle.prepareCall(DOUBAO_PROVIDER, '0')
  assert.equal(prepared.model.provider, DOUBAO_PROVIDER)
  assert.equal(prepared.model.id, '0')
  assert.deepEqual([...prepared.model.inputModalities], ['text'], '本版只走纯文本')
  assert.ok(prepared.model.context.contextWindow > 0)
  assert.ok(prepared.model.defaultMaxTokens > 0)
  const efforts = prepared.model.reasoning.efforts.map((e) => e.id)
  assert.deepEqual(efforts, ['off', 'low', 'mid', 'high'])
  // xhigh=6 / max=7 未经实机验证，刻意不暴露
  assert.equal(efforts.includes('xhigh'), false)
  assert.equal(efforts.includes('max'), false)
  assert.equal(prepared.model.reasoning.defaultEffort, 'off')
})

test('handle：一次 POST 到 /chat/completion，带指纹头与 cookie', async () => {
  const fetch = fakeFetch(() => okStream(chunkText('好')))
  const handle = makeHandle({ fetch })
  const prepared = handle.prepareCall(DOUBAO_PROVIDER, '0')
  await collect(
    prepared.stream({
      // ⚠️ 基座 protocol 的 `message.content` 是 **block 数组**，不是字符串。
      // 传字符串会被静默序列化成空正文（实测：「User: 」后面什么都没有），
      // 症状是模型回一句"你还没说要做什么哦"——看着像成功。
      messages: [{ role: 'user', content: [{ type: 'text', text: '在吗' }] }],
    }),
  )

  assert.equal(fetch.calls.length, 1, '豆包不需要先建会话，只发一次')
  const [url, init] = fetch.calls[0]
  assert.equal(url, `${DEFAULT_DOUBAO_BASE_URL}/chat/completion`)
  assert.equal(init.method, 'POST')
  assert.ok(init.headers['User-Agent'].includes('SamanthaDoubao'))
  assert.equal(init.headers.cookie, `sessionid=${SECRET}`)
  const body = JSON.parse(init.body)
  assert.equal(body.messages[0].content_block[0].content.text_block.text.includes('在吗'), true)
})

test('handle：200 但返回 HTML（风控）→ 401 且点明是被拦/失效', async () => {
  const handle = makeHandle({ fetch: fakeFetch(() => htmlRes()) })
  const prepared = handle.prepareCall(DOUBAO_PROVIDER, '0')
  let caught = null
  try {
    await collect(prepared.stream({ messages: [] }))
  } catch (err) {
    caught = err
  }
  assert.ok(caught instanceof DoubaoWebError, '必须抛 DoubaoWebError 而不是把 HTML 当正文')
  assert.equal(caught.status, 401)
  assert.ok(/风控|登录态/.test(caught.message), '文案要指向真正的成因')
})

test('⭐handle：710022004 判 401（配置问题），不判 429（配额问题）', async () => {
  const handle = makeHandle({
    fetch: fakeFetch(() =>
      errRes(429, JSON.stringify({ code: 710022004, message: 'rate limited' })),
    ),
  })
  const prepared = handle.prepareCall(DOUBAO_PROVIDER, '0')
  let caught = null
  try {
    await collect(prepared.stream({ messages: [] }))
  } catch (err) {
    caught = err
  }
  assert.ok(caught instanceof DoubaoWebError)
  assert.equal(
    caught.status,
    401,
    '这个码字面是限流、真实成因是指纹不对；判 429 会让故障转移把真因藏起来',
  )
  assert.ok(/指纹|桌面客户端/.test(caught.message), '文案要把注意力引到指纹上')
})

test('handle：401/403 → 401（可转移）', async () => {
  for (const status of [401, 403]) {
    const handle = makeHandle({
      fetch: fakeFetch(() => errRes(status, 'login required')),
    })
    const prepared = handle.prepareCall(DOUBAO_PROVIDER, '0')
    let caught = null
    try {
      await collect(prepared.stream({ messages: [] }))
    } catch (err) {
      caught = err
    }
    assert.equal(caught.status, 401, `${status} 应当归一成 401`)
    assert.equal(isFailoverError(caught), true)
  }
})

test('handle：500 原样保留，不被当成"可转移"', async () => {
  const handle = makeHandle({ fetch: fakeFetch(() => errRes(500, 'boom')) })
  const prepared = handle.prepareCall(DOUBAO_PROVIDER, '0')
  let caught = null
  try {
    await collect(prepared.stream({ messages: [] }))
  } catch (err) {
    caught = err
  }
  assert.equal(caught.status, 500)
  assert.equal(isFailoverError(caught), false, '500 是服务端锅，换一家没有意义')
})

test('handle：网络错误 status=0（断网不该触发转移）', async () => {
  const handle = makeHandle({
    fetch: async () => {
      throw new Error('ECONNRESET')
    },
  })
  const prepared = handle.prepareCall(DOUBAO_PROVIDER, '0')
  let caught = null
  try {
    await collect(prepared.stream({ messages: [] }))
  } catch (err) {
    caught = err
  }
  assert.equal(caught.status, 0)
  assert.equal(isFailoverError(caught), false)
})

// ── 反向验证 ────────────────────────────────────────────────────────
test('⭐反向验证：fetch 是每次现取的，不是模块加载时固化的', async () => {
  // 先建 handle（此时还没有注入 fetch），再把 globalThis.fetch 换成哨兵。
  const handle = createDoubaoWebHandle({
    readConfig: () => ({
      cookies: { sessionid: SECRET },
      baseUrl: DEFAULT_DOUBAO_BASE_URL,
      model: '0',
      botId: 'b',
      version: '2.31.4',
      thinking: 'off',
    }),
  })
  const original = globalThis.fetch
  let called = 0
  globalThis.fetch = async () => {
    called += 1
    return okStream(chunkText('ok'))
  }
  try {
    const prepared = handle.prepareCall(DOUBAO_PROVIDER, '0')
    await collect(prepared.stream({ messages: [] }))
    assert.equal(called, 1, 'handle 必须现取 globalThis.fetch，否则单测的桩件形同虚设')
  } finally {
    globalThis.fetch = original
  }
})

test('⭐反向验证：cookie 只进请求头，绝不进 logger 文案', async () => {
  const logs = []
  const handle = createDoubaoWebHandle({
    readConfig: () => ({
      cookies: { sessionid: SECRET },
      baseUrl: DEFAULT_DOUBAO_BASE_URL,
      model: '0',
      botId: 'b',
      version: '2.31.4',
      thinking: 'off',
    }),
    fetch: fakeFetch(() => okStream(chunkText('ok'))),
    logger: {
      info: (...args) => logs.push(args.join(' ')),
      warn: (...args) => logs.push(args.join(' ')),
      error: (...args) => logs.push(args.join(' ')),
    },
  })
  const prepared = handle.prepareCall(DOUBAO_PROVIDER, '0')
  await collect(prepared.stream({ messages: [] }))
  assert.ok(logs.length > 0, '应当至少有一条建流日志（否则这条断言在测空气）')
  assert.equal(
    logs.join(' ').includes(SECRET),
    false,
    '凭证绝不能出现在日志里',
  )
})

// ── 模型目录 ────────────────────────────────────────────────────────
test('模型目录：id 全是字符串，且含实测免费档', () => {
  assert.ok(DOUBAO_MODELS.length >= 5)
  for (const model of DOUBAO_MODELS) {
    assert.equal(typeof model.id, 'string', `模型 id 必须是字符串：${model.name}`)
    assert.ok(model.id.length > 0)
    assert.equal(typeof model.name, 'string')
  }
  const ids = DOUBAO_MODELS.map((m) => m.id)
  assert.ok(ids.includes('0'), '0 是实测免费的「豆包快速」')
  assert.ok(ids.includes('seed-lite-7b'), 'slug 形式的 id 也要在里面')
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
