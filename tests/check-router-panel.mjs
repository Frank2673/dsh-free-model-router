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

const ROOT = join(import.meta.dirname, '..')
const PANEL = readFileSync(join(ROOT, 'src/client/router-panel.ts'), 'utf8')
const CLIENT = readFileSync(join(ROOT, 'src/client/index.ts'), 'utf8')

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
  assert.ok(/ensureStyles\(\)/.test(PANEL), '必须在挂载时调用 ensureStyles()')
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

test('注册包在 ctx.effect + ctx.slots.inject 里', () => {
  // 直接 ctx.slots.register 不会挂到设置页 —— 必须经 inject。
  const sectionIdx = CLIENT.indexOf("id: 'free-model-router'")
  assert.ok(sectionIdx > 0, '应能找到路由 section 的注册处')
  const before = CLIENT.slice(Math.max(0, sectionIdx - 600), sectionIdx)
  assert.ok(/ctx\.effect\(/.test(before), '注册前必须先有 ctx.effect(')
  assert.ok(/ctx\.slots\.inject\('settings\.section'/.test(before), '注册前必须先有 ctx.slots.inject(\'settings.section\'')
})

test('面板在 onClick 前会先禁用按钮（防重复提交）', () => {
  assert.ok(/button\.disabled = true/.test(PANEL), '发请求前应禁用按钮')
  assert.ok(/finally \{/.test(PANEL), 'finally 里应恢复按钮状态')
})

console.log(`通过 ${passed} 项${failures.length ? `，失败 ${failures.length} 项` : '，全部通过 OK'}`)
for (const f of failures) console.log('  ' + f)
if (failures.length) process.exitCode = 1
