/**
 * CCG 五要素（P0 Task 2）：
 * 条件＝宿主按 LlmAdapter 契约调用（complete / providerInfo / providerRetryPolicy /
 *        imageRequestPricing / imageRequestTarget / listModels / resolveModel / prepareCall
 *        八个鸭子类型方法）；
 * 动作＝鸭子类型透传——complete 返回 base.stream(options)，其余方法绑定 base 同名方法；
 *        imageRequestTarget 在 base 未实现时按宿主基类语义兜底；
 * 目标＝不改基座流式逻辑即可挂载路由层（RouteManager 与 host API 在后续 Task 接入）；
 * 验证＝tests/check-provider-adapter.mjs（透传一致性 + 方法齐全 + 参数原样转发）；
 * 边界＝不碰凭证与账号轮换，checkQuota / noteUsage 本期不实现（P1 再加）。
 */

import type { UsageEntry } from './usage.ts'

export interface QuotaInfo {
  used: number
  limit: number | null
  source: 'official' | 'local-estimate'
}

/** 图片请求的目标参数（与宿主 LlmAdapter.imageRequestTarget 的形状一致）。 */
export interface ImageRequestTarget {
  width: number
  height: number
  maxBytes: number
}

export interface ProviderAdapter {
  id: string
  label: string
  complete(options: any, signal?: AbortSignal): AsyncIterable<any>
  /**
   * 基座同名方法的透传（历史兼容面）。
   *
   * 为什么保留：注册给 ctx.llm 的对象过去是基座原始 adapter，上面有 `stream()`；
   * 换成 wrapper 后若不保留，任何直接调用 `.stream()` 的既有代码（含基座回归用例）
   * 会静默拿到 undefined。宿主 registry 本身只走 `prepareCall`（`@deepseek-ai/.dsh-llm`
   * 的 registry 只调 prepareCall / providerInfo / imageRequest* / listModels / resolveModel），
   * 所以这不是 registry 的要求，而是"换实现不缩窄公共面"的自我约束。
   */
  stream?(options: any): AsyncIterable<any>
  checkQuota?(): Promise<QuotaInfo>
  noteUsage?(entry: UsageEntry): void
  providerInfo(provider: string): { id: string; name: string }
  providerRetryPolicy(provider: string): unknown
  imageRequestPricing(provider: string, model: string): undefined
  /**
   * 图片请求的目标参数。
   *
   * ⚠️ 这不是可选方法：宿主 registry 在图片请求路径上会**无条件**调用
   * `adapter.imageRequestTarget(provider, model, image)`，缺了就抛
   * `... .imageRequestTarget is not a function`（与 imageRequestPricing 同类的坑）。
   * 基类默认实现返回 `{ width: image.width, height: image.height, maxBytes: image.bytes }`
   * —— 即"保持归一化后的尺寸"，本层沿用同一语义。
   */
  imageRequestTarget(provider: string, model: string, image: any): ImageRequestTarget
  listModels(provider: string): unknown
  resolveModel(provider: string, model: string): unknown
  prepareCall(provider: string, model: string, signal?: AbortSignal): unknown
}

/** base 契约：与 createAdapter(deps) 返回值中被本层使用的部分一致。 */
export interface DeepSeekStreamBase {
  stream(options: any): AsyncGenerator<any>
  providerInfo(provider: string): { id: string; name: string }
  providerRetryPolicy(provider: string): unknown
  imageRequestPricing(provider: string, model: string): undefined
  /** 基座目前没有实现这一项；留成可选，wrapper 会兜底。 */
  imageRequestTarget?(provider: string, model: string, image: any): ImageRequestTarget
  listModels(provider: string): unknown
  resolveModel(provider: string, model: string): unknown
  prepareCall(provider: string, model: string, signal?: AbortSignal): unknown
}

/**
 * 把基座适配器包成 ProviderAdapter。
 *
 * 只做鸭子类型透传：`complete` 返回 `base.stream(options)`——signal 由基座 stream
 * 内部处理，此处仅透传签名（计划明确要求，不在此处改动）。其余方法原样绑定。
 *
 * `imageRequestTarget` 是唯一一处带兜底的透传：基座目前没有实现它，而宿主 registry
 * 在图片请求路径上会无条件调用 —— 缺了就是显式的 TypeError。所以这里补上宿主基类
 * 的默认语义（保持归一化后的尺寸与字节上限），base 将来自己实现了就优先用 base 的。
 */
export function wrapDeepSeekAdapter(base: DeepSeekStreamBase): ProviderAdapter {
  return {
    id: 'deepseek-web',
    label: 'DeepSeek Web',
    complete(options: any, _signal?: AbortSignal): AsyncIterable<any> {
      return base.stream(options)
    },
    // 同名透传：保持与基座原始 adapter 一致的公共面（见 ProviderAdapter.stream 的注释）。
    stream(options: any): AsyncIterable<any> {
      return base.stream(options)
    },
    providerInfo(provider: string) {
      return base.providerInfo(provider)
    },
    providerRetryPolicy(provider: string) {
      return base.providerRetryPolicy(provider)
    },
    imageRequestPricing(provider: string, model: string): undefined {
      return base.imageRequestPricing(provider, model)
    },
    imageRequestTarget(provider: string, model: string, image: any): ImageRequestTarget {
      const own = base.imageRequestTarget
      if (typeof own === 'function') {
        return own.call(base, provider, model, image)
      }
      return {
        width: image?.width,
        height: image?.height,
        maxBytes: image?.bytes,
      }
    },
    listModels(provider: string) {
      return base.listModels(provider)
    },
    resolveModel(provider: string, model: string) {
      return base.resolveModel(provider, model)
    },
    prepareCall(provider: string, model: string, signal?: AbortSignal) {
      return base.prepareCall(provider, model, signal)
    },
  }
}
