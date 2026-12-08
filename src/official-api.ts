/**
 * 官方 DeepSeek API provider（第一顺位）—— P1 Task 5。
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
 *  router-core.isFailoverError 认出来 —— 401/429 走 status，额度类走文案里的「额度」二字。
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { webLoginDir } from './paths.ts'
import type { ProviderHandle } from './router-core.ts'

/** 官方 API 配置文件名（相对 webLoginDir）。 */
export const OFFICIAL_API_CONFIG_FILE = 'official-api.json'

/** 缺省端点（可配置覆盖）。 */
export const DEFAULT_OFFICIAL_BASE_URL = 'https://api.deepseek.com'

/** 官方 API 支持的模型白名单；其余值回落到配置里的默认模型。 */
const OFFICIAL_MODELS = ['deepseek-chat', 'deepseek-reasoner'] as const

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
 * 带 HTTP status 的错误。router-core.isFailoverError 靠 `status` 判定是否切换 provider。
 * `status = 0` 表示本地配置问题（没有 HTTP 响应），但为了「未配 key 也能自动落到网页版」，
 * 缺 key 刻意用 401 语义（凭证不可用）——文案仍如实说明是缺配置，不冒充服务端拒绝。
 */
export class OfficialApiError extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = 'OfficialApiError'
    this.status = status
  }
}

/** 配置文件绝对路径（测试可通过 DSH_HOME 指到临时目录）。 */
export function officialApiConfigPath(): string {
  return join(webLoginDir(), OFFICIAL_API_CONFIG_FILE)
}

/**
 * 读配置。缺文件 / 缺 key / 格式错都抛 OfficialApiError(401)，让故障转移自动落到下一家。
 * 错误文案只说「有没有配」，绝不回显 key 或文件内容。
 */
export function readOfficialApiConfig(): OfficialApiConfig {
  let raw: any
  try {
    raw = JSON.parse(readFileSync(officialApiConfigPath(), 'utf8'))
  } catch {
    throw new OfficialApiError(
      `未配置 DeepSeek 官方 API：请在 ${officialApiConfigPath()} 写入 {"apiKey":"..."}（本次跳过官方 API）`,
      401,
    )
  }
  const apiKey = typeof raw?.apiKey === 'string' ? raw.apiKey.trim() : ''
  if (!apiKey) {
    throw new OfficialApiError(
      `DeepSeek 官方 API 的 apiKey 为空：请检查 ${officialApiConfigPath()}（本次跳过官方 API）`,
      401,
    )
  }
  const baseUrl =
    typeof raw?.baseUrl === 'string' && raw.baseUrl.trim()
      ? raw.baseUrl.trim().replace(/\/+$/, '')
      : DEFAULT_OFFICIAL_BASE_URL
  const model =
    typeof raw?.model === 'string' && raw.model.trim() ? raw.model.trim() : OFFICIAL_MODELS[0]
  return { apiKey, baseUrl, model }
}

/** 提取 content blocks 里的纯文本（图片等模态官方 API 不支持，忽略）。 */
function blockText(content: any): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block: any) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block: any) => block.text)
    .join('')
}

/** 把 DSH 的 ToolSchemaLike 转成 OpenAI function 定义。 */
function toOpenAiTool(tool: any): any | null {
  if (!tool || typeof tool !== 'object') return null
  if (tool.type === 'function' && tool.function) {
    const name = String(tool.function.name ?? '')
    if (!name) return null
    return {
      type: 'function',
      function: {
        name,
        description: String(tool.function.description ?? ''),
        parameters: tool.function.parameters ?? { type: 'object', properties: {} },
      },
    }
  }
  const name = String(tool.name ?? '')
  if (!name) return null
  return {
    type: 'function',
    function: {
      name,
      description: String(tool.description ?? ''),
      parameters: tool.parameters ?? { type: 'object', properties: {} },
    },
  }
}

/** 把 DSH 的 messages 映射成官方 API 的原生 messages（含工具调用与返回）。 */
function toOpenAiMessages(options: any): any[] {
  const out: any[] = []
  if (typeof options?.system === 'string' && options.system.trim()) {
    out.push({ role: 'system', content: options.system })
  }
  for (const m of options?.messages ?? []) {
    if (!m || typeof m !== 'object') continue
    const role = String(m.role ?? '')
    if (role === 'system' || role === 'developer') {
      const text = blockText(m.content)
      if (text.trim()) out.push({ role: 'system', content: text })
      continue
    }
    if (role === 'tool') {
      out.push({
        role: 'tool',
        tool_call_id: String(m.toolCallId ?? ''),
        content: blockText(m.content) || '(no output)',
      })
      continue
    }
    if (role === 'assistant') {
      const blocks = Array.isArray(m.content) ? m.content : []
      const calls = blocks.filter((b: any) => b && b.type === 'tool-call')
      const msg: any = { role: 'assistant', content: blockText(m.content) }
      if (calls.length > 0) {
        msg.tool_calls = calls.map((c: any) => ({
          id: String(c.id ?? c.toolCallId ?? ''),
          type: 'function',
          function: {
            name: String(c.name ?? ''),
            arguments:
              typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments ?? {}),
          },
        }))
      }
      out.push(msg)
      continue
    }
    out.push({ role: 'user', content: blockText(m.content) })
  }
  return out
}

/** 构造请求体。model 优先用 DSH 传来的白名单模型，否则用配置里的默认值。 */
function buildRequestBody(options: any, config: OfficialApiConfig): any {
  const requested = String(options?.model ?? '')
  const model = (OFFICIAL_MODELS as readonly string[]).includes(requested)
    ? requested
    : config.model
  const tools = (options?.tools ?? [])
    .map(toOpenAiTool)
    .filter((tool: any) => tool !== null)
  const body: any = {
    model,
    messages: toOpenAiMessages(options),
    stream: true,
  }
  if (tools.length > 0) body.tools = tools
  // 官方 reasoner 固定思考、chat 不支持思考开关 ⇒ 不下发 reasoningEffort，避免 400。
  return body
}

/**
 * 解析官方 SSE 流，产出与网页端 adapter 一致的事件。
 * `delta.tool_calls` 是分片到达的（arguments 逐段拼），按 index 累积、收尾时统一 block-end。
 */
async function* parseOfficialSse(body: any): AsyncIterable<any> {
  const reader = body?.getReader?.()
  if (!reader) throw new OfficialApiError('官方 API 响应体不是可读流', 0)
  const decoder = new TextDecoder()
  let buffer = ''
  let nextIndex = 0
  let textIndex = -1
  let reasoningIndex = -1
  const toolBlocks = new Map<number, { index: number; id: string; name: string; args: string }>()
  let usage: any = null
  let finishReason: string | null = null

  const emitPayload = function* (payload: any): Generator<any> {
    const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null
    const delta = choice?.delta ?? {}
    if (typeof delta.content === 'string' && delta.content) {
      if (textIndex < 0) {
        textIndex = nextIndex++
        yield { type: 'block-start', index: textIndex, blockType: 'text' }
      }
      yield { type: 'text-delta', index: textIndex, text: delta.content }
    }
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
      if (reasoningIndex < 0) {
        reasoningIndex = nextIndex++
        yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' }
      }
      yield { type: 'reasoning-delta', index: reasoningIndex, text: delta.reasoning_content }
    }
    for (const call of delta.tool_calls ?? []) {
      const key = Number(call?.index ?? 0)
      let block = toolBlocks.get(key)
      if (!block) {
        block = { index: nextIndex++, id: '', name: '', args: '' }
        toolBlocks.set(key, block)
        yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
      }
      if (call?.id) block.id = String(call.id)
      if (call?.function?.name) block.name = String(call.function.name)
      const piece = typeof call?.function?.arguments === 'string' ? call.function.arguments : ''
      if (piece) block.args += piece
      yield {
        type: 'tool-call-delta',
        index: block.index,
        id: block.id,
        name: block.name,
        argumentsDelta: piece,
      }
    }
    if (payload?.usage && typeof payload.usage === 'object') usage = payload.usage
    if (choice?.finish_reason) finishReason = String(choice.finish_reason)
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      // 统一换行符：Windows 侧桩件可能给 \r\n\r\n。
      buffer += decoder.decode(value, { stream: true }).replace(/\r/g, '')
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
          yield* emitPayload(payload)
        }
        cut = buffer.indexOf('\n\n')
      }
    }
  } finally {
    reader.releaseLock?.()
  }

  for (const block of toolBlocks.values()) {
    yield {
      type: 'block-end',
      index: block.index,
      block: { type: 'tool-call', id: block.id, name: block.name, arguments: block.args },
    }
  }
  if (usage) {
    const details = usage.completion_tokens_details ?? {}
    yield {
      type: 'usage',
      usage: {
        inputTokens: Number(usage.prompt_tokens ?? 0),
        outputTokens: Number(usage.completion_tokens ?? 0),
        serverTotal: true,
        ...(Number.isFinite(details.reasoning_tokens)
          ? { reasoningTokens: Number(details.reasoning_tokens) }
          : {}),
      },
    }
  }
  if (toolBlocks.size > 0) {
    yield { type: 'finish', reason: { kind: 'tool-calls' }, callShape: 'bare' }
  } else {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  void finishReason // 官方 API 的 finish_reason 与事件 kind 一一对应，留作诊断扩展点
}

/**
 * 创建官方 API 的 ProviderHandle，供 src/index.ts 的 routerHooks.getHandle 返回。
 * 每次 prepareCall 现读配置 —— 用户改完 json 不必重启 DSH。
 */
export function createOfficialApiHandle(deps: OfficialApiHandleDeps = {}): ProviderHandle {
  const readConfig = deps.readConfig ?? readOfficialApiConfig
  const injectedFetch = deps.fetch
  const doFetch = async (url: string, init: any): Promise<any> => {
    // ⚠️ 每次现取：模块加载时固化 globalThis.fetch 会让测试桩件静默失效（AGENTS.md 2.3）。
    const f = injectedFetch ?? (globalThis as any).fetch
    if (typeof f !== 'function') throw new OfficialApiError('当前运行时没有 fetch，无法调用官方 API', 0)
    return f(url, init)
  }

  const handle: ProviderHandle = {
    prepareCall(provider: string, model: string, signal?: AbortSignal) {
      void provider
      const config = readConfig()
      const modelInfo = {
        provider: 'deepseek-official',
        id: model || config.model,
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
      }

      const stream = async function* (options: any): AsyncIterable<any> {
        const body = buildRequestBody(options, config)
        const url = `${config.baseUrl}/chat/completions`
        let res: any
        try {
          res = await doFetch(url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              // key 只出现在请求头里，绝不进日志 / 错误文案。
              Authorization: `Bearer ${config.apiKey}`,
            },
            body: JSON.stringify(body),
            signal,
          })
        } catch (err: any) {
          // 网络类错误不带 status ⇒ 不会被故障转移误判成「换一家就好」（可能是断网）。
          throw new OfficialApiError(`官方 API 连接失败：${String(err?.message ?? err)}`, 0)
        }
        if (!res?.ok) {
          const status = Number(res?.status ?? 0)
          let detail = ''
          try {
            detail = String(await res?.text?.() ?? '').slice(0, 500)
          } catch {
            // 读取响应体失败就用空摘要，不影响 status 判定。
          }
          const quotaish = /insufficient|balance|quota|额度|余额/i.test(detail)
          // 文案里的「额度」是给 isFailoverError 的语义钩子；不含 key。
          const message =
            `DeepSeek 官方 API 返回 ${status}` +
            (quotaish ? '（额度不足/余额不足）' : '') +
            (detail ? `：${detail}` : '')
          deps.logger?.warn?.(`官方 API 请求失败：HTTP ${status}${quotaish ? '（额度不足）' : ''}`)
          throw new OfficialApiError(message, status)
        }
        deps.logger?.info?.('官方 API 请求已建立流式连接')
        yield* parseOfficialSse(res.body)
      }

      return { model: modelInfo, stream }
    },
  }
  return handle
}
