/**
 * 官方 DeepSeek API provider（第一顺位）—— P1 Task 5，P2 Task 2 起改为薄适配层。
 *
 * 本文件现在的职责只剩「DeepSeek 官方这一家的配置长什么样、错误文案怎么说」。
 * 协议部分（messages / tools / SSE / usage / 失败文案）已全部搬到
 * `src/openai-compat.ts`，随后续 API 家复用。分界理由写在那边的文件头。
 *
 * 仍然属于本家的三件事（别往公共层搬）：
 *  1. **配置形状**：DeepSeek 只认 `apiKey` 一个必填字段；别家可能要 projectId / region。
 *  2. **模型白名单**：只有 chat / reasoner 两个 id 值得透传，传 `gpt-4` 过来应回落默认。
 *  3. **错误前缀**：文案里的「DeepSeek 官方 API 返回 401」比「返回 401」更能定位。
 *
 * 设计约束（与 src/accounts.ts 的凭证底线一致）：
 *  - **apiKey 只从配置文件读，永不写进代码 / 日志 / 错误文案**。日志里最多出现「已配置/未配置」。
 *  - 配置放在 `<DSH_HOME>/web-login/official-api.json`，与网页端账号库同目录但独立文件，
 *    不进 settings/credentials 缝合口（见 src/paths.ts 的约定）。
 *  - fetch 每次现取（不在模块加载时固化 globalThis.fetch）——否则离线测试注入桩件会失效，
 *    而且不会报任何错，只会让测试静默失去意义（见 tests/check-fetch-injection.mjs）。
 *
 * 为什么单独做一个 ProviderHandle 而不是塞进 adapter.ts：
 *  故障转移核心（src/router-core.ts）只认 ProviderHandle.prepareCall 这一个最小面。
 *  网页端走 serializePromptParts + DSML 工具协议，官方 API 走原生 messages + function calling，
 *  两条协议完全不同。做成独立 handle，路由表按 provider 分派，互不污染。
 *
 * 对外事件形状与网页端 adapter 一致（DSH harness 消费同一套事件流）：
 *  block-start / text-delta / reasoning-delta / tool-call-delta / block-end / usage / finish。
 *
 * 故障转移契约：HTTP 401/429、以及额度/余额不足，错误的 message 必须能被
 * router-core.isFailoverError 认出来 —— 401/429 走 status，额度类走文案里的「额度」二字。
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

/** 官方 API 配置文件名（相对 webLoginDir）。 */
export const OFFICIAL_API_CONFIG_FILE = 'official-api.json'

/** 缺省端点（可配置覆盖）。 */
export const DEFAULT_OFFICIAL_BASE_URL = 'https://api.deepseek.com'

/** 官方 API 支持的模型白名单；其余值回落到配置里的默认模型。 */
const OFFICIAL_MODELS = ['deepseek-chat', 'deepseek-reasoner'] as const

const CONFIG_SPEC: ConfigFileSpec = {
  fileName: OFFICIAL_API_CONFIG_FILE,
  displayName: 'DeepSeek 官方 API',
  hint: '{"apiKey":"…"}',
}

export interface OfficialApiConfig {
  /** 明文 key，仅存在于内存与本地配置文件；绝不进日志。 */
  apiKey: string
  /** 去掉尾部斜杠的 base URL。 */
  baseUrl: string
  /** 缺省模型。 */
  model: string
}

export interface OfficialApiHandleDeps {
  /** 配置读取注入点；缺省 readOfficialApiConfig（每次开流现取，改配置即时生效）。 */
  readConfig?: () => OfficialApiConfig
  /** fetch 注入点；缺省每次现取 globalThis.fetch（测试桩件靠它生效）。 */
  fetch?: (url: string, init: any) => Promise<any>
  logger?: { info?(message: string): void; warn?(message: string): void }
}

/**
 * 官方 API 的错误。
 *
 * 现在只是 `ProviderConfigError` 的别名子类 —— 保留这个名字是因为
 * tests/check-official-api.mjs 与可能的宿主代码按 `instanceof OfficialApiError` 判定，
 * 改成一个全新的类会让那些判断静默失效（`instanceof` 失败不报错，只是走错分支）。
 */
export class OfficialApiError extends ProviderConfigError {
  constructor(message: string, status: number) {
    super(message, status)
    this.name = 'OfficialApiError'
  }
}

/** 配置文件绝对路径（测试可通过 DSH_HOME 指到临时目录）。 */
export function officialApiConfigPath(): string {
  return providerConfigPath(CONFIG_SPEC)
}

/**
 * 读配置。缺文件 / 缺 key / 格式错都抛 401，让故障转移自动落到下一家。
 * 错误文案只说「有没有配」，绝不回显 key 或文件内容。
 */
export function readOfficialApiConfig(): OfficialApiConfig {
  let raw: Record<string, any>
  try {
    raw = readConfigJson(CONFIG_SPEC)
  } catch (err) {
    // 公共层抛的是 ProviderConfigError；这里换成本家的类，让既有 `instanceof` 判断继续成立。
    if (err instanceof ProviderConfigError) throw new OfficialApiError(err.message, err.status)
    throw err
  }
  const apiKey = configString(raw, 'apiKey')
  if (!apiKey) {
    throw new OfficialApiError(
      `DeepSeek 官方 API 的 apiKey 为空：请检查 ${officialApiConfigPath()}（本次跳过官方 API）`,
      401,
    )
  }
  return {
    apiKey,
    baseUrl: configBaseUrl(raw, DEFAULT_OFFICIAL_BASE_URL),
    model: configString(raw, 'model', OFFICIAL_MODELS[0]),
  }
}

/**
 * 创建官方 API 的 ProviderHandle，供 src/index.ts 的 routerHooks.getHandle 返回。
 * 每次 prepareCall 现读配置 —— 用户改完 json 不必重启 DSH。
 *
 * 骨架（fetch / 错误包装 / SSE 装配）在 openai-compat.ts 的 createOpenAiCompatHandle 里，
 * 这里只声明"DeepSeek 官方这一家长什么样"。
 */
export function createOfficialApiHandle(deps: OfficialApiHandleDeps = {}): ProviderHandle {
  return createOpenAiCompatHandle<OfficialApiConfig>({
    provider: 'deepseek-official',
    displayName: 'DeepSeek 官方 API',
    readConfig: deps.readConfig ?? readOfficialApiConfig,
    errorClass: OfficialApiError,
    modelWhitelist: OFFICIAL_MODELS,
    fetch: deps.fetch,
    logger: deps.logger,
    modelInfo: {
      name: 'DeepSeek 官方 API',
      description: '官方 API（OpenAI-compatible），按路由表作为第一顺位',
      // 官方 chat/reasoner 均不支持图片输入 —— 如实声明，免得 harness 送图后 400。
      inputModalities: ['text'] as const,
      context: { contextWindow: 65_536 },
      defaultMaxTokens: 4_096,
      // 官方模型思考模式不可由客户端切换 —— 与网页端 configurableThinking=false 同形。
      reasoning: {
        efforts: [{ id: 'off', name: 'Off', description: '官方 API 固定思考模式' }],
        defaultEffort: 'off',
      },
      // 与网页端一致：开发消息走历史下发、工具目录只增不减，保住投喂链。
      systemPromptUpdate: 'in-history' as const,
      toolUpdate: 'in-history' as const,
    },
  })
}
