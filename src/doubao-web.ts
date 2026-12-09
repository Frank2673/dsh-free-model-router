/**
 * 豆包（www.doubao.com）网页登录态 provider。
 *
 * ── 协议怎么摸出来的 ──────────────────────────────────────────────
 *
 * 不是猜的。原始帧是用 `scripts/dump-doubao-frames.mjs` 落盘的（`scripts/.out/doubao-frames.jsonl`），
 * 一次提问「重复一句话：春天来了，柳树发芽了。」得到 13 帧：
 *
 *   SSE_HEARTBEAT ×1 / SSE_ACK ×1 / STREAM_MSG_NOTIFY ×1 / STREAM_CHUNK ×9 / SSE_REPLY_END ×1
 *
 * 把 9 帧文本按到达顺序拼起来 = `"春天来了，柳树发芽了。"`，与末尾
 * `SSE_REPLY_END.msg_finish_attr.brief` **逐字相同**。
 *
 * ⇒ **`STREAM_CHUNK` 是增量(delta)语义，不是快照。** 这个判断必须实测确认过，
 *   因为搞反了不会报错：拼接会对出一串重复文本，用户只看到"AI 说话结巴"，
 *   而所有日志都是正常的。
 *
 * ── 为什么请求头那一段写得这么啰嗦 ────────────────────────────────
 *
 * 少一个头，服务端回的是：
 *
 *     {"code":710022004,"message":"rate limited"}
 *
 * **它说限流，但根本没受理请求。** 按限流去处理（退避 / 换号 / 降频）全部无效。
 * 实测的两条硬约束：
 *   - UA 末尾必须有 `SamanthaDoubao/<版本>`；
 *   - `Referer` 必须是 `chrome://doubao-chat/`（协议 scheme，**写 https 反被当浏览器拒掉**）。
 *
 * 这两条一起由 `web-fingerprint.ts` 的 `FingerprintProfile` 表达，本文件只声明档案。
 *
 * ── 不需要签名 ───────────────────────────────────────────────────
 *
 * 实测：把 `a_bogus` 签名故意写坏，仍然 HTTP200。这几个端点只认 cookie。
 * 所以这里**不实现**签名，也不去抄社区那套 `a_bogus` 复刻 —— 那是最脆的一环。
 *
 * ── 已知边界 ─────────────────────────────────────────────────────
 *
 *  - 不做联网搜索 / 画图 / 深度思考的内容通道：只走普通对话。
 *    深度思考由 `need_deep_think` 开关，开了以后思考正文走 `block_type: 10040`，
 *    本版按 reasoning 通道如实上屏，不解析它内部的子结构。
 *  - 不续写：服务端截断时本轮结束。
 *  - 合规风险见 docs/DEVELOPER-HANDBOOK.md：用登录态跑 agent 可能触发风控。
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
import {
  buildFingerprintHeaders,
  cookieHeader,
  type FingerprintProfile,
} from './web-fingerprint.ts'
import { createWebStreamWriter } from './web-stream.ts'

/** 路由表里的 provider id。 */
export const DOUBAO_PROVIDER = 'doubao-web'

/** 配置文件名（相对 webLoginDir）。 */
export const DOUBAO_CONFIG_FILE = 'doubao-web.json'

/** 缺省站点（可配置覆盖，便于指向自建反代联调）。 */
export const DEFAULT_DOUBAO_BASE_URL = 'https://www.doubao.com'

/**
 * 桌面客户端版本 —— 写进 UA 尾巴。
 *
 * ⚠️ 这是**必须**的：缺了它服务端回 `710022004 rate limited`（见文件头）。
 * 它会随豆包发版变化；做成常量并允许配置覆盖。
 */
export const DOUBAO_VERSION = '2.31.4'

/**
 * 缺省 bot id。
 *
 * 不是随便一个数字：它是网页端新建对话时带的默认机器人。
 * 实测 `DEFAULT_BOT_ID = "7338286299411103781"` 可用。
 */
export const DEFAULT_BOT_ID = '7338286299411103781'

/**
 * 模型目录。
 *
 * ⚠️ 编码是**混合**的：`seed-lite-7b` 是字符串 slug，`0`/`3`/`5`/`9` 是数字枚举值。
 * 两者都以 JSON **字符串**形式下发，必须原样透传、**绝不能 parse 成 number**
 * （转成 3 就变成另一个模型 id 了，且服务端不一定报错）。
 *
 * `"0"`（豆包快速）是实测确认免费的那一档，所以它是缺省。
 */
export const DOUBAO_MODELS: readonly {
  id: string
  name: string
  /** 是否支持深度思考开关。 */
  reasoning: boolean
}[] = [
  { id: '0', name: '豆包 快速', reasoning: false },
  { id: '3', name: '豆包 2.1 Turbo', reasoning: true },
  { id: 'seed-lite-7b', name: '豆包 2.1 Lite', reasoning: true },
  { id: '5', name: '豆包 2.1 Pro', reasoning: true },
  { id: '9', name: '自动', reasoning: true },
]

/** 缺省模型：实测免费的那一档。 */
export const DEFAULT_DOUBAO_MODEL = '0'

/**
 * 深度思考强度 → `reasoning_effort` 的映射。
 *
 * 实测 low=3 / mid=4 / high=5；xhigh=6 与 max=7 是照这一列的规律推的，
 * **未实机验证**（豆包前端目前只放出前四档）。所以对外只暴露已验证的三档，
 * 其余两档留给配置里显式指定，不放进 `efforts` 列表里假装支持。
 */
const REASONING_EFFORT: Record<string, number> = { low: 3, mid: 4, high: 5 }

export interface DoubaoWebConfig {
  /** 完整 cookie 对象（name → value）。明文，只在内存与本地配置文件里。 */
  cookies: Record<string, string>
  /** 去掉尾部斜杠的 base url。 */
  baseUrl: string
  /** 缺省模型 id。 */
  model: string
  /** bot id（一般不用改）。 */
  botId: string;
  /** 客户端版本（UA 尾巴用）。 */
  version: string
  /** 深度思考：off / low / mid / high。 */
  thinking: string
}

export interface DoubaoWebHandleDeps {
  /** 配置读取注入点；缺省 readDoubaoWebConfig（每次开流现取 ⇒ 改配置即时生效）。 */
  readConfig?: () => DoubaoWebConfig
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
  fileName: DOUBAO_CONFIG_FILE,
  displayName: '豆包网页登录态',
  hint: '{"cookies":{"sessionid":"…","uid_tt":"…"}} 或 {"cookie":"sessionid=…; uid_tt=…"}',
}

/** 带 HTTP status 的错误（router-core.isFailoverError 靠 status 判是否切换）。 */
export class DoubaoWebError extends ProviderConfigError {
  constructor(message: string, status: number) {
    super(message, status)
    this.name = 'DoubaoWebError'
  }
}

/** 配置文件绝对路径（测试用 DSH_HOME 指到临时目录）。 */
export function doubaoConfigPath(): string {
  return providerConfigPath(CONFIG_SPEC)
}

/**
 * 把两种 cookie 写法归一成对象。
 *
 * 为什么两种都要认：`{"cookie":"sessionid=x; uid_tt=y"}` 是从浏览器 DevTools 直接复制
 * 文档里最常见的形状；`{"cookies":{...}}` 是 xdpool 那份登录态文件的原生形状。
 * 只认一种，用户就会在"我明明贴了"和"插件说没配"之间来回。
 *
 * 值里含 `;` 的条目直接跳过 —— 写进 cookie 头只会把整条头弄坏（与 cookieHeader 同一条判据）。
 */
function normalizeCookies(raw: Record<string, any>): Record<string, string> {
  const out: Record<string, string> = {}
  const objectForm = raw?.cookies
  if (objectForm && typeof objectForm === 'object' && !Array.isArray(objectForm)) {
    for (const [name, value] of Object.entries(objectForm)) {
      if (typeof value !== 'string' || !value) continue
      if (/[;\r\n]/.test(value)) continue
      out[name] = value
    }
  }
  const stringForm = configString(raw, 'cookie')
  if (stringForm) {
    for (const part of stringForm.split(';')) {
      const cut = part.indexOf('=')
      if (cut <= 0) continue
      const name = part.slice(0, cut).trim()
      const value = part.slice(cut + 1).trim()
      if (!name || !value) continue
      // 显式形态优先：同一 name 两处都有时，以 `cookies` 对象为准
      // （它是结构化来源，不会有分割歧义）。
      if (out[name] === undefined) out[name] = value
    }
  }
  return out
}

/**
 * 读配置。缺文件 / 无有效 cookie → DoubaoWebError(401)，让故障转移落到下一家。
 *
 * 错误文案只报"缺什么"，**绝不回显 cookie 值**（与 accounts 的凭证底线一致）。
 */
export function readDoubaoWebConfig(): DoubaoWebConfig {
  let raw: Record<string, any>
  try {
    raw = readConfigJson(CONFIG_SPEC)
  } catch (err) {
    if (err instanceof ProviderConfigError) throw new DoubaoWebError(err.message, err.status)
    throw err
  }
  const cookies = normalizeCookies(raw)
  if (Object.keys(cookies).length === 0) {
    throw new DoubaoWebError(
      `豆包的 cookie 是空的：请在 ${doubaoConfigPath()} 写入 ` +
        `{"cookies":{"sessionid":"…"}} 或 {"cookie":"sessionid=…; …"}（本次跳过）`,
      401,
    )
  }
  const thinking = configString(raw, 'thinking', 'off').toLowerCase()
  return {
    cookies,
    baseUrl: configBaseUrl(raw, DEFAULT_DOUBAO_BASE_URL),
    model: configString(raw, 'model', DEFAULT_DOUBAO_MODEL),
    botId: configString(raw, 'botId', DEFAULT_BOT_ID),
    version: configString(raw, 'version', DOUBAO_VERSION),
    thinking: thinking in REASONING_EFFORT || thinking === 'off' ? thinking : 'off',
  }
}

/**
 * 指纹档案：把"豆包要的桌面客户端形态"声明一次，头全部由 web-fingerprint 派生。
 *
 * 这里是整个接入里**最容易静默失败**的一处：UA、Referer、sec-ch-ua 三样必须一致，
 * 手写三遍迟早有一遍走歪，而走歪的后果是"看起来像限流"。
 */
export function doubaoFingerprint(config: {
  baseUrl: string
  version: string
}): FingerprintProfile {
  let origin = config.baseUrl
  try {
    origin = new URL(config.baseUrl).origin
  } catch {
    // baseUrl 写歪时不让它把整轮打掉 —— 指纹头差一个 origin 比抛错好排查。
  }
  return {
    id: 'doubao-desktop',
    // 实测桌面客户端报的是 Chromium 147。
    chromeVersion: 147,
    chromeFullVersion: '147.0.0.0',
    platform: 'Windows',
    // 桌面客户端的 Referer 必须是这个协议 scheme，写 https 反被当浏览器拒。
    shape: {
      kind: 'electron',
      appToken: `SamanthaDoubao/${config.version}`,
      origin,
      appReferer: 'chrome://doubao-chat/',
    },
  }
}

/** UUID v4。豆包要求 `local_message_id` / `block_id` / `unique_key` 每次都是新的。 */
function uuid(): string {
  const c = (globalThis as any).crypto
  if (c && typeof c.randomUUID === 'function') return c.randomUUID()
  // 老运行时兜底：手工拼 v4。
  const bytes = new Uint8Array(16)
  for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** 用聊天记录拼出本轮 prompt（纯函数，便于离线断言）。 */
export function buildDoubaoPrompt(options: any): string {
  return serializePromptParts({
    system: options?.system,
    messages: options?.messages ?? [],
    tools: (options?.tools ?? []) as ToolSchemaLike[],
    maxChars: Number(options?.maxChars) > 0 ? Number(options.maxChars) : undefined,
    // 串行版协议：一次只发一个工具调用（网页端提示词注入场景下比批量版稳得多）。
    serialToolCalls: true,
  }).full
}

/**
 * 组装 `/chat/completion` 请求体。
 *
 * ⚠️ 这里的字段名一个都不能想当然。第一版按"OpenAI 形状"写成
 * `messages:[{content: JSON.stringify({text}), content_type: 2001}]`，
 * 服务端**认这个 body、但读不到文本**，于是回了一句「你还没有说想要做什么哦」——
 * HTTP200 + 合理中文回复，是最容易骗过探针的假成功。
 *
 * 真实结构是 `content_block[]` + `option` 那一大坨（下面每个字段都是从真实请求里抄的，
 * 不是猜的）。
 */
export function buildDoubaoBody(
  prompt: string,
  config: DoubaoWebConfig,
  model?: string,
): any {
  const modelId = model && model.trim() ? model.trim() : config.model
  const effort = REASONING_EFFORT[config.thinking] ?? null
  // 深度思考：off 时 `need_deep_think: 0`；开着时传档位数值。
  const deepThink = effort === null ? 0 : effort
  // `reasoning_effort` 在 option 里是**字符串**，在 model_config 里是**数字** ——
  // 两处类型不同是服务端的既有形状，照抄即可（都写成一种会被拒或静默忽略）。
  const effortString = String(effort ?? 4)

  return {
    messages: [
      {
        local_message_id: uuid(),
        message_status: 0,
        content_block: [
          {
            block_type: 10000,
            block_id: uuid(),
            parent_id: '',
            meta_info: [],
            append_fields: [],
            content: {
              text_block: { text: prompt, icon_url: '', icon_url_dark: '', summary: '' },
              pc_event_block: '',
            },
          },
        ],
      },
    ],
    option: {
      send_message_scene: '',
      create_time_ms: Date.now(),
      collect_id: '',
      is_audio: false,
      answer_with_suggest: false,
      agent_mode: 0,
      tts_switch: false,
      need_deep_think: deepThink,
      click_clear_context: false,
      from_suggest: false,
      is_regen: false,
      is_replace: false,
      is_from_click_option: false,
      is_from_click_softlink: false,
      disable_sse_cache: false,
      select_text_action: '',
      is_select_text: false,
      resend_for_regen: false,
      scene_type: 0,
      unique_key: uuid(),
      start_seq: 0,
      // 每次都是一场新会话：本 provider 不做多轮续接（上下文由 prompt 全量携带）。
      need_create_conversation: true,
      conversation_init_option: { need_ack_conversation: true },
      conversation_init_ext: {
        model_item_key: modelId,
        reasoning_effort: effortString,
        mode_id: '1',
      },
      regen_query_id: [],
      edit_query_id: [],
      // 这两项实测存在；`support_chunk_delta` 名字就说明了增量语义。
      sse_recv_event_options: { support_chunk_delta: true },
      support_lazy_fetch_stream: true,
      is_old_user: true,
      recovery_option: {
        is_recovery: false,
        req_create_time_sec: Math.floor(Date.now() / 1000),
        append_sse_event_scene: 0,
      },
      message_storage_type: 0,
      model_config: { model_item_key: modelId, model_extra_params: {}, reasoning_effort: effort ?? 4 },
      aggregate_params: {
        mention_skill_list: '[]',
        mention_plugin_list: '[]',
        mention_ext: '[{}]',
        conversation_mode: '',
        mode_id: '1',
        model_item_key: modelId,
        agent_mode: '0',
        reasoning_effort: effortString,
        provider_id: '',
      },
    },
    client_meta: {
      local_conversation_id: `local_${uuid()}`,
      conversation_id: '',
      bot_id: config.botId,
      last_section_id: '',
      last_message_index: null,
    },
    user_context: [],
    ext: {
      agent_mode: '0',
      use_deep_think: deepThink ? String(deepThink) : '0',
      sub_conv_firstmet_type: '1',
      is_finish: '1',
    },
  }
}

/** 组装请求头：档案头 + 站点头 + 凭证头。 */
export function buildDoubaoHeaders(config: DoubaoWebConfig): Record<string, string> {
  const profile = doubaoFingerprint(config)
  const cookie = cookieHeader(config.cookies)
  // 以档案头为底，再补站点自己额外要的。
  return {
    ...buildFingerprintHeaders(profile),
    accept: '*/*',
    'content-type': 'application/json',
    // 这个头看着像内部开关，但没有它服务端会按"浏览器直连"处理。
    'agw-js-conv': 'str',
    ...(cookie ? { cookie } : {}),
  }
}

/**
 * 从一帧里取出所有 (文本, 通道) 片段。
 *
 * 豆包有两条并存的包结构，必须都认：**只认一种会静默丢内容**。
 *   - `STREAM_MSG_NOTIFY`  → `content.content_block[]`
 *   - `STREAM_CHUNK`       → `patch_op[].patch_value.content_block[]`
 *
 * 通道按 `block_type` 分：`10000` 是正文；`10040` 是深度思考容器（「正在思考」外壳）。
 * 其余 block_type（图片、搜索引用、插件卡片……）本版一律忽略 ——
 * 把它们当正文会把 JSON 里的元信息渲染成一大段乱码。
 */
export function extractDoubaoText(payload: any): Array<{ text: string; channel: 'text' | 'reasoning' }> {
  const blocks: any[] = []
  const direct = payload?.content?.content_block
  if (Array.isArray(direct)) blocks.push(...direct)
  const patches = payload?.patch_op
  if (Array.isArray(patches)) {
    for (const patch of patches) {
      const inner = patch?.patch_value?.content_block
      if (Array.isArray(inner)) blocks.push(...inner)
    }
  }
  const out: Array<{ text: string; channel: 'text' | 'reasoning' }> = []
  for (const block of blocks) {
    const text = block?.content?.text_block?.text
    if (typeof text !== 'string' || !text) continue
    const type = Number(block?.block_type)
    if (type === 10000) out.push({ text, channel: 'text' })
    else if (type === 10040) out.push({ text, channel: 'reasoning' })
  }
  return out
}

/**
 * 解析豆包的 SSE。
 *
 * ⚠️ **不是标准 SSE**：帧是 `id:` + `event:` + `data:` 三行 + 空行。
 * 只读 `data:` 的通用解析器（包括我们自己 qwen-web 里那个）会**静默丢掉全部内容** ——
 * 因为豆包把"这是什么事件"放在 `event:` 行，正文的语义完全取决于它。
 * 所以这里把 `event` 一起解析出来，并据此分流。
 *
 * 另外：`SSE_HEARTBEAT` 的 data 是 `{}`，`SSE_ACK` 只是会话确认，两者都不产出文本。
 */
export async function* parseDoubaoSse(body: any, options: any): AsyncIterable<any> {
  const reader = body?.getReader?.()
  if (!reader) throw new DoubaoWebError('豆包响应体不是可读流', 0)

  const decoder = new TextDecoder()
  let buffer = ''
  const writer = createWebStreamWriter({
    tools: (options?.tools ?? []) as ToolSchemaLike[],
  })

  /** 处理一帧：按 event 分流。返回该产出的事件。 */
  const handleFrame = function* (frame: {
    event: string
    data: string
  }): Generator<any> {
    if (!frame.data || frame.data === '{}') return
    let payload: any
    try {
      payload = JSON.parse(frame.data)
    } catch {
      // 半截 JSON：网页端偶尔会给；丢掉这一帧比整轮失败好，因为下一帧通常带全量片段。
      return
    }
    // 结束帧：只用来确认收到，内容已经在增量里拼完了。
    // `msg_finish_attr.brief` 是服务端给的全文摘要 —— 拿来跟拼接结果比对是很有用的自检，
    // 但**不能拿它当正文**：它会被服务端截断（长回答时只剩前若干字），
    // 而且一旦改用它，增量拼装出的 bug 就再也测不出来了。
    if (frame.event === 'SSE_REPLY_END') return
    for (const part of extractDoubaoText(payload)) {
      if (part.channel === 'text') yield* writer.text(part.text)
      else yield* writer.reasoning(part.text)
    }
  }

  const drain = function* (): Generator<any> {
    for (;;) {
      // 帧分隔：空行（容忍 \r\n）。
      const match = /\r?\n\r?\n/.exec(buffer)
      if (!match) return
      const block = buffer.slice(0, match.index)
      buffer = buffer.slice(match.index + match[0].length)
      let event = ''
      const dataLines: string[] = []
      for (const line of block.split(/\r?\n/)) {
        if (!line || line.startsWith(':')) continue
        const colon = line.indexOf(':')
        const field = colon < 0 ? line : line.slice(0, colon)
        let value = colon < 0 ? '' : line.slice(colon + 1)
        if (value.startsWith(' ')) value = value.slice(1)
        if (field === 'event') event = value
        else if (field === 'data') dataLines.push(value)
      }
      if (dataLines.length === 0) continue
      yield* handleFrame({ event, data: dataLines.join('\n') })
    }
  }

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      yield* drain()
    }
    // 收尾残帧：最后一帧可能没有结尾的空行。
    if (buffer.trim()) {
      buffer += '\n\n'
      yield* drain()
    }
  } finally {
    reader.releaseLock?.()
  }

  yield* writer.finish()
}

/**
 * 创建豆包的 ProviderHandle。
 *
 * 每次 prepareCall 现读配置（改 json 不必重启），每次开流现取 fetch（测试可注入）。
 */
export function createDoubaoWebHandle(deps: DoubaoWebHandleDeps = {}): ProviderHandle {
  const readConfig = deps.readConfig ?? readDoubaoWebConfig
  const injectedFetch = deps.fetch

  const doFetch = async (url: string, init: any): Promise<any> => {
    const f = injectedFetch ?? (globalThis as any).fetch
    if (typeof f !== 'function') throw new DoubaoWebError('当前运行时没有 fetch，无法请求豆包', 0)
    return f(url, init)
  }

  const handle: ProviderHandle = {
    prepareCall(provider: string, model: string, signal?: AbortSignal) {
      void provider
      const config = readConfig()
      const modelInfo = {
        provider: DOUBAO_PROVIDER,
        id: model || config.model,
        name: '豆包（网页登录态）',
        description: 'www.doubao.com 网页登录态，缺省用实测免费的「豆包快速」',
        // 网页端能读图，但本版只走纯文本 —— 如实声明，免得 harness 送图后莫名 400。
        inputModalities: ['text'] as const,
        context: { contextWindow: 32_768 },
        defaultMaxTokens: 8_192,
        reasoning: {
          efforts: [
            { id: 'off', name: 'Off', description: '不开启深度思考（最快）' },
            { id: 'low', name: 'Low', description: '轻度思考' },
            { id: 'mid', name: 'Mid', description: '中度思考' },
            { id: 'high', name: 'High', description: '深度思考' },
          ],
          defaultEffort: config.thinking === 'off' ? 'off' : config.thinking,
        },
        // 与基座一致：开发消息走历史下发、工具目录只增不减，保住投喂链。
        systemPromptUpdate: 'in-history' as const,
        toolUpdate: 'in-history' as const,
      }

      const stream = async function* (options: any): AsyncIterable<any> {
        const prompt = buildDoubaoPrompt(options)
        const headers = buildDoubaoHeaders(config)
        let res: any
        try {
          res = await doFetch(`${config.baseUrl}/chat/completion`, {
            method: 'POST',
            headers,
            body: JSON.stringify(buildDoubaoBody(prompt, config, model)),
            signal,
          })
        } catch (err: any) {
          // 网络类错误不带 status ⇒ 不触发故障转移（可能只是断网）。
          throw new DoubaoWebError(`豆包连接失败：${String(err?.message ?? err)}`, 0)
        }
        if (!res?.ok) throw await toDoubaoError(res)
        // 200 但回来的不是事件流：多半是风控拦了并返回一段 HTML / JSON。
        // 这种"成功状态 + 错误内容"必须显式识别，否则会把 HTML 当成正文吐给用户。
        const contentType = String(res?.headers?.get?.('content-type') ?? '')
        if (contentType && !contentType.includes('event-stream')) {
          const detail = await readErrorDetail(res, 300)
          throw new DoubaoWebError(
            `豆包返回了非事件流（${contentType}）${detail ? `：${detail}` : ''}` +
              `（多半是被风控拦截或登录态失效）`,
            401,
          )
        }
        deps.logger?.info?.('豆包请求已建立流式连接')
        yield* parseDoubaoSse(res.body, options)
      }

      return { model: modelInfo, stream }
    },
  }
  return handle
}

/**
 * 把 HTTP 失败翻译成 DoubaoWebError。
 *
 * ⚠️ 这里有一条豆包专属的坑：`710022004 rate limited` **不代表真的限流**。
 * 它的真实成因是"请求头不像桌面客户端"。直接按 429 处理会让故障转移到下一家，
 * 于是用户看到"换了一家就好了" —— 而真正坏的是我们的指纹，永远修不掉。
 *
 * 所以：**识别出这个码时，判 401（配置问题）而不是 429（配额问题）**，
 * 并在文案里直接点出"指纹可能不对"，把注意力引到正确的地方。
 */
async function toDoubaoError(res: any): Promise<DoubaoWebError> {
  const status = Number(res?.status ?? 0)
  const detail = await readErrorDetail(res)
  const bodyCode = /"code"\s*:\s*(\d+)/.exec(detail)?.[1] ?? ''

  // 指纹被拒：报"看起来像限流，实际是客户端形态不对"。
  if (bodyCode === '710022004' || /rate limited/i.test(detail)) {
    return new DoubaoWebError(
      `豆包拒绝了请求（710022004）。⚠️ 这个码字面是「限流」，但实测真实成因是` +
        `请求头不像桌面客户端（UA 尾巴 / Referer 必须是 chrome://doubao-chat/）。` +
        `请先核对版本号，再考虑换号${detail ? `：${detail}` : ''}`,
      401,
    )
  }

  const quotaish = /quota|额度|余额|次数|上限|频繁/i.test(detail)
  const authish = status === 401 || status === 403 || /login|unauthor|登录|未授权/i.test(detail)
  const effective = authish ? 401 : status
  const note = authish ? '（登录态已失效，请重新登录）' : quotaish ? '（额度/频率已达上限）' : ''
  return new DoubaoWebError(
    `豆包返回 ${status}${note}${detail ? `：${detail}` : ''}`,
    effective,
  )
}
