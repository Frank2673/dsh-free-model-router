/**
 * 智谱清言（chatglm.cn）网页登录态 provider。
 *
 * ── 协议来源与性质 ────────────────────────────────────────────────
 *
 * 来自 7 个公开逆向项目的源码对读（证据清单见 _zhipu_research/evidence.md，
 * 详细协议见 _zhipu_research/protocol.md），**并做了访客态真机实调**
 * （2026-12-09 01:22–01:31，免登录、无任何用户凭证；实测记录 M1–M8 见 evidence.md §2）。
 * 没有的是**登录态**——所以额度数字与 refresh 流程仍未验证。
 *
 * ⚠️ 与官方 open.bigmodel.cn **完全不是一回事**：
 * 官方是 API Key + OpenAI 兼容 REST；这里是网页登录态 JWT + MD5 三头签名 + 私有 SSE。
 * 本文件只管后者。
 *
 * ── 四处与别家最不一样的地方（都是会静默出错的坑）────────────────
 *
 * 1. **请求必须签名**
 *    `x-timestamp` / `x-nonce` / `x-sign` 三个头，签名是
 *    `MD5(modifiedTs + "-" + nonce + "-" + SALT)`。少了或算错 ⇒ 直接被拒。
 *    这是五家里唯一一家必须签名的 —— 写错了的表现是"请求失败"，改对就好；
 *    但**签名连错符**（`-` vs `+`）两个逆向项目说法相反，见 _zhipu_research O1。
 *    所以 SALT 与连接符都做成配置，服务端换代时用户能自救。
 *
 * 2. **正文是「增量分片 + 末尾全量快照」**
 *    真机实测（M3，20 帧、11064 字节）：前 18 帧是**一小段增量**，
 *    最后 2 帧是**整段全量快照**。直接顺序拼接 ⇒ 同一段话出现 3 遍。
 *    而社区那份 `textBuffer.includes(item.text)` 写法在这形态下更糟：
 *    它会把缓冲区覆盖成单个分片，末尾遇到全量帧时从中间截断 ⇒ **正文大段丢失**。
 *    所以本文件用"快照合并 + 前缀差分"两段式：
 *    先把同一段内容的最长版本留下（快照合并），再只吐新增尾巴（差分）。
 *
 * 3. **正文与思考链分在同一个数组里，且字段名不一样**
 *    `parts[].content[]` 里按 `type` 分：`"text"` 是正文、`"think"` 是思考链。
 *    ⚠️ 正文读 `item.text`，思考链读的是 **`item.think`**（真机 M4 逐字确认，
 *    与 E2/E3 源码一致）。读错字段 ⇒ 思考链整段丢失。
 *    不分流的话，思考过程会混进正文里显示。
 *
 * 4. **限流响应不是 SSE，是裸 JSON**
 *    访客态聊满 10 条后（第 11 条），服务端返回 **HTTP 200** +
 *    `content-type: application/json` +
 *    `{"status":500,"message":"您已多次体验过对话, 请登录后继续使用"}`。
 *    通用 SSE 解析器读它会得到空字符串 ——
 *    **而且不报错**，表现是"模型一句话不说"。所以先看 content-type。
 *    ⚠️ 另：访客配额**跟 token/账号走，不跟 IP 走**（真机 M6 换 token 立刻恢复）。
 *
 * ── 为什么不做会话续接（conversation_id）────────────────────────
 *
 * 真机实测（M5）已经把这个问题的答案钉死了：多轮历史**只**由服务端按
 * `conversation_id` 维持；`messages` 数组只承载当前轮，塞完整历史既不报错也不生效
 * （真机 B3 对照：空 conversation_id + 全量历史 ⇒ 服务端答"我不知道你的幸运数字"）。
 *
 * 那为什么本版仍然每轮独立、上下文全量走 prompt？
 * 因为续接会在**用户的智谱对话列表里堆出会话**，而"宁可多花 token，不要偷偷污染用户
 * 的账号"是本仓库一贯的取舍（Kimi 同样如此）。代价明确写着：token 更多、
 * 且服务端那份历史用不上。
 *
 * ⇒ 想要多轮上下文且能接受"会话会留在用户账号里"，需要开启续接（见 open-questions.md O4）。
 *
 * ── 已知边界 ─────────────────────────────────────────────────────
 *
 *  - 无原生 function calling（真机 M7 实测：传标准 OpenAI tools，服务端照常 200+SSE，
 *    正文答"我目前无法调用工具"，帧里的 tool_calls 恒为退化形态 `{"name":"finish"}`，
 *    与是否传 tools 无关），所以 `caps.tools` 如实声明 false。
 *  - 访客态额度：真机实测 **10 条**（M6），配额跟 token/账号走不跟 IP 走；登录态额度未验证。
 *  - 合规风险：用登录态跑 agent 可能触发风控，默认关闭，需显式设开关。
 */

import { createHash, randomUUID } from 'node:crypto'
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
export const ZHIPU_PROVIDER = 'zhipu-web'

/** 配置文件名（相对 webLoginDir）。 */
export const ZHIPU_CONFIG_FILE = 'zhipu-web.json'

/** 站点根。 */
export const DEFAULT_ZHIPU_BASE_URL = 'https://chatglm.cn'

/**
 * 网页版的 BASE 段。
 *
 * 逆向项目里 `BASE_URL` 常量是 `https://chatglm.cn/chatglm`，聊天端点是
 * `BASE + "/backend-api/assistant/stream"`。这里把两段分开存，
 * 这样配置里改 baseUrl 不用连带改端点。
 */
export const ZHIPU_BASE_PATH = '/chatglm'

/** 聊天端点路径（相对 BASE_PATH）。 */
export const ZHIPU_CHAT_PATH = '/backend-api/assistant/stream'

/**
 * 默认助手 id。
 *
 * 源码级证据里的取值（社区实现把它写死在代码里）。**服务端换代时可能变**，
 * 所以做成配置可覆盖 —— 用户改配置就能自救，不用等插件发版。
 */
export const DEFAULT_ZHIPU_ASSISTANT_ID = '65940acff94777010aa6b796'

/**
 * 默认签名盐值。
 *
 * 从 chatglm.cn 首页 bundle 里提取（逆向项目的 HOW-TO-FIND-SALT 给了方法：
 * 正则 `/sign:[^}]{0,200}([a-f0-9]{32})/`）。**这是网页版当前的取值，
 * 服务端换版会变** —— 同样做成配置可覆盖。
 */
export const DEFAULT_ZHIPU_SIGN_SALT = '8a1317a7468aa3ad86e997d08f3f31cb'

/**
 * 签名连接符。
 *
 * ⚠️ **两个逆向项目说法相反**：主证据用 `-`（`ts-nonce-salt`），
 * 另一个说用 `+`（`ts+nonce+salt`）。主证据有 bundle 反编译片段与抓包样本双重佐证，
 * 且本实现已用抓包样本验证过 `-` 这一版算得出正确签名，所以缺省用 `-`。
 * 但若真机报签名错误，第一件事就是把这个配置改成 `+` 试 —— 见 O1。
 */
export const DEFAULT_ZHIPU_SIGN_SEPARATOR = '-'

/** 模型目录。 */
export const ZHIPU_MODELS: readonly { id: string; name: string; description: string }[] = [
  { id: 'glm-5.3-flash', name: 'GLM-5.3 Flash', description: '网页端访客默认模型（速度快）' },
  { id: 'glm-5g', name: 'GLM-5G', description: '网页版旗舰模型（可能需要登录）' },
]

/** 缺省模型。 */
export const DEFAULT_ZHIPU_MODEL = 'glm-5.3-flash'

export interface ZhipuWebConfig {
  /** 完整 cookie 对象（name → value）。明文，只在内存与本地配置文件里。 */
  cookies: Record<string, string>
  /**
   * 访问令牌（JWT）。
   *
   * 缺省从 cookie 的 `chatglm_token` 取；也允许配置里直接写 `accessToken`。
   * 两种来源都没有时 → 401。
   */
  accessToken: string
  /** 去掉尾部斜杠的 base url。 */
  baseUrl: string
  /** 缺省模型 id。 */
  model: string
  /** 助手 id（服务端换代时可改）。 */
  assistantId: string
  /** 签名盐值（服务端换代时可改）。 */
  signSalt: string
  /** 签名连接符（`-` 或 `+`）。 */
  signSeparator: string
  /** 设备 id（对应 cookie `chatglm-deid`）。 */
  deviceId: string
  /** 是否开启联网搜索。 */
  networking: boolean
}

/** 签名三头。 */
export interface ZhipuSign {
  /** 改过校验位的时间戳。 */
  timestamp: string
  /** 32 位十六进制随机串。 */
  nonce: string
  /** MD5 十六进制签名。 */
  sign: string
}

export interface ZhipuWebHandleDeps {
  /** 配置读取注入点；缺省 readZhipuWebConfig（每次开流现取 ⇒ 改配置即时生效）。 */
  readConfig?: () => ZhipuWebConfig
  /**
   * 传输层注入点。缺省每次现取 `globalThis.fetch`。
   *
   * 🔴 别在模块加载时固化它（AGENTS.md 2.3）：固化会让"加载后替换 globalThis.fetch"的
   * 离线用例静默失效 —— 请求真的出网、而任何功能都不报错。
   */
  fetch?: (url: string, init: any) => Promise<any>
  logger?: { info?(message: string): void; warn?(message: string): void }
  /** 随机源注入点（测试用；缺省用 Math.random）。 */
  random?: () => number
  /** 时间源注入点（测试用；缺省用 Date.now）。 */
  now?: () => number
}

const CONFIG_SPEC: ConfigFileSpec = {
  fileName: ZHIPU_CONFIG_FILE,
  displayName: '智谱清言 网页登录态',
  hint:
    '{"cookies":{"chatglm_token":"…"},"deviceId":"…"} 或 ' +
    '{"accessToken":"…","deviceId":"…","assistantId":"…","salt":"…"}',
}

/** 带 HTTP status 的错误（router-core.isFailoverError 靠 status 判是否切换）。 */
export class ZhipuWebError extends ProviderConfigError {
  constructor(message: string, status: number) {
    super(message, status)
    this.name = 'ZhipuWebError'
  }
}

/** 配置文件绝对路径（测试用 DSH_HOME 指到临时目录）。 */
export function zhipuConfigPath(): string {
  return providerConfigPath(CONFIG_SPEC)
}

/**
 * 把两种 cookie 写法归一成对象。
 *
 * 与豆包/Kimi 同一判据：`{"cookie":"a=b; c=d"}` 是从 DevTools 直接复制的形状，
 * `{"cookies":{...}}` 是结构化形状，两种都认。值里含 `;` 的条目跳过 ——
 * 写进 cookie 头只会把整条头弄坏。
 */
export function normalizeZhipuCookies(raw: Record<string, any>): Record<string, string> {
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

/** 读配置。缺文件 / 缺令牌都归 401（对故障转移来说等于"这家用不了"）。 */
export function readZhipuWebConfig(): ZhipuWebConfig {
  const raw = readConfigJson(CONFIG_SPEC)
  const cookies = normalizeZhipuCookies(raw)
  const accessToken =
    configString(raw, 'accessToken') || cookies['chatglm_token'] || cookies['chatglm-access-token'] || ''
  if (!accessToken) {
    throw new ZhipuWebError(
      `智谱清言网页登录态缺失：${zhipuConfigPath()} 里没有读到访问令牌。` +
        `请把浏览器里的 chatglm_token 贴进 {"cookies":{"chatglm_token":"…"}}，` +
        `或直接写 {"accessToken":"…"}。`,
      401,
    )
  }
  return {
    cookies,
    accessToken,
    baseUrl: configBaseUrl(raw, DEFAULT_ZHIPU_BASE_URL),
    model: configString(raw, 'model', DEFAULT_ZHIPU_MODEL),
    assistantId: configString(raw, 'assistantId', DEFAULT_ZHIPU_ASSISTANT_ID),
    signSalt: configString(raw, 'salt', DEFAULT_ZHIPU_SIGN_SALT),
    signSeparator: configString(raw, 'signSeparator', DEFAULT_ZHIPU_SIGN_SEPARATOR),
    deviceId:
      configString(raw, 'deviceId') || cookies['chatglm-deid'] || cookies['chatglm_device_id'] || '',
    // 联网默认关：它会改变模型行为，且返回的引用结构未验证。
    networking: raw?.networking === true,
  }
}

/**
 * 生成设备 id。
 *
 * 源码级证据：`x-device-id` 对应 cookie `chatglm-deid`（浏览器会话内稳定）。
 * 取不到就随机生成一个 UUID（32 位十六进制），**同一次运行内保持不变** ——
 * 每轮换设备 id 像批量脚本，容易被风控盯上。
 */
export function makeDeviceId(random: () => number = Math.random): string {
  const hex = '0123456789abcdef'
  let out = ''
  for (let i = 0; i < 32; i += 1) {
    out += hex[Math.floor(random() * 16)]
  }
  return out
}

/**
 * 计算签名用的时间戳（改过校验位）。
 *
 * 算法（源码级证据，bundle 反编译片段与抓包样本双重佐证）：
 *   1. 取 13 位毫秒时间戳，逐位求和 `sum`；
 *   2. `t = sum - 倒数第二位`；
 *   3. 把倒数第二位替换成 `t % 10`。
 *
 * ⚠️ 这一步看起来多余（时间戳改一位就为了做校验），但它就是服务端认的东西，
 * 少算一步签名就对不上。
 */
export function makeZhipuTimestamp(now: () => number = Date.now): string {
  const timestamp = String(now())
  const digits = timestamp.split('').map(Number)
  const sum = digits.reduce((a, b) => a + b, 0)
  const t = sum - digits[digits.length - 2]
  return (
    timestamp.substring(0, digits.length - 2) +
    String(t % 10) +
    timestamp.substring(digits.length - 1)
  )
}

/**
 * 算签名三头。
 *
 * `x-sign = MD5("<modifiedTs><sep><nonce><sep><SALT>")`。
 *
 * ⚠️ 这里的分隔符用**配置项**而不是写死 —— 主证据用 `-`，另一个项目说用 `+`，
 * 两者在真机上表现不同（见 _zhipu_research O1）。
 *
 * 抽成纯函数是为了让测试能钉住它：本实现已用抓包样本
 * （timestamp=1788708021723 / nonce=731a518418c243929f9c7620c7efea7e
 *   / sign=936ff9b07d3fa9fe042a5b810e4c53bc）验证过算得出同一个签名。
 */
export function makeZhipuSign(
  config: Pick<ZhipuWebConfig, 'signSalt' | 'signSeparator'>,
  options: { now?: () => number; random?: () => number } = {},
): ZhipuSign {
  const timestamp = makeZhipuTimestamp(options.now ?? Date.now)
  const random = options.random ?? Math.random
  // 32 位十六进制随机串（社区实现用 UUID v4 去横线，这里用同样的形状）。
  const nonce = makeDeviceId(random)
  const payload = `${timestamp}${config.signSeparator}${nonce}${config.signSeparator}${config.signSalt}`
  const sign = createHash('md5').update(payload).digest('hex')
  return { timestamp, nonce, sign }
}

/**
 * 指纹档案。
 *
 * 智谱的签名已经覆盖了"请求是不是自己发的"，档案头负责的是"像个真浏览器"。
 * `X-App-*` / `x-exp-groups` 那些是**站点协议头**，不属于指纹，
 * 所以在 `buildZhipuHeaders` 里补，不塞进 profile。
 */
export function zhipuFingerprintProfile(config: ZhipuWebConfig): FingerprintProfile {
  return {
    id: 'zhipu-web',
    chromeVersion: 131,
    platform: 'Windows',
    languages: 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
    // 智谱网页版就是普通浏览器形态（不是桌面客户端），Referer 用 https。
    shape: { kind: 'web', origin: config.baseUrl },
  }
}

/**
 * 用聊天记录拼出本轮 prompt（纯函数，便于离线断言）。
 *
 * 与豆包/Kimi 同一条路：每轮独立、上下文全量走 prompt。
 * `serialToolCalls: true` 是网页端提示词注入场景下更稳的那个模式。
 */
export function buildZhipuPrompt(options: any): string {
  return serializePromptParts({
    system: options?.system,
    messages: options?.messages ?? [],
    tools: (options?.tools ?? []) as ToolSchemaLike[],
    maxChars: Number(options?.maxChars) > 0 ? Number(options.maxChars) : undefined,
    serialToolCalls: true,
  }).full
}

/**
 * 组装请求体。
 *
 * ⚠️ 结构不是 OpenAI 形状：消息在 `messages[].content[]` 里（不是 `content` 字符串），
 * 而且有一堆 `meta_data` 字段。社区实现原样填占位值，服务端不校验它们。
 *
 * `conversation_id` 固定空串 —— 本版**不做会话续接**（理由见文件头）。
 */
export function buildZhipuBody(prompt: string, config: ZhipuWebConfig, model?: string): any {
  return {
    assistant_id: config.assistantId,
    // 空 = 新会话。本版不续接，每轮独立。
    conversation_id: '',
    project_id: '',
    chat_type: 'user_chat',
    meta_data: {
      cogview: { rm_label_watermark: false },
      is_test: false,
      // 占位值：社区实现原样使用，服务端不校验。
      input_question_type: 'xxxx',
      channel: '',
      draft_id: '',
      chat_mode: '',
      selected_model: model || config.model,
      is_networking: config.networking === true,
      quote_log_id: '',
      platform: 'pc',
    },
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: prompt }],
      },
    ],
  }
}

/**
 * 组装请求头：档案头 + **站点协议头** + 凭证头 + 签名三头。
 *
 * ⚠️ 三类头要分清：
 *  - 档案头（UA / sec-ch-ua / Referer …）——"像不像浏览器"；
 *  - 站点协议头（`app-name` / `x-app-platform` / `x-exp-groups` …）——"是不是官方客户端"，
 *    逆向资料实测**缺了会 400**，不是装饰；
 *  - 签名三头（`x-timestamp` / `x-nonce` / `x-sign`）——"是不是我们自己算的"。
 */
export function buildZhipuHeaders(
  config: ZhipuWebConfig,
  options: { now?: () => number; random?: () => number } = {},
): Record<string, string> {
  const profile = zhipuFingerprintProfile(config)
  const cookie = cookieHeader(config.cookies)
  const headers = buildFingerprintHeaders(profile)
  const sign = makeZhipuSign(config, options)
  return {
    ...headers,
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    Authorization: `Bearer ${config.accessToken}`,
    // 站点协议头：逆向资料实测缺了会 400。
    'app-name': 'chatglm',
    'x-app-platform': 'pc',
    'x-lang': 'zh',
    'x-app-version': '0.0.1',
    'x-app-fr': 'default',
    'x-request-id': makeDeviceId(options.random ?? Math.random),
    'x-exp-groups': '',
    'x-device-model': '',
    'x-device-brand': '',
    'x-device-id': config.deviceId,
    // 签名三头。
    'x-timestamp': sign.timestamp,
    'x-nonce': sign.nonce,
    'x-sign': sign.sign,
    ...(cookie ? { Cookie: cookie } : {}),
  }
}

/**
 * 把服务端文案翻译成"该不该换一家"的状态码。
 *
 * ⚠️ **额度判据必须排在鉴权前面**，这是个真踩过的坑：
 * 智谱访客额度用尽时返回的是
 * `{"status":500,"message":"您已多次体验过对话, 请登录后继续使用"}`（真机 M6 逐字）。
 * 这句话里**同时**有额度词（"多次体验过"）和鉴权词（"登录"）——
 * 谁先判谁赢，所以额度必须先判，否则会误报成"登录态失效"。
 *
 * 另：HTTP 状态码明确是 401/403 时，以状态码为准（那是登录态真的坏了）。
 *
 * @param fallback 文案里既没额度词也没鉴权词时用哪个码。
 *   典型场景：200 但回来的不是事件流（多半被风控拦了）——那时应判 401。
 */
export function classifyZhipuStatus(status: number, message: string, fallback?: number): number {
  const quotaish = /quota|额度|余额|次数|上限|频繁|体验过|too many/i.test(message)
  const authish = /login|unauthor|登录|未授权|token|auth/i.test(message)
  if (quotaish && status !== 401 && status !== 403) return 429
  if (authish) return 401
  if (fallback !== undefined) return fallback
  return status
}

/**
 * 从一帧里取文本。
 *
 * `parts[].content[]` 里按 `type` 分：`text` 是正文、`think` 是思考链。
 *
 * ⚠️ **两个通道的字段名不一样**（真机 M4 逐字确认）：
 *  - 正文在 `item.text`；
 *  - 思考链在 **`item.think`**（形如 `{"type":"think","tool_calls":{},"think":"Simple"}`）。
 * 读成同一个字段 ⇒ 思考链整段丢失（这是本版第一版的真 bug）。
 * 旧文档里有 `{type:'think', text:'…'}` 的写法，所以 think 缺失时回落 text。
 *
 * ⚠️ 不分流的话思考过程会混进正文里显示。
 */
export function extractZhipuText(payload: any): Array<{ text: string; channel: 'text' | 'reasoning' }> {
  const out: Array<{ text: string; channel: 'text' | 'reasoning' }> = []
  const parts = payload?.parts
  if (!Array.isArray(parts)) return out
  for (const part of parts) {
    const contents = part?.content
    if (!Array.isArray(contents)) continue
    for (const item of contents) {
      const type = String(item?.type ?? '')
      const raw = type === 'think' ? (item?.think ?? item?.text) : item?.text
      if (typeof raw !== 'string' || !raw) continue
      if (type === 'think') out.push({ text: raw, channel: 'reasoning' })
      else if (type === 'text') out.push({ text: raw, channel: 'text' })
      // 其它 type（图片、搜索引用等）本版一律忽略 ——
      // 把它们当正文会把元信息渲染成一大段乱码。
      // ⚠️ 注意 `tool_calls` 也是一个 content item（真机 M7：恒为 `{"name":"finish"}`），
      //    它没有 text 字段，天然被上面过滤掉。
    }
  }
  return out
}

/** 实义字符（字母与数字）——比较口径里，空白与标点不算内容。 */
const SIGNIFICANT_CHAR = /[\p{L}\p{N}]/u

/**
 * 只保留字母与数字。
 *
 * 用于"同一内容的另一种渲染"判据：服务端有时把换行改成空格、或在末尾补标点，
 * 肉眼看着是同一段，但按字符比就不是前缀关系了。
 */
export function normalizeForCompare(text: string): string {
  let out = ''
  for (const ch of text) {
    if (SIGNIFICANT_CHAR.test(ch)) out += ch
  }
  return out
}

/** 实义字符在原串中的码点下标。 */
function significantIndexes(chars: string[]): number[] {
  const out: number[] = []
  for (let i = 0; i < chars.length; i += 1) {
    if (SIGNIFICANT_CHAR.test(chars[i])) out.push(i)
  }
  return out
}

/** 合并结果类型 —— 每种都对应真机里一种见过的帧形态。 */
export type ZhipuMergeKind =
  /** 空帧（第一帧 status:init 时 parts 为空）。 */
  | 'empty'
  /** 严格前缀延长：末尾全量快照盖过增量拼接的结果。 */
  | 'extend'
  /** 迟到的短拷贝：已吐过的内容，不重吐。 */
  | 'stale'
  /** 去空白后仍是前缀延长：同一内容的另一种渲染，只补新增部分。 */
  | 'semantic-extend'
  /** 去空白后内容相同：同一内容的另一种渲染，不吐。 */
  | 'semantic-stale'
  /** 纯增量分片：与已吐内容没有前缀关系，按追加处理。 */
  | 'append'
  /** 疑似改写：与已吐内容共享很长一段开头，但不是前缀关系。 */
  | 'rewrite'

export interface ZhipuMergeResult {
  kind: ZhipuMergeKind
  /** 这一帧真正新增的内容（可直接上屏）。 */
  delta: string
  /** 合并后的规范文本，供下一帧比较。 */
  canonical: string
}

/**
 * 合并一帧正文/思考内容，算出"这一帧真正新增了什么"。
 *
 * ── 为什么需要它 ────────────────────────────────────────────────
 *
 * 真机实测（M3，20 帧）里，正文帧是**增量分片 + 末尾全量快照**的混合：
 * 前 18 帧每帧一小段（"杭州" / "是" / "浙江省" …），最后 2 帧是整段全文。
 * 直接顺序拼接 ⇒ 同一段话出现 3 遍；
 * 而社区那份 `textBuffer.includes(item.text)` 写法更糟 ——
 * 它把缓冲区覆盖成最后一个分片，末尾遇到全量帧时从中间截断，**正文大段丢失**。
 *
 * 所以这里做两件事：
 *  1. 判断这一帧是"快照"还是"增量"；
 *  2. 只把**真正没上屏过的部分**交给 writer（writer 只能追加、不能回退）。
 *
 * 六条判据（按顺序命中即返回）：
 *  1. 空帧 → 不吐；
 *  2. 新文本以旧文本为前缀（真机的末尾全量快照）→ 只吐尾巴；
 *  3. 旧文本以新文本为前缀（迟到的短拷贝）→ 不吐；
 *  4. 去空白后新文本以旧文本为前缀（换行改空格之类）→ 按实义字符数映射回原串下标，只补差；
 *  5. 去空白后两者相同 → 不吐；
 *  6. 都不是 → 判成**增量分片**并整段追加；若它与已吐内容共享了很长一段开头
 *     （≥8 个实义字符），那更像"服务端改写了前文"，只补共享段之后的部分并告警。
 */
export function mergeZhipuChannel(prev: string, incoming: string): ZhipuMergeResult {
  const a = Array.from(prev)
  const b = Array.from(incoming)
  if (b.length === 0) return { kind: 'empty', delta: '', canonical: prev }
  if (a.length === 0) return { kind: 'extend', delta: incoming, canonical: incoming }

  // ② 严格前缀延长 —— 真机的末尾全量快照走这条。
  if (incoming.startsWith(prev)) {
    return { kind: 'extend', delta: b.slice(a.length).join(''), canonical: incoming }
  }
  // ③ 迟到的短拷贝。
  if (prev.startsWith(incoming)) {
    return { kind: 'stale', delta: '', canonical: prev }
  }

  const na = normalizeForCompare(prev)
  const nb = normalizeForCompare(incoming)
  const naChars = Array.from(na)
  const nbChars = Array.from(nb)

  // 已吐内容里一个实义字符都没有 ⇒ 它对"内容相同吗"这个问题没有发言权。
  // 直接按追加处理，否则下面 ④ 会命中并把这一帧**整个丢掉**。
  if (naChars.length === 0) {
    return { kind: 'append', delta: incoming, canonical: prev + incoming }
  }

  // ④ 去空白后**严格更长**且仍是前缀延长（同一内容、另一种渲染）。
  // ⚠️ 必须要求严格更长：长度相同时这一条也会命中，会把"只是渲染不同"
  //    的情况错判成 semantic-extend（白吐一遍同样内容）。
  if (nbChars.length > naChars.length && naChars.every((c, i) => nbChars[i] === c)) {
    const idx = significantIndexes(b)
    // 切在"最后一个已覆盖实义字符"之后 —— 紧跟其后的标点/空白也算新内容，
    // 不能因为它不是字母数字就丢掉（否则逗号会凭空消失）。
    const cut = naChars.length <= idx.length ? idx[naChars.length - 1] + 1 : b.length
    return { kind: 'semantic-extend', delta: b.slice(cut).join(''), canonical: incoming }
  }
  // ⑤ 去空白后内容相同 —— 只是渲染不同，不吐。
  if (naChars.length === nbChars.length && naChars.every((c, i) => nbChars[i] === c)) {
    return { kind: 'semantic-stale', delta: '', canonical: prev }
  }

  // ⑥ 增量分片：与已吐内容没有前缀关系（真机逐帧分片就是这种）。
  const shared = commonPrefixLength(na, nb)
  if (shared >= 8) {
    // 共享这么长一段开头，更像"服务端改写了前文"而不是"接着往下写"。
    const idx = significantIndexes(b)
    const cut = shared <= idx.length ? idx[shared - 1] + 1 : b.length
    return { kind: 'rewrite', delta: b.slice(cut).join(''), canonical: incoming }
  }
  return { kind: 'append', delta: incoming, canonical: prev + incoming }
}

/**
 * 解析智谱的 SSE。
 *
 * 标准 `text/event-stream`，但**不是**每个事件都有内容：
 *  - `data: HEARTBEAT` 是心跳，跳过；
 *  - `data: {"status":500,"message":"…"}` 是业务错误帧，要抛；
 *  - 正文在 `parts[].content[]` 里，且是**增量分片 + 末尾全量快照**的混合（真机 M3），
 *    合并交给 mergeZhipuChannel。
 */
export async function* parseZhipuSse(body: any, options: any): AsyncIterable<any> {
  const reader = body?.getReader?.()
  if (!reader) throw new ZhipuWebError('智谱响应体不是可读流', 0)

  const writer = createWebStreamWriter({
    tools: (options?.tools ?? []) as ToolSchemaLike[],
  })

  /**
   * 每个通道已经吐给 writer 的内容（规范化后，用于下一帧比较）。
   *
   * `WebStreamWriter` 只能追加、不能回退，所以"这一帧到底新增了什么"
   * 必须在这里判定好再喂给它。
   */
  const emitted: Record<'text' | 'reasoning', string> = { text: '', reasoning: '' }

  const handleFrame = function* (data: string): Generator<any> {
    const trimmed = data.trim()
    if (!trimmed) return
    // 心跳：不是 JSON，直接跳过。
    if (trimmed === 'HEARTBEAT') return
    let payload: any
    try {
      payload = JSON.parse(trimmed)
    } catch {
      // 半截 JSON：丢掉这一帧。下一帧通常带全量片段，不会丢内容。
      return
    }
    // 业务错误帧：HTTP 已经 200 了，错误在帧里。
    // ⚠️ 限流也是这个形状（status 500 + 文案），必须识别成 429 —— 否则
    // router-core 不会故障转移，这一家明明没额度了还被反复选中。
    const status = Number(payload?.status)
    if (Number.isFinite(status) && status >= 400) {
      const message = String(payload?.message ?? payload?.error ?? '未知错误')
      const effective = classifyZhipuStatus(status, message)
      throw new ZhipuWebError(`智谱返回错误：${message}`, effective)
    }
    for (const part of extractZhipuText(payload)) {
      const channel = part.channel
      const merged = mergeZhipuChannel(emitted[channel], part.text)
      emitted[channel] = merged.canonical
      if (merged.kind === 'rewrite') {
        options?.logger?.warn?.(
          `智谱 ${channel} 通道发生非前缀式更新（疑似改写前文）：已上屏 ${emitted[channel].length} 字，` +
            `新内容 ${part.text.length} 字，仅补吐公共前缀之后的 ${merged.delta.length} 字`,
        )
      }
      if (!merged.delta) continue
      if (channel === 'text') yield* writer.text(merged.delta)
      else yield* writer.reasoning(merged.delta)
    }
  }

  const decoder = new TextDecoder()
  let buffer = ''

  const drain = function* (): Generator<any> {
    for (;;) {
      const match = /\r?\n\r?\n/.exec(buffer)
      if (!match) return
      const block = buffer.slice(0, match.index)
      buffer = buffer.slice(match.index + match[0].length)
      const dataLines: string[] = []
      for (const line of block.split(/\r?\n/)) {
        if (!line || line.startsWith(':')) continue
        const colon = line.indexOf(':')
        const field = colon < 0 ? line : line.slice(0, colon)
        let value = colon < 0 ? '' : line.slice(colon + 1)
        if (value.startsWith(' ')) value = value.slice(1)
        if (field === 'data') dataLines.push(value)
      }
      if (dataLines.length === 0) continue
      yield* handleFrame(dataLines.join('\n'))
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
 * 两个字符串的公共前缀长度（按码点，不按 UTF-16 码元）。
 *
 * 按码元比的话，emoji 这类代理对从中间切开，半截字符上屏就是乱码。
 */
export function commonPrefixLength(a: string, b: string): number {
  const left = Array.from(a)
  const right = Array.from(b)
  const limit = Math.min(left.length, right.length)
  let i = 0
  while (i < limit && left[i] === right[i]) i += 1
  return i
}

/** 按码点切掉公共前缀，返回剩余部分。 */
export function textAfterCommonPrefix(full: string, prefixLen: number): string {
  return Array.from(full).slice(prefixLen).join('')
}

/**
 * 创建智谱的 ProviderHandle。
 *
 * 每次 prepareCall 现读配置（改 json 不必重启），每次开流现取 fetch（测试可注入）。
 */
export function createZhipuWebHandle(deps: ZhipuWebHandleDeps = {}): ProviderHandle {
  const readConfig = deps.readConfig ?? readZhipuWebConfig
  const injectedFetch = deps.fetch

  const doFetch = async (url: string, init: any): Promise<any> => {
    const f = injectedFetch ?? (globalThis as any).fetch
    if (typeof f !== 'function') throw new ZhipuWebError('当前运行时没有 fetch，无法请求智谱', 0)
    return f(url, init)
  }

  const handle: ProviderHandle = {
    prepareCall(provider: string, model: string, signal?: AbortSignal) {
      void provider
      const config = readConfig()
      const modelInfo = {
        provider: ZHIPU_PROVIDER,
        id: model || config.model,
        name: '智谱清言（网页登录态）',
        description: 'chatglm.cn 网页登录态，SSE 流式 + MD5 三头签名',
        // 网页端能读文件，但本版只走纯文本 —— 如实声明。
        inputModalities: ['text'] as const,
        context: { contextWindow: 128_000 },
        defaultMaxTokens: 8_192,
        // 智谱有原生 think 通道（`parts[].content[].type === "think"`），
        // 但**本版不做"开关"**：网页端没有关思考的字段，
        // 硬造一个 `thinking:{type:'disabled'}` 只会换来 400。
        reasoning: {
          efforts: [{ id: 'auto', name: 'Auto', description: '由网页端自行决定是否思考' }],
          defaultEffort: 'auto',
        },
        // 与基座一致：开发消息走历史下发、工具目录只增不减，保住投喂链。
        systemPromptUpdate: 'in-history' as const,
        toolUpdate: 'in-history' as const,
      }

      const stream = async function* (options: any): AsyncIterable<any> {
        const prompt = buildZhipuPrompt(options)
        const headers = buildZhipuHeaders(config, {
          now: deps.now,
          random: deps.random,
        })
        const body = JSON.stringify(buildZhipuBody(prompt, config, model))
        let res: any
        try {
          res = await doFetch(`${config.baseUrl}${ZHIPU_BASE_PATH}${ZHIPU_CHAT_PATH}`, {
            method: 'POST',
            headers,
            body,
            signal,
          })
        } catch (err: any) {
          // 网络类错误不带 status ⇒ 不触发故障转移（可能只是断网）。
          throw new ZhipuWebError(`智谱连接失败：${String(err?.message ?? err)}`, 0)
        }
        if (!res?.ok) throw await toZhipuError(res)
        // 200 但回来的不是事件流：多半是风控拦了，或登录态失效后返回了裸 JSON。
        // ⚠️ 智谱的**限流响应就是裸 JSON**（不是 SSE）—— 不显式识别的话，
        // SSE 解析器读它会得到空字符串，而且不报错，表现是"模型一句话不说"。
        const contentType = String(res?.headers?.get?.('content-type') ?? '')
        if (contentType && !contentType.includes('event-stream')) {
          const detail = await readErrorDetail(res, 300)
          /**
           * ⚠️ 这里必须走 `classifyZhipuStatus`，不能自己写正则：
           * 访客额度用尽时智谱返回 HTTP 200 + `application/json` +
           * `{"status":500,"message":"您已多次体验过对话, 请登录后继续使用"}`（真机 M6），
           * 这句话**同时**含额度词和"登录"字样 —— 自己判会误报成 401（登录态失效），
           * 而真相是"额度用完了"，该换一家而不是让用户去重新登录。
           */
          const effective = classifyZhipuStatus(500, detail, 401)
          throw new ZhipuWebError(
            `智谱返回了非事件流（${contentType}）${detail ? `：${detail}` : ''}` +
              `（多半是被风控拦截、登录态失效或额度用尽）`,
            effective,
          )
        }
        deps.logger?.info?.('智谱请求已建立流式连接')
        // 把 handle 级 logger 并进 options：解析器里那条「非前缀式更新」的告警
        // 需要它，否则告警无处可去、等于没接线。
        yield* parseZhipuSse(res.body, {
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
 * 把 HTTP 失败翻译成 ZhipuWebError。
 *
 * 判据与豆包/Kimi 同口径：**能换家的才算 401/429**，本地/结构性问题归 0。
 */
async function toZhipuError(res: any): Promise<ZhipuWebError> {
  const status = Number(res?.status ?? 0)
  const detail = await readErrorDetail(res)
  const quotaish = /quota|额度|余额|次数|上限|频繁|体验过|too many/i.test(detail)
  const authish = status === 401 || status === 403 || /login|unauthor|登录|未授权|auth/i.test(detail)
  /**
   * ⚠️ `quotaish` 必须参与 `effective`，不能只写进 note ——
   * 否则文案说"额度已用完"，status 却还是 400，router-core 不会故障转移，
   * 这一家明明没额度了还被反复选中。
   *
   * HTTP 状态码明确是 401/403 时以状态码为准（那是登录态真的坏了）；
   * 其余情况交给 `classifyZhipuStatus`，它保证**额度优先于鉴权**
   * ——真机文案"您已多次体验过对话, 请登录后继续使用"两者都沾（真机 M6）。
   */
  const effective =
    status === 401 || status === 403 ? 401 : classifyZhipuStatus(status, detail)
  const note = authish
    ? '（登录态已失效，请重新登录后更新 chatglm_token）'
    : quotaish
      ? '（额度/频率已达上限）'
      : ''
  return new ZhipuWebError(`智谱返回 ${status}${note}${detail ? `：${detail}` : ''}`, effective)
}
