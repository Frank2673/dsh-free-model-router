/**
 * OpenAI-compatible 协议层 —— API 类 provider 的统一构建块（P2 Task 2）。
 *
 * 适用范围：任何说 `POST {baseUrl}/chat/completions` + `Authorization: Bearer <key>` +
 * SSE `data: {...}` 的服务（DeepSeek 官方、以及后续要接的 OpenAI-compatible 各家）。
 * 不适用：网页端登录态（那是另一类，见下）。
 *
 * ── 为什么"网页接入按实情分类、API 接入统一复用"是这个分法 ──────────────
 *
 * 网页端各家的差异在**传输层之下**，是结构性的，抄不过来：
 *   - DeepSeek 网页要 hif 私有握手 + 写 userToken 到页面；通义要先 POST /chats/new 拿
 *     chat_id，还要 Baxia WAF 出的 bx-ua/bx-umidtoken。这两家的凭证获取、会话建立、
 *     鉴权头生成方式完全不同。
 *   - 而且它们都**没有原生 function calling**，工具调用得靠提示词协议模拟。
 *   ⇒ 各自一个 `xxx-web.ts`，只共享 router-core 的 ProviderHandle 最小面。
 *
 * API 端的差异则**几乎全在配置里**：端点、key、模型名、要不要下发某个字段。
 * 协议本身（消息映射 / 工具映射 / SSE 分片累积 / usage 归一）完全一致。
 *   ⇒ 一个 `openai-compat.ts`，新接一家 = 写 30 行配置 + 填字段，不写协议代码。
 *
 * 一句话：**差异在协议以下的，分类构建；差异只在参数里的，统一复用。**
 *
 * ── 事件契约（与网页端 adapter 完全一致，harness 消费同一套） ─────────────
 * block-start / text-delta / reasoning-delta / tool-call-delta / block-end / usage / finish
 *
 * 边界：只做「options → 请求体」与「SSE → 事件」两段纯转换，不碰 fetch、不碰凭证、
 * 不决定错误文案。传输与错误策略留给调用方（各家 baseUrl/鉴权头不同，错误语义也不同）。
 */

import { readErrorDetail } from './provider-config.ts'
import type { ProviderHandle } from './router-core.ts'

/** 事件流的产出类型（与基座 adapter 一致）。 */
export type ChatChunk = Record<string, any>

/** 提取 content blocks 里的纯文本（图片等模态忽略 —— 采用本层的 provider 都不支持图片）。 */
export function blockText(content: any): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block: any) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block: any) => block.text)
    .join('')
}

/**
 * 把 DSH 的 ToolSchemaLike 转成 OpenAI function 定义。
 *
 * 两种入参形状都认：已经是 `{type:'function',function:{...}}` 的原样取（只补默认
 * parameters），扁平的 `{name,description,parameters}` 包一层。返回 null 表示无名可丢。
 */
export function toOpenAiTool(tool: any): any | null {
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

/**
 * 把 DSH 的 messages 映射成原生 messages（含工具调用与工具返回）。
 *
 * 三处容易错的地方，都在这里一次做对：
 *  1. `developer` 角色官方 API 不认，必须折成 `system`；
 *  2. assistant 的工具调用要从 content blocks 里挑出来放进 `tool_calls`，
 *     且 `arguments` 必须是**字符串**（对象直接塞会被 400）；
 *  3. tool 返回必须带 `tool_call_id`，`content` 空时不能是空串（部分网关判无效）。
 */
export function toOpenAiMessages(options: any): any[] {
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

/** 构造请求体的选项：把"各家会变的部分"全部参数化，协议部分写死。 */
export interface BuildBodyOptions {
  /** 配置里的默认模型。 */
  fallbackModel: string
  /**
   * 允许透传的模型白名单；不在表内一律回落 fallbackModel。
   * 给空数组/不传 = 不设白名单，DSH 传什么用什么（网页端风格）。
   */
  modelWhitelist?: readonly string[]
  /** 额外并入请求体的字段（各家专有开关）；`undefined` 的键会被剔除。 */
  extra?: Record<string, any>
}

/**
 * 构造 `POST /chat/completions` 的请求体。
 *
 * ⚠️ 刻意**不下发** `reasoningEffort` / `thinking` 之类的思考开关：
 * DeepSeek 官方 reasoner 固定思考、chat 不支持该字段，带上就 400。
 * 需要思考强度的 provider 用自己的 `extra` 覆写，而不是让这一层猜。
 */
export function buildOpenAiChatBody(options: any, config: BuildBodyOptions): any {
  const requested = String(options?.model ?? '')
  const whitelist = config.modelWhitelist
  const model =
    !whitelist || whitelist.length === 0 || whitelist.includes(requested)
      ? requested || config.fallbackModel
      : config.fallbackModel
  const tools = (options?.tools ?? []).map(toOpenAiTool).filter((tool: any) => tool !== null)
  const body: any = {
    model,
    messages: toOpenAiMessages(options),
    stream: true,
  }
  if (tools.length > 0) body.tools = tools
  for (const [key, value] of Object.entries(config.extra ?? {})) {
    if (value !== undefined) body[key] = value
  }
  return body
}

/**
 * 解析 OpenAI-compatible 的 SSE 流，产出与网页端 adapter 一致的事件。
 *
 * `delta.tool_calls` 是分片到达的（`arguments` 逐段拼），按 `index` 累积、
 * 收尾时统一 block-end —— 否则 harness 会拿到一堆半截 JSON。
 *
 * 文本块与推理块各只开一次（后到的增量复用同一个 index）；工具块按服务端 index
 * 一一对应。顺序即下发顺序，不重排 —— 重排会让"思考 → 工具 → 正文"的因果看起来变了。
 */
export async function* parseOpenAiCompatSse(body: any): AsyncIterable<ChatChunk> {
  const reader = body?.getReader?.()
  if (!reader) throw new Error('响应体不是可读流')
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
      block: {
        type: 'tool-call',
        id: block.id,
        name: block.name,
        arguments: block.args,
      },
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
  void finishReason // 与事件 kind 一一对应，留作诊断扩展点
}

/**
 * 把非 2xx 响应转成错误文案。
 *
 * 文案里带「额度」是给 `router-core.isFailoverError` 的语义钩子 —— 但只有**确认**
 * 是额度问题时才加那四个字，否则会把普通 400 也判成"换一家就好"，掩盖真 bug。
 */
export function describeHttpFailure(
  providerName: string,
  status: number,
  detail: string,
): { message: string; status: number; quotaish: boolean } {
  const quotaish = /insufficient|balance|quota|额度|余额/i.test(detail)
  return {
    message:
      `${providerName} 返回 ${status}` +
      (quotaish ? '（额度不足/余额不足）' : '') +
      (detail ? `：${detail}` : ''),
    status,
    quotaish,
  }
}

// ── handle 工厂 ───────────────────────────────────────────────────────
//
// 上面是"协议转换"，这里是"装配骨架"。新接一家 OpenAI-compatible 服务，只要：
//   1. 写一个 `readXxxConfig()`（用 provider-config.ts 的四个函数，约 20 行）；
//   2. 写一个 `XxxError extends ProviderConfigError`（3 行，只为让 instanceof 可用）；
//   3. 调 `createOpenAiCompatHandle({...})` 填 provider / displayName / modelInfo。
// 协议与传输一行都不用写 —— 这正是「API 接入统一构建复用」要的效果。
//
// 不把这一步塞进 ProviderHandle 抽象本身：网页端也要实现 ProviderHandle，但它的
// 传输是「建会话 + 装人味头 + 自家 SSE 方言」，套这个工厂只会得到一个要 if 旁路的空壳。

/** API 类 provider 的配置最小面；各家可以在自己的接口里加字段，但必须能取到这三个。 */
export interface OpenAiCompatConfig {
  apiKey: string
  baseUrl: string
  model: string
}

/** 带 status 的错误类（工厂用它把失败统一包成调用方能 `instanceof` 的形状）。 */
export type ProviderErrorClass = new (message: string, status: number) => Error & { status: number }

/** modelInfo 里随 provider 走的字段；provider / id 由工厂填。 */
export type ModelInfoBody = Record<string, any>

export interface OpenAiCompatHandleSpec<C extends OpenAiCompatConfig> {
  /** 路由表里的 provider id（写进 modelInfo.provider）。 */
  provider: string
  /** 错误文案前缀，如「DeepSeek 官方 API」。 */
  displayName: string
  /** 每次 prepareCall 现取（改配置不必重启）。 */
  readConfig: () => C
  /** 本家的错误类，用于 `instanceof` 判定与错误语义。 */
  errorClass: ProviderErrorClass
  /** modelInfo 除 provider/id 之外的部分。 */
  modelInfo: ModelInfoBody
  /** 允许透传的模型白名单；不传/空 = 不设限（DSH 传什么用什么）。 */
  modelWhitelist?: readonly string[]
  /** 额外并入请求体的字段（可从配置读，实现每家专有开关）。 */
  extra?: (config: C) => Record<string, any>
  /** fetch 注入点；缺省每次现取 globalThis.fetch（测试桩件靠它生效）。 */
  fetch?: (url: string, init: any) => Promise<any>
  logger?: { info?(message: string): void; warn?(message: string): void }
}

/**
 * 创建 OpenAI-compatible provider 的 ProviderHandle。
 *
 * 装配顺序（每一步都对应一类真实事故，别改）：
 *  1. `prepareCall` 里**现读**配置 —— 固化在模块加载时会让改配置必须重启；
 *  2. `doFetch` 里**现取** fetch —— 固化会让"加载后替换 globalThis.fetch"的离线
 *     用例静默失效，请求真的出网而不报错（AGENTS.md 2.3）；
 *  3. 网络错误包成 `status=0` —— 不触发故障转移（可能是断网，换家也一样坏）；
 *  4. HTTP 失败带真实 status —— 401/429 才会被 router 认成"换一家"；
 *  5. SSE 解析失败也包成本家错误 —— 别让裸 Error 冒到 harness 里没有 status。
 */
export function createOpenAiCompatHandle<C extends OpenAiCompatConfig>(
  spec: OpenAiCompatHandleSpec<C>,
): ProviderHandle {
  const ErrorClass = spec.errorClass
  const injectedFetch = spec.fetch
  const doFetch = async (url: string, init: any): Promise<any> => {
    // ⚠️ 每次现取：模块加载时固化 globalThis.fetch 会让测试桩件静默失效（AGENTS.md 2.3）。
    const f = injectedFetch ?? (globalThis as any).fetch
    if (typeof f !== 'function') {
      throw new ErrorClass(`当前运行时没有 fetch，无法调用 ${spec.displayName}`, 0)
    }
    return f(url, init)
  }

  const handle: ProviderHandle = {
    prepareCall(provider: string, model: string, signal?: AbortSignal) {
      void provider
      const config = spec.readConfig()
      const modelInfo = {
        provider: spec.provider,
        id: model || config.model,
        ...spec.modelInfo,
      }

      const stream = async function* (options: any): AsyncIterable<any> {
        const body = buildOpenAiChatBody(options, {
          fallbackModel: config.model,
          modelWhitelist: spec.modelWhitelist,
          extra: spec.extra?.(config),
        })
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
          if (err instanceof ErrorClass) throw err
          // 网络类错误不带 status ⇒ 不会被故障转移误判成「换一家就好」（可能是断网）。
          throw new ErrorClass(`官方 API 连接失败：${String(err?.message ?? err)}`, 0)
        }
        if (!res?.ok) {
          const status = Number(res?.status ?? 0)
          const detail = await readErrorDetail(res)
          const failure = describeHttpFailure(spec.displayName, status, detail)
          spec.logger?.warn?.(
            `${spec.displayName} 请求失败：HTTP ${status}${failure.quotaish ? '（额度不足）' : ''}`,
          )
          throw new ErrorClass(failure.message, failure.status)
        }
        spec.logger?.info?.(`${spec.displayName} 请求已建立流式连接`)
        try {
          yield* parseOpenAiCompatSse(res.body)
        } catch (err: any) {
          if (err instanceof ErrorClass) throw err
          throw new ErrorClass(String(err?.message ?? err), 0)
        }
      }

      return { model: modelInfo, stream }
    },
  }
  return handle
}

