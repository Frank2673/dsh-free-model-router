/**
 * provider 配置的统一读取层 —— 三个 provider（deepseek-official / qwen-web / 后续 API 家）
 * 共用同一套「找不到 / 读不出 / 字段为空」的处理。
 *
 * 为什么单独抽这一层（不是为了让代码好看）：
 *  配置读取看起来只有 20 行，但它藏着三个**必须一致**、又**不能互相抄**的行为：
 *   1. 缺文件 / 坏 JSON / 缺必填字段 → 统一抛 **401 语义**，让 router-core.isFailoverError
 *      自动落到下一家。哪一家手写成 500 或者裸 Error，故障转移就在那一家断掉。
 *   2. 错误文案必须**可操作**（给出文件绝对路径 + 该写什么字段），同时**永不回显字段值**。
 *      这两条是反的（越具体越容易夹带值），最容易在抄写时漏掉一半。
 *   3. `baseUrl` 去尾斜杠、`model` 空则回落默认 —— 各家写法略有差异时，服务端报的错
 *      会像是"协议变了"，很难往"少去了一个斜杠"上想。
 *
 *  所以这里只统一**行为**，不统一**形状**：每家仍然有自己的 `XxxConfig` 接口与自己的
 *  必填字段表（DeepSeek 要 apiKey，通义要 cookie/token 任一）。差异写在声明里，
 *  一致写在实现里 —— 这正是"API 接入统一构建复用、网页接入按实情分类构建"的落点。
 *
 * 不做的事：不碰 fetch、不碰 SSE、不碰提示词协议。那些是传输层与协议层，
 * 各家差异太大（网页端要建会话、要装人味头；官方 API 一个 POST 就完），强行统一
 * 会造出一个"什么都能配"的抽象，实际只服务过一个调用方。
 *
 * 边界：本模块是纯函数 + 一次 readFileSync，不持有任何状态，不缓存配置
 * （每次现读 ⇒ 用户改完 json 不必重启 DSH）。
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { webLoginDir } from './paths.ts'

/**
 * 统一错误类型。
 *
 * `status` 是给 router-core.isFailoverError 的语义钩子，不是 HTTP 状态的回传：
 *  - 401 = 凭证不可用（缺文件、缺字段、被服务端拒）⇒ **值得换一家**；
 *  - 0   = 本地非凭证类问题（运行时没有 fetch、响应结构变了）⇒ 不换家，暴露真 bug。
 *
 * 为什么不让各家用自己那一个类：上层只想 `err instanceof ProviderConfigError`
 * 就能把「配置问题」与「网络问题」分开，多一个类就多一处要记得同步的判断。
 * 各家仍在自己的模块里导出 `XxxError extends ProviderConfigError` 的别名，
 * 既有 `instanceof OfficialApiError` 的用例不受影响。
 */
export class ProviderConfigError extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = 'ProviderConfigError'
    this.status = status
  }
}

/** 配置文件的定位信息：目录统一、文件名各家自定。 */
export interface ConfigFileSpec {
  /** 文件名，如 `official-api.json`。 */
  fileName: string
  /** 给人看的 provider 名，写进错误文案（如「DeepSeek 官方 API」）。 */
  displayName: string
  /** 缺配置时提示用户该写什么字段，如 `{"apiKey":"…"}`。 */
  hint: string
}

/** 配置路径：统一落在 `<DSH_HOME>/web-login/`，与网页端账号库同目录、独立文件。 */
export function providerConfigPath(spec: ConfigFileSpec): string {
  return join(webLoginDir(), spec.fileName)
}

/**
 * 读并解析配置文件。
 *
 * 缺文件与坏 JSON 分开报（前者是新用户，后者往往是手改坏了），但都归 401：
 * 对故障转移来说两者等价 —— 这一家用不了。
 */
export function readConfigJson(spec: ConfigFileSpec): Record<string, any> {
  const path = providerConfigPath(spec)
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    throw new ProviderConfigError(
      `未配置 ${spec.displayName}：请在 ${path} 写入 ${spec.hint}（本次跳过）`,
      401,
    )
  }
  let raw: any
  try {
    raw = JSON.parse(text)
  } catch {
    // ⚠️ 只报"不是合法 JSON"，不打印文件内容 —— 里面就是明文凭证。
    throw new ProviderConfigError(
      `${spec.displayName} 的配置文件不是合法 JSON：请检查 ${path}（本次跳过）`,
      401,
    )
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProviderConfigError(
      `${spec.displayName} 的配置文件应为 JSON 对象：请检查 ${path}（本次跳过）`,
      401,
    )
  }
  return raw as Record<string, any>
}

/** 取一个非空字符串字段（trim 后为空视为缺）。 */
export function configString(
  raw: Record<string, any>,
  key: string,
  fallback = '',
): string {
  const value = raw?.[key]
  return typeof value === 'string' && value.trim() ? value.trim() : fallback
}

/**
 * 取 base URL：去尾部斜杠。
 *
 * 这条看着琐碎，但漏了它服务端会回 404 —— 而 404 在故障转移判定里既不是 401 也不是 429，
 * 用户看到的是"请求失败"，很难联想到多写了一个斜杠。
 */
export function configBaseUrl(raw: Record<string, any>, fallback: string): string {
  const value = configString(raw, 'baseUrl')
  return value ? value.replace(/\/+$/, '') : fallback
}

/**
 * 从错误响应体里摘一段摘要，用于错误文案。
 *
 * `slice(0, 500)` 是刻意的：有些网关会把整个请求（含 Authorization）回显在错误体里，
 * 原样塞进错误文案就等于把凭证写进日志与会话记录。
 */
export async function readErrorDetail(res: any, limit = 500): Promise<string> {
  try {
    const text = await res?.text?.()
    return String(text ?? '').slice(0, limit)
  } catch {
    return ''
  }
}
