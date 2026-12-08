/**
 * 路由核心机制回归（P1 Task 1）。
 *
 * 覆盖用户拍板的四件事 + 一道工程约束：
 *  1. 手动选中：currentId 指向的路由优先，即使它 priority 更大；
 *  2. priority 择优：currentId 为空/失效时按 priority 升序取第一条；
 *  3. 故障转移：额度耗尽 / 401 / 429 触发，跳到下一条可用路由；
 *  4. 全部耗尽：抛明确错误（含路由数量），不静默 succeeds；
 *  5. 跨 provider 上下文重置：仅在 provider **真的变了**时回调；
 *  6. 工程约束：一旦产出 chunk 再失败，禁止故障转移（否则重复输出）。
 *
 * 所有 provider 都是依赖注入的假件，不依赖任何真实 Key 或账号。
 *
 * ⚠️ harness 形态：用例登记后串行 await（同 check-provider-adapter.mjs），
 * 避免 async 断言写成 unhandled rejection 却打"全部通过 OK"的假绿。
 *
 * 用法: node tests/check-router-core.mjs
 */
import assert from 'node:assert/strict'
import {
  isFailoverError,
  sortRoutesByPriority,
  pickRoute,
  createFailoverStream,
} from '../src/router-core.ts'

let passed = 0
const failures = []
const queue = []
function test(name, fn) {
  queue.push([name, fn])
}

function route(id, provider, priority = 0, enabled = true) {
  return { id, provider, enabled, priority, quotaLimit: null }
}
function state(currentId, routes) {
  return { currentId, routes }
}
async function collect(iterable) {
  const out = []
  for await (const item of iterable) out.push(item)
  return out
}
function httpError(message, status) {
  return Object.assign(new Error(message), { status })
}

/**
 * 假 provider handle。
 * plan: 数组，元素为 {chunk} 或 {throw}；每次 prepareCall 都新建一条独立 stream。
 */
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

// ── isFailoverError ────────────────────────────────────────────────────
test('isFailoverError：401 / 429 / quota / 额度 都触发转移', () => {
  assert.equal(isFailoverError(httpError('unauthorized', 401)), true)
  assert.equal(isFailoverError(httpError('rate limited', 429)), true)
  assert.equal(isFailoverError(new Error('daily quota exceeded')), true)
  assert.equal(isFailoverError(new Error('今日额度已用完')), true)
})

test('反向：普通业务错误不触发转移', () => {
  assert.equal(isFailoverError(new Error('bad request')), false)
  assert.equal(isFailoverError(httpError('validation failed', 400)), false)
  assert.equal(isFailoverError(null), false)
  assert.equal(isFailoverError('401'), false, '纯字符串不是 Error 形态，不误判')
})

// ── sortRoutesByPriority ───────────────────────────────────────────────
test('priority 升序稳定排序，且不改原数组', () => {
  const rs = [route('c', 'cp', 5), route('a', 'ap', 0), route('b', 'bp', 0)]
  const sorted = sortRoutesByPriority(rs)
  assert.deepEqual(
    sorted.map((r) => r.id),
    ['a', 'b', 'c'],
  )
  assert.deepEqual(
    rs.map((r) => r.id),
    ['c', 'a', 'b'],
    '原数组不能被 mutate',
  )
})

// ── pickRoute ──────────────────────────────────────────────────────────
test('pickRoute：手动选中优先，即使 priority 更大', () => {
  const s = state('b', [route('a', 'ap', 0), route('b', 'bp', 9)])
  assert.equal(pickRoute(s)?.id, 'b')
})

test('pickRoute：currentId 为空 → priority 择优', () => {
  const s = state(null, [route('a', 'ap', 5), route('b', 'bp', 1)])
  assert.equal(pickRoute(s)?.id, 'b')
})

test('pickRoute：跳过 disabled 与本轮 unavailable', () => {
  const s = state('a', [route('a', 'ap', 0, false), route('b', 'bp', 1), route('c', 'cp', 2)])
  assert.equal(pickRoute(s)?.id, 'b', 'currentId 指向 disabled → 回退 priority')
  assert.equal(pickRoute(s, new Set(['b']))?.id, 'c', 'b 本轮不可用 → 顺延 c')
})

test('反向：全部不可用 → null（调用方负责报明确错误）', () => {
  const s = state('a', [route('a', 'ap', 0), route('b', 'bp', 1)])
  assert.equal(pickRoute(s, new Set(['a', 'b'])), null)
  const s2 = state('ghost', [route('a', 'ap', 0, false)])
  assert.equal(pickRoute(s2), null, 'currentId 不存在 + 唯一路由 disabled')
})

// ── createFailoverStream ───────────────────────────────────────────────
test('单路由成功：只调一次，切换回调 (null, provider)', async () => {
  const a = fakeHandle([{ chunk: 'x' }])
  const switches = []
  const out = await collect(
    createFailoverStream({ prompt: 'p' }, {
      state: state(null, [route('a', 'ap')]),
      model: 'm',
      getHandle: (p) => (p === 'ap' ? a : null),
      onProviderSwitch: (f, t) => switches.push([f, t]),
    }),
  )
  assert.deepEqual(out, ['x'])
  assert.deepEqual(switches, [[null, 'ap']])
  assert.equal(a.calls.filter((c) => c[0] === 'stream').length, 1)
})

test('401 故障转移：A 失败 → B 成功，切换回调 (ap, bp)', async () => {
  const a = fakeHandle([{ throw: httpError('401', 401) }])
  const b = fakeHandle([{ chunk: 'ok' }])
  const switches = []
  const out = await collect(
    createFailoverStream({ prompt: 'p' }, {
      state: state(null, [route('a', 'ap', 0), route('b', 'bp', 1)]),
      model: 'm',
      getHandle: (p) => (p === 'ap' ? a : p === 'bp' ? b : null),
      onProviderSwitch: (f, t) => switches.push([f, t]),
    }),
  )
  assert.deepEqual(out, ['ok'])
  assert.deepEqual(switches, [
    [null, 'ap'],
    ['ap', 'bp'],
  ])
})

test('全部耗尽：抛明确错误（含路由数量）', async () => {
  const boom = httpError('quota exceeded', 429)
  const a = fakeHandle([{ throw: boom }])
  const b = fakeHandle([{ throw: boom }])
  await assert.rejects(
    collect(
      createFailoverStream({}, {
        state: state(null, [route('a', 'ap'), route('b', 'bp')]),
        model: 'm',
        getHandle: (p) => (p === 'ap' ? a : p === 'bp' ? b : null),
      }),
    ),
    /2/,
  )
})

test('仅跨 provider 才重置：同 provider 两路由转移不重复回调', async () => {
  const a = fakeHandle([{ throw: httpError('401', 401) }])
  const a2 = fakeHandle([{ chunk: 'ok' }])
  const switches = []
  let n = 0
  const out = await collect(
    createFailoverStream({}, {
      state: state(null, [route('a', 'ap', 0), route('b', 'ap', 1)]),
      model: 'm',
      getHandle: () => (++n === 1 ? a : a2),
      onProviderSwitch: (f, t) => switches.push([f, t]),
    }),
  )
  assert.deepEqual(out, ['ok'])
  assert.deepEqual(switches, [[null, 'ap']], 'provider 没变就不该再次重置上下文')
})

test('反向：产出 chunk 后再失败不转移，直接抛错（避免重复输出）', async () => {
  const a = fakeHandle([{ chunk: 'partial' }, { throw: new Error('stream broke') }])
  const b = fakeHandle([{ chunk: 'should-not-appear' }])
  await assert.rejects(
    collect(
      createFailoverStream({}, {
        state: state(null, [route('a', 'ap'), route('b', 'bp')]),
        model: 'm',
        getHandle: (p) => (p === 'ap' ? a : p === 'bp' ? b : null),
      }),
    ),
    /stream broke/,
  )
  assert.equal(b.calls.some((c) => c[0] === 'stream'), false, 'B 不应被调用')
})

test('未接入的 provider（getHandle 返回 null）被跳过', async () => {
  const b = fakeHandle([{ chunk: 'ok' }])
  const out = await collect(
    createFailoverStream({}, {
      state: state(null, [route('ghost', 'ghost'), route('b', 'bp')]),
      model: 'm',
      getHandle: (p) => (p === 'bp' ? b : null),
    }),
  )
  assert.deepEqual(out, ['ok'])
})

test('signal 原样传到每个 provider 的 prepareCall', async () => {
  const ac = new AbortController()
  const a = fakeHandle([{ chunk: 'x' }])
  await collect(
    createFailoverStream({}, {
      state: state(null, [route('a', 'ap')]),
      model: 'm',
      signal: ac.signal,
      getHandle: () => a,
    }),
  )
  assert.deepEqual(a.calls[0], ['prepare', 'ap', 'm', ac.signal])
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
