/**
 * CCG 五要素（P0 Task 2）：
 * 条件＝宿主按 LlmAdapter 契约调用（complete / providerInfo / providerRetryPolicy /
 *        imageRequestPricing / listModels / resolveModel / prepareCall 七个鸭子类型方法）；
 * 动作＝鸭子类型透传——complete 返回 base.stream(options)，其余六个方法绑定 base 同名方法；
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

export interface ProviderAdapter {
  id: string
  label: string
  complete(options: any, signal?: AbortSignal): AsyncIterable<any>
  checkQuota?(): Promise<QuotaInfo>
  noteUsage?(entry: UsageEntry): void
  providerInfo(provider: string): { id: string; name: string }
  providerRetryPolicy(provider: string): unknown
  imageRequestPricing(provider: string, model: string): undefined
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
  listModels(provider: string): unknown
  resolveModel(provider: string, model: string): unknown
  prepareCall(provider: string, model: string, signal?: AbortSignal): unknown
}

/**
 * 把基座适配器包成 ProviderAdapter。
 *
 * 只做鸭子类型透传：`complete` 返回 `base.stream(options)`——signal 由基座 stream
 * 内部处理，此处仅透传签名（计划明确要求，不在此处改动）。其余六个方法原样绑定。
 */
export function wrapDeepSeekAdapter(base: DeepSeekStreamBase): ProviderAdapter {
  return {
    id: 'deepseek-web',
    label: 'DeepSeek Web',
    complete(options: any, _signal?: AbortSignal): AsyncIterable<any> {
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
