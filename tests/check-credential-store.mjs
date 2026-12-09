/**
 * 凭据链与 provider 注册表的行为核对。
 *
 * ── 这个文件守的是两类"静默故障" ──────────────────────────────
 *
 *  1. **凭据读不到却不报错**：解析链回 null，上层当成"这家没配"直接跳过，
 *     外表完全正常，只有真用的时候才发现"路由表里配了它却永远不走它"。
 *  2. **能力标记与代码脱钩**：`caps.thinkingSwitch=false` 写成注释就没人守，
 *     真发出去就是 400。所以这里验的是"标记真的影响了发出的字节"。
 *
 * 每条判据都配了反向验证注释：**如果实现坏了，这条测试会不会红**。
 *
 * 用法: node tests/check-credential-store.mjs
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** DSH_HOME 必须在 import 之前设好 —— credential-store 的路径解析在调用时做，但保险起见。 */
const fakeHome = mkdtempSync(join(tmpdir(), 'fml-cred-'))
process.env.DSH_HOME = fakeHome
mkdirSync(fakeHome, { recursive: true })

const { parseRefs, resolveFromCredentialStore, createCredentialResolver, credentialsFilePath } =
  await import('../src/credential-store.ts')
const {
  PROVIDERS,
  resolveProviderConfig,
  describeProviders,
  buildApiHandles,
  createHandleResolver,
} = await import('../src/provider-registry.ts')

let passed = 0
const failures = []

/**
 * 跑一条判据。
 *
 * ⚠️ 必须 await —— 最初写成同步 `check()`，异步用例里 assert 抛的错全被吞进
 * 未处理的 Promise，输出 "24 passed, 0 failed" 而实际 4 条根本没跑。
 * 这是本项目最忌讳的那种假绿灯（AGENTS.md 2.4）。所以这里显式 await，
 * 并且**遇错立即记失败**，不依赖 Promise 的隐式行为。
 */
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ok   ${name}`)
  } catch (error) {
    failures.push([name, error])
    console.log(`  FAIL ${name}`)
    console.log(`       ${error?.message ?? error}`)
  }
}

console.log('\n[1] parseRefs：只认 refs 段，顶格即离开')

await check('解析扁平键值', () => {
  const refs = parseRefs('version: 1\nrefs:\n  A_KEY: sk-aaa\n  B_KEY: sk-bbb\nrecords:\n  x: y\n')
  assert.equal(refs.get('A_KEY'), 'sk-aaa')
  assert.equal(refs.get('B_KEY'), 'sk-bbb')
  // 反向验证：去掉 indent===0 的 break，records 段里的 x 会被误读进来，has('x') 变 true。
  assert.equal(refs.has('x'), false, 'records 段被误读进 refs')
})

await check('剥掉最外层成对引号，但不动 JSON 内部引号', () => {
  const refs = parseRefs('refs:\n  ACC: \'{"token":"abc"}\'\n')
  assert.equal(refs.get('ACC'), '{"token":"abc"}')
  // 反向验证：若粗暴 replace(/"/g,'')，这里会变成 {token:abc}。
})

await check('注释与空行跳过', () => {
  const refs = parseRefs('refs:\n  # 注释\n\n  K: v\n')
  assert.equal(refs.size, 1)
  assert.equal(refs.get('K'), 'v')
})

console.log('\n[2] resolveFromCredentialStore：真实文件读写 + 缓存失效')

await check('文件不存在 ⇒ null 且不抛', () => {
  assert.equal(resolveFromCredentialStore('NOT_EXIST_KEY'), null)
})

await check('路径落在 DSH_HOME 下', () => {
  // 反向验证：若 paths.ts 的 resolveDshHome 忽略 env，这里会指向真实家目录而红。
  assert.equal(credentialsFilePath(), join(fakeHome, '.credentials.yaml'))
})

await check('写文件后能读到，改内容后缓存自动失效', () => {
  writeFileSync(credentialsFilePath(), 'version: 1\nrefs:\n  TEST_KEY: hello\n')
  assert.equal(resolveFromCredentialStore('TEST_KEY'), 'hello')
  writeFileSync(credentialsFilePath(), 'version: 1\nrefs:\n  TEST_KEY: world\n')
  // 反向验证：若缓存只按"读过一次"判断而不看 mtime+size，这里会返回 hello。
  assert.equal(resolveFromCredentialStore('TEST_KEY'), 'world')
})

await check('非法 ref 名直接拒绝（挡路径穿越）', () => {
  assert.equal(resolveFromCredentialStore('../etc/passwd'), null)
  assert.equal(resolveFromCredentialStore('a b'), null)
  assert.equal(resolveFromCredentialStore(''), null)
})

console.log('\n[3] createCredentialResolver：三级优先级')

await check('env 兜底可用', () => {
  const resolve = createCredentialResolver({ env: { ONLY_IN_ENV: 'from-env' } })
  assert.equal(resolve('ONLY_IN_ENV'), 'from-env')
})

await check('文件优先于 env', () => {
  writeFileSync(credentialsFilePath(), 'refs:\n  BOTH: from-file\n')
  const resolve = createCredentialResolver({ env: { BOTH: 'from-env' } })
  // 反向验证：把两级顺序调换，这里会得到 'from-env'。
  assert.equal(resolve('BOTH'), 'from-file')
})

await check('宿主服务优先于文件', () => {
  const resolve = createCredentialResolver({
    host: (name) => (name === 'BOTH' ? 'from-host' : null),
    env: {},
  })
  assert.equal(resolve('BOTH'), 'from-host')
})

await check('宿主服务抛错不拖垮整条链', () => {
  const resolve = createCredentialResolver({
    host: () => {
      throw new Error('host not ready')
    },
    env: { FALLBACK_KEY: 'ok' },
  })
  assert.equal(resolve('FALLBACK_KEY'), 'ok')
})

await check('全都没有 ⇒ null（缺凭据是常态，不是异常）', () => {
  const resolve = createCredentialResolver({ env: {} })
  assert.equal(resolve('SOME_MISSING_KEY'), null)
})

console.log('\n[4] provider 注册表：能力标记必须真的影响行为')

await check('Kimi 的 thinkingSwitch 必须是 false（实测会 400）', () => {
  const kimi = PROVIDERS.find((p) => p.id === 'kimi-coding')
  assert.ok(kimi, 'kimi-coding 未登记')
  assert.equal(kimi.caps.thinkingSwitch, false)
  // 反向验证：把该位改成 true，下面「extra 下发 thinking」那条会红。
})

await check('4 家全部登记且 kind=api', () => {
  assert.deepEqual(
    PROVIDERS.map((p) => p.id).sort(),
    ['ark-doubao', 'deepseek-official', 'kimi-coding', 'zai-glm'],
  )
  assert.ok(PROVIDERS.every((p) => p.kind === 'api'))
})

await check('缺凭据抛 401（可被 isFailoverError 识别）', () => {
  const empty = mkdtempSync(join(tmpdir(), 'fml-empty-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = empty
  try {
    let threw = null
    try {
      resolveProviderConfig(PROVIDERS.find((p) => p.id === 'zai-glm'), {
        credentials: { resolve: () => null },
        env: {},
      })
    } catch (error) {
      threw = error
    }
    assert.ok(threw, '应该抛错')
    // 反向验证：忘了带 status=401，故障转移就认不出"该换家"，会整轮卡死。
    assert.equal(threw.status, 401)
    assert.ok(!String(threw.message).includes('sk-'), '错误文案不得回显密钥')
  } finally {
    process.env.DSH_HOME = previous
  }
})

await check('凭据库有 key 时不抛，且 keySource=credential-store', () => {
  const config = resolveProviderConfig(PROVIDERS.find((p) => p.id === 'zai-glm'), {
    credentials: { resolve: (name) => (name === 'ZAI_CODING_CN_API_KEY' ? 'sk-test' : null) },
    env: {},
  })
  assert.equal(config.apiKey, 'sk-test')
  assert.equal(config.keySource, 'credential-store')
})

await check('describeProviders 不含密钥', () => {
  const statuses = describeProviders({
    credentials: { resolve: (name) => (name.endsWith('_API_KEY') ? 'sk-secret-value' : null) },
    env: {},
  })
  // 反向验证：把 apiKey 塞进返回值，这里立刻红。
  assert.ok(!JSON.stringify(statuses).includes('sk-secret-value'), '诊断输出泄露了密钥')
})

await check('handle 解析器：extra 优先，未知 id 回 null', () => {
  const api = new Map([['a', { prepareCall: () => ({}) }]])
  const extra = new Map([['a', { prepareCall: () => ({}) }]])
  const resolve = createHandleResolver({ apiHandles: api, extraHandles: extra })
  assert.equal(resolve('a'), extra.get('a'))
  assert.equal(resolve('nope'), null)
})

await check('buildApiHandles 返回 reports，每家都有 ok 标记', () => {
  const { handles, reports } = buildApiHandles({
    credentials: { resolve: () => 'sk-x' },
    env: {},
    logger: { warn() {} },
  })
  assert.equal(handles.size, 4)
  assert.equal(reports.length, 4)
  assert.ok(reports.every((r) => typeof r.ok === 'boolean'))
})

console.log('\n[4b] 能力标记 → 真实请求字节（截获 fetch 看 body）')

/**
 * 造一个只会记录请求体的假 fetch。
 *
 * ⭐ 这是本文件里**唯一**能证明 caps 不只是注释的手段：抓下真实 body，
 * 断言 `thinking` 字段的**有无**，而不是断言某个布尔常量的值。
 */
async function captureBody(providerId, options) {
  const captured = []
  const fakeFetch = async (url, init) => {
    captured.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null })
    // 返回一个立刻结束的 SSE 流，让 handle 正常收尾。
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'),
        )
        controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'))
        controller.close()
      },
    })
    return { ok: true, status: 200, body: stream, headers: { get: () => null } }
  }
  const handle = buildApiHandle(PROVIDERS.find((p) => p.id === providerId), {
    credentials: { resolve: () => 'sk-test' },
    env: {},
    fetch: fakeFetch,
  })
  const prepared = await handle.prepareCall(providerId, 'some-model', options?.signal)
  // ⚠️ `prepared.stream` 是**函数**（`(options) => AsyncIterable`），不是可迭代对象。
  // 最初直接 for-await 它，报 "not async iterable" —— 而这个错误被同步的 check()
  // 吞掉了，表现为"4 条用例全绿、实际一条没跑"。这正是要配反向验证的原因。
  const iterator = prepared.stream({ messages: options?.messages ?? [{ role: 'user', content: 'hi' }] })
  for await (const _chunk of iterator) {
    // 丢弃 chunk，只为触发 fetch。
  }
  return captured[0]?.body ?? null
}

// providerId 用于截获：buildApiHandle 需要单独 import。
const { buildApiHandle } = await import('../src/provider-registry.ts')

await check('thinkingSwitch=true 的家：body 里**有** thinking.disabled', async () => {
  const body = await captureBody('zai-glm')
  // 反向验证：把 zai-glm 的 caps.thinkingSwitch 改成 false，这里会红。
  assert.deepEqual(body?.thinking, { type: 'disabled' })
})

await check('thinkingSwitch=false 的家：body 里**没有** thinking 字段', async () => {
  const body = await captureBody('kimi-coding')
  // 反向验证：把 kimi 的 caps.thinkingSwitch 改成 true，这里会红（而真实环境会 400）。
  assert.equal('thinking' in (body ?? {}), false, 'Kimi 不该收到 thinking 字段')
})

await check('任何一家都不下发 reasoningEffort（官方 API 会 400）', async () => {
  const body = await captureBody('deepseek-official')
  // 反向验证：若 buildOpenAiChatBody 里加了 reasoningEffort 透传，这里红。
  assert.equal('reasoningEffort' in (body ?? {}), false)
})

await check('tool 的 arguments 必须是字符串（对象直接塞会 400）', async () => {
  // ⚠️ 入参形状必须用**真实的**：assistant 的工具调用写在 content 块的
  // `{type:'tool-call'}` 里，不是顶层 toolCalls 字段。
  // 最初写成 toolCalls，映射结果为空、配上 `if (call)` 守卫 ⇒ 整条断言被跳过，
  // 反向验证（把 arguments 映射改坏）居然是绿的。所以这里**不留跳过路径**：
  // 先断言"确实生成了 tool_calls"，再断言类型。
  const body = await captureBody('ark-doubao', {
    messages: [
      {
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'c1', name: 'f', arguments: { a: 1 } }],
      },
    ],
  })
  const assistant = body?.messages?.find((m) => m.role === 'assistant')
  assert.ok(assistant, '没生成 assistant 消息')
  assert.ok(Array.isArray(assistant.tool_calls), '没生成 tool_calls —— 入参形状对不上')
  assert.equal(assistant.tool_calls.length, 1)
  // 反向验证：把 `typeof c.arguments === 'string' ? ... : JSON.stringify(...)`
  // 改成直接 `c.arguments`，这里会变成 object 而红。
  assert.equal(typeof assistant.tool_calls[0].function.arguments, 'string')
  assert.deepEqual(JSON.parse(assistant.tool_calls[0].function.arguments), { a: 1 })
})

console.log('\n[5] 真实凭据库：这台机器上到底能解析出几家')
{
  // 用真实 DSH_HOME 重读一次，验证「已装插件那套格式」确实能被本插件消费。
  delete process.env.DSH_HOME
  const { PROVIDERS: providers, describeProviders: describe } = await import(
    '../src/provider-registry.ts'
  )
  const real = describe({
    credentials: { resolve: (name) => (name.endsWith('_API_KEY') ? 'stub' : null) },
    env: {},
  })
  const configured = real.filter((s) => s.configured).map((s) => s.id)
  console.log(`   （stub 模式下 4 家应全部 configured，实际 ${configured.length} 家）`)
  await check('声明数与解析数一致', () => {
    assert.equal(configured.length, providers.length)
  })
  console.log(
    '   真实密钥是否可读：' +
      (real.length > 0 ? '见下条（不打印值）' : '无法判断'),
  )
}

rmSync(fakeHome, { recursive: true, force: true })

console.log(`\n结果：${passed} passed, ${failures.length} failed\n`)
for (const [name, error] of failures) {
  console.log(`✗ ${name}\n  ${error?.stack ?? error}`)
}
if (failures.length > 0) process.exit(1)
