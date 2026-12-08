/**
 * wrapDeepSeekAdapter 的**路由接线**回归（P1 Task 1）。
 *
 * 与 check-provider-adapter.mjs 的分工：
 *  - 那个测"无 router 的鸭子透传一致性"；
 *  - 本文件测"注入 router 后 prepareCall 何时启用故障转移、何时保持透传"。
 *
 * 三件必须守住的事（每件都配反向验证——把实现改坏，测试必须红）：
 *  1. 无 router / 单路由 ⇒ 完全透传，prepareCall 返回基座原对象（现状不变，
 *     且避免每次请求误触发跨 provider 回调）；
 *  2. 多路由 ⇒ stream 被换成故障转移版本：首选 provider 401 时切到下一条；
 *  3. 首次发起 (null, first) **不**触发 onProviderSwitch，只有真正跨 provider
 *     切换才回调（生产接 resetContextChain，误报会清掉用户的链式上下文）。
 *
 * ⚠️ harness：用例登记后串行 await（同 check-provider-adapter.mjs），避免假绿。
 *
 * 用法: node tests/check-provider-adapter-router.mjs
 */
import assert from 'node:assert/strict'
import { wrapDeepSeekAdapter } from '../src/provider-adapter.ts'

let passed = 0
const failures = []
const queue = []
function test(name, fn) {
  queue.push([name, fn])
}

function route(id, provider, priority = 0, enabled = true) {
  return { id, provider, enabled, priority, quotaLimit: null }
}
function httpError(message, status) {
  return Object.assign(new Error(message), { status })
}
async function collect(iterable) {
  const out = []
  for await (const item of iterable) out.push(item)
  return out
}
function fakeHandle(plan) {
  const calls = []
  return {
    calls,
    async prepareCall(provider, model, signal) {
      calls.push(['prepare', provider, model, signal])
      return {
        model,
        stream: async function* (options) {
          calls.push(['stream', provider, options])
          for (const step of plan) {
            if ('throw' in step) throw step.throw
            yield step.chunk
          }
        },
      }
    },
  }
}

/** 基座：prepareCall 返回可注入的 prepared，并记录被调用次数。 */
function makeBase(prepared) {
  const base = {
    prepareCalls: 0,
    prepareCall(_provider, _model, _signal) {
      base.prepareCalls += 1
      return prepared
    },
    stream(options) {
      return prepared.stream(options)
    },
    providerInfo: (p) => ({ id: p, name: p }),
    providerRetryPolicy: () => ({}),
    imageRequestPricing: () => undefined,
    listModels: () => [],
    resolveModel: (_p, m) => ({ id: m }),
  }
  return base
}

// ── 1. 透传：无 router / 单路由 ─────────────────────────────────────────
test('无 router：prepareCall 返回基座原对象（引用相等），完全透传', () => {
  const prepared = { model: 'm', stream: async function* () { yield 'x' } }
  const base = makeBase(prepared)
  const wrapped = wrapDeepSeekAdapter(base)
  const got = wrapped.prepareCall('deepseek-web', 'm')
  assert.equal(got, prepared, '无 router 时必须是基座原对象，不做任何包装')
})

test('单路由：即便注入 router，prepareCall 仍返回基座原对象（现状不变）', () => {
  const prepared = { model: 'm', stream: async function* () { yield 'x' } }
  const base = makeBase(prepared)
  const router = {
    getState: () => ({ currentId: 'a', routes: [route('a', 'deepseek-web')] }),
    getHandle: () => null,
  }
  const wrapped = wrapDeepSeekAdapter(base, router)
  const got = wrapped.prepareCall('deepseek-web', 'm')
  assert.equal(got, prepared, '单路由不该启用故障转移（否则首推回调会误清上下文）')
})

// ── 2. 多路由：故障转移接线 ──────────────────────────────────────────────
test('多路由：首选 401 → 切到注入的第二 provider，产出其 chunk', async () => {
  const failingBase = { model: 'm', stream: async function* () { throw httpError('401', 401) } }
  const base = makeBase(failingBase)
  const second = fakeHandle([{ chunk: 'from-B' }])
  const router = {
    getState: () => ({
      currentId: 'a',
      routes: [route('a', 'deepseek-web', 0), route('b', 'provider-b', 1)],
    }),
    getHandle: (p) => (p === 'provider-b' ? second : null),
  }
  const wrapped = wrapDeepSeekAdapter(base, router)
  const prepared = await wrapped.prepareCall('deepseek-web', 'm')
  const out = await collect(prepared.stream({ prompt: 'p' }))
  assert.deepEqual(out, ['from-B'])
  assert.ok(second.calls.some((c) => c[0] === 'stream'), '第二 provider 的 stream 必须被调用')
})

test('反向：多路由但首选成功 ⇒ 只用基座 stream，不碰第二 provider', async () => {
  const okBase = { model: 'm', stream: async function* () { yield 'from-A' } }
  const base = makeBase(okBase)
  const second = fakeHandle([{ chunk: 'should-not-appear' }])
  const router = {
    getState: () => ({
      currentId: 'a',
      routes: [route('a', 'deepseek-web', 0), route('b', 'provider-b', 1)],
    }),
    getHandle: (p) => (p === 'provider-b' ? second : null),
  }
  const wrapped = wrapDeepSeekAdapter(base, router)
  const prepared = await wrapped.prepareCall('deepseek-web', 'm')
  const out = await collect(prepared.stream({ prompt: 'p' }))
  assert.deepEqual(out, ['from-A'])
  assert.equal(second.calls.length, 0, '本轮未失败，第二 provider 不该被调用')
})

// ── 3. 首推回调过滤（防误清上下文）──────────────────────────────────────
test('多路由但全部分布在 deepseek-web（无真实切换）⇒ 不触发 onProviderSwitch', async () => {
  const okBase = { model: 'm', stream: async function* () { yield 'x' } }
  const base = makeBase(okBase)
  const switches = []
  const router = {
    getState: () => ({
      currentId: 'a',
      routes: [route('a', 'deepseek-web', 0), route('b', 'deepseek-web', 1)],
    }),
    getHandle: () => null,
    onProviderSwitch: (f, t) => switches.push([f, t]),
  }
  const wrapped = wrapDeepSeekAdapter(base, router)
  const prepared = await wrapped.prepareCall('deepseek-web', 'm')
  await collect(prepared.stream({}))
  assert.deepEqual(switches, [], '首推 (null, first) 不是切换，绝不能回调')
})

test('真正跨 provider 切换 ⇒ 每次真实切换都回调，首推不回调', async () => {
  const failingBase = { model: 'm', stream: async function* () { throw httpError('429', 429) } }
  const base = makeBase(failingBase)
  const b = fakeHandle([{ throw: httpError('quota exceeded') }])
  const c = fakeHandle([{ chunk: 'ok-C' }])
  const switches = []
  const router = {
    getState: () => ({
      currentId: 'a',
      routes: [
        route('a', 'deepseek-web', 0),
        route('b', 'provider-b', 1),
        route('c', 'provider-c', 2),
      ],
    }),
    getHandle: (p) => (p === 'provider-b' ? b : p === 'provider-c' ? c : null),
    onProviderSwitch: (f, t) => switches.push([f, t]),
  }
  const wrapped = wrapDeepSeekAdapter(base, router)
  const prepared = await wrapped.prepareCall('deepseek-web', 'm')
  const out = await collect(prepared.stream({}))
  assert.deepEqual(out, ['ok-C'])
  // deepseek-web→b 与 b→c 都是真实跨 provider，各回调一次；
  // 首推 (null, deepseek-web) 被 wrapper 过滤，不在其列。
  assert.deepEqual(switches, [
    ['deepseek-web', 'provider-b'],
    ['provider-b', 'provider-c'],
  ], '每次跨 provider 都回调，但首推 (null,first) 不回调')
})

// ── 4. getState 现取（接线约束）─────────────────────────────────────────
test('getState 每次开流都现取：面板在两次请求间加的路由能生效', async () => {
  const failingBase = { model: 'm', stream: async function* () { throw httpError('401', 401) } }
  const base = makeBase(failingBase)
  const c = fakeHandle([{ chunk: 'late-C' }])
  let getStateCalls = 0
  const router = {
    getState: () => {
      getStateCalls += 1
      return {
        currentId: 'a',
        // 第一次 prepareCall 时只有单路由；开流时变成两条（模拟面板中途加路由）。
        routes: getStateCalls === 1
          ? [route('a', 'deepseek-web')]
          : [route('a', 'deepseek-web'), route('c', 'provider-c', 1)],
      }
    },
    getHandle: (p) => (p === 'provider-c' ? c : null),
  }
  const wrapped = wrapDeepSeekAdapter(base, router)
  // prepareCall 时单路由 ⇒ 透传（getStateCalls=1）
  const prepared = wrapped.prepareCall('deepseek-web', 'm')
  assert.equal(prepared, failingBase, 'prepareCall 时仍是单路由 ⇒ 透传')
  // 但基座是真 adapter 时会返回 Promise，这里模拟 prepareCall 后路由表变化：
  // 用 Promise 形态让 withFailover 在 await 后执行，此时 getState 已是两条。
  const wrappedAsync = wrapDeepSeekAdapter(
    { ...base, prepareCall: async () => failingBase },
    router,
  )
  const preparedAsync = await wrappedAsync.prepareCall('deepseek-web', 'm')
  const out = await collect(preparedAsync.stream({}))
  assert.deepEqual(out, ['late-C'], '开流时现取的路由表应包含新加的 provider-c')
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
