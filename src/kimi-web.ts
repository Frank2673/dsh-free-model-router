/**
 * Kimi（www.kimi.com）网页登录态 provider。
 *
 * ── 协议来源与性质 ────────────────────────────────────────────────
 *
 * 不是猜的，来自两个独立逆向项目的源码对读（细节见 docs/HANDBOOK 里记的调研结论）：
 * Connect RPC，一次 POST 直连，**不是 SSE**。
 *
 * ── 三处与别家最不一样的地方（都是会静默出错的坑）────────────────
 *
 * 1. **帧不是 SSE，是二进制分帧**
 *    `[1B flags][4B 大端长度][JSON]` 连续排布。用通用 SSE 解析器（找 `data:` 行）
 *    去看它，拿到的是一坨乱码或空字符串，而且**不报错** —— 表现是"模型不说话"。
 *
 * 2. **没有原生 function calling**
 *    `tools` 字段只接受服务端内置的 `TOOL_TYPE_SEARCH`，不存在自定义函数结构。
 *    所以工具能力走 `serializePromptParts` 的提示词注入 + `web-stream.ts` 的
 *    正文解析（与豆包同一条路），不是 OpenAI 的 `tool_calls` 协议。
 *    这一点必须在 `caps.tools` 里**如实声明 false**，否则 harness 会按原生工具调用
 *    去期待结构化 `tool_calls`，然后一轮轮拿到空调用。
 *
 * 3. **多轮要自己线性化**
 *    网页端只读第一条消息，且期望它是一条已渲染好的对话记录。传 `messages` 数组
 *    不会报错 —— 它只认第一条。所以这里和豆包一样走"拼成一段文本"，
 *    而不是把历史当成结构化 messages 发过去。
 *
 * ── 为什么不做会话续接（chat_id）──────────────────────────────────
 *
 * 逆向资料里对"Connect RPC 能否多轮"两个项目结论相反，且都未经我实测。
 * 在**没有本机登录态可验证**的前提下，选一条不会留下残留的路线：
 * 每轮独立、上下文全量走 prompt，不建远端会话。这样即使用户没有清理逻辑，
 * 也不会在他的 Kimi 对话列表里堆出一串会话。代价是 token 更多 ——
 * 但这个取舍是明确的：**宁可多花 token，不要偷偷污染用户的账号。**
 *
 * ── 已知边界 ─────────────────────────────────────────────────────
 *
 *  - 不做联网搜索：`TOOL_TYPE_SEARCH` 存在但本版不发（开了会改变模型行为，
 *    且返回的引用结构未验证）。
 *  - 只走纯文本；上传文件 / 智能体不在本版范围。
 *  - 合规风险：用登录态跑 agent 可能触发风控，默认关闭，需显式设开关。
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
import { serializePromptParts, type ToolSchemaLike } from './protocol.ts'
import { buildFingerprintHeaders, cookieHeader, type FingerprintProfile } from './web-fingerprint.ts'
import { createWebStreamWriter } from './web-stream.ts'

/** 路由表里的 provider id。 */
export const KIMI_PROVIDER = 'kimi-web'

/** 配置文件名（相对 webLoginDir）。 */
export const KIMI_CONFIG_FILE = 'kimi-web.json'

/** 站点根（可配置覆盖，便于指向自建反代联调）。 */
export const DEFAULT_KIMI_BASE_URL = 'https://www.kimi.com'

/**
 * Chat 端点路径。
 *
 * ⚠️ 这是 Connect RPC 的**服务全名 + 方法名**，不是 REST 风格路径。
 * 拼错任何一段服务端都会 404 且不解释。
 */
export const KIMI_CHAT_PATH = '/apiv2/kimi.gateway.chat.v1.ChatService/Chat'

/**
 * 场景标识。
 *
 * 逆向资料里见过的取值是 `SCENARIO_K2` 与 `SCENARIO_K2D5`。后者更新，
 * 但**两者都未在本机实测过**。这里取较新的那个并做成可配置 —— 服务端换名时
 * 用户能改配置自救，不用等插件发版。
 */
export const DEFAULT_KIMI_SCENARIO = 'SCENARIO_K2D5'

/** 模型目录。 */
export const KIMI_MODELS: readonly { id: string; name: string; description: string }[] = [
  { id: 'kimi-k2', name: 'Kimi K2', description: '网页端默认对话模型' },
]

/** 缺省模型。 */
export const DEFAULT_KIMI_MODEL = 'kimi-k2'

export interface KimiWebConfig {
  /** 完整 cookie 对象（name → value）。明文，只在内存与本地配置文件里。 */
  cookies: Record<string, string>
  /** 去掉尾部斜杠的 base url。 */
  baseUrl: string
  /** 缺省模型 id。 */
  model: string
  /** 场景标识（服务端换代时可改）。 */
  scenario: string
  /** 是否开启深度思考（`options.thinking`）。 */
  thinking: boolean
  /**
   * 设备指纹三元组。
   *
   * JWT 里本来就带着 `device_id` / `ssid` / `sub`，但**不是所有 token 都带全**。
   * 缺了就得自己生成 —— 两个逆向项目对"该从 JWT 取还是自己生成"做法不同，
   * 说明服务端两种都接受。这里做成"配置可覆盖、否则从 JWT 取、再否则随机生成"，
   * 并把生成结果**回写进配置对象**（同一次运行内稳定，避免每轮换指纹像批量脚本）。
   */
  deviceId?: string
  sessionId?: string
  userId?: string
}

export interface KimiWebHandleDeps {
  /** 配置读取注入点；缺省 readKimiWebConfig（每次开流现取 ⇒ 改配置即时生效）。 */
  readConfig?: () => KimiWebConfig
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
  fileName: KIMI_CONFIG_FILE,
  displayName: 'Kimi 网页登录态',
  hint: '{"cookies":{"kimi-auth":"…"}} 或 {"cookie":"kimi-auth=…"}',
}

/** 带 HTTP status 的错误（router-core.isFailoverError 靠 status 判是否切换）。 */
export class KimiWebError extends ProviderConfigError {
  constructor(message: string, status: number) {
    super(message, status)
    this.name = 'KimiWebError'
  }
}

/** 配置文件绝对路径（测试用 DSH_HOME 指到临时目录）。 */
export function kimiConfigPath(): string {
  return providerConfigPath(CONFIG_SPEC)
}

/**
 * 把两种 cookie 写法归一成对象。
 *
 * 与豆包同一判据：`{"cookie":"a=b; c=d"}` 是从 DevTools 直接复制的形状，
 * `{"cookies":{...}}` 是结构化形状，两种都认。值里含 `;` 的条目跳过 ——
 * 写进 cookie 头只会把整条头弄坏。
 */
export function normalizeKimiCookies(raw: Record<string, any>): Record<string, string> {
  const out: Record<string, string> = {}
  const objectForm = raw?.cookies
  if (objectForm && typeof objectForm === 'object') {
    for (const [name, value] of Object.entries(objectForm)) {
      if (!name) continue
      const text = String(value ?? '').trim()
      if (!text || text.includes(';')) continue
      out[name] = text
    }
  }
  const line = typeof raw?.cookie === 'string' ? raw.cookie : ''
  if (line) {
    for (const part of line.split(';')) {
      const eq = part.indexOf('=')
      if (eq <= 0) continue
      const name = part.slice(0, eq).trim()
      const value = part.slice(eq + 1).trim()
      if (!name || !value || value.includes(';')) continue
      // 结构化写法优先：它更明确，不被"顺手贴的整行"覆盖掉。
      if (!(name in out)) out[name] = value
    }
  }
  return out
}

/** 读配置。缺文件 / 缺 cookie 都归 401（对故障转移来说等于"这家用不了"）。 */
export function readKimiWebConfig(): KimiWebConfig {
  const raw = readConfigJson(CONFIG_SPEC)
  const cookies = normalizeKimiCookies(raw)
  if (Object.keys(cookies).length === 0) {
    throw new KimiWebError(
      `Kimi 网页登录态缺失：${kimiConfigPath()} 里没有读到任何 cookie。` +
        `请把浏览器里的 kimi-auth 贴进 {"cookies":{"kimi-auth":"…"}}。`,
      401,
    )
  }
  return {
    cookies,
    baseUrl: configBaseUrl(raw, DEFAULT_KIMI_BASE_URL),
    model: configString(raw, 'model', DEFAULT_KIMI_MODEL),
    scenario: configString(raw, 'scenario', DEFAULT_KIMI_SCENARIO),
    // 缺省关：深度思考会显著拉长首字节时间，而 agent 场景最在乎的是响应速度。
    thinking: raw?.thinking === true,
    deviceId: configString(raw, 'deviceId', '') || undefined,
    sessionId: configString(raw, 'sessionId', '') || undefined,
    userId: configString(raw, 'userId', '') || undefined,
  }
}

/**
 * 从 JWT 里取出可复用的设备指纹三元组。
 *
 * 三个字段的对应关系来自逆向资料：`payload.device_id` / `payload.ssid` / `payload.sub`。
 * 不验签、不判过期 —— 这里只用它当**指纹来源**，鉴权由 cookie 自己负责。
 * 解析失败一律返回空对象，不抛：指纹取不到还能退回随机生成。
 */
export function fingerprintFromJwt(token: string): {
  deviceId?: string
  sessionId?: string
  userId?: string
} {
  const parts = String(token ?? '').split('.')
  if (parts.length !== 3) return {}
  let payload: any
  try {
    // base64url → base64，再补 padding。运行时没有 Buffer 时用 atob 兜底。
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
    const json =
      typeof (globalThis as any).atob === 'function'
        ? (globalThis as any).atob(padded)
        : Buffer.from(padded, 'base64').toString('binary')
    payload = JSON.parse(json)
  } catch {
    return {}
  }
  const pick = (value: any): string | undefined => {
    const text = value == null ? '' : String(value).trim()
    return text || undefined
  }
  return {
    deviceId: pick(payload?.device_id),
    sessionId: pick(payload?.ssid),
    userId: pick(payload?.sub),
  }
}

/**
 * 生成 19 位数字型指纹。
 *
 * 区间是从两个逆向项目里对出来的（device 7e18 段、session 17e18 段）。
 * 写成纯函数并把随机源做成参数，测试才能钉住区间而不依赖随机。
 */
export function makeNumericId(
  low: number,
  high: number,
  random: () => number = Math.random,
): string {
  const span = high - low
  return String(low + Math.floor(random() * span))
}

/** 设备指纹：配置 → JWT → 随机，逐级回退。 */
export function kimiFingerprint(config: KimiWebConfig): {
  deviceId: string
  sessionId: string
  userId: string
} {
  const token = config.cookies['kimi-auth'] ?? ''
  const fromJwt = fingerprintFromJwt(token)
  return {
    deviceId: config.deviceId ?? fromJwt.deviceId ?? makeNumericId(7_000_000_000_000_000_000, 7_999_999_999_999_999_999),
    sessionId: config.sessionId ?? fromJwt.sessionId ?? makeNumericId(1_700_000_000_000_000_000, 1_799_999_999_999_999_999),
    userId: config.userId ?? fromJwt.userId ?? '',
  }
}

/**
 * 指纹档案。
 *
 * Kimi 没有签名（逆向资料里 `signature` / `a_bogus` / `hmac` 全部零命中），
 * 风控靠 cookie + 设备头 + 节奏。所以这里只需要一个**像真浏览器**的外壳。
 *
 * ⚠️ 档案只说"装成什么样的浏览器"；`X-Msh-*` 那组设备头是**站点协议**的一部分，
 * 不属于指纹 —— 所以它们在 `buildKimiHeaders` 里补，不塞进 profile。
 */
export function kimiFingerprintProfile(config: KimiWebConfig): FingerprintProfile {
  return {
    id: 'kimi-web',
    chromeVersion: 131,
    platform: 'Windows',
    languages: 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
    // Kimi 网页版就是普通浏览器形态（不是桌面客户端），Referer 用 https。
    shape: { kind: 'web', origin: config.baseUrl },
  }
}

/**
 * 用聊天记录拼出本轮 prompt（纯函数，便于离线断言）。
 *
 * 与豆包同一条路：网页端只读一条消息，所以历史必须线性化。
 * `serialToolCalls: true` 是网页端提示词注入场景下更稳的那个模式。
 */
export function buildKimiPrompt(options: any): string {
  return serializePromptParts({
    system: options?.system,
    messages: options?.messages ?? [],
    tools: (options?.tools ?? []) as ToolSchemaLike[],
    maxChars: Number(options?.maxChars) > 0 ? Number(options.maxChars) : undefined,
    serialToolCalls: true,
  }).full
}

/**
 * 组装 Connect RPC 请求体。
 *
 * ⚠️ 结构不是 OpenAI 形状，也**没有 `messages` 字段**：
 * 整段对话压进 `message.blocks[0].text.content` 一个字符串里。
 * 传 `messages` 数组不会报错 —— 服务端根本不看它。
 */
export function buildKimiBody(prompt: string, config: KimiWebConfig, model?: string): any {
  void model
  return {
    scenario: config.scenario,
    // 本版不发任何服务端内置工具（联网搜索会改变模型行为，且引用结构未验证）。
    tools: [],
    message: {
      role: 'user',
      blocks: [
        {
          message_id: '',
          text: { content: prompt },
        },
      ],
      scenario: config.scenario,
    },
    options: { thinking: config.thinking === true },
  }
}

/**
 * 把请求体编码成 Connect 帧。
 *
 * `[1B flags=0x00][4B 大端长度][UTF-8 JSON]`。
 * 分离出这个纯函数是因为**端序写反是静默错误**：长度读错，帧边界就错，
 * 后续全部 JSON 解析失败 —— 表面现象又是"模型不说话"。
 */
export function encodeConnectFrame(payload: any): Uint8Array {
  const body = new TextEncoder().encode(JSON.stringify(payload))
  const frame = new Uint8Array(5 + body.length)
  frame[0] = 0x00
  // 大端：手写四个字节，不依赖 Buffer / DataView 的可用性。
  const length = body.length
  frame[1] = (length >>> 24) & 0xff
  frame[2] = (length >>> 16) & 0xff
  frame[3] = (length >>> 8) & 0xff
  frame[4] = length & 0xff
  frame.set(body, 5)
  return frame
}

/**
 * 组装请求头：档案头 + **站点协议头** + 凭证头 + Content-Type。
 *
 * ⚠️ `X-Msh-*` / `Connect-Protocol-Version` 是 Kimi Connect RPC 的**协议头**，
 * 不是可选指纹：缺 `Connect-Protocol-Version` 会直接 4xx，缺 `X-Msh-Device-Id` /
 * `X-Msh-Session-Id` 会被当成异常客户端。它们与"装成什么浏览器"（档案头）是两回事，
 * 所以在这里补、而不是塞进 `FingerprintProfile`。
 */
export function buildKimiHeaders(config: KimiWebConfig): Record<string, string> {
  const profile = kimiFingerprintProfile(config)
  const cookie = cookieHeader(config.cookies)
  const headers = buildFingerprintHeaders(profile)
  const fingerprint = kimiFingerprint(config)
  return {
    ...headers,
    // Connect 专用：用 JSON 编码（不是 protobuf 二进制体），但外面套二进制帧。
    'Content-Type': 'application/connect+json',
    // Connect RPC 必带头，缺了直接 4xx。
    'Connect-Protocol-Version': '1',
    'X-Msh-Platform': 'web',
    'X-Msh-Device-Id': fingerprint.deviceId,
    'X-Msh-Session-Id': fingerprint.sessionId,
    'R-Timezone': 'Asia/Shanghai',
    'X-Language': 'zh-CN',
    // 用户 ID 不是所有 token 都带；没有就不发，别发空串。
    ...(fingerprint.userId ? { 'X-Traffic-Id': fingerprint.userId } : {}),
    ...(cookie ? { Cookie: cookie } : {}),
  }
}

/**
 * 从一帧事件里取文本增量。
 *
 * 语义靠 `mask` 分通道：`block.text` 是正文、`block.think` 是思考。
 * 增量语义靠 `op`：`set` 是覆盖、`append` 是追加。
 *
 * ⚠️ `op === 'set'` 必须**覆盖**而不是追加。搞反了不会报错，
 * 只会让正文变成一串重复片段。
 */
export function extractKimiText(event: any): {
  parts: Array<{ text: string; channel: 'text' | 'reasoning' }>
  /** `set` 语义：调用方要把该通道已有内容整体替换。 */
  replace: boolean
} {
  const mask = String(event?.mask ?? '')
  const op = String(event?.op ?? '')
  const replace = op === 'set'
  const parts: Array<{ text: string; channel: 'text' | 'reasoning' }> = []
  const textContent = event?.block?.text?.content
  const thinkContent = event?.block?.think?.content
  // mask 优先，字段兜底 —— 两者同时出现时以 mask 为准（它是服务端的显式标注）。
  if (mask.includes('block.think') || (!mask && thinkContent)) {
    if (typeof thinkContent === 'string' && thinkContent) {
      parts.push({ text: thinkContent, channel: 'reasoning' })
    }
  } else if (mask.includes('block.text') || (!mask && textContent)) {
    if (typeof textContent === 'string' && textContent) {
      parts.push({ text: textContent, channel: 'text' })
    }
  }
  return { parts, replace }
}

/**
 * 两个字符串的公共前缀长度。
 *
 * 按**码点**而不是 UTF-16 码元比：emoji 这类代理对如果从中间切开，
 * 半截字符上屏就是乱码。`Array.from` 在这里的代价可以接受 ——
 * 只在服务端改写前文这种罕见分支上才调用。
 */
export function commonPrefixLength(a: string, b: string): number {
  const left = Array.from(a)
  const right = Array.from(b)
  const limit = Math.min(left.length, right.length)
  let i = 0
  while (i < limit && left[i] === right[i]) i += 1
  // 返回的是**码点下标**，调用方拿它去 slice 时需要按码点切，见 textAfterCommonPrefix。
  return i
}

/**
 * 按码点切掉公共前缀，返回剩余部分。
 *
 * 与 `commonPrefixLength` 配套：`slice(n)` 用的是码元下标，
 * 对含 emoji 的文本会和码点下标错位，所以统一从码点数组重建。
 */
export function textAfterCommonPrefix(full: string, prefixLen: number): string {
  return Array.from(full).slice(prefixLen).join('')
}

/**
 * 解析 Connect RPC 响应流。
 *
 * 与 `parseDoubaoSse` 形状一样（async generator），但**分帧逻辑完全不同**：
 * 这里没有行、没有空行分隔，只有长度前缀。所以它必须自己维护一个字节缓冲，
 * 而不是像 SSE 那样维护一个字符串缓冲。
 */
export async function* parseKimiFrames(body: any, options: any): AsyncIterable<any> {
  const reader = body?.getReader?.()
  if (!reader) throw new KimiWebError('Kimi 响应体不是可读流', 0)

  const writer = createWebStreamWriter({
    tools: (options?.tools ?? []) as ToolSchemaLike[],
  })
  const decoder = new TextDecoder()
  /** 未消费完的字节。跨分块时帧可能被切开，必须留到下一轮。 */
  let buffer = new Uint8Array(0)
  /**
   * 每个通道已经吐给 writer 的完整内容。
   *
   * `WebStreamWriter` 只能追加、不能回退（没有 reset），而 Kimi 的 `set` 语义是
   * "该通道当前内容 = 这段"。两者对不上，所以差异在这里抹平：
   *
   *  - `append`：直接吐增量。
   *  - `set`：和已吐内容比。新内容以已吐内容为前缀 ⇒ 只吐剩下的尾巴（正常流）；
   *          不是前缀 ⇒ 服务端改写了前文，已上屏的字**收不回来**，只吐共同前缀之后的部分，
   *          并把这件事记日志。宁可少吐一截，也不要把整段重复吐一遍。
   */
  const emitted: Record<'text' | 'reasoning', string> = { text: '', reasoning: '' }

  const append = (chunk: Uint8Array): void => {
    const next = new Uint8Array(buffer.length + chunk.length)
    next.set(buffer, 0)
    next.set(chunk, buffer.length)
    buffer = next
  }

  const handleEvent = function* (event: any): Generator<any> {
    // 服务端错误是帧内字段，不是 HTTP 状态（HTTP 已经 200 了）。
    if (event?.error) {
      const message = String(event.error?.message ?? event.error?.code ?? '未知错误')
      throw new KimiWebError(`Kimi 返回错误：${message}`, 0)
    }
    const { parts, replace } = extractKimiText(event)
    for (const part of parts) {
      const channel = part.channel
      let delta = part.text
      if (replace) {
        // `set`：这段是"该通道的当前全量"。算出相对已吐内容的增量。
        const seen = emitted[channel]
        if (part.text.startsWith(seen)) {
          delta = part.text.slice(seen.length)
        } else {
          // 服务端改写了已上屏内容。已吐的字收不回来，只补公共前缀之后的部分。
          const common = commonPrefixLength(seen, part.text)
          delta = textAfterCommonPrefix(part.text, common)
          if (delta) {
            options?.logger?.warn?.(
              `Kimi ${channel} 通道发生非前缀式覆盖：已上屏 ${seen.length} 字，` +
                `服务端新内容 ${part.text.length} 字，仅补吐公共前缀之后的 ${delta.length} 字`,
            )
          }
        }
        emitted[channel] = part.text
      } else {
        emitted[channel] += part.text
      }
      if (!delta) continue
      if (channel === 'text') yield* writer.text(delta)
      else yield* writer.reasoning(delta)
    }
  }

  /** 服务端已发 done 帧：后续 chunk / 帧都不再解析。 */
  let streamDone = false

  /** 把缓冲里所有**完整**帧消费掉；不足一帧的留在 buffer 里。 */
  const drain = function* (): Generator<any> {
    // done 之后不再解析（收尾那次 drain 也会走到这里）。
    if (streamDone) return
    let offset = 0
    for (;;) {
      // 头都不够 5 字节：等下一块。
      if (buffer.length - offset < 5) break
      const flags = buffer[offset]
      const length =
        (buffer[offset + 1] << 24) |
        (buffer[offset + 2] << 16) |
        (buffer[offset + 3] << 8) |
        buffer[offset + 4]
      // 长度非法（负数或超大）：说明帧边界已经错位，继续解析只会吐垃圾。
      if (length < 0 || length > 64 * 1024 * 1024) break
      const end = offset + 5 + length
      // 正文还没收全：等下一块。
      if (end > buffer.length) break
      const payload = buffer.subarray(offset + 5, end)
      offset = end
      // 压缩/结束标记帧：跳过（`flags & 0x80`）。
      if (flags & 0x80) continue
      const text = decoder.decode(payload).trim()
      if (!text) continue
      let event: any
      try {
        event = JSON.parse(text)
      } catch {
        // 半截 JSON：丢掉这一帧。下一帧通常是独立事件，不会丢内容。
        continue
      }
      yield* handleEvent(event)
      // 服务端显式结束：后面的帧不用看了。
      if (event?.done) {
        streamDone = true
        // ⚠️ 必须先吃掉已消费的字节再 return。否则收尾那次 drain()（外层
        // 循环结束后再调一次）会从 buffer 开头重放，把 done 之前的正文
        // 再吐一遍 —— 表现就是"同一段回答说了两次"。
        if (offset > 0) buffer = buffer.subarray(offset)
        return
      }
    }
    if (offset > 0) buffer = buffer.subarray(offset)
  }

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      append(value)
      yield* drain()
    }
    // 收尾：缓冲里若还剩完整帧（末尾没有更多数据了），再消费一次。
    if (buffer.length > 0) yield* drain()
  } finally {
    reader.releaseLock?.()
  }

  yield* writer.finish()
}

/**
 * 创建 Kimi 的 ProviderHandle。
 *
 * 每次 prepareCall 现读配置（改 json 不必重启），每次开流现取 fetch（测试可注入）。
 */
export function createKimiWebHandle(deps: KimiWebHandleDeps = {}): ProviderHandle {
  const readConfig = deps.readConfig ?? readKimiWebConfig
  const injectedFetch = deps.fetch

  const doFetch = async (url: string, init: any): Promise<any> => {
    const f = injectedFetch ?? (globalThis as any).fetch
    if (typeof f !== 'function') throw new KimiWebError('当前运行时没有 fetch，无法请求 Kimi', 0)
    return f(url, init)
  }

  const handle: ProviderHandle = {
    prepareCall(provider: string, model: string, signal?: AbortSignal) {
      void provider
      const config = readConfig()
      const modelInfo = {
        provider: KIMI_PROVIDER,
        id: model || config.model,
        name: 'Kimi（网页登录态）',
        description: 'www.kimi.com 网页登录态，Connect RPC 直连',
        // 网页端能读文件，但本版只走纯文本 —— 如实声明。
        inputModalities: ['text'] as const,
        context: { contextWindow: 128_000 },
        defaultMaxTokens: 8_192,
        reasoning: {
          efforts: [
            { id: 'off', name: 'Off', description: '不开启深度思考（最快）' },
            { id: 'on', name: 'On', description: '开启深度思考' },
          ],
          defaultEffort: config.thinking ? 'on' : 'off',
        },
        // 与基座一致：开发消息走历史下发、工具目录只增不减，保住投喂链。
        systemPromptUpdate: 'in-history' as const,
        toolUpdate: 'in-history' as const,
      }

      const stream = async function* (options: any): AsyncIterable<any> {
        const prompt = buildKimiPrompt(options)
        const headers = buildKimiHeaders(config)
        const body = encodeConnectFrame(buildKimiBody(prompt, config, model))
        let res: any
        try {
          res = await doFetch(`${config.baseUrl}${KIMI_CHAT_PATH}`, {
            method: 'POST',
            headers,
            body,
            signal,
          })
        } catch (err: any) {
          // 网络类错误不带 status ⇒ 不触发故障转移（可能只是断网）。
          throw new KimiWebError(`Kimi 连接失败：${String(err?.message ?? err)}`, 0)
        }
        if (!res?.ok) throw await toKimiError(res)
        // 200 但回来的不是帧流：多半是风控拦了并返回一段 HTML / JSON。
        // 这种"成功状态 + 错误内容"必须显式识别 —— 否则二进制解析器
        // 会把 HTML 的前 5 个字节当帧头，读出一个荒唐的长度，然后静默什么都不吐。
        const contentType = String(res?.headers?.get?.('content-type') ?? '')
        if (contentType && !/connect|grpc|octet-stream/i.test(contentType)) {
          const detail = await readErrorDetail(res, 300)
          throw new KimiWebError(
            `Kimi 返回了非帧流（${contentType}）${detail ? `：${detail}` : ''}` +
              `（多半是被风控拦截或登录态失效）`,
            401,
          )
        }
        deps.logger?.info?.('Kimi 请求已建立帧流连接')
        // 把 handle 级 logger 并进 options：解析器里那条「非前缀式覆盖」的告警
        // 需要它，否则告警无处可去、等于没接线。
        yield* parseKimiFrames(res.body, {
          ...(options ?? {}),
          logger: (options as any)?.logger ?? deps.logger,
        })
      }

      return { model: modelInfo, stream }
    },
  }
  return handle
}

/**
 * 把 HTTP 失败翻译成 KimiWebError。
 *
 * 判据与豆包同口径：**能换家的才算 401/429**，本地/结构性问题归 0。
 * Kimi 没有已知的"假限流码"，所以这里按通用规则分档。
 */
async function toKimiError(res: any): Promise<KimiWebError> {
  const status = Number(res?.status ?? 0)
  const detail = await readErrorDetail(res)
  const quotaish = /quota|额度|余额|次数|上限|频繁|too many/i.test(detail)
  const authish = status === 401 || status === 403 || /login|unauthor|登录|未授权|auth/i.test(detail)
  /**
   * 分档判据（与豆包同口径：只有"能换家的"才标成 401/429）：
   *  - 登录态失效 ⇒ 401；
   *  - 额度 / 频率上限 ⇒ 429（不管上游用 400 还是别的码报，文案才是真相）；
   *  - 其余原样透传，5xx 不被当成"换一家就好"。
   *
   * ⚠️ `quotaish` 必须参与 `effective`，不能只写进 note ——
   * 否则文案说"额度已达上限"，status 却还是 400，router-core 不会故障转移，
   * 这一家明明没额度了还被反复选中。
   */
  const effective = authish ? 401 : quotaish || status === 429 ? 429 : status
  const note = authish
    ? '（登录态已失效，请重新登录后更新 kimi-auth）'
    : quotaish
      ? '（额度/频率已达上限）'
      : ''
  return new KimiWebError(`Kimi 返回 ${status}${note}${detail ? `：${detail}` : ''}`, effective)
}
