/**
 * host 端「免费模型路由」API 的契约测试（P0 Task 4）。
 *
 * 覆盖五件容易出错的事：
 *  1. 注册前缀与 kind：必须是 `/free-model-router/api` + `kind: 'prefix'`，
 *     否则前端 fetch 的地址与宿主路由表对不上（表现为 404，且不报错）。
 *  2. GET /routes 必须真的回当前路由表（{currentId, routes:[...]}），
 *     且 Content-Type 含 application/json（前端直接 `response.json()`）。
 *  3. POST /routes/select 必须**真的落盘** —— 再 loadRoutes() 读一次确认 currentId 变了。
 *     只回 200 不写文件是最典型的"看起来能用、重启就丢"的假实现。
 *  4. 非法 id → 400（不是 500，也不是 200 假装成功）。
 *  5. POST /routes/toggle 必须真的落盘且 enabled 取反；非法 id → 400。
 *
 * 测试隔离：本文件自己钉住临时 DSH_HOME（**在 import 目标模块之前**），
 * `src/paths.ts` 的 resolveDshHome() 每次现读 env，所以顺序不能颠倒。
 * 单独 `node tests/check-router-api.mjs` 跑也不污染用户真实的 ~/.dsh。
 *
 * 用法: node tests/check-router-api.mjs
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const HOME = mkdtempSync(join(tmpdir(), 'dsh-router-api-'))
const savedHome = process.env.DSH_HOME
process.env.DSH_HOME = HOME

let passed = 0
const failures = []

/**
 * 用例登记 + 串行执行。
 *
 * ⚠️ 这里必须是「登记 → 统一 await」，不能写成 `test(name, asyncFn)` 直接调用。
 * 之前那版是同步调用 async 用例：断言发生在 try/catch 之外（失败变成 unhandled rejection，
 * 汇总行还照打"全部通过 OK"），而且用例的 promise 没人 await，`finally` 里的
 * 「恢复 env + 删临时目录」会**先于**用例真正跑完执行 ⇒ 用例恢复时 DSH_HOME 已被还原，
 * `resolveDshHome()` 退回真实 ~/.dsh ⇒ 写盘 EPERM ⇒ 500。
 * 那种"假绿 + 假红"是最难查的一类问题，所以这里改成显式串行。
 */
const queue = []
function test(name, fn) {
  queue.push([name, fn])
}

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

/** 假 ctx：捕获 webServer.register 的注册项；effect 立即执行并收好 disposer。 */
function makeCtx() {
  const registered = []
  const disposers = []
  const effectCalls = []
  // effectDepth：effect 回调**执行期间**为 >0。
  // register 记录自己被登记时的 depth ⇒ 能证明「注册确实发生在 effect 回调里」，
  // 而不是「代码里恰好有 ctx.effect 这个词」。
  let effectDepth = 0
  return {
    registered,
    disposers,
    effectCalls,
    effect(fn, label) {
      effectCalls.push({ label: String(label ?? '') })
      effectDepth += 1
      let disposer
      try {
        disposer = fn()
      } finally {
        effectDepth -= 1
      }
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    webServer: {
      register(route) {
        registered.push({ ...route, effectDepth })
        return () => {}
      },
    },
    logger: { info() {}, warn() {}, debug() {} },
  }
}

/** 假请求：EventEmitter 冒充 IncomingMessage（readJsonBody 只用到 on/off/complete）。 */
function makeReq(method, pathname, body) {
  const req = new EventEmitter()
  req.method = method
  req.url = pathname
  req.complete = true
  req.resume = () => {}
  // body 用微任务投递：readJsonBody 在 await 之前就同步挂好了监听器。
  queueMicrotask(() => {
    if (body !== undefined) req.emit('data', Buffer.from(body, 'utf8'))
    req.emit('end')
  })
  return req
}

/** 假响应：记录 status / headers / body。 */
function makeRes() {
  return {
    status: 0,
    headers: null,
    body: '',
    headersSent: false,
    destroyed: false,
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
      this.headersSent = true
    },
    end(text) {
      if (text !== undefined) this.body = String(text)
    },
  }
}

try {
  const api = await import('../src/router-api.ts')
  const routes = await import('../src/router-routes.ts')

  const ctx = makeCtx()
  api.registerRouterApi(ctx)

  // ── 1. 注册前缀 + kind ────────────────────────────────────────────────
  test('注册路径是 /free-model-router/api 且 kind === prefix', () => {
    assert.equal(ctx.registered.length, 1, '应当只注册一条路由')
    const route = ctx.registered[0]
    assert.equal(route.kind, 'prefix')
    assert.equal(route.path, '/free-model-router/api')
    assert.equal(typeof route.handler, 'function', '必须提供 handler')
  })

  // ⚠️ 这条不能省：注册是**可回滚的副作用**（webServer.register 返回的 disposer 负责摘路由）。
  //    不挂 ctx.effect，插件卸载/热重载后就会留下僵尸路由（路由表里还有，handler 却没人管）。
  //    断言用 effectDepth（register 被调用时的 effect 嵌套深度），
  //    而不是「代码里出现过 ctx.effect」——后者对"注册在 effect 外面"完全瞎。
  test('路由注册发生在 ctx.effect 回调内（否则卸载会留僵尸路由）', () => {
    assert.ok(ctx.effectCalls.length >= 1, '必须调用 ctx.effect')
    assert.ok(
      ctx.effectCalls.some((c) => c.label.includes('free-model-router')),
      'effect 必须带可辨识的标签（便于排查/卸载时定位）',
    )
    const route = ctx.registered[0]
    assert.equal(route.effectDepth, 1, 'webServer.register 必须在 ctx.effect 回调里被调用')
    assert.equal(ctx.disposers.length, 1, 'effect 回调必须返回 disposer（webServer.register 的返回值）')
  })

  const handler = ctx.registered[0].handler

  /** 调一次 handler，返回 {status, headers, body, json}。 */
  async function call(method, pathname, body) {
    const res = makeRes()
    await handler(makeReq(method, pathname, body), res)
    let json = null
    try {
      json = JSON.parse(res.body)
    } catch {
      json = null
    }
    return { status: res.status, headers: res.headers, body: res.body, json }
  }

  // ── 2. GET /routes ────────────────────────────────────────────────────
  test('GET /routes 返回当前 RoutesState 且 Content-Type 是 JSON', async () => {
    const res = await call('GET', '/free-model-router/api/routes')
    assert.equal(res.status, 200)
    assert.ok(String(res.headers?.['content-type']).includes('application/json'), 'Content-Type 必须是 JSON')
    assert.ok(res.json && typeof res.json === 'object', '响应体必须是 JSON 对象')
    assert.ok(Array.isArray(res.json.routes), '响应体必须含 routes 数组')
    assert.ok('currentId' in res.json, '响应体必须含 currentId')
    assert.equal(res.json.routes.length, 1, 'P0 缺省只有一条路由')
    assert.equal(res.json.routes[0].id, 'deepseek-web')
  })

  // ── 3. POST /routes/select：合法 id → 200 且真的落盘 ───────────────────
  test('POST /routes/select 合法 id 返回 200 且 currentId 真的落盘', async () => {
    // 先把 currentId 置空，这样「变了」才是可观测的（缺省就是 deepseek-web，
    // 直接 select 它会得到一个永远为真的假判据）。
    const seeded = routes.defaultRoutesState()
    routes.saveRoutes({ ...seeded, currentId: null })
    assert.equal(routes.loadRoutes().currentId, null, '前置条件：currentId 已置空')

    const res = await call('POST', '/free-model-router/api/routes/select', JSON.stringify({ id: 'deepseek-web' }))
    assert.equal(res.status, 200)
    assert.ok(res.json && res.json.currentId === 'deepseek-web', '响应体应回新的 currentId')
    assert.ok(existsSync(routes.routesFile()), 'select 必须落盘（routes.json 应存在）')

    // 重新读盘（模拟重启）—— 这是"真落盘"的唯一证据
    const reloaded = routes.loadRoutes()
    assert.equal(reloaded.currentId, 'deepseek-web', '落盘后 currentId 必须真的变了')
  })

  // ── 4. POST /routes/select：非法 id → 400 ─────────────────────────────
  test('POST /routes/select 非法 id 返回 400 且不落盘', async () => {
    const before = routes.loadRoutes()
    const res = await call('POST', '/free-model-router/api/routes/select', JSON.stringify({ id: '不存在' }))
    assert.equal(res.status, 400, `非法 id 必须是 400，实际 ${res.status}`)
    assert.ok(res.json && res.json.ok === false, '错误响应应带 ok:false')
    assert.deepEqual(routes.loadRoutes(), before, '非法 id 不许改动路由表')
  })

  test('POST /routes/select 缺 id 字段返回 400', async () => {
    const res = await call('POST', '/free-model-router/api/routes/select', JSON.stringify({}))
    assert.equal(res.status, 400)
  })

  // ── 5. POST /routes/toggle：合法 / 非法 id ────────────────────────────
  test('POST /routes/toggle 合法 id 返回 200 且 enabled 真的取反并落盘', async () => {
    const before = routes.loadRoutes()
    assert.equal(before.routes[0].enabled, true, '前置条件：这条路由初始是启用的')

    const res = await call('POST', '/free-model-router/api/routes/toggle', JSON.stringify({ id: 'deepseek-web' }))
    assert.equal(res.status, 200)
    assert.ok(res.json && res.json.routes[0].enabled === false, '响应体应回 enabled:false')

    const reloaded = routes.loadRoutes()
    assert.equal(reloaded.routes[0].enabled, false, 'enabled 必须真的取反并落盘')
    assert.equal(reloaded.currentId, before.currentId, 'toggle 不许改 currentId')

    // 复位，免得影响后续用例的读数
    await call('POST', '/free-model-router/api/routes/toggle', JSON.stringify({ id: 'deepseek-web' }))
    assert.equal(routes.loadRoutes().routes[0].enabled, true, '复位后应回到启用')
  })

  test('POST /routes/toggle 非法 id 返回 400 且不落盘', async () => {
    const before = routes.loadRoutes()
    const res = await call('POST', '/free-model-router/api/routes/toggle', JSON.stringify({ id: '不存在' }))
    assert.equal(res.status, 400, `非法 id 必须是 400，实际 ${res.status}`)
    assert.deepEqual(routes.loadRoutes(), before, '非法 id 不许改动路由表')
  })

  test('未知子路由返回 404', async () => {
    const res = await call('GET', '/free-model-router/api/nope')
    assert.equal(res.status, 404)
  })

  // 全部用例在这里**真正跑完**之后，才会进 finally 恢复 env / 删临时目录。
  await runAll()
} catch (error) {
  failures.push(`x 载入模块/执行失败: ${error?.message ?? error}`)
} finally {
  if (savedHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = savedHome
  rmSync(HOME, { recursive: true, force: true })
}

console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : '，全部通过 OK'}`)
for (const f of failures) console.log('  ' + f)
if (failures.length) process.exitCode = 1
