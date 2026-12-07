/**
 * CCG 五要素（P0 Task 4）：
 * 条件＝设置面板要能读路由表、手动选中某条路由、启停某条路由，且这些动作必须**真的落盘**
 *       （否则"看起来能用、重启就丢"）；
 * 动作＝挂一个独立的 webServer 前缀 /free-model-router/api，提供 GET /routes、
 *       POST /routes/select、POST /routes/toggle；写操作走 Task 3 的
 *       loadRoutes/selectRoute/toggleRoute/saveRoutes；非法 id 捕获后回 400；
 * 目标＝CC Switch 式路由管理的 host 侧，让 client 面板只做「展示 + 转发」；
 * 验证＝tests/check-router-api.mjs（注册前缀+kind、GET 回 RoutesState 且 content-type 是 JSON、
 *       select 合法 id 200 且落盘后重读确认、非法 id 400 且不改动路由表、toggle 真取反并落盘、
 *       未知子路由 404）；
 * 边界＝不做自动故障转移与额度统计（P1）；不碰凭证；不引入依赖；
 *       与基座 /deepseek-web-login/api 是**两个独立前缀**（webServer 同 kind+path 重复注册会抛，
 *       所以这里绝不能复用基座前缀）。
 */

import { BodyError, readJsonBody, sendJson } from './http-body.ts'
import { loadRoutes, saveRoutes, selectRoute, toggleRoute, type RoutesState } from './router-routes.ts'

/** 本插件路由 API 的前缀（与基座 /deepseek-web-login/api 相互独立）。 */
export const ROUTER_API_PREFIX = '/free-model-router/api'

/** 错误响应统一形状：{ ok:false, error }。 */
function sendError(res: any, status: number, message: string): void {
  sendJson(res, status, { ok: false, error: message })
}

/** 取出 body 里的 id；缺失或不是非空字符串 → null（由调用方回 400）。 */
function readId(body: any): string | null {
  if (!body || typeof body !== 'object') return null
  const id = (body as { id?: unknown }).id
  if (typeof id !== 'string') return null
  const trimmed = id.trim()
  return trimmed ? trimmed : null
}

/**
 * 注册 host 端路由 API。
 *
 * ⚠️ 必须挂在 ctx.effect 里：注册是可回滚的副作用（disposer 会把路由从表里摘掉），
 *    插件卸载/热重载时靠它回收，不挂 effect 就会留下僵尸路由。
 */
export function registerRouterApi(ctx: any): void {
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: ROUTER_API_PREFIX,
        handler: async (req: any, res: any) => {
          const url = new URL(String(req.url ?? '/'), 'http://127.0.0.1')
          const route = url.pathname.slice(ROUTER_API_PREFIX.length) || '/'
          const method = String(req.method ?? 'GET').toUpperCase()

          try {
            if (method === 'GET' && route === '/routes') {
              sendJson(res, 200, loadRoutes())
              return
            }

            if (method === 'POST' && (route === '/routes/select' || route === '/routes/toggle')) {
              const body = await readJsonBody(req)
              const id = readId(body)
              if (id === null) {
                sendError(res, 400, '缺少 id 字段')
                return
              }

              const current = loadRoutes()
              let next: RoutesState
              try {
                next = route === '/routes/select' ? selectRoute(current, id) : toggleRoute(current, id)
              } catch (error) {
                // 非法 id：Task 3 的 selectRoute/toggleRoute 会抛 —— 回 400，且**不落盘**。
                sendError(res, 400, error instanceof Error ? error.message : '路由不存在')
                return
              }

              saveRoutes(next)
              sendJson(res, 200, next)
              return
            }

            sendError(res, 404, `unknown route ${route}`)
          } catch (error) {
            if (error instanceof BodyError) {
              sendError(res, error.status, error.message)
              return
            }
            sendError(res, 500, error instanceof Error ? error.message : '内部错误')
          }
        },
      }),
    'free-model-router: host api',
  )
}
