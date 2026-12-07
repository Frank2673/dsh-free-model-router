/**
 * CCG 五要素（P0 Task 3）：
 * 条件＝宿主/设置面板按 routes.json 读写手动路由表（文件可能缺失、坏 JSON、混入脏条目）；
 * 动作＝路径固定 <DSH_HOME>/free-model-router；normalize 逐字段规整并去重；save 走
 *       writeFileSync(tmp) + renameSync 原子替换；select/toggle 不可变更新、非法 id 抛错；
 * 目标＝P0 路由骨架纯逻辑可独立测试，Task 4 的 host API 与面板直接消费本模块签名；
 * 验证＝tests/check-router-routes.mjs（Review Focus #1/#2/#3/#5 + 路径隔离 + 原子写）；
 * 边界＝不接 host API / UI（Task 4），不做自动故障转移与额度追踪（P1），
 *       不碰凭证与账号轮换，不复用基座 web-login/ 状态目录。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveDshHome } from './paths.ts'

export interface Route {
  id: string
  provider: string
  enabled: boolean
  priority: number
  quotaLimit: number | null // null = 用户未设上限
  note?: string
}

export interface RoutesState {
  currentId: string | null
  routes: Route[]
}

/** 插件状态目录：与基座 web-login/ 分开。 */
export function routerDir(): string {
  return join(resolveDshHome(), 'free-model-router')
}

/** 路由表落盘路径。 */
export function routesFile(): string {
  return join(routerDir(), 'routes.json')
}

/** 首次启动的缺省路由：P0 只有 deepseek-web 一个 provider（与 ProviderAdapter.id 一致）。 */
export function defaultRoutesState(): RoutesState {
  return {
    currentId: 'deepseek-web',
    routes: [
      {
        id: 'deepseek-web',
        provider: 'deepseek-web',
        enabled: true,
        priority: 0,
        quotaLimit: null,
      },
    ],
  }
}

/** 规整有限数；NaN / ±Infinity / 非数字 → fallback。 */
function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** 规整 quotaLimit：只有有限数或 null 合法，其余视为未设上限。 */
function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * 脏数据容错：逐字段规整，坏条目丢弃，重复 id 只留第一条。
 *
 * - id / provider 必须是非空字符串，否则整条丢弃；
 * - enabled 规整为布尔（非布尔一律 false）；
 * - priority 规整为有限数（非法 → 0）；
 * - quotaLimit 规整为 number | null（非法 → null）；
 * - currentId 必须指向一条保留下来的路由，否则置 null（绝不静默形成空路由）。
 *
 * 输入不是对象/数组时返回缺省状态（={currentId:'deepseek-web', routes:[默认路由]}）。
 */
export function normalizeRoutesState(input: unknown): RoutesState {
  if (!input || typeof input !== 'object' || !Array.isArray((input as any).routes)) {
    return defaultRoutesState()
  }
  const raw = input as { currentId?: unknown; routes: unknown[] }
  const routes: Route[] = []
  const seen = new Set<string>()
  for (const entry of raw.routes) {
    if (!entry || typeof entry !== 'object') continue
    const row = entry as Record<string, unknown>
    const id = typeof row.id === 'string' ? row.id.trim() : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    const provider = typeof row.provider === 'string' && row.provider.trim() ? row.provider : 'deepseek-web'
    const route: Route = {
      id,
      provider,
      enabled: row.enabled === true,
      priority: finiteNumber(row.priority, 0),
      quotaLimit: finiteOrNull(row.quotaLimit),
    }
    if (typeof row.note === 'string') route.note = row.note
    routes.push(route)
  }
  const currentId =
    typeof raw.currentId === 'string' && routes.some((r) => r.id === raw.currentId) ? raw.currentId : null
  return { currentId, routes }
}

/** 读盘：文件不存在或坏 JSON 都回落到缺省状态。 */
export function loadRoutes(): RoutesState {
  const file = routesFile()
  if (!existsSync(file)) return defaultRoutesState()
  try {
    return normalizeRoutesState(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return defaultRoutesState()
  }
}

/** 原子写：先写同目录 .tmp，再 rename 覆盖目标；目录不存在先建。 */
export function saveRoutes(state: RoutesState): void {
  const dir = routerDir()
  mkdirSync(dir, { recursive: true })
  const target = routesFile()
  const tmp = `${target}.tmp`
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8')
  renameSync(tmp, target)
}

/** 手动选中：id 必须存在，否则抛错且不改入参；重复选同一 id 返回等价新对象（幂等）。 */
export function selectRoute(state: RoutesState, id: string): RoutesState {
  if (!state.routes.some((r) => r.id === id)) {
    throw new Error(`Route not found: ${id}`)
  }
  return { ...state, currentId: id }
}

/** 启停指定路由：id 必须存在，否则抛错且不改入参；currentId 保持不变。 */
export function toggleRoute(state: RoutesState, id: string): RoutesState {
  const index = state.routes.findIndex((r) => r.id === id)
  if (index < 0) {
    throw new Error(`Route not found: ${id}`)
  }
  return {
    ...state,
    routes: state.routes.map((r, i) => (i === index ? { ...r, enabled: !r.enabled } : r)),
  }
}

/** 取当前路由；currentId 为 null 或找不到时返回 null。 */
export function currentRoute(state: RoutesState): Route | null {
  if (!state.currentId) return null
  return state.routes.find((r) => r.id === state.currentId) ?? null
}
