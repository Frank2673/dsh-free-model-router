# dsh-free-model-router 设计文档（待批准）

> 状态：**设计稿 v0.1 · 2026-12-07 · 未获批准前不写产品代码**
> 基座：`cv-superding/dsh-deepseek-web-login` v2.4.1（Apache-2.0）
> 用户目标原文（m00134）：「整理总结上面的插件做优化统一部署，做出最接近官方版配置的插件并在 Github 上面开源，要可以接入所有的 AI 免费对话账号网页，同时做一个类似 CC Switch 的模型路由做统一管理，每个模型路由都可以看到每天对应的免费模型对话额度，用完了自动切换下一个免费模型供应商，同时使用者自己也可以根据自己的喜好自由切换」
> 基座指定原文（m00163）：「以第一个插件为基础继续二次整合设计开发」

---

## 0. 先说清三个必须你拍板的事实（不拍板我不会往下写）

| # | 事实 | 我的处理 | 风险/代价 |
|---|---|---|---|
| 1 | 你选的基座核心是**网页登录态桥接**（浏览器登录捕获 + PoW），与此前锁定的「官方免费 API tier」路线冲突 | **接入层可插拔**：保留基座最值钱的 SSE 流式 / 提示词工具协议 / provider 封装；登录捕获 + PoW 降级为「你自己的单账号」可选模式并显著标注风险；新增官方 API 类 provider | 保留网页模式 = 仍违反 DeepSeek ToS、可能被封号；不保留 = 基座最独特的能力不用 |
| 2 | 「每个路由看到每天免费额度」在多数免费服务上**没有官方剩余额度查询 API** | 做成**本地用量估算台账**（继承基座 `usage.ts`），能查到官方 quota 的 provider 才查；查不到的显示「本地估算 + 用户自设上限」 | 不是精确剩余额度，界面必须如实标注，不能写成官方口径 |
| 3 | 「接入所有 AI 免费对话账号网页」不是一次性可完成的目标 | 做**provider 适配器逐个接入的框架**，P0 先接 DeepSeek（继承基座），P1 接官方 API 类，P2 逐个加网页版 | 网页版每个都要单独逆向与维护，上游改版就坏；不可能「一次全接」 |

> 证据分档：以上 1、2 基于已读源码（`src/adapter.ts`、`src/usage.ts`、`src/index.ts`、`src/auto-switch.ts`，均在 `.tmp/dsw-base-src/src/`），属**已验证（附命令见 §7）**；第 3 条是工程判断，属**部分验证（基于基座单一 provider 架构）**。

---

## 1. 目标与非目标

### 目标
1. **多 provider 统一管理**：像 CC Switch 一样，一个面板管所有接入的免费模型供应商。
2. **每条路由可见每日用量**：本地估算台账 + 可查官方 quota 的 provider 显示真实剩余。
3. **自动切换**：**跨供应商**——A 家免费额度用完 → 自动切到 B 家。
4. **手动切换**：用户随时点选任一 provider。
5. **最接近官方版配置**：配置落 DSH 标准位置、用 `ctx.llm.registerAdapter` 标准注册、UI 走 `settings.section` slot、遵循宿主主题令牌。
6. **GitHub 开源**：Apache-2.0（与基座一致），保留上游署名与 NOTICE。

### 非目标（明确不做）
- ❌ **同一供应商多账号轮换绕限流**。基座 `auto-switch.ts` 的 `DEFAULT_AUTO_SWITCH_MINUTES = 0`（默认关闭），我们**保持关闭**，且不在路由层重新启用这个语义。跨供应商切换 ≠ 同供应商多号轮换，这是合规与风险的实质区别。
- ❌ 并发多窗口（基座实测：双窗口 6 分钟封 1 天）。
- ❌ 破解 / 绕过付费墙 / 伪造身份。
- ❌ 宣称「保证不封号」——基座 README 自己明确写了「降低机器可识别性 ≠ 不会被封」。

---

## 2. 基座现状（已验证）

| 项 | 值 | 来源 |
|---|---|---|
| 仓库 | `cv-superding/dsh-deepseek-web-login` | `gh api repos/...` |
| 版本 / 许可证 | 2.4.1 / Apache-2.0 | `package.json` / `LICENSE` |
| Star / Fork | 388 / 50 | `gh api` |
| 最后推送 | 2026-12-02 | `gh api` |
| 注册方式 | `ctx.llm.registerAdapter([PROVIDER], adapter)` | `src/index.ts:930` |
| 配置前缀 | `/deepseek-web-login/api/*` | `src/index.ts:936` |
| 设置页 | `ctx.slots.register({name:'settings.section', id:'deepseek-web-login', order:46})` | `src/client/index.ts:3669` |
| 凭证目录 | `<DSH_HOME>/web-login/`（accounts.json / accounts/acc_*.json / usage/YYYY-MM-DD.jsonl） | `src/accounts.ts`、`src/usage.ts` |
| 用量台账 | `USAGE_KEEP_DAYS=90`，按天 jsonl，只记元信息不含对话内容 | `src/usage.ts:24-50` |

**核心差距**：基座是**单 provider（deepseek-web）+ 多账号切换**；用户要的是**多 provider 路由统一管理**。缺的是「provider 抽象层 + 路由表 + 配额视图 + 跨供应商故障转移」。

---

## 3. 架构设计

### 3.1 总体分层（新增部分标 ★）

```
DSH agent loop
   │
   ▼
ctx.llm  ── registerAdapter([多个 provider])  ← ★ 路由层注册多个 id
   │
   ▼
★ RouteManager（本插件新增核心）
   ├─ 路由表 routes.json（provider id / 启用 / 优先级 / 额度上限 / 状态）
   ├─ 选择策略：手动指定 > 跨供应商自动故障转移 > 默认
   └─ 每次调用 → noteUsage() → ★ 额度视图
   │
   ▼
ProviderAdapter 接口（★ 新增抽象，统一各接入方式）
   ├─ DeepSeekWebAdapter  ← 基座 adapter.ts 原样接入（可选模式）
   ├─ DeepSeekOfficialAdapter ← ★ 官方 API Key（免费 tier）
   └─ GenericOpenAICompatAdapter ← ★ 其他 OpenAI-compatible 免费 tier
   │
   ▼
★ host API /free-model-router/api/*（设置页消费）
   ▼
★ UI settings.section（CC Switch 式路由卡片列表）
```

### 3.2 接入层可插拔（关键决策）

抽取一个最小接口，基座适配器**不改核心逻辑**即可接入：

```ts
interface ProviderAdapter {
  id: string                       // 路由 id，如 deepseek-web / deepseek-official
  label: string
  complete(params, signal): AsyncIterable<Chunk>  // SSE/流式统一成 chunk
  checkQuota?(): Promise<QuotaInfo> // 可选：能查官方额度才实现
  noteUsage?(entry: UsageEntry): void
}
```

- 基座 `src/adapter.ts` 的 `createAdapter()` 返回对象 → 包一层适配成 `ProviderAdapter`，SSE 流与工具调用协议**原样复用**。
- 官方 API provider 用标准 `/chat/completions` 流式，实现同一接口。
- **浏览器登录捕获 + PoW 留在 `DeepSeekWebAdapter` 内部**，且默认禁用；用户显式开启才加载 `browser-login.ts` / `browser-transport.ts`。

### 3.3 路由层（★ 新增）

- 配置：`routes.json`（`<DSH_HOME>/free-model-router/routes.json`），每条路由 `{id, provider, enabled, priority, quotaLimit, note}`。
- 选择：
  1. 用户手动选中 → 固定用该路由（CC Switch 式）；
  2. 「自动」模式 → 按 priority 顺序；当前路由返回**额度耗尽 / 401 额度类错误**时，切到下一条**不同 provider**；
  3. 全部耗尽 → 明确报错，不静默轮空。
- **跨 provider 切换时重置会话上下文**：不同供应商的模型不能复用 `parent_message_id`，必须新开会话（基座 `page-session.ts` 的会话复用只在同 provider 内有效）。

### 3.4 额度层（如实口径）

| provider 类型 | 额度显示 | 数据来源 |
|---|---|---|
| 有官方 quota API | 「已用 X / 上限 Y（官方）」 | provider 官方接口 |
| 无官方 quota API（多数网页版/免费 tier） | 「本地估算已用 X（设置上限 Y）」 | 继承 `usage.ts` 的 `UsageEntry`，界面标注「本地估算，非官方口径」 |
| 用户自设上限 | 用户填每日上限，达阈值提示/自动切换 | 用户配置 |

> `usage.ts` 的已有口径：网页端只在小部分响应上报 `accumulated_token_usage`；拿不到时输入输出都是本地估算（输入按 prompt 字数、输出按正文+思考字数/3.2），`server:true/false` 逐条存。**我们沿用并显式展示这个口径，不包装成精确值。**

### 3.5 UI 层（CC Switch 式）

- 一个 `settings.section` 面板（id 改 `free-model-router`，order 与基座错开）。
- 路由卡片列表：provider 名 / 状态徽章 / 今日用量条 / 「设为当前」按钮 / 启用开关。
- 颜色只用 `--dsw-alias-*`（基座 AGENTS.md 硬约定），不写死颜色、不用不存在的 `--theme-*`。
- 文案宽度 ≤470px。
- 网页登录模式开启时，卡片上常驻风险提示。

---

## 4. 合规红线（写进 README 与 UI）

1. 不实现「同供应商多账号轮换绕限流」；基座自动切换保持 `DEFAULT_AUTO_SWITCH_MINUTES = 0`。
2. 网页登录模式：仅用户自己的账号、单窗口、标注违反 ToS 与封号风险。
3. 凭证安全（继承基座）：账号库不回传 HTTP 响应、导出写文件只回传路径、退出=删文件、日志不打印 token/cookie。
4. 开源仅 Apache-2.0，保留上游 LICENSE 与 NOTICE，README 注明衍生自 `cv-superding/dsh-deepseek-web-login`。

---

## 5. 开源与署名

- 新仓库名建议：`dsh-free-model-router`（GitHub 用户名 `Frank2673`，已登录）。
- 继承上游 Apache-2.0；`NOTICE` 追加本衍生项目说明 + 上游仓库/作者/版本。
- CHANGELOG 记录「基于 v2.4.1 衍生的变更清单」。
- 发布前跑 `gh auth status` 与本地全量测试（见 §7）。

---

## 6. 分期交付（每期结束都可验证）

| 期 | 内容 | 验收 |
|---|---|---|
| P0 | fork 基座 → 抽出 ProviderAdapter → DeepSeekWebAdapter 接入 → 路由表骨架 + CC Switch 面板 | 面板可列出 1 条路由并可手动选中；基座既有测试全绿 |
| P1 | 官方 API provider（DeepSeek 官方 + 1 个 OpenAI-compatible 免费 tier）+ 额度视图 | 两条路由可切换；额度视图显示本地估算与口径标注 |
| P2 | 跨 provider 自动故障转移 + 第二个网页版 provider | 模拟额度耗尽能自动切到不同 provider；上下文不串 |
| P3 | README / NOTICE / CHANGELOG / Release / GitHub 开源 | `gh release` 建 tag，README 附安装命令 |

> 说明：P2 的「第二个网页版 provider」是**框架示范**而非「接入所有」。要接某个具体站点需你点名，我按站点单独评估可行性与 ToS 风险。

---

## 7. 验证与回滚（可复现）

### 数据采集命令（本文所有基座事实的来源）
```bash
cd "E:/AI_Project/Deepseek Harness resource"
gh api repos/cv-superding/dsh-deepseek-web-login --jq '{full_name,description,default_branch,stargazers_count,forks_count,license:(.license.spdx_id // "null"),pushed_at,archived,disabled}'
gh api 'repos/cv-superding/dsh-deepseek-web-login/git/trees/HEAD?recursive=1' --jq '.tree[] | select(.type=="blob") | "\(.size)\t\(.path)"'
gh api repos/cv-superding/dsh-deepseek-web-login/readme --jq .content | base64 -d | head -80
```

### 本地验证（开发阶段，批准后才执行）
```bash
cd <新插件目录>
npm ci
node scripts/build.mjs
node scripts/test-offline.mjs      # 全量离线用例
node tests/check-bundle.mjs         # 产物核对：关键改动有没有进 lib
dev_inject_plugin <新插件目录>       # 运行时注入，免重启
dev_uninject_plugin dsh-free-model-router  # 回滚：卸载即净
```

### 回滚
- 运行时：注入器 `dev_uninject_plugin` 卸 fiber，不落盘改动。
- 装配后：保留基座原始 bundle，出问题改回原 patch。
- 配置：`routes.json` 改动前备份为 `routes.json.bak`。

---

## 8. 需要你确认的 5 个问题

1. **接入层**：同意「接入层可插拔」——网页登录捕获+PoW 保留为可选、默认禁用，主推官方 API provider 吗？
2. **额度口径**：接受「本地估算 + 官方可查才查」的如实标注，而不是承诺精确剩余额度吗？
3. **自动切换边界**：确认是**跨供应商**切换，不做同供应商多账号轮换吗？
4. **分期范围**：同意 P0/P1 先落地，P2 只做第二个 provider 示范，「所有网页版」按你点名逐个加吗？
5. **开源信息**：仓库名 `Frank2673/dsh-free-model-router`、Apache-2.0、保留上游署名——确认吗？

> 你回复「批准」或逐条改，我据此定稿。批准后才进入 writing-plans 与编码。
