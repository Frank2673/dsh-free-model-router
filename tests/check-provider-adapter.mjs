/**
 * ProviderAdapter 抽象层的纯逻辑回归（P0 Task 2，Task 4 扩展）。
 *
 * 覆盖四件容易出错的事：
 *  1. 身份：id 固定为 'deepseek-web'、label 非空（宿主据此展示与路由）；
 *  2. 透传一致性：complete() 逐项产出必须与基座 stream() 完全相同（Review Focus #4）；
 *  3. 鸭子类型齐全：八个方法必须都是 function，否则宿主调用时抛 `is not a function`
 *     （基座曾因缺 imageRequestPricing 静默失效；Task 4 又补上了 imageRequestTarget）。
 *  4. 公共面不收窄：wrapper 接管注册后，基座原始 adapter 上的 `stream()` 必须在
 *     wrapper 上同样存在（否则既有直接调用 `.stream()` 的代码会静默拿到 undefined）。
 *
 * ⚠️ harness 形态：所有用例**登记后串行 await**。
 * 早期版本把 async 用例同步调用、断言写在 try/catch 之外，失败会变成 unhandled
 * rejection，汇总行却照样打"全部通过 OK"——那是假绿。改成队列后，失败会真的变红。
 *
 * 用法: node tests/check-provider-adapter.mjs
 */
import assert from 'node:assert/strict'
import { wrapDeepSeekAdapter } from '../src/provider-adapter.ts'

let passed = 0
const failures = []
const queue = []

/** 登记一个用例（不在此处执行，统一由 runAll 串行 await）。 */
function test(name, fn) {
  queue.push([name, fn])
}

/** 假基座：stream 产出两个 chunk，其余方法只作存在性验证 */
function makeBase() {
  const calls = { stream: [], providerInfo: [], retry: [], pricing: [], list: [], resolve: [], prepare: [] }
  return {
    calls,
    async *stream(options) {
      calls.stream.push(options)
      yield { type: 'chunk', text: 'a' }
      yield { type: 'chunk', text: 'b' }
    },
    providerInfo(provider) {
      calls.providerInfo.push(provider)
      return { id: provider, name: `name:${provider}` }
    },
    providerRetryPolicy(provider) {
      calls.retry.push(provider)
      return { maxRetries: 2 }
    },
    imageRequestPricing(provider, model) {
      calls.pricing.push([provider, model])
      return undefined
    },
    listModels(provider) {
      calls.list.push(provider)
      return ['m1', 'm2']
    },
    resolveModel(provider, model) {
      calls.resolve.push([provider, model])
      return { id: model }
    },
    prepareCall(provider, model, signal) {
      calls.prepare.push([provider, model, signal])
      return { provider, model, signal }
    },
  }
}

/** 假基座：额外实现了 imageRequestTarget（用于验证 wrapper 优先转发 base 的实现） */
function makeBaseWithTarget() {
  const base = makeBase()
  base.calls.target = []
  base.imageRequestTarget = (provider, model, image) => {
    base.calls.target.push([provider, model, image])
    return { width: 100, height: 200, maxBytes: 1234 }
  }
  return base
}

/** 收集 AsyncIterable（async generator 的 next 是异步的） */
async function collect(iterable) {
  const out = []
  for await (const item of iterable) out.push(item)
  return out
}

const base = makeBase()
const a = wrapDeepSeekAdapter(base)
const options = { prompt: 'x' }

test('身份：id === deepseek-web，label 为非空字符串', () => {
  assert.equal(a.id, 'deepseek-web')
  assert.equal(typeof a.label, 'string')
  assert.ok(a.label.length > 0)
})

test('八个鸭子类型方法全部是 function', () => {
  for (const m of [
    'complete',
    'providerInfo',
    'providerRetryPolicy',
    'imageRequestPricing',
    'imageRequestTarget',
    'listModels',
    'resolveModel',
    'prepareCall',
  ]) {
    assert.equal(typeof a[m], 'function', `${m} 必须是 function`)
  }
})

// 透传一致性（Review Focus #4）：逐项 deepEqual，而不是只看"能跑"
test('透传一致性：complete 产出与 base.stream 逐项 deepEqual', async () => {
  const produced = await collect(a.complete(options))
  assert.deepEqual(produced, [
    { type: 'chunk', text: 'a' },
    { type: 'chunk', text: 'b' },
  ])
  assert.deepEqual(base.calls.stream, [options], 'options 原样透传给 base.stream')
})

test('checkQuota / noteUsage 本期不实现', () => {
  assert.equal(a.checkQuota, undefined)
  assert.equal(a.noteUsage, undefined)
})

// ── stream 同名透传（Task 4 回归修复）────────────────────────────────────
// 为什么单列：Task 4 把注册给 ctx.llm 的对象从基座原始 adapter 换成 wrapper，
// 而基座原始 adapter 上有 `stream()`。wrapper 若不补，直接调用 `.stream()` 的既有代码
// 会静默拿到 undefined（基线回归用例 check-auth-recheck.mjs 就因此红过）。
test('stream 透传：wrapper 上必须存在同名方法（公共面不收窄）', () => {
  assert.equal(typeof a.stream, 'function', 'wrapper 必须保留 base 的 stream 方法')
})

test('stream 透传：产出与 base.stream 完全一致，且 options 原样转发', async () => {
  const before = base.calls.stream.length
  const produced = await collect(a.stream({ prompt: 'y' }))
  assert.deepEqual(produced, [
    { type: 'chunk', text: 'a' },
    { type: 'chunk', text: 'b' },
  ])
  assert.equal(base.calls.stream.length, before + 1, 'stream 必须真的调用了 base.stream')
  assert.deepEqual(base.calls.stream[before], { prompt: 'y' }, 'options 原样转发')
})

// 保证：调用七个方法不会抛 is not a function，并把参数原样转发
test('鸭子类型方法把参数原样转发给 base', () => {
  const info = a.providerInfo('p1')
  const retry = a.providerRetryPolicy('p1')
  const pricing = a.imageRequestPricing('p1', 'm1')
  const models = a.listModels('p1')
  const resolved = a.resolveModel('p1', 'm1')
  const ac = new AbortController()
  const prepared = a.prepareCall('p1', 'm1', ac.signal)
  assert.deepEqual(info, { id: 'p1', name: 'name:p1' })
  assert.deepEqual(retry, { maxRetries: 2 })
  assert.equal(pricing, undefined)
  assert.deepEqual(models, ['m1', 'm2'])
  assert.deepEqual(resolved, { id: 'm1' })
  assert.deepEqual(prepared, { provider: 'p1', model: 'm1', signal: ac.signal })
  assert.deepEqual(base.calls.providerInfo, ['p1'])
  assert.deepEqual(base.calls.retry, ['p1'])
  assert.deepEqual(base.calls.pricing, [['p1', 'm1']])
  assert.deepEqual(base.calls.list, ['p1'])
  assert.deepEqual(base.calls.resolve, [['p1', 'm1']])
  assert.deepEqual(base.calls.prepare, [['p1', 'm1', ac.signal]])
})

// ── imageRequestTarget（Task 4 补）────────────────────────────────────
// 为什么单列：宿主 registry 在图片请求路径上**无条件**调用
// `adapter.imageRequestTarget(provider, model, image)`，缺了就是显式的
// `... .imageRequestTarget is not a function`（与 imageRequestPricing 同类的坑）。
// wrapper 必须在 base 没实现时自己兜底，且语义与宿主基类一致：
// 保持归一化后的尺寸与字节上限。
test('imageRequestTarget 是 function（宿主会无条件调用）', () => {
  assert.equal(typeof a.imageRequestTarget, 'function')
})

test('base 未实现 imageRequestTarget 时按宿主基类语义兜底', () => {
  const target = a.imageRequestTarget('p1', 'm1', { width: 640, height: 480, bytes: 99999 })
  assert.deepEqual(target, { width: 640, height: 480, maxBytes: 99999 })
})

test('base 自己实现了 imageRequestTarget 时优先转发', () => {
  const withTarget = makeBaseWithTarget()
  const wrapped = wrapDeepSeekAdapter(withTarget)
  const target = wrapped.imageRequestTarget('p1', 'm1', { width: 640, height: 480, bytes: 99999 })
  assert.deepEqual(target, { width: 100, height: 200, maxBytes: 1234 })
  assert.deepEqual(withTarget.calls.target, [['p1', 'm1', { width: 640, height: 480, bytes: 99999 }]])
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
