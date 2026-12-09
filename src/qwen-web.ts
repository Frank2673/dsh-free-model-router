/**
 * 通义千问（chat.qwen.ai）网页登录态 provider —— P2 Task 1。
 *
 * ── 为什么工具调用要复用基座的序列化器，而不是照社区反代那样自己拼 XML ──
 *
 * 通义网页 API **没有原生 function calling**（调研核实：社区实现一律靠 `<tool_call>` 假标签
 * 做提示词注入模拟）。如果为它另造一套方言，就得同时再造一套解析器、一套残留清理、
 * 一套"模型没照格式发"的抢救逻辑 —— 而基座（deepseek-web）已经在这件事上踩了几十个坑
 * （DSML 双竖线、半截前缀、围栏误伤、未执行程序纠正……见 protocol.ts 的注释）。
 *
 * 所以这里**只换传输层**：prompt 仍由 `serializePromptParts` 生成（LIDOW 协议、同一套工具目录），
 * 回答仍由 `ToolCallStreamFilter` 解析。模型看到的是它已经熟悉的同一份协议文本，
 * 我们拿到的也是同一套 ToolCallRequest —— 上层完全无感。
 *
 * ── 为什么不碰 browser-transport.ts ──
 *
 * 那个模块（58KB / 30+ 用例）硬绑了三样 DeepSeek 专属的东西：站点 origin、
 * `buildFreshHifScript`（hif 令牌，DeepSeek 私有握手）、`runPageSessionInstall`（写 userToken）。
 * 通义要的是另一套（Baxia WAF 的 bx-ua/bx-umidtoken 由页面里的 JS 自己出）。
 * 改它的收益是把两个站点揉进一个模块，代价是把 30 个用例一起置于风险里 —— 不划算。
 *
 * 这里改成**可注入传输层**：`deps.fetch` 缺省用 globalThis.fetch（Node 直连，够用于自测），
 * 生产接线时传入浏览器页面上下文的 fetch（见注释「传输层怎么接」），WAF 与设备指纹
 * 就由真实浏览器承担。协议层是纯函数，两种传输下都能离线测。
 *
 * ── 已知边界（写在前面，免得被当成 bug）──
 *
 *  - 不做自动续写：服务端截断时本轮就此结束（基座有续写循环，P2 之后再补）。
 *  - 群聊 / 联网搜索 / 深度思考的开关不在此实现，只走普通对话。
 *  - 合规风险见 docs/DEVELOPER-HANDBOOK.md：通义用户协议明文禁止自动化接入，
 *    账号有被限流/封禁的可能。插件只在本机使用用户自己的登录态，不收集也不分发。
 *
 * 故障转移契约：与 official-api.ts 一致 —— 401/429 走 status，额度类走文案里的「额度」，
 * 网络错误 status=0（不触发转移，因为可能只是断网）。
 */

import {
  ProviderConfigError,
  configBaseUrl,
  configString,
  providerConfigPath,
  readConfigJson,
  readErrorDetail,
} from './provider-config.ts'
import type { ConfigFileSpec } from './provider-config.ts'
import type { ProviderHandle } from './router-core.ts'
import {
  collectToolParamNames,
  serializePromptParts,
  ToolCallStreamFilter,
  type ToolSchemaLike,
} from './protocol.ts'

/** 路由表里的 provider id。新增 provider 只需让这个字符串进 routes.json。 */
export const QWEN_PROVIDER = 'qwen-web'

/** 配置文件名（相对 webLoginDir）。 */
export const QWEN_CONFIG_FILE = 'qwen-web.json'

/** 缺省站点（可配置覆盖，便于指向自建反代做联调）。 */
export const DEFAULT_QWEN_BASE_URL = 'https://chat.qwen.ai'

/**
 * 缺省模型。通义网页端不保证模型 id 稳定，所以这里只是"没配时用哪个"，
 * 真正下发的是配置里的 model（用户可随时改 json，不必重启）。
 */
const DEFAULT_MODEL = 'qwen3-max'

/**
 * 网页端伪装头的版本号。
 *
 * ⚠️ 这个值会随通义前端发版变化，硬编码在社区反代里同样是易碎点。做成常量便于改，
 * 也允许配置里覆盖 —— 不变的话服务端一般也不会因此直接拒绝，只是统计口径对不上。
 */
const WEB_CLIENT_VERSION = '0.2.91'

export interface QwenWebConfig {
  /** 完整 Cookie 头（含 token 等）。明文，只在内存与本地配置文件里。 */
  cookie: string
  /** Authorization 里的 Bearer token（localStorage.userToken 那一份）。 */
  token: string
  /** 去掉尾部斜杠的 base url。 */
  baseUrl: string
  /** 缺省模型。 */
  model: string
}

export interface QwenWebHandleDeps {
  /** 配置读取注入点；缺省 readQwenWebConfig（每次开流现取 ⇒ 改配置即时生效）。 */
  readConfig?: () => QwenWebConfig
  /**
   * 传输层注入点。缺省每次现取 `globalThis.fetch`。
   *
   * 🔴 别在模块加载时固化它（AGENTS.md 2.3）：固化会让"加载后替换 globalThis.fetch"的
   * 离线用例静默失效 —— 请求真的出网、而任何功能都不报错。
   */
  fetch?: (url: string, init: any) => Promise<any>
  logger?: { info?(message: string): void; warn?(message: string): void }
}

const CONFIG_SPEC: ConfigFileSpec = {
  fileName: QWEN_CONFIG_FILE,
  displayName: '通义千问网页登录态',
  hint: '{"cookie":"…","token":"…"}',
}

/**
 * 带 HTTP status 的错误。router-core.isFailoverError 靠 `status` 判是否切换 provider。
 *
 * 现在是 `ProviderConfigError` 的别名子类：形状与错误语义由公共层统一，
 * 但保留自己的名字 —— 通义这边还要额外区分「登录态失效」与「额度用完」，
 * 两者的用户动作完全不同（重登 vs 等额度），那条区分写在 toQwenError 里。
 */
export class QwenWebError extends ProviderConfigError {
  constructor(message: string, status: number) {
    super(message, status)
    this.name = 'QwenWebError'
  }
}

/** 配置文件绝对路径（测试用 DSH_HOME 指到临时目录）。 */
export function qwenConfigPath(): string {
  return providerConfigPath(CONFIG_SPEC)
}

/**
 * 读配置。缺文件 / 两项凭证都空 / 格式错 → QwenWebError(401)，让故障转移落到下一家。
 *
 * 错误文案只说「有没有配」，**绝不回显 cookie 或 token**（与 accounts 的凭证底线一致）。
 *
 * 与 DeepSeek 官方 API 的差别就在必填判定上，这也是「网页接入按实情分类构建」的具体含义：
 * 官方只要 `apiKey` 一个字段；通义是 `cookie` 与 `token` **任一**即可 —— 服务端认哪个
 * 取决于当前会话状态（有时只带 cookie 就够，有时必须带 Bearer）。照抄「单字段非空」
 * 会把只填了 cookie 的有效配置判成缺配置。
 */
export function readQwenWebConfig(): QwenWebConfig {
  let raw: Record<string, any>
  try {
    raw = readConfigJson(CONFIG_SPEC)
  } catch (err) {
    // 公共层抛的是 ProviderConfigError；换回本家的类，让既有 `instanceof` 判断继续成立。
    if (err instanceof ProviderConfigError) throw new QwenWebError(err.message, err.status)
    throw err
  }
  const cookie = configString(raw, 'cookie')
  const token = configString(raw, 'token')
  if (!cookie && !token) {
    throw new QwenWebError(
      `通义千问的 cookie / token 都是空的：请检查 ${qwenConfigPath()}（本次跳过）`,
      401,
    )
  }
  return {
    cookie,
    token,
    baseUrl: configBaseUrl(raw, DEFAULT_QWEN_BASE_URL),
    model: configString(raw, 'model', DEFAULT_MODEL),
  }
}

/** 每次请求现生成：服务端会把它当请求标识，重复用同一个反而像脚本。 */
function requestId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * 组装请求头。
 *
 * ⚠️ `Cookie` 在浏览器的 fetch 里属于**禁止头**，手写会被静默丢掉（基座为此踩过整整一轮，
 * 见 browser-transport.ts 的注释）。所以走浏览器传输层时，cookie 必须由 CdpClient 的
 * `Network.setCookie` 预先装进 profile —— 传输层注入点就是把这件事做掉的地方。
 * 这里的头是给 Node 直连与反代用的。
 */
function buildHeaders(config: QwenWebConfig, accept: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: accept,
    source: 'web',
    version: WEB_CLIENT_VERSION,
    'x-request-id': requestId(),
  }
  // 两条凭证各自独立：缺一条不该把整轮打掉（与基座 cookie/Authorization 双通道同构）。
  if (config.token) headers.Authorization = `Bearer ${config.token}`
  if (config.cookie) headers.Cookie = config.cookie
  return headers
}

/** 从响应体里尽力取 chat id（v2 的 chats/new 有多种包法，别只认一种）。 */
function pickChatId(payload: any): string {
  const candidates = [
    payload?.id,
    payload?.chat_id,
    payload?.chatId,
    payload?.data?.id,
    payload?.data?.chat_id,
    payload?.result?.id,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
  }
  return ''
}

/**
 * 把 HTTP 失败翻译成 QwenWebError。
 *
 * 三种语义要分开，因为它们对应完全不同的用户动作：
 *  - 401/403 → 登录态失效，该去重登（可故障转移）
 *  - 429 或额度文案 → 额度/频率用完，该等或换 provider（可故障转移）
 *  - 其余 → 协议/服务端问题，转过去也大概率一样坏（不转移，原样抛出便于排查）
 */
async function toQwenError(res: any, stage: string): Promise<QwenWebError> {
  const status = Number(res?.status ?? 0)
  const detail = await readErrorDetail(res)
  const quotaish = /insufficient|quota|limit|额度|余额|次数|上限/i.test(detail)
  const authish = status === 401 || status === 403 || /login|unauthor|登录|未授权/i.test(detail)
  const effective = authish ? 401 : status
  const note = authish ? '（登录态已失效，请重新登录）' : quotaish ? '（额度/频率已达上限）' : ''
  return new QwenWebError(
    `通义千问${stage}返回 ${status}${note}${detail ? `：${detail}` : ''}`,
    effective,
  )
}

/** 用聊天记录拼出本轮 prompt（纯函数，便于离线断言）。 */
export function buildQwenPrompt(options: any): string {
  return serializePromptParts({
    system: options?.system,
    messages: options?.messages ?? [],
    tools: (options?.tools ?? []) as ToolSchemaLike[],
    maxChars: Number(options?.maxChars) > 0 ? Number(options.maxChars) : undefined,
    // 串行版协议：一次只发一个工具调用。提示词注入场景下比批量版稳得多
    // （模型同时吐出多个块的括号平衡更易崩，且崩了只能整轮重试）。
    serialToolCalls: true,
  }).full
}

/** 组装 completions 请求体。 */
export function buildQwenBody(
  prompt: string,
  chatId: string,
  config: QwenWebConfig,
  model?: string,
): any {
  return {
    stream: true,
    version: '2.1',
    incremental_output: true,
    chat_id: chatId,
    chat_mode: 'normal',
    // 未指定就用配置里的缺省模型；配置也可被路由表带来的 model 覆盖。
    model: model && model.trim() ? model.trim() : config.model,
    // 通义网页的 messages 只接一条：整段 prompt（含工具协议与历史转写）就是这一条的内容。
    // 与基座 deepseek-web 的做法一致 —— 它也是把整段 prompt 当单条用户消息发出去。
    messages: [{ role: 'user', content: prompt }],
  }
}

/** 单帧 payload 里可能出现的文本字段（v2 结构随版本漂，逐个兜）。 */
function pickDelta(payload: any): { content: string; phase: string } {
  const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null
  const delta = choice?.delta ?? choice?.message ?? {}
  const content = typeof delta?.content === 'string' ? delta.content : ''
  const phase = String(delta?.phase ?? payload?.phase ?? '')
  return { content, phase }
}

/**
 * 解析 SSE，产出与基座 adapter 一致的事件形状。
 *
 * 事件族：block-start / text-delta / reasoning-delta / tool-call-delta / block-end / usage / finish。
 *
 * phase 的三种取值（调研核实）：`think`（思考正文）/ `thinking_summary`（思考摘要）/ `answer`（回答）。
 * 只有 answer 进 ToolCallStreamFilter —— 思考里出现的代码示例不该被执行（基座同款判断）。
 */
export async function* parseQwenSse(body: any, options: any): AsyncIterable<any> {
  const reader = body?.getReader?.()
  if (!reader) throw new QwenWebError('通义千问响应体不是可读流', 0)

  const decoder = new TextDecoder()
  let buffer = ''
  let nextIndex = 0
  let textBlock: number | null = null
  let reasoningBlock: number | null = null
  let toolCallCount = 0
  let usage: any = null
  let sawFinish = false

  // 工具解析器：只认本轮真正下发的 schema（扁平形态据此收窄键名，见 adapter.ts 的同类注释）。
  const toolParams = collectToolParamNames((options?.tools ?? []) as ToolSchemaLike[])
  const filter = new ToolCallStreamFilter(undefined, toolParams)

  /** 取正文块下标；首次调用时先发 block-start。返回非空 number，调用点不必再判空。 */
  const openText = function* (): Generator<any, number, void> {
    if (textBlock === null) {
      textBlock = nextIndex++
      yield { type: 'block-start', index: textBlock, blockType: 'text' }
    }
    return textBlock
  }
  const openReasoning = function* (): Generator<any, number, void> {
    if (reasoningBlock === null) {
      reasoningBlock = nextIndex++
      yield { type: 'block-start', index: reasoningBlock, blockType: 'reasoning' }
    }
    return reasoningBlock
  }
  const emit = function* (output: { text: string; calls: readonly any[] }): Generator<any> {
    if (output.text) {
      const index = yield* openText()
      yield { type: 'text-delta', index, text: output.text }
    }
    for (const call of output.calls) {
      const index = nextIndex++
      toolCallCount += 1
      yield { type: 'block-start', index, blockType: 'tool-call' }
      yield {
        type: 'tool-call-delta',
        index,
        id: call.id,
        name: call.name,
        argumentsDelta: call.arguments,
      }
      yield {
        type: 'block-end',
        index,
        block: { type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments },
      }
    }
  }

  const consume = function* (payload: any): Generator<any> {
    if (payload?.usage && typeof payload.usage === 'object') usage = payload.usage
    if (payload?.status === 'finished' || payload?.status === 'stop') sawFinish = true
    const { content, phase } = pickDelta(payload)
    if (!content) return
    if (phase === 'think' || phase === 'thinking_summary') {
      // 思考通道只上屏，不进工具解析器 —— 思考里常有"示例代码"，执行它是错的。
      yield* openReasoning()
      yield { type: 'reasoning-delta', index: reasoningBlock, text: content }
      return
    }
    // 没有 phase 的老结构 / answer 阶段：当正文处理，走工具解析。
    yield* emit(filter.push(content))
  }

  const drainFrames = function* (): Generator<any> {
    let cut = buffer.indexOf('\n\n')
    while (cut >= 0) {
      const frame = buffer.slice(0, cut)
      buffer = buffer.slice(cut + 2)
      for (const line of frame.split('\n')) {
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (!data || data === '[DONE]') continue
        let payload: any
        try {
          payload = JSON.parse(data)
        } catch {
          continue
        }
        yield* consume(payload)
      }
      cut = buffer.indexOf('\n\n')
    }
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      // 统一换行：Windows 侧桩件与部分反代会给 \r\n\r\n。
      buffer += decoder.decode(value, { stream: true }).replace(/\r/g, '')
      yield* drainFrames()
    }
    // 收尾残帧：最后一帧可能没有结尾的空行。
    if (buffer.trim()) {
      buffer += '\n\n'
      yield* drainFrames()
    }
    // 🔴 flush 必须调：模型把调用块吐到一半就被截断时，靠它做宽容解析，
    // 否则那一轮的调用会整块丢失、用户只看到"它说了要做然后没做"。
    yield* emit(filter.flush())
  } finally {
    reader.releaseLock?.()
  }

  if (usage) {
    const details = usage.completion_tokens_details ?? {}
    yield {
      type: 'usage',
      usage: {
        inputTokens: Number(usage.prompt_tokens ?? usage.input_tokens ?? 0),
        outputTokens: Number(usage.completion_tokens ?? usage.output_tokens ?? 0),
        serverTotal: true,
        ...(Number.isFinite(details.reasoning_tokens)
          ? { reasoningTokens: Number(details.reasoning_tokens) }
          : {}),
      },
    }
  }
  void sawFinish // 服务端结束标记；本版不据此续写（见文件头「已知边界」）
  if (toolCallCount > 0) {
    // 通义这条路径是**提示词注入**的裸 JSON，不是围栏协议 ⇒ callShape 记 'bare'。
    yield { type: 'finish', reason: { kind: 'tool-calls' }, callShape: 'bare' }
  } else {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/**
 * 创建通义千问的 ProviderHandle。
 *
 * 每次 prepareCall 现读配置（改 json 不必重启），每次开流现取 fetch（测试可注入）。
 */
export function createQwenWebHandle(deps: QwenWebHandleDeps = {}): ProviderHandle {
  const readConfig = deps.readConfig ?? readQwenWebConfig
  const injectedFetch = deps.fetch

  const doFetch = async (url: string, init: any): Promise<any> => {
    const f = injectedFetch ?? (globalThis as any).fetch
    if (typeof f !== 'function') throw new QwenWebError('当前运行时没有 fetch，无法请求通义千问', 0)
    return f(url, init)
  }

  const handle: ProviderHandle = {
    prepareCall(provider: string, model: string, signal?: AbortSignal) {
      void provider
      const config = readConfig()
      const modelInfo = {
        provider: QWEN_PROVIDER,
        id: model || config.model,
        name: '通义千问（网页登录态）',
        description: 'chat.qwen.ai 网页登录态，免费额度用完后由路由表自动切换下一家',
        // 网页端支持图片，但本版只走纯文本 —— 如实声明，免得 harness 送图后莫名 400。
        inputModalities: ['text'] as const,
        context: { contextWindow: 32_768 },
        defaultMaxTokens: 8_192,
        // 通义网页的深度思考由前端开关控制，请求体里不认 effort ⇒ 与 deepseek-web 同形。
        reasoning: {
          efforts: [{ id: 'off', name: 'Off', description: '网页端对话，思考开关不在本插件控制' }],
          defaultEffort: 'off',
        },
        // 与基座一致：开发消息走历史下发、工具目录只增不减，保住投喂链。
        systemPromptUpdate: 'in-history' as const,
        toolUpdate: 'in-history' as const,
      }

      const stream = async function* (options: any): AsyncIterable<any> {
        const prompt = buildQwenPrompt(options)

        // ① 建会话拿 chat_id。v2 的 completions 必须带 chat_id，否则 400。
        let chatId = ''
        try {
          const created = await doFetch(`${config.baseUrl}/api/v2/chats/new`, {
            method: 'POST',
            headers: buildHeaders(config, 'application/json'),
            body: JSON.stringify({}),
            signal,
          })
          if (!created?.ok) throw await toQwenError(created, '建会话')
          let payload: any = null
          try {
            payload = await created.json()
          } catch {
            payload = null
          }
          chatId = pickChatId(payload)
          if (!chatId) {
            throw new QwenWebError('通义千问建会话成功但没返回 chat id（接口结构可能已变）', 0)
          }
        } catch (err: any) {
          if (err instanceof QwenWebError) throw err
          // 网络类错误不带 status ⇒ 不触发故障转移（可能只是断网）。
          throw new QwenWebError(`通义千问建会话失败：${String(err?.message ?? err)}`, 0)
        }

        // ② 发请求拿 SSE。
        let res: any
        try {
          res = await doFetch(
            `${config.baseUrl}/api/v2/chat/completions?chat_id=${encodeURIComponent(chatId)}`,
            {
              method: 'POST',
              headers: buildHeaders(config, 'text/event-stream'),
              body: JSON.stringify(buildQwenBody(prompt, chatId, config, model)),
              signal,
            },
          )
        } catch (err: any) {
          throw new QwenWebError(`通义千问连接失败：${String(err?.message ?? err)}`, 0)
        }
        if (!res?.ok) throw await toQwenError(res, '对话')

        deps.logger?.info?.('通义千问请求已建立流式连接')
        yield* parseQwenSse(res.body, options)
      }

      return { model: modelInfo, stream }
    },
  }
  return handle
}
