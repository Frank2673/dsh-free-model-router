/**
 * ProviderAdapter 抽象层的纯逻辑回归（P0 Task 2）。
 *
 * 覆盖三件容易出错的事：
 *  1. 身份：id 固定为 'deepseek-web'、label 非空（宿主据此展示与路由）；
 *  2. 透传一致性：complete() 逐项产出必须与基座 stream() 完全相同（Review Focus #4）；
 *  3. 鸭子类型齐全：七个方法必须都是 function，否则宿主调用时抛 `is not a function`
 *     （基座曾因缺 imageRequestPricing 静默失效）。
 *
 * 用法: node tests/check-provider-adapter.mjs
 */
import assert from 'node:assert/strict'
import { wrapDeepSeekAdapter } from '../src/provider-adapter.ts'

let passed = 0
const failures = []
function test(name, fn) {
  try {
    fn()
    passed += 1
  } catch (error) {
    failures.push(`x ${name}: ${error?.message ?? error}`)
  }
}

/** 等待所有异步测试跑完（本文件的断言都在 async 测试内部完成） */
const running = []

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

/** 收集 AsyncIterable（async generator 的 next 是异步的） */
async function collect(iterable) {
  const out = []
  for await (const item of iterable) out.push(item)
  return out
}

running.push(
  (async () => {
    const base = makeBase()
    const a = wrapDeepSeekAdapter(base)

    test('身份：id === deepseek-web，label 为非空字符串', () => {
      assert.equal(a.id, 'deepseek-web')
      assert.equal(typeof a.label, 'string')
      assert.ok(a.label.length > 0)
    })
    test('七个鸭子类型方法全部是 function', () => {
      for (const m of [
        'complete',
        'providerInfo',
        'providerRetryPolicy',
        'imageRequestPricing',
        'listModels',
        'resolveModel',
        'prepareCall',
      ]) {
        assert.equal(typeof a[m], 'function', `${m} 必须是 function`)
      }
    })

    // 透传一致性（Review Focus #4）：逐项 deepEqual，而不是只看"能跑"
    const options = { prompt: 'x' }
    const produced = await collect(a.complete(options))
    test('透传一致性：complete 产出与 base.stream 逐项 deepEqual', () => {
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

    // 保证：调用七个方法不会抛 is not a function，并把参数原样转发
    const info = a.providerInfo('p1')
    const retry = a.providerRetryPolicy('p1')
    const pricing = a.imageRequestPricing('p1', 'm1')
    const models = a.listModels('p1')
    const resolved = a.resolveModel('p1', 'm1')
    const ac = new AbortController()
    const prepared = a.prepareCall('p1', 'm1', ac.signal)
    test('鸭子类型方法把参数原样转发给 base', () => {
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
  })(),
)

await Promise.all(running)
console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : '，全部通过 OK'}`)
for (const f of failures) console.log('  ' + f)
if (failures.length) process.exitCode = 1
