/**
 * CCG 五要素（P1 Task 1 — 路由核心机制）：
 * 条件＝用户手动选中某路由 / currentId 失效 / 当前 provider 额度耗尽或报 401/429；
 * 动作＝pickRoute 按「手动选中 > priority 升序」择优，createFailoverStream 逐条尝试、
 *       只在「尚未产出任何 chunk」时转移，跨 provider 切时回调 onProviderSwitch；
 * 目标＝让 P0 的路由表真正接到调用链（宿主只走 prepareCall，其 stream 决定打到哪家）；
 * 验证＝tests/check-router-core.mjs（选中/priority/故障转移/全部耗尽/上下文重置/产出后不转移）；
 * 边界＝不碰真实 Key 与账号轮换，不实现额度统计（P1 后续 Task），getHandle 由调用方注入，
 *       本模块只做纯逻辑，方便用假 provider 做 TDD 与反向验证。
 *
 * 为什么拦断点选 stream 而不是 prepareCall 本身：
 * 宿主 registry 调 adapter.prepareCall() 拿到 {model, stream}，真正的网络错误是在**迭代
 * stream 时**才抛出的。prepareCall 返回 Promise 是同步完成的，此时还不知道请求会不会失败。
 * 所以故障转移必须包在 stream 外面，捕获迭代期错误后再切下一条路由。
 */

import type { Route, RoutesState } from './router-routes.ts'

/** 可注入的 provider handle：只需提供 prepareCall，形状与基座 adapter 的最小面一致。 */
export interface ProviderHandle {
  prepareCall(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{ model: unknown; stream: (options: any) => AsyncIterable<any> }> | { model: unknown; stream: (options: any) => AsyncIterable<any> }
}

export interface FailoverDeps {
  state: RoutesState
  model: string
  signal?: AbortSignal
  /** 按 provider id 取实际 handle；返回 null 表示该 provider 尚未接入，本轮跳过。 */
  getHandle: (provider: string) => ProviderHandle | null
  /** 真正切到新 provider 前回调：(from, to)。from=null 表示本轮最初发起。 */
  onProviderSwitch?: (from: string | null, to: string) => void
}

/**
 * 判断一个错误是否值得故障转移。
 *
 * 只认两类：HTTP 401 / 429（服务端明确拒绝），或 message 含 quota / 额度 / rate limit
 * 语义。普通业务错误（400、超时、解析失败）不转移，避免把真 bug 掩盖成"换一家再试"。
 * 纯字符串（非 Error 对象）不认——防止把普通文本误判。
 */
export function isFailoverError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { status?: unknown; message?: unknown }
  if (e.status === 401 || e.status === 429) return true
  const msg = typeof e.message === 'string' ? e.message : ''
  return /quota|额度|rate.?limit|too many requests/i.test(msg)
}

/**
 * 按 priority 升序稳定排序，返回新数组（不改入参）。
 * 用原始下标做第二排序键，保证相同 priority 的路由维持用户在表里的顺序。
 */
export function sortRoutesByPriority(routes: Route[]): Route[] {
  return routes
    .map((r, i) => ({ r, i }))
    .sort((a, b) => a.r.priority - b.r.priority || a.i - b.i)
    .map(({ r }) => r)
}

/**
 * 择优：手动选中的路由优先（只要它还 enabled 且本轮未失效），否则按 priority 升序
 * 取第一条可用路由。unavailable 是本轮已经失败/未接入的路由 id 集合。
 */
export function pickRoute(state: RoutesState, unavailable?: Set<string>): Route | null {
  const blocked = unavailable ?? new Set<string>()
  const routes = sortRoutesByPriority(state?.routes ?? [])
  if (state?.currentId) {
    const cur = routes.find((r) => r.id === state.currentId)
    if (cur && cur.enabled && !blocked.has(cur.id)) return cur
  }
  return routes.find((r) => r.enabled && !blocked.has(r.id)) ?? null
}

/**
 * 生成一条带故障转移能力的 AsyncIterable。
 *
 * 每条路由独立 prepareCall → stream，错误只在「尚未产出任何 chunk」时触发转移；
 * 一旦已经 yield 过内容再失败就原样抛出——否则重试会把半截回答重复输出一遍。
 * 所有路由耗尽/不可用时抛明确错误（含路由数量），绝不静默返回空流。
 */
export async function* createFailoverStream(
  options: any,
  deps: FailoverDeps,
): AsyncIterable<any> {
  const { state, model, signal, getHandle, onProviderSwitch } = deps
  const unavailable = new Set<string>()
  let lastProvider: string | null = null
  const total = state?.routes?.length ?? 0

  while (true) {
    const route = pickRoute(state, unavailable)
    if (!route) {
      throw new Error(`All ${total} route(s) exhausted or unavailable`)
    }
    const handle = getHandle(route.provider)
    if (!handle) {
      // 该 provider 尚未接入：本轮跳过，不通知切换（没真正切过去）。
      unavailable.add(route.id)
      continue
    }
    if (lastProvider !== route.provider) {
      if (typeof onProviderSwitch === 'function') onProviderSwitch(lastProvider, route.provider)
      lastProvider = route.provider
    }

    let produced = false
    try {
      const prepared = await handle.prepareCall(route.provider, model, signal)
      for await (const chunk of prepared.stream(options)) {
        produced = true
        yield chunk
      }
      return
    } catch (err) {
      if (produced || !isFailoverError(err)) throw err
      unavailable.add(route.id)
      // 下一条：continue while
    }
  }
}
