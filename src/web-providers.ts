/**
 * 网页版（登录态）provider 登记表。
 *
 * ── 这里解决的是「分类构建」那一半 ────────────────────────────────
 *
 * API 侧能统一，是因为它们的差异全在配置里（端点 / key / 模型名 / 某个字段发不发）。
 * 网页版不是：差异在**传输层之下**——握手、会话建立、WAF 令牌、SSE 形态、
 * 有的还要 humanlike 请求头。把它们塞进同一个工厂，只会得到一个满是 `if` 的空壳。
 *
 * 所以网页版走**各自实现 + 统一登记**：
 *   - 每家的 `xxx-web.ts` 自己管传输与协议；
 *   - 本文件只回答三件事：**有哪些家**、**开没开**、**拿什么 handle**。
 *
 * ── 为什么开关是环境变量而不是配置文件 ───────────────────────────
 *
 * 网页版用登录态驱动，会碰到服务商风控；部分家（通义 chat.qwen.ai）的用户协议
 * 明文禁止自动化接入。这类决定不该被"装完就默认生效"带走 —— 环境变量是
 * 唯一不会被安装流程顺手写上的开关形式，用户必须主动设。
 *
 * 开关命名：`DSH_WEB_<ID 大写下划线>`（如 `qwen-web` → `DSH_WEB_QWEN_WEB`）。
 * 旧的 `DSH_QWEN_WEB` 仍然生效（向后兼容，见 isEnabled）。
 *
 * ── 为什么是同步构造（不是异步预加载）──────────────────────────
 *
 * 一开始写成 `await import('./qwen-web.ts')`，理由是"未开启时不该加载浏览器传输层"。
 * 真去核对后这个理由不成立：
 *   1. `qwen-web.ts` 不反向依赖本模块或注册表 —— 没有循环依赖要打断；
 *   2. 它只 import provider-config / router-core / protocol 三个已有模块，没有浏览器传输层；
 *   3. 更要紧的是 `apply(ctx)` 是**同步**的。为动态 import 把整条启动链改成异步，
 *      代价是把"插件加载完成"的时序搞复杂，换来的只是几 KB 的模块延迟。
 * 所以退回静态 import + 同步构造。**简化是从事实出发，不是从洁癖出发。**
 */

import type { ProviderCaps } from './provider-registry.ts'
import { createQwenWebHandle, QWEN_PROVIDER } from './qwen-web.ts'
import { createDoubaoWebHandle, DOUBAO_PROVIDER } from './doubao-web.ts'
import { createKimiWebHandle, KIMI_PROVIDER } from './kimi-web.ts'
import { createZhipuWebHandle, ZHIPU_PROVIDER } from './zhipu-web.ts'
import type { ProviderHandle } from './router-core.ts'

/** 网页端能力基线：不做原生 tool calling，也不保证流里带 reasoning。 */
const WEB_CAPS: ProviderCaps = {
  tools: false,
  streaming: true,
  reasoningField: false,
  thinkingSwitch: false,
  forcedToolChoice: false,
}

/** 一条网页版声明。 */
export interface WebProviderSpec {
  id: string
  displayName: string
  /** 开启开关的环境变量名。设为 '1' 才接。 */
  switchEnv: string
  /** 用户协议/风控风险说明。面板会原样显示给用户。 */
  risk: string
  caps: ProviderCaps
  /** 构造器。返回 null 表示运行条件不满足（如缺登录态）。 */
  create(deps: { logger?: any }): ProviderHandle | null
}

/**
 * 网页版清单。
 *
 * ⚠️ `deepseek-web` 刻意**不**在这里：它是本插件的主 provider，由基座 adapter 直接提供，
 * 不经过这张表。若也登记一份，会出现"两个来源同名"的歧义。
 *
 * 后续接 DeepSeek / Kimi / 智谱 / 豆包的网页版时，在这里加一条即可
 * （外加各自的 `xxx-web.ts` 实现），**不需要改 index.ts**。
 */
export const WEB_PROVIDERS: readonly WebProviderSpec[] = [
  {
    id: DOUBAO_PROVIDER,
    displayName: '豆包 网页版',
    switchEnv: 'DSH_WEB_DOUBAO_WEB',
    // 豆包没有明文禁止自动化（不像通义），但风控是实测存在的：
    // 多开窗口是唯一实测过的"重档"触发。这条要说清楚。
    risk:
      '豆包会做客户端指纹校验，多开窗口/高频调用可能触发风控（实测并发双窗口 6 分钟封 1 天）。' +
      '默认关闭，需自行设 DSH_WEB_DOUBAO_WEB=1。',
    caps: { ...WEB_CAPS },
    create: (deps) => createDoubaoWebHandle({ logger: deps.logger }),
  },
  {
    id: QWEN_PROVIDER,
    displayName: '通义千问 网页版',
    switchEnv: 'DSH_WEB_QWEN_WEB',
    // 这条会显示在面板上，必须如实：这不是"没做完"，是协议不允许。
    risk:
      'chat.qwen.ai 用户协议禁止自动化接入，用登录态跑 agent 可能被限流或封禁。' +
      '默认关闭，需自行设 DSH_WEB_QWEN_WEB=1。',
    caps: { ...WEB_CAPS },
    create: (deps) => createQwenWebHandle({ logger: deps.logger }),
  },
  {
    id: KIMI_PROVIDER,
    displayName: 'Kimi 网页版',
    switchEnv: 'DSH_WEB_KIMI_WEB',
    // Connect RPC 直连 www.kimi.com；无原生 tool calling（走提示词注入），
    // 实测长文本有限流（约 3 小时 30 轮）。默认关闭，用户自行承担风控。
    risk:
      'Kimi（www.kimi.com）用登录态直连，长文本实测有限流（约 3 小时 30 轮），无原生工具调用。' +
      '默认关闭，需自行设 DSH_WEB_KIMI_WEB=1。',
    // thinking 靠提示词注入切换，不是流里的原生字段（reasoningField:false 保持基线）。
    caps: { ...WEB_CAPS },
    create: (deps) => createKimiWebHandle({ logger: deps.logger }),
  },
  {
    id: ZHIPU_PROVIDER,
    displayName: '智谱清言 网页版',
    switchEnv: 'DSH_WEB_ZHIPU_WEB',
    // 智谱要签名（x-timestamp / x-nonce / x-sign 三头，盐值随前端版本变）。
    // 访客额度很浅（实测 5–10 轮就限流），签名盐值过期会导致请求被拒。
    // 默认关闭，用户自行承担风控与盐值维护成本。
    risk:
      '智谱清言（chatglm.cn）用登录态直连，请求需 x-sign 签名（盐值随站点前端版本变，过期需更新配置）；' +
      '访客额度很浅（实测 5–10 轮即限流），无原生工具调用。默认关闭，需自行设 DSH_WEB_ZHIPU_WEB=1。',
    // 流里确实有 think 通道（parts[].content[].type === "think"），故 reasoningField 如实为 true。
    // thinkingSwitch 仍为 false：智谱的思考开关不是 provider-registry 那套 thinking:{type:'disabled'}。
    caps: { ...WEB_CAPS, reasoningField: true },
    create: (deps) => createZhipuWebHandle({ logger: deps.logger }),
  },
]

/**
 * 开关判定，含旧变量兼容。
 *
 * `DSH_QWEN_WEB=1` 是早期版本用的名字，已写进文档。改名却让老用户的配置
 * 悄悄失效，正是"装了没反应也不报错"那类坑，所以保留兼容。
 */
const LEGACY_SWITCH: Record<string, string> = { DSH_WEB_QWEN_WEB: 'DSH_QWEN_WEB' }

function isEnabled(switchEnv: string, env: Record<string, string | undefined>): boolean {
  if (env[switchEnv] === '1') return true
  const legacyName = LEGACY_SWITCH[switchEnv]
  return legacyName ? env[legacyName] === '1' : false
}

/**
 * 构造所有已开启的网页版 handle。
 *
 * 单家失败只记 warn 并跳过 —— 缺登录态是常态，不该让整个插件起不来。
 */
export function buildWebHandles(
  deps: { logger?: any; env?: Record<string, string | undefined> } = {},
): Map<string, ProviderHandle> {
  const env = deps.env ?? process.env
  const handles = new Map<string, ProviderHandle>()
  for (const spec of WEB_PROVIDERS) {
    if (!isEnabled(spec.switchEnv, env)) continue
    try {
      const handle = spec.create({ logger: deps.logger })
      if (handle) handles.set(spec.id, handle)
    } catch (error: any) {
      deps.logger?.warn?.(`web-providers: ${spec.id} 未启用 —— ${String(error?.message ?? error)}`)
    }
  }
  return handles
}

/** 面板用：列出所有网页版与开关状态。**不含密钥**。 */
export function describeWebProviders(
  env: Record<string, string | undefined> = process.env,
): Array<{ id: string; displayName: string; enabled: boolean; switchEnv: string; risk: string }> {
  return WEB_PROVIDERS.map((spec) => ({
    id: spec.id,
    displayName: spec.displayName,
    enabled: isEnabled(spec.switchEnv, env),
    switchEnv: spec.switchEnv,
    risk: spec.risk,
  }))
}
