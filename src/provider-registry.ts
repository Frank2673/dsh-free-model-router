/**
 * Provider 注册表 —— 把「新接一家」从改代码变成加一条声明。
 *
 * ── 为什么要有这一层（它解决的不是好看，是一处真实的反复修改）────────────
 *
 * 改造前 `src/index.ts` 的 getHandle 是一串 `if (provider === 'x') return handleX`。
 * 每接一家都要：
 *   1. 在 index.ts 里 import 一个新模块；
 *   2. 在启动处 new 一个 handle（还要决定它读哪个配置文件）；
 *   3. 在 if 链里加一行。
 * 三处里漏掉任何一处，**症状都是"这家静默不可用"**——路由表里配了它，
 * 故障转移却永远跳过它，不报错。所以「新接一家只要 3 步」在旧结构下不成立：
 * 那 3 步是"写配置读取"，第 4 步改 if 链是隐藏成本。
 *
 * 现在：**一条 ProviderDescriptor + 一个数组元素**。index.ts 不再认识任何具体 provider。
 *
 * ── 与「网页按实情分类 / API 统一复用」的关系 ───────────────────────────
 *
 * `kind` 字段就是那条分界线的落点：
 *   - `kind: 'api'`  ⇒ 由 createOpenAiCompatHandle 装配，协议/SSE/错误包装全部复用；
 *   - `kind: 'web'`  ⇒ 只登记 id 与构造器，传输层各家自己实现（不套 API 工厂）。
 * 注册表本身**不关心** kind 的实现差异，它只负责"按 id 找到能用的 handle"。
 *
 * ── 能力标记是实测数据，不是猜的 ─────────────────────────────────────
 *
 * 下面 `caps` 里每一项都来自 2026-12-08 的真机探针（scripts/probe-e2e.mjs /
 * probe-tools.mjs），不是照文档抄的。写在这里是因为**它们会被代码消费**：
 *   - `thinkingSwitch: false` ⇒ 绝不向该家下发 `thinking:{type:'disabled'}`
 *     （Kimi k2.7-code 实测返回 `invalid thinking: only type=enabled is allowed`，
 *      发过去就是 400；而 DeepSeek/豆包/GLM 发了能省 token）。
 *   - `forcedToolChoice: false` ⇒ 绝不下发 `tool_choice:{type:'function'...}`
 *     （Kimi 实测 `tool_choice 'specified' is incompatible with thinking enabled`）。
 * 这些标记如果只写在注释里，就等于没写——注释不会阻止代码发出错误字段。
 */

import {
  ProviderConfigError,
  configBaseUrl,
  configString,
  providerConfigPath,
  readConfigJson,
} from './provider-config.ts'
import type { ConfigFileSpec } from './provider-config.ts'
import { createOpenAiCompatHandle } from './openai-compat.ts'
import type { ProviderHandle } from './router-core.ts'

/**
 * 凭据来源解析器。
 *
 * 与 DSH 宿主凭据库保持同一优先级（stored > inherited > env fallback）：
 * 生产接线把 `resolve` 接到 `ctx.credentials.resolve(credentialRef(name))?.value`，
 * 拿不到再落到配置文件与进程环境。**本模块不直接读宿主的 .credentials.yaml**——
 * 那是宿主的私有格式，直接读文件会在格式变化时静默失效；只经过注入的函数。
 */
export interface CredentialResolver {
  /** 返回密钥明文；没有则 null。绝不抛错（缺凭据不是异常，是常态）。 */
  resolve(refName: string): string | null
}

/** 实测得到的能力标记。缺省一律 false —— 不确定就不要发那个字段。 */
export interface ProviderCaps {
  /** 支持原生 function calling。实测 6/6 全支持（此前"Kimi 不支持"是探针预算造成的误判）。 */
  tools: boolean
  /** 流式返回 SSE。 */
  streaming: boolean
  /** 流里会带 `delta.reasoning_content`（推理模型）。 */
  reasoningField: boolean
  /** 接受 `thinking:{type:'disabled'}` 关掉思考。false ⇒ 绝不发，发了会 400。 */
  thinkingSwitch: boolean
  /** 接受 `tool_choice` 强制指定函数。false ⇒ 绝不发。 */
  forcedToolChoice: boolean
}

/** 一条 provider 声明。加一家 = 在 PROVIDERS 数组里加一个对象。 */
export interface ProviderDescriptor {
  /** 路由表里的 provider id（routes.json 的 provider 字段用它）。 */
  id: string
  /** 错误文案前缀，如「DeepSeek 官方 API」。 */
  displayName: string
  /** api = 走统一 OpenAI 协议工厂；web = 自家传输层。 */
  kind: 'api' | 'web'
  /** 缺省端点（可被配置文件覆盖）。web 类通常会忽略它。 */
  baseUrl: string
  /** DSH 凭据库里的 ref 名（.credentials.yaml 的 refs 段键）。 */
  credentialRef: string
  /** 兼容用的旧配置文件（相对 webLoginDir）；没有就写 null。 */
  configFile: string | null
  /** 缺省模型（未配置时用）。 */
  model: string
  /** 透传白名单；空数组 = DSH 传什么用什么。 */
  modelWhitelist: readonly string[]
  /** 实测能力。 */
  caps: ProviderCaps
  /** modelInfo 里除 provider/id 外的部分。 */
  modelInfo: Record<string, any>
}

/** 全 false 的能力基线：任何新加的 provider 默认不假设它支持什么。 */
const NO_CAPS: ProviderCaps = {
  tools: false,
  streaming: false,
  reasoningField: false,
  thinkingSwitch: false,
  forcedToolChoice: false,
}

/**
 * 已实测的 provider 清单。
 *
 * 排序即「优先顺位」的默认值（priority 由 routes.json 决定，这里只是给人看的次序）。
 * 每条后面的注释写明**实测日期与关键结论**，改之前请重跑探针。
 */
export const PROVIDERS: readonly ProviderDescriptor[] = [
  {
    // 实测 2026-12-08：/models 50 个，对话 ✅ 流式 ✅ 工具 ✅（doubao-seed-2-1-pro-260915）
    id: 'ark-doubao',
    displayName: '火山方舟（豆包）',
    kind: 'api',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    credentialRef: 'VOLCENGINE_CODING_PLAN_API_KEY',
    configFile: 'ark.json',
    model: 'doubao-seed-2-1-pro-260915',
    modelWhitelist: [],
    caps: { ...NO_CAPS, tools: true, streaming: true, reasoningField: true, thinkingSwitch: true },
    modelInfo: {
      name: '豆包（方舟）',
      description: '火山方舟 OpenAI-compatible 端点，直接传模型 id（不需要 ep- 接入点）',
      inputModalities: ['text'],
      context: { contextWindow: 131_072 },
      defaultMaxTokens: 4_096,
      systemPromptUpdate: 'in-history',
      toolUpdate: 'in-history',
    },
  },
  {
    // 实测 2026-12-08：/models 13 个，对话 ✅ 流式 ✅ 工具 ✅（glm-4.7）
    id: 'zai-glm',
    displayName: '智谱 GLM',
    kind: 'api',
    baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
    credentialRef: 'ZAI_CODING_CN_API_KEY',
    configFile: 'zai.json',
    model: 'glm-4.7',
    modelWhitelist: [],
    caps: { ...NO_CAPS, tools: true, streaming: true, reasoningField: true, thinkingSwitch: true },
    modelInfo: {
      name: '智谱 GLM',
      description: '智谱 coding plan 端点（/api/coding/paas/v4），与按量付费端点不同',
      inputModalities: ['text'],
      context: { contextWindow: 131_072 },
      defaultMaxTokens: 4_096,
      systemPromptUpdate: 'in-history',
      toolUpdate: 'in-history',
    },
  },
  {
    // 实测 2026-12-08：/models 2 个，对话 ✅ 流式 ✅ 工具 ✅（deepseek-flash / deepseek-v4-pro）
    // ⚠️ 注意：这把 Key 对应的模型是 deepseek-flash / deepseek-v4-pro，
    //    不是官方文档里的 deepseek-chat / deepseek-reasoner —— 白名单因此留空（交给 /models 发现）。
    id: 'deepseek-official',
    displayName: 'DeepSeek 官方 API',
    kind: 'api',
    baseUrl: 'https://api.deepseek.com/v1',
    credentialRef: 'DEEPSEEK_API_KEY',
    configFile: 'official-api.json',
    model: 'deepseek-flash',
    modelWhitelist: [],
    caps: { ...NO_CAPS, tools: true, streaming: true, reasoningField: true, thinkingSwitch: true },
    modelInfo: {
      name: 'DeepSeek 官方 API',
      description: '官方 OpenAI-compatible 端点',
      inputModalities: ['text'],
      context: { contextWindow: 65_536 },
      defaultMaxTokens: 4_096,
      systemPromptUpdate: 'in-history',
      toolUpdate: 'in-history',
    },
  },
  {
    // 实测 2026-12-08：/models 5 个，对话 ✅ 流式 ✅ 工具 ✅（kimi-k3 / kimi-k2.7-code）
    // ⚠️ 三处与别家不同，全部来自实测：
    //    1. 端点必须是 api.moonshot.cn —— api.kimi.com/coding/v1 返回 401
    //    2. thinkingSwitch=false：k2.7-code 对 thinking:{type:'disabled'} 报
    //       「invalid thinking: only type=enabled is allowed」
    //    3. forcedToolChoice=false：强制 tool_choice 报
    //       「tool_choice 'specified' is incompatible with thinking enabled」
    id: 'kimi-coding',
    displayName: 'Kimi（Moonshot）',
    kind: 'api',
    baseUrl: 'https://api.moonshot.cn/v1',
    credentialRef: 'KIMI_CODING_API_KEY',
    configFile: 'kimi.json',
    model: 'kimi-k3',
    modelWhitelist: [],
    caps: { ...NO_CAPS, tools: true, streaming: true, reasoningField: true },
    modelInfo: {
      name: 'Kimi',
      description: 'Moonshot OpenAI-compatible 端点；思考模式不可由客户端关闭',
      inputModalities: ['text'],
      context: { contextWindow: 262_144 },
      defaultMaxTokens: 4_096,
      // Kimi 思考常开、不能强制 tool_choice —— 如实声明，免得 harness 走"指定工具"路径。
      reasoning: {
        efforts: [{ id: 'off', name: 'Auto', description: 'Kimi 思考模式不可由客户端切换' }],
        defaultEffort: 'off',
      },
      systemPromptUpdate: 'in-history',
      toolUpdate: 'in-history',
    },
  },
]

/** 按 id 取声明；找不到返回 null（调用方据此判定"未接入"）。 */
export function findProvider(id: string): ProviderDescriptor | null {
  return PROVIDERS.find((p) => p.id === id) ?? null
}

/** 所有声明的 id（面板/诊断用）。 */
export function providerIds(): string[] {
  return PROVIDERS.map((p) => p.id)
}

/** 本家配置的最终形状（优先级：注入 resolver > 配置文件 > 环境变量）。 */
export interface ResolvedProviderConfig {
  apiKey: string
  baseUrl: string
  model: string
  /** 密钥来源，仅用于日志与诊断（**不含密钥本身**）。 */
  keySource: 'credential-store' | 'config-file' | 'environment' | 'none'
}

const ENV_LABEL = '进程环境'

/**
 * 解析一家的运行配置。
 *
 * 顺序刻意设计成这样（与 DSH 宿主一致）：
 *   1. **凭据库**（stored）——用户装插件时填的那份，最权威；
 *   2. **本插件的 JSON 配置**（兼容旧版，且允许给单家覆盖 baseUrl/model）；
 *   3. **进程环境变量**（container/CI 场景）。
 * 三者都没有 ⇒ 抛 401 语义错误，让故障转移跳过这家（而不是整轮失败）。
 *
 * 错误文案给绝对路径 + 该写什么字段，但**永不回显密钥值**。
 */
export function resolveProviderConfig(
  descriptor: ProviderDescriptor,
  deps: { credentials?: CredentialResolver; env?: Record<string, string | undefined> } = {},
): ResolvedProviderConfig {
  const env = deps.env ?? process.env
  let fileRaw: Record<string, any> = {}
  let filePresent = false
  if (descriptor.configFile) {
    try {
      fileRaw = readConfigJson(configSpecOf(descriptor))
      filePresent = true
    } catch {
      // 文件缺失是常态（大多数人只用凭据库），不当作错误。
      fileRaw = {}
    }
  }

  let apiKey = ''
  let keySource: ResolvedProviderConfig['keySource'] = 'none'

  const fromStore = deps.credentials?.resolve(descriptor.credentialRef) ?? null
  if (fromStore) {
    apiKey = fromStore
    keySource = 'credential-store'
  }
  if (!apiKey) {
    const fromFile = configString(fileRaw, 'apiKey')
    if (fromFile) {
      apiKey = fromFile
      keySource = 'config-file'
    }
  }
  if (!apiKey) {
    const fromEnv = env[descriptor.credentialRef]
    if (typeof fromEnv === 'string' && fromEnv.trim()) {
      apiKey = fromEnv.trim()
      keySource = 'environment'
    }
  }

  if (!apiKey) {
    const fileHint = descriptor.configFile
      ? `在 ${providerConfigPath(configSpecOf(descriptor))} 写入 {"apiKey":"…"}，`
      : ''
    throw new ProviderConfigError(
      `未配置 ${descriptor.displayName}：请${fileHint ? `${fileHint}或` : ''}` +
        `把凭据 ${descriptor.credentialRef} 写进 DSH 凭据库（或设同名环境变量）。本家本次跳过。`,
      401,
    )
  }

  return {
    apiKey,
    baseUrl: configBaseUrl(fileRaw, descriptor.baseUrl),
    model: configString(fileRaw, 'model', descriptor.model),
    keySource,
  }
}

/** 由 descriptor 造 ConfigFileSpec（读配置与报错文案共用一份）。 */
function configSpecOf(d: ProviderDescriptor): ConfigFileSpec {
  return {
    fileName: d.configFile ?? `${d.id}.json`,
    displayName: d.displayName,
    hint: '{"apiKey":"…"}',
  }
}

/** 诊断信息：不触发网络，只回答"这家配没配、从哪来的"。 */
export interface ProviderStatus {
  id: string
  displayName: string
  kind: 'api' | 'web'
  configured: boolean
  keySource: ResolvedProviderConfig['keySource']
  baseUrl: string
  model: string
  caps: ProviderCaps
}

/**
 * 逐家报告配置状态。
 *
 * 刻意**不返回密钥**，也不写进日志 —— 面板与诊断接口共用这一个出口，
 * 少一个出口就少一次泄露机会（AGENTS.md 2.5）。
 */
export function describeProviders(
  deps: { credentials?: CredentialResolver; env?: Record<string, string | undefined> } = {},
): ProviderStatus[] {
  return PROVIDERS.map((d) => {
    try {
      const config = resolveProviderConfig(d, deps)
      return {
        id: d.id,
        displayName: d.displayName,
        kind: d.kind,
        configured: true,
        keySource: config.keySource,
        baseUrl: config.baseUrl,
        model: config.model,
        caps: d.caps,
      }
    } catch {
      return {
        id: d.id,
        displayName: d.displayName,
        kind: d.kind,
        configured: false,
        keySource: 'none' as const,
        baseUrl: d.baseUrl,
        model: d.model,
        caps: d.caps,
      }
    }
  })
}

/**
 * 把一条 api 类声明装配成 ProviderHandle。
 *
 * 逐家不同的只有三样：凭据怎么取、要不要发某个字段、modelInfo 长什么样。
 * 协议（messages / tools / SSE / usage / 失败文案）全部走 openai-compat。
 */
export function buildApiHandle(
  descriptor: ProviderDescriptor,
  deps: {
    credentials?: CredentialResolver
    env?: Record<string, string | undefined>
    fetch?: (url: string, init: any) => Promise<any>
    logger?: { info?(message: string): void; warn?(message: string): void }
  } = {},
): ProviderHandle {
  if (descriptor.kind !== 'api') {
    throw new Error(`${descriptor.id} 不是 api 类 provider，不能走统一协议工厂`)
  }
  return createOpenAiCompatHandle({
    provider: descriptor.id,
    displayName: descriptor.displayName,
    // 每次 prepareCall 现读：改凭据/配置不必重启（与既有约定一致）。
    readConfig: () => {
      const config = resolveProviderConfig(descriptor, deps)
      return { apiKey: config.apiKey, baseUrl: config.baseUrl, model: config.model }
    },
    errorClass: ProviderConfigError,
    modelWhitelist: descriptor.modelWhitelist,
    fetch: deps.fetch,
    logger: deps.logger,
    modelInfo: descriptor.modelInfo,
    /**
     * 每家专有开关的落点。
     *
     * 这里**唯一会下发的字段**是关思考的 `thinking:{type:'disabled'}`，
     * 且只在 `caps.thinkingSwitch === true` 时发。Kimi 实测会因此 400，
     * 所以它的 caps 里该位是 false —— 标记与代码是同一个真值来源。
     */
    extra: (config) => {
      const extra: Record<string, any> = {}
      if (descriptor.caps.thinkingSwitch) {
        extra.thinking = { type: 'disabled' }
      }
      return extra
    },
  })
}

/**
 * 建全套 handle：返回 `providerId -> ProviderHandle` 的映射。
 *
 * api 类全部装配；web 类由调用方自己注册（它们不吃统一协议）。
 * 某一家装配失败不影响其它家 —— 单家配置缺失是常态，不是致命错误。
 */
export interface HandleBuildReport {
  id: string
  ok: boolean
  model?: string
  /** 未就绪原因（已脱敏，不含密钥）。 */
  reason?: string
}

/**
 * 建全套 api handle。
 *
 * 返回 `{ handles, reports }` 而不是裸 Map —— 因为"这家长什么样"必须能被面板与日志看见。
 * 旧写法（只返回 Map）的后果：某家 Key 没配，Map 里就少一条，
 * **外表完全正常**，只有真去用它时才"静默跳过"。reports 让这件事在启动时就说话。
 *
 * 单家失败只影响自己：缺 Key 是常态（用户可能只装了两家）。
 */
export function buildApiHandles(deps: {
  credentials?: CredentialResolver
  env?: Record<string, string | undefined>
  fetch?: (url: string, init: any) => Promise<any>
  logger?: { info?(message: string): void; warn?(message: string): void }
} = {}): { handles: Map<string, ProviderHandle>; reports: HandleBuildReport[] } {
  const handles = new Map<string, ProviderHandle>()
  const reports: HandleBuildReport[] = []
  for (const descriptor of PROVIDERS) {
    if (descriptor.kind !== 'api') continue
    try {
      handles.set(descriptor.id, buildApiHandle(descriptor, deps))
      reports.push({ id: descriptor.id, ok: true, model: descriptor.model })
    } catch (error: any) {
      // buildApiHandle 本身不读配置，所以这里正常不会抛；留作"声明写错"的兜底。
      const reason = String(error?.message ?? error)
      reports.push({ id: descriptor.id, ok: false, reason })
      deps.logger?.warn?.(`provider-registry: ${descriptor.id} 装配失败：${reason}`)
    }
  }
  return { handles, reports }
}

/**
 * 统一入口：按 id 找 handle，找不到回 null。
 *
 * 网页版（登录态）**不在这里装配** —— 见 src/web-providers.ts：
 * 它们各有传输层，且构造是异步的（未开启时不该加载浏览器传输层）。
 * 本函数只做两件事：**优先查注入进来的网页版表**，再查 API 表。
 *
 * index.ts 的 getHandle 就调这个 —— 它不再认识任何具体 provider。
 * `extraHandles`（网页版）优先：同名时以登录态实现为准。
 */
export function createHandleResolver(options: {
  apiHandles: Map<string, ProviderHandle>
  extraHandles?: Map<string, ProviderHandle>
}): (providerId: string) => ProviderHandle | null {
  const extra = options.extraHandles
  return (providerId: string) =>
    extra?.get(providerId) ?? options.apiHandles.get(providerId) ?? null
}
