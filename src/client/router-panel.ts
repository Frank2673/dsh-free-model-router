/**
 * CCG 五要素（P0 Task 4）：
 * 条件＝设置页需要一个「像 CC Switch 一样」的路由管理面板：把每条免费模型路由列成卡片，
 *       能手动切当前、能启停某条路由；host 侧对应 /free-model-router/api/*；
 * 动作＝命令式 DOM（生态既有插件同款做法，不用 JSX：本仓库 tsconfig 只收 src 下的 .ts 文件，
 *       且基座 client 全部用 createElement）；面板自带幂等样式注入，不假设基座样式已注入；
 *       拉状态 → 渲染卡片 → 点击「设为当前」/「启用·停用」→ POST → 用返回体就地重绘；
 * 目标＝把"多 provider 统一管理"这条主线在 P0 变成一个看得见、点得动、刷新后还在的面板；
 * 验证＝tests/check-router-panel.mjs（源码结构断言：独立 API 前缀、无 JSX、只用 --dsw-alias-*、
 *       不出现额度数字字面量、注册 id/order 正确）+ Task 5 的浏览器可见性验证；
 * 边界＝**不显示任何额度数字**——P0 没有接官方配额接口，写死数字就是造假；
 *       额度展示留到 P1（checkQuota/noteUsage 落地后）再显示真实来源。
 */

import { createElement, useEffect, useRef } from 'react'

/** 本面板专用的 API 前缀（与基座 /deepseek-web-login/api 相互独立，不能复用基座常量——它没导出）。 */
const ROUTER_API = '/free-model-router/api'

interface Route {
  id: string
  provider: string
  enabled: boolean
  priority: number
  quotaLimit: number | null
  note?: string
}

interface RoutesState {
  currentId: string | null
  routes: Route[]
}

/**
 * 面板样式表 —— 只走宿主主题令牌（`--dsw-alias-*`）。
 *
 * 两条硬规矩（见 AGENTS.md 2.1）：
 *  1. 绝不写 `--theme-*`：那套变量在 DSH 里不存在，写了会落到深色兜底值 → 浅色主题黑底。
 *  2. 令牌缺失时退回 `--fb-*`，而 `--fb-*` 随 `prefers-color-scheme` 切换 ⇒ 浅色主题不出黑界面。
 *
 * 本面板是**独立 slot、独立 DOM**，基座的样式表不保证已注入（基座注释明确说过：
 * 不能只在设置页 effect 里注入，面板宿主可能先挂载），所以这里自带一套完整样式。
 */
const styles = `
.dswr-page{
--fb-fg:#1f2329;--fb-fg2:#545b66;--fb-fg3:#8b93a3;
--fb-bg1:#f6f7f9;--fb-bg2:#ffffff;--fb-bd:#e8eaee;--fb-bd2:#d7dae0;--fb-hover:#0000000f;
--fg:var(--dsw-alias-label-primary,var(--fb-fg));
--fg2:var(--dsw-alias-label-secondary,var(--fb-fg2));
--fg3:var(--dsw-alias-label-tertiary,var(--fb-fg3));
--bg1:var(--dsw-alias-bg-layer-1,var(--fb-bg1));
--bg2:var(--dsw-alias-bg-layer-2,var(--fb-bg2));
--bd:var(--dsw-alias-border-l1,var(--fb-bd));
--bd2:var(--dsw-alias-border-l2,var(--fb-bd2));
--hover:var(--dsw-alias-interactive-bg-hover,var(--fb-hover));
--accent:var(--dsw-alias-brand-primary,#3b6ef0);
--on-accent:var(--dsw-alias-label-primary-foreground,#ffffff);
--ok:var(--dsw-alias-state-success-primary,#1a9f5a);
--warn:var(--dsw-alias-state-warn-label,#9a6a00);
--err:var(--dsw-alias-state-error-primary,#d93025);
--mono:var(--dsw-alias-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);
--r-md:9px;--r-sm:7px;--r-pill:999px;--sp-1:4px;--sp-2:8px;--sp-3:12px;--sp-4:16px;
box-sizing:border-box;max-width:470px;padding:2px 0 12px;
font-family:system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
font-size:13px;line-height:1.6;color:var(--fg);
}
.dswr-page *{box-sizing:border-box}
.dswr-title{margin:0 0 6px;font-size:15px;font-weight:600;color:var(--fg)}
.dswr-sub{margin:0 0 12px;font-size:12px;color:var(--fg2);max-width:64ch}
.dswr-warn{margin:0 0 12px;font-size:12px;color:var(--warn);max-width:64ch}
.dswr-toolbar{display:flex;align-items:center;gap:var(--sp-2);margin-bottom:var(--sp-3)}
.dswr-btn{
appearance:none;border:1px solid var(--bd2);background:var(--bg2);color:var(--fg);
border-radius:var(--r-sm);padding:5px 12px;font-size:12px;cursor:pointer;font-family:inherit;
transition:background .16s ease,border-color .16s ease;
}
.dswr-btn:hover:not(:disabled){background:var(--hover)}
.dswr-btn:disabled{opacity:.5;cursor:not-allowed}
.dswr-btn.primary{background:var(--accent);border-color:var(--accent);color:var(--on-accent)}
.dswr-btn.primary:hover:not(:disabled){filter:brightness(1.06)}
.dswr-list{display:flex;flex-direction:column;gap:var(--sp-2)}
.dswr-card{
border:1px solid var(--bd);border-radius:var(--r-md);background:var(--bg2);
padding:var(--sp-3);display:flex;flex-direction:column;gap:var(--sp-2);
}
.dswr-card.current{border-color:var(--accent)}
.dswr-cardhead{display:flex;align-items:center;gap:var(--sp-2);flex-wrap:wrap}
.dswr-name{font-family:var(--mono);font-size:13px;color:var(--fg)}
.dswr-badge{
font-size:11px;line-height:1.6;padding:1px 8px;border-radius:var(--r-pill);
border:1px solid var(--bd2);color:var(--fg2);background:var(--bg1);white-space:nowrap;
}
.dswr-badge.on{border-color:var(--ok);color:var(--ok)}
.dswr-badge.off{border-color:var(--bd2);color:var(--fg3)}
.dswr-badge.kind{border-color:var(--bd2);color:var(--fg2)}
.dswr-meta{font-size:12px;color:var(--fg3)}
.dswr-quota{font-size:12px;color:var(--fg3)}
.dswr-actions{display:flex;align-items:center;gap:var(--sp-2)}
.dswr-msg{font-size:12px;margin-top:var(--sp-2)}
.dswr-msg.err{color:var(--err)}
.dswr-msg.ok{color:var(--ok)}
.dswr-msg:empty{display:none}
.dswr-empty{font-size:12px;color:var(--fg3);border:1px dashed var(--bd2);border-radius:var(--r-md);padding:var(--sp-3)}
@media (prefers-color-scheme:dark){
.dswr-page{
--fb-fg:#e6e8eb;--fb-fg2:#a6adba;--fb-fg3:#7b8494;
--fb-bg1:#181b1f;--fb-bg2:#1f2328;--fb-bd:#2b3037;--fb-bd2:#3a4048;--fb-hover:#ffffff14;
}
}
`

let panelStylesInjected = false

/**
 * 注入面板样式表（幂等）。
 *
 * 🔴 不能只在设置页的 effect 里注入：面板宿主可能在**用户从没打开过设置页**的情况下先挂载，
 * 那时页面就没样式（按钮是裸的、字号是默认的）。
 */
function ensureStyles(): void {
  if (panelStylesInjected || typeof document === 'undefined') return
  if (document.getElementById('dsh-free-model-router-styles')) {
    panelStylesInjected = true
    return
  }
  const style = document.createElement('style')
  style.id = 'dsh-free-model-router-styles'
  style.textContent = styles
  document.head.appendChild(style)
  panelStylesInjected = true
}

function el(tag: string, cls?: string, text?: string): HTMLElement {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text !== undefined) node.textContent = text
  return node
}

async function api(path: string, init?: RequestInit): Promise<any> {
  const response = await fetch(ROUTER_API + path, {
    headers: { 'content-type': 'application/json' },
    ...init,
  })
  return await response.json()
}

/** 面板本体：命令式 DOM（挂在 React 容器里）。 */
export function RouterPanel(): any {
  const hostRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const root = hostRef.current
    if (!root) return
    let disposed = false

    ensureStyles()

    const page = el('div', 'dswr-page')
    const title = el('h3', 'dswr-title', '免费模型路由')
    const sub = el('p', 'dswr-sub', '统一管理各个免费模型供应商：手动切换当前路由，或单独启停某一条。')
    const warn = el(
      'p',
      'dswr-warn',
      '当前为 P0 骨架：网页登录态接入违反 DeepSeek 服务条款，风险自负；每日额度尚未接入官方接口，这里不显示数字。',
    )

    const toolbar = el('div', 'dswr-toolbar')
    const refreshBtn = el('button', 'dswr-btn', '刷新')
    refreshBtn.type = 'button'
    toolbar.appendChild(refreshBtn)

    const list = el('div', 'dswr-list')
    const msg = el('div', 'dswr-msg')

    page.append(title, sub, warn, toolbar, list, msg)
    root.appendChild(page)

    const say = (text: string, kind: 'err' | 'ok' | '') => {
      msg.textContent = text
      msg.className = `dswr-msg${kind ? ` ${kind}` : ''}`
    }

    const render = (state: RoutesState) => {
      list.textContent = ''
      if (!state.routes.length) {
        list.appendChild(el('div', 'dswr-empty', '路由表为空。'))
        return
      }
      for (const route of state.routes) {
        const isCurrent = state.currentId === route.id
        const card = el('div', `dswr-card${isCurrent ? ' current' : ''}`)

        const head = el('div', 'dswr-cardhead')
        head.appendChild(el('span', 'dswr-name', route.id))
        if (isCurrent) head.appendChild(el('span', 'dswr-badge on', '当前使用'))
        head.appendChild(el('span', `dswr-badge ${route.enabled ? 'on' : 'off'}`, route.enabled ? '已启用' : '已停用'))
        head.appendChild(el('span', 'dswr-badge kind', route.provider))
        card.appendChild(head)

        // 额度：P0 没有真实配额来源，只说明"未接入"，**不写任何数字**。
        card.appendChild(el('div', 'dswr-quota', '今日额度：未接入官方接口（P1 提供真实数值）'))

        const actions = el('div', 'dswr-actions')
        const selectBtn = el('button', 'dswr-btn primary', isCurrent ? '已是当前' : '设为当前')
        selectBtn.type = 'button'
        selectBtn.disabled = isCurrent
        selectBtn.addEventListener('click', () => {
          void act(selectBtn, { id: route.id }, '/routes/select')
        })
        const toggleBtn = el('button', 'dswr-btn', route.enabled ? '停用' : '启用')
        toggleBtn.type = 'button'
        toggleBtn.addEventListener('click', () => {
          void act(toggleBtn, { id: route.id }, '/routes/toggle')
        })
        actions.append(selectBtn, toggleBtn)
        card.appendChild(actions)

        list.appendChild(card)
      }
    }

    const act = async (button: HTMLButtonElement, body: { id: string }, path: string) => {
      button.disabled = true
      say('')
      try {
        const next = await api(path, { method: 'POST', body: JSON.stringify(body) })
        if (next && next.ok === false) {
          say(next.error ?? '操作失败', 'err')
          return
        }
        render(next as RoutesState)
        say('已保存', 'ok')
      } catch (error) {
        say(error instanceof Error ? error.message : '请求失败', 'err')
      } finally {
        if (!disposed) button.disabled = false
      }
    }

    const refresh = async () => {
      try {
        const state = await api('/routes')
        if (disposed) return
        render(state as RoutesState)
        say('')
      } catch (error) {
        if (disposed) return
        say(error instanceof Error ? error.message : '读取路由表失败', 'err')
      }
    }

    refreshBtn.addEventListener('click', () => {
      void refresh()
    })
    void refresh()

    return () => {
      disposed = true
      root.textContent = ''
    }
  }, [])

  return createElement('div', { ref: hostRef })
}
