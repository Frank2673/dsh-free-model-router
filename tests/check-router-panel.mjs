/**
 * 路由面板（CC Switch 式）的源码结构断言（P0 Task 4）。
 *
 * 为什么是"读源码断言"而不是跑 DOM：这个仓库的 node_modules 里**没有 react、没有 jsdom**
 * （client 是 browser bundle，react 是 external）⇒ 跑不了 DOM 单测。
 * 所以这里守的是**结构性不变量**——它们一旦被破坏，后果是"面板看起来正常但实际废了"，
 * 而且不会让任何现有用例变红：
 *
 *  1. 独立 API 前缀 `/free-model-router/api` —— 复用基座的 `/deepseek-web-login/api`
 *     会把路由请求打到基座 handler 上（基座那边没有这些路由 ⇒ 404）。
 *  2. 不用 JSX —— 本仓库 tsconfig 只收 src 下的 .ts 文件，没有 jsx 选项，.tsx 编译不过。
 *  3. 颜色只走 `--dsw-alias-*` —— `--theme-*` 在 DSH 里不存在，用了会落到深色兜底
 *     ⇒ 浅色主题下整个面板黑底（基座踩过这个坑，见 client/index.ts 顶部注释）。
 *  4. 不出现额度数字 —— P0 没有接官方配额接口，界面写死数字就是造假。
 *  5. 注册用 ctx.effect + ctx.slots.inject，id 'free-model-router'、order 47（与基座 46 错开）。
 *
 * 用法: node tests/check-router-panel.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'

const ROOT = join(import.meta.dirname, '..')
const PANEL = readFileSync(join(ROOT, 'src/client/router-panel.ts'), 'utf8')
const CLIENT = readFileSync(join(ROOT, 'src/client/index.ts'), 'utf8')
const CLIENT_AST = ts.createSourceFile('client.ts', CLIENT, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)

let passed = 0
const failures = []
const test = (name, fn) => {
  try {
    fn()
    passed += 1
  } catch (error) {
    failures.push(`x ${name}: ${error?.message ?? error}`)
  }
}

test('面板用自己的 API 前缀，不复用基座的', () => {
  assert.ok(/const ROUTER_API = '\/free-model-router\/api'/.test(PANEL), '面板必须声明 /free-model-router/api')
  assert.ok(!/'\/deepseek-web-login\/api'/.test(PANEL), '面板不能引用基座前缀（基座 api() 未导出，且路由不在那边）')
  assert.ok(/fetch\(ROUTER_API \+ path/.test(PANEL), '请求必须打在 ROUTER_API 上')
})

test('面板是命令式 DOM，不是 JSX', () => {
  assert.ok(!/<\/[A-Za-z]/.test(PANEL), '文件里不能出现 JSX 闭合标签')
  assert.ok(/import \{ createElement, useEffect, useRef \} from 'react'/.test(PANEL), '只能用 createElement/useEffect/useRef')
  assert.ok(/createElement\('div', \{ ref: hostRef \}\)/.test(PANEL), '面板本体必须返回带 ref 的 div')
})

test('颜色只走 --dsw-alias-*，不出现 --theme-*', () => {
  const themeVars = PANEL.match(/--theme-[a-z0-9-]+/g) ?? []
  assert.deepEqual(themeVars, [], 'DSH 里没有 --theme-*，用了会落到深色兜底（浅色主题黑底）')
  const aliasVars = PANEL.match(/--dsw-alias-[a-z0-9-]+/g) ?? []
  assert.ok(aliasVars.length >= 8, `样式表应引用多个 --dsw-alias-* 令牌，实际 ${aliasVars.length} 个`)
})

test('界面不出现额度数字（P0 没有真实配额来源）', () => {
  // 额度那行必须明说"未接入"，不能写任何形如 "12/50" 的数字对。
  assert.ok(/未接入/.test(PANEL), '额度行必须写明尚未接入官方接口')
  assert.ok(!/\d+\s*\/\s*\d+/.test(PANEL), '不能出现 "已用/总量" 形式的数字')
})

test('面板自带幂等样式注入（不假设基座样式已注入）', () => {
  assert.ok(/id = 'dsh-free-model-router-styles'/.test(PANEL), '样式 id 必须是 dsh-free-model-router-styles')
  assert.ok(/getElementById\('dsh-free-model-router-styles'\)/.test(PANEL), '必须做幂等检查')
  // ⚠️ 不能只匹配标识符 `ensureStyles()`：`function ensureStyles(): void {` 这行**定义**
  //    本身就含有 `ensureStyles(` ⇒ 把调用换成别的（不注入样式）也照样命中 ⇒ 假绿灯。
  //    这里只认"独占一行、缩进调用"的形态：调用点是 `    ensureStyles()`，
  //    定义行是 `function ensureStyles(): void {`（行首不是空白 ⇒ 不会被匹配）。
  assert.ok(
    /^[ \t]+ensureStyles\(\)[ \t]*$/m.test(PANEL),
    '必须在挂载时（useEffect 内）真正调用 ensureStyles()，不能只是定义它',
  )
})

test('宽度控制在 470px 内（AGENTS.md 2.2 的宽度预算）', () => {
  assert.ok(/max-width:470px/.test(PANEL.replace(/\s+/g, '')), '容器宽度上限 470px')
})

test('client 入口按 slots 契约注册了第二个 section', () => {
  assert.ok(
    /ctx\.slots\.register\(\{ name: 'settings\.section', id: 'free-model-router', order: 47, label: \(\) => '免费模型路由' \}/.test(
      CLIENT,
    ),
    "必须注册 id 'free-model-router'、order 47、label '免费模型路由'",
  )
  assert.ok(/import \{ RouterPanel \} from '\.\/router-panel\.ts'/.test(CLIENT), '入口必须 import 面板模块')
  assert.ok(/createElement\(RouterPanel\)/.test(CLIENT), 'section 的渲染函数必须返回 RouterPanel')
})

/**
 * 在 AST 里找「ctx.slots.register({ ..., id: 'free-model-router', ... })」这个调用。
 * 用 AST 而不是字符串窗口：固定 600 字符窗口会把**基座**那处 register（id: 'deepseek-web-login'）
 * 也圈进来 ⇒ 出现「基座注册残留但断言照样绿」的假绿灯；而窗口长度本身又是拍脑袋的魔法数。
 */
function findRouterRegisterCall(ast) {
  let found = null
  const visit = (node) => {
    if (found) return
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'register' &&
      ts.isPropertyAccessExpression(node.expression.expression) &&
      node.expression.expression.getText(ast) === 'ctx.slots'
    ) {
      const first = node.arguments[0]
      if (first && ts.isObjectLiteralExpression(first)) {
        const idProp = first.properties.find(
          (p) => ts.isPropertyAssignment(p) && p.name.getText(ast) === 'id',
        )
        if (
          idProp &&
          ts.isPropertyAssignment(idProp) &&
          idProp.initializer.getText(ast) === "'free-model-router'"
        ) {
          found = node
          return
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(ast)
  return found
}

/** 从 node 往上找**最近**的满足 pred 的调用表达式。 */
function findAncestorCall(node, pred) {
  let cur = node.parent
  while (cur) {
    if (ts.isCallExpression(cur) && pred(cur)) return cur
    cur = cur.parent
  }
  return null
}

/** 找到包住 node 的那个函数表达式（箭头或 function）。 */
function enclosingFunction(node) {
  let cur = node.parent
  while (cur && !ts.isArrowFunction(cur) && !ts.isFunctionExpression(cur)) cur = cur.parent
  return cur
}

/**
 * 断言 `inner` **直接**被 `wrapper` 包住：inner 所在的函数表达式必须是 wrapper 的实参。
 * 「直接」是有意的 —— 只查「任意祖先里有 effect」会让一个跟注册无关的外层 effect 蒙混过关。
 */
function isDirectlyWrappedBy(inner, wrapper) {
  const fn = enclosingFunction(inner)
  if (!fn) return false
  return wrapper.arguments.some((arg) => arg === fn)
}

test('注册包在 ctx.effect + ctx.slots.inject 里（AST 结构判定）', () => {
  // 直接 ctx.slots.register 不会挂到设置页 —— 必须经 inject；inject 又必须在 effect 里
  // （注册是副作用，热重载/卸载时靠 effect 的 disposer 回收）。
  const registerCall = findRouterRegisterCall(CLIENT_AST)
  assert.ok(registerCall, "应能找到 id: 'free-model-router' 的 ctx.slots.register 调用")

  const injectCall = findAncestorCall(registerCall, (call) => {
    if (!ts.isCallExpression(call)) return false
    const callee = call.expression
    return (
      ts.isPropertyAccessExpression(callee) &&
      callee.name.text === 'inject' &&
      ts.isPropertyAccessExpression(callee.expression) &&
      callee.expression.getText(CLIENT_AST) === 'ctx.slots'
    )
  })
  assert.ok(injectCall, 'register 必须被 ctx.slots.inject(...) 包住')
  const injectArg = injectCall.arguments[0]
  assert.ok(
    injectArg && ts.isStringLiteral(injectArg) && injectArg.text === 'settings.section',
    "inject 的第一个实参必须是 'settings.section'",
  )
  assert.ok(
    isDirectlyWrappedBy(registerCall, injectCall),
    'register 必须在 inject 的回调里（不能是别处恰好也有个 inject）',
  )

  const effectCall = findAncestorCall(injectCall, (call) => {
    if (!ts.isCallExpression(call)) return false
    const callee = call.expression
    return (
      ts.isPropertyAccessExpression(callee) &&
      callee.name.text === 'effect' &&
      ts.isIdentifier(callee.expression) &&
      callee.expression.text === 'ctx'
    )
  })
  assert.ok(effectCall, 'inject 必须被 ctx.effect(...) 包住')
  assert.ok(
    isDirectlyWrappedBy(injectCall, effectCall),
    'inject 必须在 effect 的回调里（不能是别处恰好也有个 effect）',
  )
})

test('面板在 onClick 前会先禁用按钮（防重复提交）', () => {
  assert.ok(/button\.disabled = true/.test(PANEL), '发请求前应禁用按钮')
  assert.ok(/finally \{/.test(PANEL), 'finally 里应恢复按钮状态')
})

console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : '，全部通过 OK'}`)
for (const f of failures) console.log('  ' + f)
if (failures.length) process.exitCode = 1
