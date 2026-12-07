# P0 路由骨架实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 fork 的基座上建立多 provider 路由骨架，使 CC Switch 式面板能列出 1 条路由（deepseek-web）并可手动选中，基座既有测试保持全绿。

**Architecture:** 完整复制基座 `cv-superding/dsh-deepseek-web-login` v2.4.1 作为起点，保留其 `createAdapter()` 的 SSE 流式与工具调用协议不动；在其上新增一层 `ProviderAdapter` 抽象（把基座适配器 `stream()` 透传为 `complete()`）、一个纯逻辑 `RouteManager`（routes.json 读写与手动选中）、一个 host API 前缀 `/free-model-router/api/*` 与一个 `settings.section` 面板。基座原有 `/deepseek-web-login/api/*` 与设置页 P0 阶段保持不动，降低改动面。

**Tech Stack:** TypeScript 5.9.3 / Node ^22.18.0 || >=24.11.0（Node 原生 TS type-stripping 跑测试）/ tsdown 0.22.14（双 bundle：host esm + client cjs）/ node:assert/strict（测试）。

**Spec:** `19-dsh-free-model-router/DESIGN.md`（设计稿 v0.1，用户已于 m00243 批准；§6 P0 行是本期验收）。

## Global Constraints

- **不得改基座核心逻辑**：`src/adapter.ts` 的 `stream()`/`providerRetryPolicy()`/`imageRequestPricing()`、`src/auto-switch.ts`、`src/usage.ts`、`src/gate.ts` 一律不改，只在其上加适配层。设计文档 §3.2 / §4。
- **同供应商多账号轮换保持关闭**：`DEFAULT_AUTO_SWITCH_MINUTES = 0`（`gate.ts:159`）不得改动，路由层不重新启用该语义。设计文档 §1 非目标。
- **颜色只走宿主主题令牌**：用 `--dsw-alias-*`，禁止写死颜色、禁止不存在的 `--theme-*`。基座 `AGENTS.md` 硬约定。
- **文案宽度 ≤470px**。基座 `AGENTS.md` 硬约定。
- **凭证安全**：账号库/凭证不回传 HTTP 响应、导出写文件只回传路径、日志不打印 token/cookie。设计文档 §4.3。
- **许可与署名**：Apache-2.0；保留上游 LICENSE 与 NOTICE，NOTICE 追加衍生说明；package.json 保留 `author: cv-superding (Ding Li)`。设计文档 §5。
- **新身份**：插件 id `dsh-free-model-router`；包版本 `0.1.0`；仓库 `Frank2673/dsh-free-model-router`。
- **路由状态目录**：`<DSH_HOME || ~/.dsh>/free-model-router/routes.json`，与基座 `web-login/` 分开。设计文档 §3.3。
- **上游地址**：`https://github.com/cv-superding/dsh-deepseek-web-login`；本地基线副本 `.tmp/dsw-base-full`（已由 gh api tarball 解压验证）。

## Review Focus

以下是规格暗示但没有任务直接测试、最容易在使用中咬人的输入/失败模式；每条已在拥有该代码的 Task 中挂上测试：

1. **脏 routes.json（null / 缺 id / 重复 id / 非法 enabled）** — 期望：坏条目丢弃、好条目保留、不崩。→ Task 3 `check-routes.mjs`「读盘容错」。
2. **用户手动选中的路由必须是确定性的** — 期望：重复调用 select 幂等、currentId 落盘后重启仍生效。→ Task 3 `check-routes.mjs`「手动选中与持久化」。
3. **手动选中不存在的 id** — 期望：拒绝且不破坏当前选中（不能静默变成空路由）。→ Task 3 `check-routes.mjs`「非法 id 拒绝」。
4. **基座 `stream()` 经适配层后不能被包装丢失** — 期望：`complete()` 产出的 chunk 序列与基座 `stream()` 逐项一致，工具调用/流式不退化。→ Task 2 `check-provider-adapter.mjs`「透传一致性」。
5. **首次启动无 routes.json** — 期望：自动注入 1 条默认 deepseek-web 路由且 currentId 指向它（面板不能是空的）。→ Task 3 `check-routes.mjs`「缺省引导」。

---

### Task 1: Fork 基座骨架与身份改造（基线可构建可测试）

**Files:**
- Create: `19-dsh-free-model-router/`（整目录，从 `.tmp/dsw-base-full` 复制，含 `src/` `tests/` `scripts/` `lib/` `docs/` `tools/` `package.json` `package-lock.json` `tsconfig.json` `tsdown.config.ts` `cordis.patch.yml` `LICENSE` `NOTICE` `AGENTS.md` `README.md` `README.en.md` `CHANGELOG.md`）
- Modify: `19-dsh-free-model-router/package.json`（name/version/description/repository/homepage/bugs）
- Modify: `19-dsh-free-model-router/cordis.patch.yml`（id/name 改新插件 id）
- Modify: `19-dsh-free-model-router/tsdown.config.ts`（`DSW_PLUGIN_ID` 默认值改新插件 id）
- Modify: `19-dsh-free-model-router/NOTICE`（追加衍生项目说明）
- Create: `19-dsh-free-model-router/.gitignore`（沿用基座；确认 `node_modules/` 被忽略）

**Interfaces:**
- Consumes: 基座 `.tmp/dsw-base-full`（已解压的 tarball，v2.4.1）
- Produces: 一个可 `npm ci && npm run build && node scripts/test-offline.mjs` 全绿的独立包目录；git 仓库已 init，repo-local 身份 `Frank2673 <Frank2673@users.noreply.github.com>`。

- [ ] **Step 1: 复制基座到新项目目录**

```bash
cd "E:/AI_Project/Deepseek Harness resource"
cp -r ".tmp/dsw-base-full" "19-dsh-free-model-router"
# 确认关键文件到位
ls "19-dsh-free-model-router/package.json" "19-dsh-free-model-router/src/index.ts" \
    "19-dsh-free-model-router/tests/check-account-groups.mjs" "19-dsh-free-model-router/lib/index.js"
```

Expected: 四个文件都存在（lib/index.js 是基座预编译产物，P0 后续会被重新 build 覆盖）。

- [ ] **Step 2: 改身份字段**

在 `19-dsh-free-model-router/package.json` 中改：`name` → `dsh-free-model-router`；`version` → `0.1.0`；`description` → `Dsh free model router: multi-provider routing on top of dsh-deepseek-web-login (Apache-2.0)`；`repository.url` → `git+https://github.com/Frank2673/dsh-free-model-router.git`；`homepage`/`bugs.url` 指向新仓库。**保留** `author`、`license`、`dsh.bundle.patch`、`dsh.client`、`scripts`、`engines`、`devDependencies` 原样。

在 `cordis.patch.yml` 中把两处 `dsh-deepseek-web-login` 改成 `dsh-free-model-router`。

在 `tsdown.config.ts` 第 4 行把默认值 `'dsh-deepseek-web-login'` 改成 `'dsh-free-model-router'`（保留 `process.env.DSW_PLUGIN_ID ||` 覆盖能力）。

- [ ] **Step 3: 追加 NOTICE 衍生说明**

在 `NOTICE` 末尾追加（保留原文不动）：

```
This project is a derivative work of dsh-deepseek-web-login
Copyright 2025-2026 cv-superding (Ding Li)
Licensed under the Apache License, Version 2.0
Source: https://github.com/cv-superding/dsh-deepseek-web-login
Changes: multi-provider routing layer, CC Switch-style panel, quota view.
```

- [ ] **Step 4: 初始化 git 并首次提交**

```bash
cd "19-dsh-free-model-router"
git init
git config user.name "Frank2673"
git config user.email "Frank2673@users.noreply.github.com"
git add -A && git commit -m "chore: fork dsh-deepseek-web-login v2.4.1 as dsh-free-model-router"
```

Expected: 一个初始 commit；`git status` 干净（node_modules 被忽略）。

- [ ] **Step 5: 跑基线验证（改身份后行为必须不变）**

```bash
cd "19-dsh-free-model-router"
npm ci
npm run build
node scripts/test-offline.mjs
```

Expected: build 打印 `tsdown ... 构建完成` 且列出 `index.js` / `client.js`；离线用例全部通过（`N/N 个用例文件通过`）。若有 FAIL，先修到全绿再进下一步。

- [ ] **Step 6: Commit**

```bash
git add -A && git commit -m "chore: verify baseline build and offline suite after fork"
```

---

### Task 2: ProviderAdapter 抽象层（透传基座适配器，不改核心）

**Files:**
- Create: `19-dsh-free-model-router/src/provider-adapter.ts`
- Test: `19-dsh-free-model-router/tests/check-provider-adapter.mjs`

**Interfaces:**
- Consumes: 基座 `createAdapter(deps)`（`src/adapter.ts:785`），其返回对象含 `stream(options): AsyncGenerator<any>`（`adapter.ts` 方法区第 55 行）、`providerInfo`、`providerRetryPolicy`、`imageRequestPricing`、`listModels`、`resolveModel`、`prepareCall`；`PROVIDER = 'deepseek-web'`（`adapter.ts:281`）；`UsageEntry`（`src/usage.ts:32`）。
- Produces:

```ts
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

export function wrapDeepSeekAdapter(base: {
  stream(options: any): AsyncGenerator<any>
  providerInfo(provider: string): { id: string; name: string }
  providerRetryPolicy(provider: string): unknown
  imageRequestPricing(provider: string, model: string): undefined
  listModels(provider: string): unknown
  resolveModel(provider: string, model: string): unknown
  prepareCall(provider: string, model: string, signal?: AbortSignal): unknown
}): ProviderAdapter
```

- [ ] **Step 1: 写失败测试（透传一致性 + 方法齐全）**

`tests/check-provider-adapter.mjs`：用假 base（`stream` 是 `async function*` 产出 `{type:'chunk',text:'a'}`、`{type:'chunk',text:'b'}`）调用 `wrapDeepSeekAdapter`，断言：
- `a.id === 'deepseek-web'`、`a.label` 非空字符串；
- `[...await collect(a.complete({prompt:'x'}))]` 与 base 产出逐项 deepEqual（覆盖 Review Focus #4）；
- 七个鸭子类型方法全部是 `function`（`providerInfo`/`providerRetryPolicy`/`imageRequestPricing`/`listModels`/`resolveModel`/`prepareCall`/`complete`），防止漏方法导致宿主调用时抛 `is not a function`（基座曾因此静默失效）。

测试文件骨架沿用 `tests/check-account-groups.mjs`（`node:assert/strict` + 自写 `test()` 计数器 + 末尾汇总退出码）。

- [ ] **Step 2: 跑测试确认失败**

```bash
cd "19-dsh-free-model-router"
node tests/check-provider-adapter.mjs
```

Expected: FAIL，`Cannot find module ../src/provider-adapter.ts`。

- [ ] **Step 3: 实现 `wrapDeepSeekAdapter`**

新建 `src/provider-adapter.ts`：`complete(options, signal)` 返回 `base.stream(options)`（signal 由基座 stream 内部处理，此处仅透传签名）；其余七个方法直接绑定 base 同名方法；`checkQuota`/`noteUsage` 此期**不实现**（P1 再加）。文件顶部写 CCG 五要素注释：条件＝宿主按 LlmAdapter 契约调用；动作＝鸭子类型透传；目标＝不改基座流式逻辑即可挂载路由层；验证＝本测试；边界＝不碰凭证与账号轮换。

- [ ] **Step 4: 跑测试确认通过**

```bash
node tests/check-provider-adapter.mjs
```

Expected: PASS（输出通过项计数）。

- [ ] **Step 5: 全量回归**

```bash
node scripts/test-offline.mjs
```

Expected: 全绿（新用例被 `pickOfflineTests` 自动纳入）。

- [ ] **Step 6: Commit**

```bash
git add src/provider-adapter.ts tests/check-provider-adapter.mjs && \
git commit -m "feat(p0): add ProviderAdapter abstraction over base stream"
```

---

### Task 3: RouteManager 路由表骨架（纯逻辑，TDD）

**Files:**
- Create: `19-dsh-free-model-router/src/router-routes.ts`
- Test: `19-dsh-free-model-router/tests/check-router-routes.mjs`

**Interfaces:**
- Consumes: `resolveDshHome()`（`src/paths.ts:11`，返回 `process.env.DSH_HOME || ~/.dsh`）；`ProviderAdapter.id`（Task 2）。
- Produces:

```ts
export interface Route {
  id: string
  provider: string
  enabled: boolean
  priority: number
  quotaLimit: number | null   // null = 用户未设上限
  note?: string
}
export interface RoutesState {
  currentId: string | null
  routes: Route[]
}
export function routerDir(): string                     // <DSH_HOME>/free-model-router
export function routesFile(): string                    // <DSH_HOME>/free-model-router/routes.json
export function defaultRoutesState(): RoutesState       // currentId='deepseek-web'，1 条路由
export function normalizeRoutesState(input: unknown): RoutesState  // 脏数据容错
export function loadRoutes(): RoutesState               // 文件不存在→default；坏 JSON→default
export function saveRoutes(state: RoutesState): void    // 原子写（.tmp + rename）
export function selectRoute(state: RoutesState, id: string): RoutesState  // 非法 id 抛错
export function toggleRoute(state: RoutesState, id: string): RoutesState  // 非法 id 抛错
export function currentRoute(state: RoutesState): Route | null
```

- [ ] **Step 1: 写失败测试（覆盖 Review Focus #1/#2/#3/#5）**

`tests/check-router-routes.mjs`，用例：
- 「缺省引导」：`normalizeRoutesState(undefined)` 与 `loadRoutes()`（临时 DSH_HOME 空目录）都返回 `defaultRoutesState()` 形状，`currentId==='deepseek-web'` 且 `routes.length===1`；
- 「读盘容错」：喂含 `null`、缺 id、重复 id、`enabled:'yes'`（非布尔）、`priority:'x'` 的数组，断言坏条目被丢、好条目保留、`priority` 规整为有限数、`enabled` 规整为布尔；
- 「手动选中与持久化」：`selectRoute(defaultRoutesState(),'deepseek-web')` 后 `loadRoutes()`（同一临时 DSH_HOME）`currentId` 不变；再次 select 同一 id 幂等；
- 「非法 id 拒绝」：`selectRoute(state,'not-exist')` 抛 `Error`，且原 state 不变（深比较）；`toggleRoute` 同样。

测试须设置 `process.env.DSH_HOME = mkdtempSync(...)`，结束 `rmSync` 清理（沿用基座测试隔离纪律）。

- [ ] **Step 2: 跑测试确认失败**

```bash
node tests/check-router-routes.mjs
```

Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现 `router-routes.ts`**

原子写用 `writeFileSync(tmp)` + `renameSync(tmp, routesFile())`，目录不存在先 `mkdirSync(recursive:true)`；`normalizeRoutesState` 对每条做逐字段规整，重复 id 只留第一条；`selectRoute`/`toggleRoute` 用不可变更新（返回新对象，不改入参）。文件顶部写 CCG 五要素注释。

- [ ] **Step 4: 跑测试确认通过 + 全量回归**

```bash
node tests/check-router-routes.mjs && node scripts/test-offline.mjs
```

Expected: 均 PASS。

- [ ] **Step 5: Commit**

```bash
git add src/router-routes.ts tests/check-router-routes.mjs && \
git commit -m "feat(p0): add route table manager with manual selection"
```

---

### Task 4: host API + CC Switch 式设置面板

**Files:**
- Modify: `19-dsh-free-model-router/src/index.ts`（在 `apply()` 内、`ctx.llm.registerAdapter` 附近新增 host API 注册；新增 import Task 2/3 的符号）
- Modify: `19-dsh-free-model-router/src/client/index.ts`（新增 `settings.section` 注册）
- Create: `19-dsh-free-model-router/src/client/router-panel.tsx`（面板组件，React）
- Modify: `19-dsh-free-model-router/tsdown.config.ts`（无需改：clientBundle entry 已是 `src/client/index.ts`，新组件被 import 即打进 bundle）

**Interfaces:**
- Consumes: `loadRoutes/saveRoutes/selectRoute/toggleRoute/currentRoute`（Task 3）；`wrapDeepSeekAdapter`（Task 2）；基座 `ctx.webServer.register({kind:'prefix',path,handler})` 模式（`index.ts:936`）；基座 `ctx.slots.register({name:'settings.section',id,order,label}, factory)` 模式（`client/index.ts:3669`）。
- Produces: host 端点 `GET /free-model-router/api/routes`、`POST /free-model-router/api/routes/select`（body `{id}`）、`POST /free-model-router/api/routes/toggle`（body `{id}`）；client slot `id='free-model-router', order=47`（与基座 46 错开）。

- [ ] **Step 1: 写 host API 契约测试**

`tests/check-router-api.mjs`：用假的 `ctx`（`webServer.register` 捕获 handler、`llm.registerAdapter` 记录调用、`effect` 直接执行）调用新暴露的 `registerRouterApi(ctx)`（从 `src/index.ts` 导出，或从新文件 `src/router-api.ts` 导出——**选新文件以免把 2103 行的 index.ts 再撑大**，index.ts 只加一行调用）。断言：
- 注册路径为 `/free-model-router/api` 且 `kind==='prefix'`；
- GET `/routes` 返回当前 `RoutesState` 且 `Content-Type: application/json`；
- POST `/routes/select` 合法 id 返回 200 且落盘、非法 id 返回 400；
- POST `/routes/toggle` 同上。

测试用临时 DSH_HOME，断言响应体 JSON 结构。

- [ ] **Step 2: 跑测试确认失败**

```bash
node tests/check-router-api.mjs
```

Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现 `src/router-api.ts` 并在 index.ts 挂一行**

新建 `src/router-api.ts` 导出 `registerRouterApi(ctx)`：按基座 `sendJson` 的同样的手写 JSON 响应方式（不引入依赖），三个端点分别调 Task 3 的函数；错误统一 400/404。在 `src/index.ts` 的 `apply()` 内、`ctx.llm.registerAdapter([PROVIDER], adapter)` 之后加 `registerRouterApi(ctx)` 并 import。

- [ ] **Step 4: 跑测试确认通过**

```bash
node tests/check-router-api.mjs
```

Expected: PASS。

- [ ] **Step 5: 实现面板 `src/client/router-panel.tsx`**

一个 `RouterPanel` 组件：
- 从 `/free-model-router/api/routes` GET 拉取状态，`useState` 保存；
- 渲染路由卡片列表：provider 名 / 启用徽章 / 今日用量占位条（P0 显示「本地估算（未接入）」灰字，**不伪造数字**）/「设为当前」按钮 / 启用开关；
- 「设为当前」→ POST `/routes/select` 后重新拉取；开关 → POST `/routes/toggle` 后重新拉取；
- 全部颜色用 `var(--dsw-alias-fg)` 等已确认存在的令牌；容器 `maxWidth: '470px'`；
- 顶部一行小字：「当前为 P0 骨架：仅 deepseek-web 一条路由；网页登录违反 DeepSeek ToS，风险自负」。

在 `src/client/index.ts` 的 `apply(ctx)` 内、`settings.section` 注册区追加一条：
`ctx.slots.register({name:'settings.section', id:'free-model-router', order:47, label:()=>'免费模型路由'}, () => createElement(RouterPanel))`。

- [ ] **Step 6: 构建 + 产物核对 + 全量回归**

```bash
cd "19-dsh-free-model-router"
npm run build
grep -c "free-model-router" lib/index.js   # >0
grep -c "free-model-router" lib/client.js  # >0
node scripts/test-offline.mjs
```

Expected: build 成功；两个 bundle 都含 `free-model-router`；全量测试通过。

- [ ] **Step 7: Commit**

```bash
git add src/router-api.ts src/router-panel.tsx src/index.ts src/client/index.ts tests/check-router-api.mjs && \
git commit -m "feat(p0): host route API and CC Switch-style panel"
```

---

### Task 5: P0 端到端验收（注入 / 面板可见 / 卸载干净）

**Files:** 无源码改动（仅验证与交付记录）
- Create: `19-dsh-free-model-router/docs/P0-ACCEPTANCE.md`（验收记录：命令 + 关键输出 + 证据分档）

**Interfaces:**
- Consumes: Task 1–4 全部产物。
- Produces: `docs/P0-ACCEPTANCE.md`，记录 P0 验收结论。

- [ ] **Step 1: 注入**

```bash
cd "E:/AI_Project/Deepseek Harness resource"
dev_inject_plugin "E:/AI_Project/Deepseek Harness resource/19-dsh-free-model-router"
dev_plugin_status
```

Expected: 新插件 fiber 处于 running；未报 `duplicate loader entry id`。若旧基座插件也在，先确认两者 id 不同（`dsh-deepseek-web-login` vs `dsh-free-model-router`）避免 provider 冲突。

- [ ] **Step 2: 浏览器验证面板**

打开 `http://127.0.0.1:3080` → 设置页 → 应出现「免费模型路由」分区（order 47，在「DeepSeek 网页登录」之后），列出 1 条 `deepseek-web` 路由，点「设为当前」后保持选中。用 `browser_snapshot` 取证。

Expected: 面板可见、可点、无 console error（`browser_console`）。若面板空白，先查 `browser_network` 中 `/free-model-router/api/routes` 是否 200。

- [ ] **Step 3: 卸载回滚**

```bash
dev_uninject_plugin dsh-free-model-router
dev_plugin_status
```

Expected: fiber 消失，宿主无残留。

- [ ] **Step 4: 写验收记录并提交**

`docs/P0-ACCEPTANCE.md` 写明：验收日期、每条命令与关键输出摘要、面板截图路径、**证据分档**（已验证 / 部分验证 / 未验证），并明确 P0 未覆盖的部分（官方 API provider、跨供应商自动切换、额度真实数字）留给 P1/P2。

```bash
git add docs/P0-ACCEPTANCE.md && git commit -m "docs(p0): record acceptance evidence"
```

---

## Self-Review（写完后对照 DESIGN.md 检查）

- **Spec coverage**：§3.2 ProviderAdapter → Task 2；§3.3 路由表 → Task 3；§3.5 UI → Task 4；§6 P0 验收 → Task 5；§4 合规 → Global Constraints + Task 1 NOTICE + Task 4 面板风险提示；§5 开源 → Task 1 身份改造（GitHub 开源本身在 P3）。无遗漏。
- **Step scan**：每个 code step 都给了精确签名与文件；测试 step 都给了断言内容；无「TBD / 处理边界」类空话。
- **Type consistency**：`Route`/`RoutesState`/`ProviderAdapter`/`QuotaInfo` 在 Task 2/3 定义一次，Task 4 只引用同名符号。
- **Review Focus**：5 条全部落在 Task 2/3 的测试中。
- **Proportion**：本文约为 DESIGN.md 的 1.5 倍，主要是测试断言与命令，无逐行代码抄写。
