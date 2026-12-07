/**
 * RouteManager 路由表骨架的纯逻辑回归（P0 Task 3）。
 *
 * 覆盖 Review Focus 的四条失败模式：
 *  #1 脏 routes.json：null / 缺 id / 重复 id / 非布尔 enabled / 非数字 priority
 *     —— 坏条目丢弃、好条目保留、字段规整为合法类型、不崩；
 *  #2 手动选中确定性：重复 select 幂等，save→load（重启）后 currentId 不变；
 *  #3 非法 id 拒绝：selectRoute / toggleRoute 抛 Error 且入参 state 深比较不变；
 *  #5 首次启动无 routes.json：defaultRoutesState() / loadRoutes() 自动注入
 *     恰好 1 条 deepseek-web 路由且 currentId 指向它。
 *
 * 额外守住：状态目录必须是 <DSH_HOME>/free-model-router，不能复用基座 web-login/；
 * saveRoutes 必须原子落盘（目录不存在会建、写完无 .tmp 残留、真的走 rename 而不是直写目标）。
 * 不可变更新：selectRoute / toggleRoute 对**合法** id 也必须返回新对象、入参深比较不变。
 *
 * 测试隔离：本文件自己钉住临时 DSH_HOME，单独 node tests/xxx.mjs 直接跑也不污染真实目录。
 * 用法: node tests/check-router-routes.mjs
 */
import assert from 'node:assert/strict'
import fsDefault, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const HOME = mkdtempSync(join(tmpdir(), 'dsh-router-routes-'))
const savedHome = process.env.DSH_HOME
process.env.DSH_HOME = HOME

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

try {
  const m = await import('../src/router-routes.ts')

  // ── 路径：必须与基座 web-login/ 分开 ──────────────────────────────────
  test('routerDir / routesFile 指向 <DSH_HOME>/free-model-router/routes.json', () => {
    assert.equal(m.routerDir(), join(HOME, 'free-model-router'))
    assert.equal(m.routesFile(), join(HOME, 'free-model-router', 'routes.json'))
    assert.ok(!m.routesFile().includes('web-login'), '不许复用基座 web-login/ 状态目录')
  })

  // ── Review Focus #5：首次启动无 routes.json ───────────────────────────
  test('#5 缺省引导：defaultRoutesState 恰好 1 条 deepseek-web 路由且 currentId 指向它', () => {
    const def = m.defaultRoutesState()
    assert.equal(def.currentId, 'deepseek-web')
    assert.equal(def.routes.length, 1)
    assert.deepEqual(def.routes[0], {
      id: 'deepseek-web',
      provider: 'deepseek-web',
      enabled: true,
      priority: 0,
      quotaLimit: null,
    })
    assert.equal(m.currentRoute(def), def.routes[0])
  })

  test('#5 缺省引导：normalizeRoutesState(undefined) 与空目录下的 loadRoutes() 都返回缺省形状', () => {
    assert.ok(!existsSync(m.routesFile()), '前置条件：临时 DSH_HOME 里还没有 routes.json')
    const def = m.defaultRoutesState()
    assert.deepEqual(m.normalizeRoutesState(undefined), def)
    assert.deepEqual(m.loadRoutes(), def)
    assert.equal(m.currentRoute({ currentId: null, routes: def.routes }), null)
  })

  // ── Review Focus #1：脏数据容错 ───────────────────────────────────────
  test('#1 读盘容错：坏条目丢弃、重复 id 只留第一条、好条目原样保留', () => {
    const dirty = {
      currentId: 'good-a',
      routes: [
        null,
        42,
        { provider: 'deepseek-web' }, // 缺 id → 丢
        { id: '', provider: 'deepseek-web' }, // 空 id → 丢
        {
          id: 'good-a',
          provider: 'deepseek-web',
          enabled: true,
          priority: 2,
          quotaLimit: null,
          note: 'ok',
        },
        { id: 'good-a', provider: 'other', enabled: false, priority: 99 }, // 重复 id → 丢
        { id: 'bad-fields', provider: 'deepseek-web', enabled: 'yes', priority: 'x', quotaLimit: 'n/a' },
      ],
    }
    const normalized = m.normalizeRoutesState(dirty)
    assert.deepEqual(
      normalized.routes.map((r) => r.id),
      ['good-a', 'bad-fields'],
      'null / 缺 id / 重复 id 必须被丢掉，且重复项保留第一次出现',
    )
    assert.deepEqual(normalized.routes[0], {
      id: 'good-a',
      provider: 'deepseek-web',
      enabled: true,
      priority: 2,
      quotaLimit: null,
      note: 'ok',
    })
    assert.equal(normalized.currentId, 'good-a')
  })

  test('#1 字段规整：enabled 变布尔、priority 变有限数、quotaLimit 变 number|null，不崩', () => {
    const normalized = m.normalizeRoutesState({
      currentId: 'ghost', // 指向已丢失的路由 → 不应静默保留成空选中
      routes: [
        { id: 'a', provider: 'p', enabled: 'yes', priority: 'x', quotaLimit: 'n/a' },
        { id: 'b', provider: 'p', enabled: 0, priority: NaN, quotaLimit: -1 },
        { id: 'c', provider: 'p', enabled: false, priority: 3.5, quotaLimit: 10 },
      ],
    })
    for (const r of normalized.routes) {
      assert.equal(typeof r.enabled, 'boolean', `${r.id}.enabled 必须是布尔`)
      assert.equal(typeof r.priority, 'number', `${r.id}.priority 必须是数字`)
      assert.ok(Number.isFinite(r.priority), `${r.id}.priority 必须是有限数`)
      assert.ok(
        r.quotaLimit === null || (typeof r.quotaLimit === 'number' && Number.isFinite(r.quotaLimit)),
        `${r.id}.quotaLimit 必须是 number|null`,
      )
      assert.equal(typeof r.provider, 'string')
    }
    assert.equal(normalized.routes[0].priority, 0, "'x' 不可解析 ⇒ 规整为 0")
    assert.equal(normalized.routes[1].priority, 0, 'NaN ⇒ 规整为 0')
    assert.equal(normalized.routes[2].priority, 3.5, '合法 priority 原样保留')
    assert.equal(normalized.routes[2].enabled, false, '合法 false 不能被当成真值改写')
    assert.equal(normalized.routes[2].quotaLimit, 10, '合法上限原样保留')
    assert.equal(normalized.currentId, null, 'currentId 指向不存在的 id 时不应保留')
  })

  // ── Review Focus #2：手动选中确定性与持久化 ───────────────────────────
  test('#2 手动选中 + 持久化：save→load 后 currentId 不变，重复 select 幂等', () => {
    const state = m.defaultRoutesState()
    const selected = m.selectRoute(state, 'deepseek-web')
    assert.equal(selected.currentId, 'deepseek-web')

    // saveRoutes 必须在目录不存在时自建，并原子落盘（无 .tmp 残留）
    assert.ok(!existsSync(m.routerDir()), '前置条件：路由目录还不存在')
    m.saveRoutes(selected)
    assert.ok(existsSync(m.routesFile()), 'saveRoutes 必须创建 routes.json')
    assert.equal(existsSync(m.routesFile() + '.tmp'), false, '原子写完成后不应留下 .tmp')
    assert.deepEqual(JSON.parse(readFileSync(m.routesFile(), 'utf8')), selected)

    const reloaded = m.loadRoutes() // 模拟重启
    assert.equal(reloaded.currentId, 'deepseek-web')
    assert.deepEqual(reloaded, selected)

    const again = m.selectRoute(selected, 'deepseek-web')
    assert.deepEqual(again, selected, '重复 select 同一 id 必须幂等')
  })

  // ── Review Focus #3：非法 id 拒绝且不破坏原状态 ───────────────────────
  test('#3 非法 id：selectRoute / toggleRoute 抛 Error 且入参 state 深比较不变', () => {
    const state = m.defaultRoutesState()
    const before = structuredClone(state)
    assert.throws(() => m.selectRoute(state, 'not-exist'), Error)
    assert.deepEqual(state, before, 'selectRoute 非法 id 不许改入参')
    assert.throws(() => m.toggleRoute(state, 'not-exist'), Error)
    assert.deepEqual(state, before, 'toggleRoute 非法 id 不许改入参')
  })

  test('#3 toggleRoute 合法 id：不可变更新，入参不变、currentId 不变', () => {
    const state = m.defaultRoutesState()
    const before = structuredClone(state)
    const toggled = m.toggleRoute(state, 'deepseek-web')
    assert.equal(toggled.routes[0].enabled, false, 'enabled 必须翻转')
    assert.equal(toggled.currentId, state.currentId, 'toggle 不该改当前选中')
    assert.equal(state.routes[0].enabled, true, '入参不许被就地修改')
    assert.deepEqual(state, before)
  })

  // 合法 id 的路径同样不许就地改入参（原用例只在非法 id 时断言过）
  test('#3 selectRoute 合法 id：currentId 真被改写，且入参深比较不变（不可变更新）', () => {
    const def = m.defaultRoutesState()
    const state = { currentId: null, routes: def.routes }
    const before = structuredClone(state)
    const selected = m.selectRoute(state, 'deepseek-web')
    assert.equal(selected.currentId, 'deepseek-web', 'selectRoute 必须把 currentId 改成选中的 id')
    assert.notEqual(selected, state, '必须返回新对象')
    assert.deepEqual(state, before, 'selectRoute 合法 id 也不许就地改入参')
  })

  // currentId 指向不存在的路由时必须返回 null（不是 undefined）
  test('#1 currentRoute 指向不存在的 id 时返回 null', () => {
    const def = m.defaultRoutesState()
    const ghost = { currentId: 'ghost', routes: def.routes }
    assert.equal(m.currentRoute(ghost), null, 'currentId 指向不存在的路由必须返回 null')
  })

  // ── 原子写：必须真的走 rename(tmp → target)，不能直写目标文件 ──────────
  test('#2 原子写：saveRoutes 真的走 rename(tmp → target)，不是直写目标文件', () => {
    const originalRename = fsDefault.renameSync
    const calls = []
    fsDefault.renameSync = (from, to) => {
      calls.push([String(from), String(to)])
      return originalRename(from, to)
    }
    syncBuiltinESMExports()
    try {
      m.saveRoutes(m.defaultRoutesState())
    } finally {
      fsDefault.renameSync = originalRename
      syncBuiltinESMExports()
    }
    assert.equal(calls.length, 1, `saveRoutes 必须调用一次 renameSync，实际 ${calls.length} 次`)
    assert.equal(calls[0][0], m.routesFile() + '.tmp', 'rename 的源必须是同目录 .tmp')
    assert.equal(calls[0][1], m.routesFile(), 'rename 的目标必须是 routes.json')
  })

  // ── 坏 JSON / 非对象输入兜底（放在最后：会真的写坏 routes.json）──────
  test('#1 坏 JSON / 非对象输入不崩：loadRoutes 返回缺省状态', () => {
    assert.deepEqual(m.normalizeRoutesState(null), m.defaultRoutesState())
    assert.deepEqual(m.normalizeRoutesState('garbage'), m.defaultRoutesState())
    // routes 字段不是数组（对象但结构坏）同样要回落缺省，不能变成空表
    assert.deepEqual(
      m.normalizeRoutesState({ currentId: 'x', routes: 'not-an-array' }),
      m.defaultRoutesState(),
    )
    mkdirSync(m.routerDir(), { recursive: true })
    writeFileSync(m.routesFile(), '{not json', 'utf8')
    assert.deepEqual(m.loadRoutes(), m.defaultRoutesState())
  })
} catch (error) {
  failures.push(`x 模块加载/执行异常: ${error?.message ?? error}`)
} finally {
  if (savedHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = savedHome
  rmSync(HOME, { recursive: true, force: true })
}

console.log(
  failures.length === 0
    ? `\n通过 ${passed} 项，全部通过 OK`
    : `\n通过 ${passed} 项，失败 ${failures.length} 项\n${failures.join('\n')}`,
)
if (failures.length) process.exitCode = 1
