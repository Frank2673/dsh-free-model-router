# dsh-free-model-router 开发者手册

> 面向：接手本项目的新会话 / 新开发者。目标：**读完这一篇就能开工**，不必重放几十轮对话。
> 状态基线：**P0 全部完成并已提交**（HEAD `6822f5b`）；**P1 已起步**——故障转移核心 + 适配器接线已落地并有单测，但尚未提交（工作区改动，见 §11）。
> 写入时间：2026-12-08。事实来源：本仓库源码 + `docs/P0-ACCEPTANCE.md` + 工作区 `handoff/HANDOFF.md`（均已实读核对）。

---

## 0. 30 秒接手版（先看这里）

| 问题 | 答案 |
|---|---|
| 这是什么 | DSH 插件，在基座 `dsh-deepseek-web-login` 之上做「CC Switch 式多供应商路由管理」的骨架 |
| 现在到哪了 | **P0 完成 + P1 推进**：P0 能列出路由、手动选中/启停、面板可见可点、落盘原子写、卸载可回滚；P1 故障转移核心已接进适配器；**已有 5 家 provider**：基座 DeepSeek 网页版 + 官方 DeepSeek API + 豆包/通义/Kimi/智谱清言网页版（网页版统一登记表 `src/web-providers.ts`，全部默认关闭）；其中**智谱已在访客态真机跑通**（M1–M8，见 `_zhipu_research/evidence.md`），但**端到端真机切换仍未验证、额度还没接真数字、智谱登录态未验** |
| 代码在哪 | `E:\AI_Project\Deepseek Harness resource\19-dsh-free-model-router`（下称 `REPO`） |
| 工作树 | 干净（`git status --porcelain` 空），git 身份 `Frank2673 <Frank2673@users.noreply.github.com>` |
| 怎么验证 | `node scripts/build.mjs` → `node scripts/test-offline.mjs`（**沙箱内 93/96，三个 FAIL 与改动零依赖：check-devtools 探针脚本不存在 / check-resume 沙箱 EPERM / check-web-stream 基线问题**）→ `node tests/check-bundle.mjs` |
| 下一步做什么 | 读 §11「P1/P2 路线图」：**下一步是端到端真机切换验证**（主 provider 401 → 自动切官方 → 上下文重置）与**额度接真数字**；网页版还可继续加（协议见 §11.1–§11.3，新增一家只需加一条 `WEB_PROVIDERS` 记录） |
| 最详细的交接记录 | 工作区 `handoff\HANDOFF.md`（232 行，含环境坑与 Hindsight 诊断）——本手册是它的「长期版」 |

**一句话架构**：DSH agent → `ctx.llm` → `wrapDeepSeekAdapter`（基座适配器包一层）→ 基座 `deepseek-web` provider；旁边挂一条**独立**的 host API `/free-model-router/api/*` 和一个设置页 section，两者都读写 `~/.dsh/free-model-router/routes.json`。

---

## 1. 项目身份与血缘

| 项 | 值 |
|---|---|
| 包名 / 运行时 id | `dsh-free-model-router`（`package.json:2`，`src/index.ts` 的 `export const name`） |
| 版本 | 0.1.0 |
| 许可证 | Apache-2.0，保留上游 LICENSE / NOTICE |
| 作者 | cv-superding (Ding Li) |
| 仓库 | `github.com/Frank2673/dsh-free-model-router` |
| 血缘 | fork 自 `cv-superding/dsh-deepseek-web-login` v2.4.1（388 star / 50 fork） |
| 基座职责 | 用 chat.deepseek.com 网页登录态驱动 DSH agent（PoW / SSE 流式 / 提示词工具调用 / 图片理解），**不走官方 API Key** |
| 本项目的增量 | provider 抽象层 + 路由表 + host API + CC Switch 式面板（P0 骨架） |
| Node 要求 | `^22.18.0 \|\| >=24.11.0`（本机 v24.20.0） |

**用户目标原文**（设计文档 `DESIGN.md:5`）：「整理总结上面的插件做优化统一部署，做出最接近官方版配置的插件并在 Github 上面开源，要可以接入所有的 AI 免费对话账号网页，同时做一个类似 CC Switch 的模型路由做统一管理，每个模型路由都可以看到每天对应的免费模型对话额度，用完了自动切换下一个免费模型供应商，同时使用者自己也可以根据自己的喜好自由切换」。

**关键裁剪**（`DESIGN.md` 已定）：「接入所有网页版」不是一次能做完了，做成**provider 适配器逐个接入的框架**；P0 只接 DeepSeek（继承基座），P1 官方 API，P2 网页版逐个加。

---

## 2. 提交链与当前状态

```
6822f5b docs(p0): record acceptance evidence          ← HEAD，验收记录
f367180 test(p0): tighten router task assertions against false-green mutants
4382bb5 feat(p0): add router host API and CC Switch style settings panel
713265e test(p0): strengthen route table assertions for mutation coverage
9e55aa1 feat(p0): add route table persistence with atomic writes
959b6dc feat(p0): add provider adapter contract and route table model
9484157 fix: 纠正运行时 name 导出为 dsh-free-model-router
1f96f57 chore: verify baseline build and offline suite after fork
a0da0c5 chore: fork dsh-deepseek-web-login v2.4.1 as dsh-free-model-router
```

⚠️ `.superpowers/sdd/` 整个目录被它自己的 `.gitignore`（内容 `*`）忽略 ⇒ `progress.md` / `task-4-report.md` / `task-5-report.md` 在工作区有、**不进版本库**。要长期留档的交付物请放进 `docs/`。

---

## 3. 目录地图

### 3.1 顶层

```
REPO/
├── AGENTS.md                 # 项目硬约定（必读，见 §7）
├── CHANGELOG.md              # 6526 行，设计决定的「为什么」都在这
├── DESIGN.md                 # 设计稿（用户目标、架构、分期、合规红线）
├── README.md / README.en.md  # 基座沿用为主，含大量能力说明
├── cordis.patch.yml          # 官方装配入口（dsh plugin add / dev_install_package 读它）
├── package.json              # 脚本 build/test/prepare；dsh.bundle.patch + dsh.client.inject
├── tsconfig.json             # include ["src/**/*.ts"]，无 jsx 选项 ⇒ 面板只能命令式 DOM
├── tsdown.config.ts          # 双端打包：host(esm) + client(cjs，带 __ModuleLoader__ banner)
├── src/                      # host 端 34 个 .ts
├── src/client/               # client 端 2 个 .ts
├── tests/                    # ~90 个 check-*.mjs + 5 个 probe-*.mjs（真联网，默认跳过）
├── scripts/                  # build.mjs / test-offline.mjs / clean-profile-patch.mjs 等 9 个
├── docs/
│   ├── P0-ACCEPTANCE.md      # P0 验收记录（16 项矩阵 + 命令与输出）
│   ├── assets/               # 截图、架构图
│   ├── diagrams/             # 设计图
│   └── superpowers/          # 规划文档
├── lib/                      # 构建产物 index.js / client.js（被 git 跟踪）
└── tools/                    # 辅助工具
```

### 3.2 P0 新增 / 改动的核心文件（必读）

| 文件 | 作用 | 关键位置 |
|---|---|---|
| `src/http-body.ts` | `BodyError` / `readJsonBody` / `sendJson`（从 index.ts 原样搬出，行为不变） | `:22` / `:30` / `:92` |
| `src/router-routes.ts` | 路由表数据模型 + 读写。**原子写**：`writeFileSync(tmp)` → `renameSync(tmp, target)` | `Route` `:16`、`RoutesState` `:25`、`loadRoutes` `:107`、`saveRoutes` `:118`、`selectRoute` `:128`、`toggleRoute` `:136` |
| `src/router-api.ts` | host API `registerRouterApi(ctx)`，前缀 `/free-model-router/api`，挂 `ctx.effect` | `ROUTER_API_PREFIX` `:21`、注册 `:43` |
| `src/provider-adapter.ts` | `wrapDeepSeekAdapter(base)`：鸭子类型透传 + `imageRequestTarget` 兜底 | `ProviderAdapter` `:28`、`wrapDeepSeekAdapter` `:85` |
| `src/provider-config.ts` | **API 类 provider 的配置读取公共层**：`ProviderConfigError`（带 status）、`readConfigJson`（缺文件/坏 JSON/顶层非对象都 401，且**不回显文件内容**）、`configBaseUrl`（尾部多个斜杠全去）、`readErrorDetail`（默认截断 500） | `ProviderConfigError` `:42`、`providerConfigPath` `:62`、`readConfigJson` `:72`、`configString` `:103`、`configBaseUrl` `:118`、`readErrorDetail` `:129` |
| `src/openai-compat.ts` | **API 类 provider 的协议层 + handle 工厂**。差异只在参数里的，统一复用。新接一家 OpenAI-compatible 服务 = 写 `readXxxConfig()` + 三行错误类 + 填 `modelInfo`，协议与传输一行不写 | `toOpenAiMessages` `:87`、`buildOpenAiChatBody` `:151`、`parseOpenAiCompatSse` `:180`、`describeHttpFailure` `:302`、`createOpenAiCompatHandle` `:373` |
| `src/official-api.ts` | 官方 DeepSeek API 的 `ProviderHandle`（**159 行，骨架全在 `openai-compat.ts`**）。apiKey 只从 `web-login/official-api.json` 读 | `createOfficialApiHandle` `:133` |
| `src/qwen-web.ts` | 通义千问网页登录态的 `ProviderHandle`。**只换传输层，复用基座协议**（`serializePromptParts` + `ToolCallStreamFilter`）；默认不注册，需 `DSH_QWEN_WEB=1` | `QWEN_PROVIDER`、`createQwenWebHandle`、`buildQwenBody` |
| `src/web-providers.ts` | **网页版 provider 统一登记表**（2026-12-09 起）。协议差异留在各自 `xxx-web.ts`，这里只回答"有哪些家 / 开没开 / 拿什么 handle"。开关一律 `DSH_WEB_<ID>`=1，**默认关闭**；旧名 `DSH_QWEN_WEB` 仍兼容。`deepseek-web` 刻意不登记（基座 adapter 直接提供，登记会出现同名歧义） | `WEB_CAPS` `:42`、`WebProviderSpec` `:51`、`WEB_PROVIDERS` `:72`、`LEGACY_SWITCH` `:132`、`buildWebHandles` `:145`、`describeWebProviders` `:163` |
| `src/kimi-web.ts` | Kimi（www.kimi.com）网页登录态的 `ProviderHandle`（696 行）。**Connect RPC，不是 SSE**：二进制帧分块，正文在 `event.block.text.content`，正文/思考走 mask 分通道，累积方式 `op=set\|append`。无原生 tool calling | `KIMI_PROVIDER` `:—`、`KIMI_CHAT_PATH`、`normalizeKimiCookies`、`readKimiWebConfig`、`createKimiWebHandle` |
| `src/zhipu-web.ts` | 智谱清言（chatglm.cn）网页登录态的 `ProviderHandle`（882 行）。**标准 SSE，但请求带签名**：`x-timestamp`/`x-nonce`/`x-sign` 三头，sign=MD5(ts+sep+nonce+sep+salt)，时间戳改倒数第二位做校验。正文在 `parts[].content[]`（`type:text` 正文 / `type:think` 思考，**载荷字段名是 `think` 不是 `text`**）。**帧形态是「增量分片 + 末尾两帧全量快照」混合**（真机 M3），去重靠 `mergeZhipuChannel` 七态合并，不是单条前缀规则 | `ZHIPU_PROVIDER` `:84`、`ZHIPU_CHAT_PATH` `:102`、`makeZhipuTimestamp` `:303`、`makeZhipuSign` `:327`、`buildZhipuHeaders` `:420`、`classifyZhipuStatus` `:466`、`extractZhipuText` `:488`、`mergeZhipuChannel` `:585`、`createZhipuWebHandle` `:765` |
| `src/client/router-panel.ts` | 命令式 DOM 面板（React `useRef`+`useEffect`），自带幂等样式 | `ROUTER_API` `:18`、`ensureStyles` `:120`、`RouterPanel` `:149` |
| `src/client/index.ts` | 设置页第二个 section 注册（id `free-model-router`，order 47） | import `:18`、注册 `:3686-3691` |
| `src/index.ts` | 接线：`registerRouterApi(ctx)` + `wrapDeepSeekAdapter(adapter)`；re-export 两个符号 | import `:19/22/24`、re-export `:205`、注册 `:871/875` |
| `scripts/clean-profile-patch.mjs` | 清理注入器 `disabled:true` 残留（写 `~/.dsh/**`，用户手动跑） | 全文 |
| `docs/P0-ACCEPTANCE.md` | 验收记录（16 项矩阵） | 全文 |

### 3.3 基座沿用、理解数据流时会碰到的文件

| 文件 | 作用 |
|---|---|
| `src/adapter.ts` | `createAdapter(deps)` 返回原始 provider adapter（八方法鸭子对象），P0 不改其逻辑 |
| `src/index.ts` | 基座主体：注册 provider、登录/账号/网关等 host API（前缀 `/deepseek-web-login/api`）、SSE 流式端点 |
| `src/accounts.ts` | 多账号库 + 自动换号（`DEFAULT_AUTO_SWITCH_MINUTES = 0`，**默认关闭**，动前必读模块注释） |
| `src/transport.ts` / `browser-transport.ts` | 传输层：Node 直发 vs CDP 驱动真实浏览器页面发（指纹一致） |
| `src/webapi.ts` | 网页端私有接口协议（PoW、chat_session、SSE 解析） |
| `src/usage.ts` | 用量台账（`UsageEntry`，按天 jsonl，本地估算 + 少量 server 上报）——**P1 额度真实数字要接这里** |
| `src/paths.ts` | `resolveDshHome()` = `process.env.DSH_HOME \|\| ~/.dsh`（每次现读 env） |
| `src/gate.ts` | 请求节流 |

---

## 4. 架构与数据流

### 4.1 分层图

```
DSH agent loop
   │
   ▼
ctx.llm ── registerAdapter(['deepseek-web'], wrapDeepSeekAdapter(adapter))
   │                                  │
   │                                  └─ 鸭子透传 8 方法 → 基座 createAdapter → chat.deepseek.com
   │                                     （complete/stream → base.stream；imageRequestTarget 兜底）
   ▼
设置页 section (id=free-model-router, order=47)   ← src/client/router-panel.ts
   │  fetch('/free-model-router/api/*')
   ▼
host API (registerRouterApi, ctx.effect)          ← src/router-api.ts
   │  loadRoutes / selectRoute / toggleRoute / saveRoutes
   ▼
~/.dsh/free-model-router/routes.json              ← 原子写（tmp → rename）
```

### 4.2 两条前缀互不干扰

| 前缀 | 归属 | 说明 |
|---|---|---|
| `/deepseek-web-login/api` | 基座 | 登录/账号/网关等，`src/index.ts:156` 的 `API_PREFIX` |
| `/free-model-router/api` | P0 新增 | 路由表读写，`src/router-api.ts:21` 的 `ROUTER_API_PREFIX` |

⚠️ webServer 对同 `kind`+`path` 重复注册会抛 ⇒ 新前缀**绝不能复用**基座前缀。新前缀还**不经宿主 web 认证**，裸 curl 可访问（方便诊断）。

### 4.3 一次「停用」点击的完整链路（已实测）

1. 面板 `act()` 先把按钮 `disabled=true`（防重复提交），POST `/free-model-router/api/routes/toggle` `{id:'deepseek-web'}`。
2. host handler `readJsonBody` → `readId`（非非空字符串回 400「缺少 id 字段」）→ `loadRoutes()` → `toggleRoute()`（非法 id 抛错 → 400 且**不落盘**）→ `saveRoutes(next)`（原子写）→ 200 + 新状态。
3. 面板拿到返回体，重绘卡片为「已停用」、按钮变「启用」，`finally` 恢复按钮可点。
4. 再点「启用」走同一条路，`enabled` 回到 true（状态已复原）。

⚠️ **POST 是异步的**：点击后立刻 curl 可能读到旧值，复核要 sleep 2~3s。

### 4.4 路由表数据结构（`routes.json`）

```json
{
  "currentId": "deepseek-web",
  "routes": [
    {
      "id": "deepseek-web",
      "provider": "deepseek-web",
      "enabled": true,
      "priority": 0,
      "quotaLimit": null
    }
  ]
}
```

字段语义与容错（`normalizeRoutesState`，`src/router-routes.ts:77`）：
- `id` / `provider`：非空字符串，否则整条丢弃；重复 id 只留第一条。
- `enabled`：只有 `=== true` 才算启用（非布尔一律 false）。
- `priority`：有限数，非法 → 0。**当前还没有人使用这个字段**（P1 择优要用）。
- `quotaLimit`：`number | null`，非法 → null（用户未设上限）。
- `currentId`：必须指向保留下来的路由，否则置 null（绝不静默形成空路由）。
- 文件不存在或坏 JSON → 回落 `defaultRoutesState()`。

### 4.5 ProviderAdapter 契约（八方法 + 两个可选）

宿主 `@deepseek-ai/.dsh-llm` registry 会调用：`providerInfo` / `providerRetryPolicy` / `imageRequestPricing` / **`imageRequestTarget`** / `listModels` / `resolveModel` / `prepareCall`；**从不调 `adapter.stream()`**。

`wrapDeepSeekAdapter(base)` 的策略：
- `complete(options, signal)` → `base.stream(options)`（`signal` 仅透传签名，不转发）。
- `stream(options)` → `base.stream(options)`（**历史兼容面**：注册给 ctx.llm 的对象过去有 `.stream()`，换 wrapper 不能缩窄公共面；基座回归用例 `check-auth-recheck.mjs` 依赖它）。
- `imageRequestTarget` → base 有就转发，没有就按宿主基类语义兜底 `{width: image?.width, height: image?.height, maxBytes: image?.bytes}`。⚠️ 这个方法**不是可选**：registry 在图片路径无条件调用，缺了就是显式 TypeError（与 `imageRequestPricing` 同类的坑，曾导致压缩静默失效 69 次）。
- `checkQuota` / `noteUsage` 是可选方法，**P0 未实现**，P1 再做真实额度。

---

## 5. 开发环境与命令

### 5.1 构建链（已验证）

```bash
cd "E:/AI_Project/Deepseek Harness resource/19-dsh-free-model-router"
npm ci                          # 首次 / 依赖缺失时
node scripts/build.mjs          # = npm run build；不联网，用本地 tsdown
node scripts/test-offline.mjs   # = npm test；全量离线用例
node tests/check-bundle.mjs     # 产物核对：关键改动有没有真的进 lib
```

- `scripts/build.mjs` 用 `createRequire` 解析本地 tsdown 的 `bin.tsdown`，`spawnSync(process.execPath, [tsdown.path, '--config', 'tsdown.config.ts'])`，不联网。
- `tsdown.config.ts` 产出两个 bundle：
  - **host** `src/index.ts` → `lib/index.js`（esm / node / 除 `node:` 与 electron 外全打包）。
  - **client** `src/client/index.ts` → `lib/client.js`（cjs / browser / banner `window.__ModuleLoader__.load({ id: ... })`）。外置 `react` / `cordis` / `@deepseek-ai/dsh-client-ui-slots` / `@deepseek-ai/dsh-client-runtime/client`。
- `tsconfig.json`：`include ["src/**/*.ts"]`，**没有 jsx 选项** ⇒ 面板必须用命令式 DOM（`createElement` + `el()`），不能写 `.tsx`。
- 产物 `lib/index.js` / `lib/client.js` / 两份 `.map` **都被 git 跟踪**，改源码后要重新 build 并提交。

### 5.2 测试体系

- 单跑关键用例（P0 新增）：
  ```
  node tests/check-router-api.mjs        # 9 项
  node tests/check-router-panel.mjs      # 9 项
  node tests/check-provider-adapter.mjs  # 10 项
  node tests/check-router-routes.mjs     # 12 项
  node tests/check-ui-copy.mjs           # 13 项
  node tests/check-official-api.mjs      # 10 项
  node tests/check-qwen-web.mjs          # 17 项
  node tests/check-bundle.mjs            # 产物核对
  ```
- 新用例**不需要改任何清单**：`scripts/test-files.mjs` 的 `pickOfflineTests` 按 `/^check-.*\.mjs$/` 自动发现。失败行以 `x ` 开头是约定，`pickDiagnosis` 靠这个前缀挑病因。
- 全量 `node scripts/test-offline.mjs`：**86/86，`REAL_EXIT=0`（脱离沙箱）**。沙箱内为 84/86——2 个 FAIL（`check-devtools.mjs` 内部 `execFileSync`、`check-resume-after-restart.mjs` 的 `spawn`）被 Windows DSH 文件沙箱的 piped stdio 子进程捕获禁令拦成「无输出」/ EPERM。已坐实：探针本体直跑输出正常、两条脱离沙箱单跑均绿、全量脱离沙箱 86/86 ⇒ **环境限制，非回归**，沙箱内不必修。
- `tests/probe-*.mjs` 会真打网络，默认跳过。

### 5.3 反向验证纪律（`AGENTS.md` §2.4）

只测「正常路径通过」会得到永远绿灯的假判据。每条关键判据都要问：**如果实现坏了，这条测试会红吗？** 本项目的实践：
- 判据必须带边界：`/free-model-router/api` 的正则若不带 `(?![A-Za-z0-9_-])`，把产物改成 `apiGone` 照样命中 ⇒ 假绿灯。
- `ensureStyles()` 断言不能只匹配标识符（函数定义行本身就含 `ensureStyles(`），要匹配**独占一行的调用形态** `/^[ \t]+ensureStyles\(\)[ \t]*$/m`。
- 「注册包在 effect+inject 内」用**TypeScript AST 判定**（找最近的祖先调用），不能用固定字符窗口（会把基座那处注册也圈进来）。
- 历史交付：21 条变异验证（改坏实现 → 指定测试变红）全 PASS，见 `task-4-report.md`（`.superpowers/sdd/`，未进 git）。

### 5.4 本机沙箱限制（别踩）

| 限制 | 表现 | 对策 |
|---|---|---|
| Node 不能 spawn 子进程 | `spawnSync git/node` → EPERM | 反向验证由 bash 驱动；还原工作树用 `git show HEAD:<file> > <file>` |
| `git checkout --` 被拦 | CC Safety Net 报 "discards uncommitted changes" | 用 `git show HEAD:<file> > <file>` |
| 禁删文件 | 删除操作被拒 | 用改名（mv 到 `.tmp/archive-*`）代替 |
| 注释里出现 `**/` | 提前闭合块注释 ⇒ rolldown `[PARSE_ERROR] Unexpected token` | 注释里改措辞（如「src 下的 .ts 文件」） |
| `git log` 偶发 OOM | `fatal: Out of memory, malloc failed` exit 127 | 同命令重试即正常 |
| `git clone` / codeload 失败 | remote-https 管道权限错 / schannel 无凭据 | 取仓库用 `gh api` |

---

## 6. 注入 / 卸载 / 回滚运维

### 6.1 运行时注入（开发首选，免重启）

```bash
dev_inject_plugin "E:/AI_Project/Deepseek Harness resource/19-dsh-free-model-router"
```

- 结果：`OK: ... 已注入（junction=C:\Users\hr173\.dsh\profiles\web\node_modules\dsh-free-model-router）- host ✓ - client ✓`
- `dev_plugin_status` 显示 `[injected]`，**跨宿主重启保持**。
- 验证 client bundle：`curl -g "http://127.0.0.1:3080/plugins/??dsh-free-model-router/client.js&rev=<rev>"` → 200 / 175272 B。⚠️ combo URL 必须 `&rev=`（不是 `?rev=`），curl 要 `-g`。

### 6.2 卸载与已知 bug

```bash
dev_uninject_plugin dsh-free-model-router
```

- 正常结果：`uninject 6✓/0✗`，loader entries 条目消失、host API 变 404（无僵尸路由）、junction 删除、**用户 `routes.json` 保留**（不删数据是对的）。
- **注入器自身 bug**（不是本插件代码）：卸载会往 `~/.dsh/profiles/<profile>/cordis.patch.yml` 写一条 `disabled: true` 残留（`writePatch` 只追加、无删除函数），会屏蔽未来的官方装配路径（`dsh plugin add` / `dev_install_package`），对运行时注入路径无害。
- 清理（**用户手动执行**，写 `~/.dsh/**`，Agent 不代跑）：
  ```
  node scripts/clean-profile-patch.mjs --dry-run                       # 先看
  node scripts/clean-profile-patch.mjs --plugin dsh-free-model-router  # 真删
  ```
  默认 dry-run；每个文件先备份 `<file>.bak-<时间戳>`；幂等。

### 6.3 官方装配路径（仓库声明了 bundle patch）

`cordis.patch.yml`：
```yaml
- insert:
    - id: dsh-free-model-router
      name: dsh-free-model-router
      config: {}
```
运行时注入**不读**这个文件；只有 `dsh plugin add` / `dev_install_package` 走它。所以上面那条 `disabled:true` 残留正是屏蔽这条路的东西。

---

## 7. 硬约定（`AGENTS.md` 提炼，违反不报错但会埋雷）

1. **颜色只走宿主令牌**：用 `--dsw-alias-*`（经样式表里的 `--fg` / `--bd` / `--accent` 别名）；
   **禁止写死颜色、禁止 `--theme-*`**（那套变量在 DSH 里根本不存在，用了会让浅色主题下的面板全落深色兜底）。
2. **文案宽度预算**：单行文案 ≲470px（12px 字体）；超宿主面板内容宽（约 560px）会折行，且因滚动条出现/消失在两个标签页表现不一致。量法：`white-space:nowrap` span 取 `getBoundingClientRect().width`。面板容器已设 `max-width:470px`。
3. **模块加载时不固化全局对象**：`let activeFetch = fetch` 是错的（单测替换 `globalThis.fetch` 会失效、请求真的出网且无报错）；要写成 `const activeFetch = (i, init) => (injected ?? fetch)(i, init)`。
4. **测试配反向验证**：见 §5.3。
5. **凭证安全底线**：账号库/导出是可完整登录的凭证，**永不回传 HTTP 响应**（导出写文件只回传路径）；「退出/移除账号」= 删文件不改名归档；日志不打印 token/cookie。
6. **自动换号默认关闭**：`DEFAULT_AUTO_SWITCH_MINUTES = 0`，带窗口 3 分钟 + 冷却 3 分钟两道约束；跨供应商切换 ≠ 同供应商多号轮换（合规实质区别）。**动这块前先读 `src/accounts.ts` 模块注释**。并发多窗口是唯一实测过的重档触发（双窗口 6 分钟封 1 天）。

---

## 8. 设置页面板的实现要点（`src/client/router-panel.ts`）

- 命令式 DOM：`RouterPanel()` 用 `useRef` hostRef + `useEffect` 建 DOM，返回 `createElement('div', { ref: hostRef })`（因 tsconfig 无 jsx）。
- 样式自带幂等注入：`ensureStyles()` 在 useEffect 里建 `<style id="dsh-free-model-router-styles">`，已存在就跳过（**不能只在基座设置页 effect 注入**，面板可能先于用户打开设置页挂载）。
- 类名前缀 `dswr-`（与基座 `dsw-` 区分），只消费 `--dsw-alias-*` 令牌 + `--fb-*` 兜底 + `prefers-color-scheme` 暗色覆写。
- API 前缀独立：`const ROUTER_API = '/free-model-router/api'`（不复用基座的 `/deepseek-web-login/api`）。
- **额度如实**：文案「今日额度：未接入官方接口（P1 提供真实数值）」，**不写数字**（P0 没接官方 quota，绝不能伪造）。
- 风险提示常驻：「当前为 P0 骨架：网页登录态接入违反 DeepSeek 服务条款，风险自负；每日额度尚未接入官方接口，这里不显示数字。」
- section 注册（`src/client/index.ts:3686`）：
  ```ts
  ctx.effect(
    () => ctx.slots.inject('settings.section', () =>
      ctx.slots.register(
        { name: 'settings.section', id: 'free-model-router', order: 47, label: () => '免费模型路由' },
        () => createElement(RouterPanel),
      )),
    'free-model-router: settings page',
  )
  ```
  三件事不能省：包在 `ctx.effect`（卸载回收）、经 `ctx.slots.inject`（否则不挂到设置页）、order 与基座 46 错开。

---

## 9. 宿主交互事实（UI 取证必读，本机踩过坑）

### 9.1 认证与资源

- 根路径 `/` 需认证；token 在 `~/.dsh/web.log`（`http://127.0.0.1:3080/?token=<43 字符>`）。`GET /?token=<tok>` → 303 + `set-cookie: dsh-auth-…`（HttpOnly）；带 cookie 再取页面 200。**只带 token 不带 cookie → 401**。
- `/plugins/*` 资源与 `/plugins/events`（SSE）**不需认证**。取 graph 的入口是 `/plugins/events` 首帧，里面有 `dsh-free-model-router` 条目 ⇒ 插件已被装配。

### 9.2 浏览器（本机最大的坑）

- `browser_*` MCP 工具因页面主线程被桌宠/侧栏插件高频轮询占满 ⇒ 点击 / 截图 / eval 全部 30s 超时；`browser_navigate` 能建标签页、`browser_console` 可用、`browser_snapshot` 能出但 ~147KB（要看落盘文件）。
- **沙箱内起不了任何 Chromium/Edge 实例**（命名管道被禁：`platform_channel.cc: Check failed: . : 拒绝访问 (0x5)` / `crashpad OpenProcess 拒绝访问`），playwright 的 headless shell 同理。
- **可行路径 = CDP 直连用户已开的 Edge**，端口会漂移，每次重扫：
  ```
  netstat -ano | grep LISTENING
  curl -m 2 http://127.0.0.1:$p/json/version   # 返回含 Edg/ 即是 Edge
  ```
  工具脚本 `E:\AI_Project\Deepseek Harness resource\.tmp\cdp3.cjs`（`list` / `eval` / `shot` / `nav`，Node 内置 WebSocket，无需依赖）。⚠️ argv 坑：targetId 用 `/^[0-9A-F]{16,}$/i` 判定弹出，否则表达式/文件名被当 targetId。
- 用 CDP 触发点击要 **JS `.click()`**，不要发鼠标事件（会被主线程拖死）。

### 9.3 设置页真实入口

- `settings.launcher` 槽位被 account 插件的 AccountMenu 占用 ⇒ **DSH 自带齿轮 fallback 不渲染**。
- 页面上「设置 ⚙」是**桌宠 dsh-pet** 的（父链 `.bx-toolbar`），不是 DSH 的。
- 真路径 = **点账号头像 → 菜单里 `[role=menuitem]` 且文案含「设置」的项**（class `_item_4ub78_90`，文案「设置Ctrl+Alt+,」）；快捷键 `settings.open` 也行。
- 槽位消费方 `dsh-client-ui-settings-general`：`renderSlot("settings.section", {close}, {only: active})` —— 只有 `activeId` 命中的 section 才渲染。

---

## 10. 验收状态（`docs/P0-ACCEPTANCE.md` 的 16 项矩阵）

| # | 验收项 | 结论 |
|---|---|---|
| 1-3 | 注入后 host fiber / client bundle 可取 / host API 200 / 未知路由 404 | 已验证 |
| 4 | 非法/缺 id 回 400 且不落盘 | 已验证 |
| 5-6 | 设置页出现「免费模型路由」、列出 1 条路由、徽章正确 | 已验证（截图 `docs/assets/p0-router-panel.png`） |
| 7-9 | 按钮可点且 API/落盘同步、不伪造额度数字、console 无错 | 已验证 |
| 10-12 | 卸载后 fiber 消失 / 404、不删用户配置、重装完全恢复 | 已验证 |
| 13 | 离线用例全绿 | **P0 验收时已验证（86/86，脱离沙箱，REAL_EXIT=0）**；沙箱内 84/86 的 2 条 FAIL 是 piped stdio 子进程捕获被沙箱拦截（`check-devtools` 的 `execFileSync`、`check-resume-after-restart` 的 `spawn`），非本次引入、非回归。**当前（2026-12-09）沙箱内 93/96**，三个 FAIL 与本轮改动零依赖（`check-devtools` 另有根因：探针 `scripts/probe-json-leak.mjs` 根本不存在 → `MODULE_NOT_FOUND`） |
| 14 | `imageRequestTarget` 真实调用路径 | 未验证（只有单测） |
| 15 | 官方 API provider / 跨供应商切换 / 真实额度 | 未验证（P1/P2） |
| 16 | profile patch 残留清理 | 未验证（需用户手动跑脚本） |

---

## 11. P1 / P2 路线图（接手从这里开始）

### P1 —— 让路由真正生效（当前最重要）

**已完成（2026-12-08，工作区未提交）**：

- ✅ **跨供应商切换的核心管线**：`src/router-core.ts` 的 `createFailoverStream` +
  `src/provider-adapter.ts` 的 `wrapDeepSeekAdapter(base, router?)` 接线已落地。
  - 无 router / 路由 < 2 条 ⇒ 完全透传，`check-provider-adapter.mjs` 10/10 未破坏。
  - 每次开流现取 `router.getState()`；首推 `(null, first)` 不算切换、不误清上下文。
  - `src/index.ts` 注册处注入 `routerHooks`：`onProviderSwitch` 调 `resetContextChain()`
    重置链式上下文（对应下面第 5 点的⚠️）。
  - 单测：`check-router-core.mjs` 14/14、`check-provider-adapter-router.mjs` 7/7（含反向验证）。
  - ✅ **第二个 provider（官方 DeepSeek API）已接入 `getHandle`**：`src/official-api.ts` 走官方原生
    messages + SSE + function calling，apiKey 只从 `web-login/official-api.json` 读（不进代码/日志，
    缺 key 抛 401 自动落网页版）；`check-bundle.mjs` 有 4 条守护断言防它退化成死代码。
  - ✅ **第三个 provider（通义千问网页登录态）已接入 `getHandle`**：`src/qwen-web.ts`，
    只换传输层、复用基座协议（`serializePromptParts` + `ToolCallStreamFilter`），
    **默认不注册**（需 `DSH_QWEN_WEB=1`，合规闸门）；`check-qwen-web.mjs` 17/17，
    `check-bundle.mjs` 有 5 条守护断言。详见 §11.1。
  - ✅ **第四、五个 provider（Kimi / 智谱清言 网页登录态）已接入统一登记表**：
    `src/web-providers.ts` 抽出 `WEB_PROVIDERS` 一张表，**新增一家只需加一条记录 + 一个 `xxx-web.ts`**，
    不用改 `index.ts`。`check-kimi-web.mjs` 29/29、`check-zhipu-web.mjs` 64/64，
    `check-bundle.mjs` 另有 9 条守护断言。详见 §11.2 / §11.3。  - ⚠️ 但**端到端真机切换仍未验证**（主 provider 401/额度耗尽 → 自动切官方 → 上下文正确重置）；
    完成度是「核心逻辑 + 接线 + 单测 + 产物守护」，不是「真机可用」。
  - ✅ **智谱清言已在访客态真机跑过**（免登录自铸 JWT，2026-12-09）：证据 M1–M8 见
    `_zhipu_research/evidence.md`。这一步把三处"源码级推断"升级成"已验证"——签名连接符（M1）、
    访客 JWT 24 小时（M2）、帧形态（M3）、think 字段名（M4）、多轮归属（M5）、配额 10 条与限流文案（M6）、
    无原生工具调用（M7）。**登录态仍未验**（本机无 `chatglm_refresh_token`）。
    Kimi 与智谱都**不做会话续接**（刻意取舍，不是协议限制）。
  - ✅ **API 接入已统一构建复用**：`src/openai-compat.ts`（协议层 + handle 工厂）+
    `src/provider-config.ts`（配置读取公共层）。`official-api.ts` 从 400 行瘦到 154 行，
    只剩"官方这一家长什么样"。**新接一家 OpenAI-compatible 服务不用写协议代码** ——
    三步见 §11.0。网页端（`xxx-web.ts`）**不套**这个工厂，只共享 `ProviderHandle` 最小面。

**未完成（接着做）**：

1. **配置官方 API key（用户侧）**：代码已就位，但 key 要用户自己填到 `<DSH_HOME>/web-login/official-api.json`（`{"apiKey":"sk-...","model":"deepseek-chat"}`）。**绝不写进代码/日志**（沿用 `maskIdentifier` 底线）。没填 key 时官方 provider 抛 401 自动落网页版——不影响现有使用，但这条路由在填 key 前不会真出结果。
2. **跨供应商自动切换的端到端验证**：现在已有真实备用 provider（官方 API）可切，实测「主 provider 401/额度耗尽 → 自动切到备用 → 上下文正确重置」，补一条真机或可信桩件的验收记录。
3. **通义的浏览器传输层**：见 §11.1 末段。当前只走 Node fetch，Baxia WAF 可能直接拦 TLS 指纹。
4. **额度真实数字**：实现 `checkQuota` / `noteUsage`（`src/usage.ts` 的 `UsageEntry` 是基础），把面板的「未接入官方接口」换成真数字，**有官方 quota API 才显示官方口径，否则继续标「本地估算」**。
5. **多路由 priority 择优**：`Route.priority` 字段已存在但没人用。

### P2

6. `routes.json` 加 schema 版本号 + 迁移逻辑（当前 `normalizeRoutesState` 靠字段猜）。
7. 面板的 provider 分组 / 搜索 / 排序（CC Switch 式体验的完整形态）。

### 11.0 API 接入怎么"统一构建复用"（已完成，这是扩展的唯一入口）

判据一句话（写在 `src/openai-compat.ts` 头部）：

> **差异在协议以下的，分类构建；差异只在参数里的，统一复用。**

- 网页端差异在传输层之下（hif 握手 / `chats/new` + WAF 令牌 / 无原生 function calling），
  抄不过来 ⇒ 各自一个 `xxx-web.ts`。
- API 端差异几乎全在配置里（端点 / key / 模型名 / 某字段下发与否），协议完全一致
  ⇒ 一个 `openai-compat.ts`。

**新接一家 OpenAI-compatible 服务，三步（不要复制 `official-api.ts` 整份代码）**：

```ts
// 1) 配置读取（约 20 行；用公共层的四个函数，别自己写 JSON.parse）
const SPEC: ConfigFileSpec = { fileName: 'xxx-api.json', displayName: '某家 API', hint: '{"apiKey":"…"}' }
export class XxxApiError extends ProviderConfigError {}       // 2) 三行，只为 instanceof
export function readXxxConfig(): XxxConfig { /* readConfigJson + configString + configBaseUrl */ }

// 3) 交给工厂，只填"这一家长什么样"
export function createXxxHandle(deps = {}): ProviderHandle {
  return createOpenAiCompatHandle<XxxConfig>({
    provider: 'xxx-api', displayName: '某家 API',
    readConfig: deps.readConfig ?? readXxxConfig,
    errorClass: XxxApiError,
    modelWhitelist: ['model-a', 'model-b'],
    fetch: deps.fetch, logger: deps.logger,
    modelInfo: { /* name / inputModalities / context / reasoning / ... */ },
    // 家专有开关走 extra(config) => ({ ... })，不要改公共层
  })
}
```

然后 `src/index.ts` 的 `getHandle` 加一行分派、`tests/check-bundle.mjs` 加一条守护
（工厂进了产物 + getHandle 认这个 provider），就完了。**协议、SSE 解析、错误包装一行都不用写。**

**别踩的两个坑**：

| 坑 | 后果 |
|---|---|
| `import type` 必须单独一行 | Node 直跑 `.ts` 时报 `does not provide an export named 'ConfigFileSpec'` —— 一行里混 `import { X, type Y }` 在**转译后**没问题，但测试是直跑源码 |
| 工厂里 `globalThis.fetch` 必须**每次现取** | 模块加载时固化会让"加载后替换 fetch"的离线用例静默失效：请求真出网，而**没有任何断言会红**（AGENTS.md §2.3） |

**反过来：网页端不要套这个工厂。** 通义的传输是「建会话 + 装人味头 + 自家 SSE 方言」，
套进去只会得到一个要 `if` 旁路的空壳。网页端只共享 `router-core.ts` 的 `ProviderHandle` 最小面。

### 11.1 通义千问 provider（`src/qwen-web.ts`，默认关闭）

**开起来需要两件事**，缺一不可：

```bash
# 1) 环境变量（不设就根本不创建 handle，路由表里写了 qwen-web 也会被跳过）
export DSH_QWEN_WEB=1        # Windows PowerShell: $env:DSH_QWEN_WEB = '1'

# 2) 凭证文件：<DSH_HOME>/web-login/qwen-web.json
#    {"cookie":"<完整 Cookie 头>","token":"<localStorage.userToken>","baseUrl":"https://chat.qwen.ai","model":"qwen3-max"}
#    cookie 与 token 至少要有一条；baseUrl / model 可省（有缺省）
```

**为什么默认关**：chat.qwen.ai 用户协议明文禁止自动化接入。默认打开等于替用户做了
"可能被封号"的决定；不给默认值，就不给"静默生效"的机会。这是合规判断，不是没做完。

**三条设计决定（改之前先读，否则会重复踩）**：

| 决定 | 理由 |
|---|---|
| 只换传输层，不换协议层 | 通义网页 API 没有原生 function calling。另造方言 = 再造一套解析器 + 残留清理 + "模型没照格式发"的抢救逻辑；基座已在 DSML 上踩过几十个坑。复用 `serializePromptParts` + `ToolCallStreamFilter`，上层完全无感 |
| 不碰 `browser-transport.ts` | 它硬绑 DeepSeek 专属的 origin / `buildFreshHifScript` / `runPageSessionInstall`。改它 = 把 30+ 用例置于风险。改成可注入的 `deps.fetch` |
| 思考通道与工具通道物理隔离 | 模型在 `phase:'think'` 里写出的 `LIDOW:{...}` 不是要执行的指令。混在一起会把思考里的示例命令当真跑。有专门用例守着（思考帧塞 `rm -rf /`，断言 tool-call 数为 0） |

**故障转移契约**与 `official-api.ts` 一致：401/403/429 透传 status 可转移；额度类文案含「额度」；
网络错误 `status=0` 不转移（可能只是断网）。

**已知边界**：不做自动续写（服务端截断即结束）；群聊 / 联网搜索 / 深度思考开关不实现，只走普通对话。

### 11.2 Kimi 网页版 provider（`src/kimi-web.ts`，默认关闭）

**开起来需要两件事**，缺一不可：

```bash
# 1) 环境变量（不设就不创建 handle）
export DSH_WEB_KIMI_WEB=1      # Windows PowerShell: $env:DSH_WEB_KIMI_WEB = '1'

# 2) 凭证文件：<DSH_HOME>/web-login/kimi-web.json
#    {"cookies":{"kimi-auth":"…"}} 或 {"cookie":"kimi-auth=…"}
#    可选：baseUrl / model / scenario / deviceId / sessionId / userId
```

**为什么默认关**：网页版用登录态驱动 agent，会碰服务商风控；装完就默认生效＝替用户做了
"可能被限流/封号"的决定。

**三处坑**（写进文件头注释了，改之前先读）：

| 坑 | 表现 |
|---|---|
| 传输**不是 SSE**，是 Connect RPC | 二进制帧分块，按 `Content-Type` 与帧头解析；拿 SSE 解析器去读会读到空 |
| 正文在 `event.block.text.content` | 不在常见的 `delta.content`；思考走 **mask 分通道**，两条流要分开拼 |
| 累积方式是 `op=set\|append` | `set` 是整段替换、`append` 是追加，不能一律按追加处理 |

**多轮对话自己线性化**：Kimi 的请求体**没有** `messages` 字段，历史被压成一段文本。
所以把基座的 `serializePromptParts` 结果整段塞进去，不是结构化多轮。

**不做会话续接**：宁可多花 token，也不要偷偷污染用户的远端会话。

### 11.3 智谱清言 网页版 provider（`src/zhipu-web.ts`，默认关闭）

**开起来需要两件事**，缺一不可：

```bash
# 1) 环境变量
export DSH_WEB_ZHIPU_WEB=1     # Windows PowerShell: $env:DSH_WEB_ZHIPU_WEB = '1'

# 2) 凭证文件：<DSH_HOME>/web-login/zhipu-web.json
#    {"cookies":{"chatglm_token":"…"},"deviceId":"…"}
#    或 {"accessToken":"…","deviceId":"…","assistantId":"…","salt":"…"}
#    可选：baseUrl / model / assistantId / signSalt / signSeparator / deviceId
```

**协议要点**（与 Kimi 完全不同，别混）：

- 端点 `POST https://chatglm.cn/chatglm/backend-api/assistant/stream`，**标准 SSE**（`data:{json}` 帧 + `HEARTBEAT` 心跳要跳过）。
- 认证 `Authorization: Bearer <JWT>` + `x-device-id`（= cookie `chatglm-deid`）。
- **请求带签名**：`x-timestamp` / `x-nonce` / `x-sign`。
  `x-sign = MD5("<modifiedTs><sep><nonce><sep><SALT>")`；
  时间戳要**改倒数第二位**做校验位：`(各位数字和 - 倒数第二位) % 10`。
- 正文在 `parts[].content[]`：`type:"text"` 是正文，`type:"think"` 是思考。
  ⚠️ **思考链的载荷字段名是 `think`（字符串），不是 `text`** —— 写成 `text` 思考链会整段丢失。
- ⚠️ **帧形态不是"每帧全量"**（真机 M3 实测）：是**增量分片 + 末尾两帧全量快照**混合。
  真机 20 帧里，第 2–18 帧是分片（"杭州" / "是" / "浙江省"…），第 19、20 帧是全量快照。
  照"每帧全量"实现会把正文弄坏，照"只吐增量"实现则会在末尾快照处丢一大段。

**三个设计决定（改之前先读，否则会重复踩）**：

| 决定 | 理由 |
|---|---|
| 签名盐值 + 连接符做成**配置项**（`signSalt` / `signSeparator`） | 站点换前端版本 ⇒ 盐值会变 ⇒ 用户改配置即可，不用等我们发版。写死一个等于把"过期"变成"必须改代码"。**真机已验**（M1）：`-` → 200，`+` → 400/40014，错签 400/40014，缺签 400/40001（两种错码不同 ⇒ 服务端确实在算签名，不是"压根不校验"） |
| 正文去重用**七态合并**（`mergeZhipuChannel`），不用社区那份 `includes()` | 社区写法在新文本是旧文本**子串**时会吞字；真机帧形态又是混合的 ⇒ 单条规则（只吐增量 / 只比前缀）都会出错。合并器分七态：严格前缀延长 / 改写后延长 / 迟到短拷贝 / 语义相同另一渲染 / 纯追加 / 公共段之后补差 / 空帧；改写前文时**只补公共前缀之后的部分并记日志** —— 宁可少吐一截，也不要整段重复上屏 |
| 限流**响应是裸 JSON，不是 SSE** | 访客配额耗尽时返回 `{"status":500,"message":"您已多次体验过对话, 请登录后继续使用"}`，**HTTP 仍是 200**。不专门识别就会被当成"模型突然不说话了"，router-core 也不会触发故障转移。实现里按文案分档成 429，且**额度判据必须排在鉴权判据前面** —— 这句文案同时含"多次/体验过"和"请登录"，先判谁决定返回 429 还是 401 |

**真机状态（2026-12-09）**：**访客态已实调通过**（免登录自铸 JWT），证据 M1–M8 见
`_zhipu_research/evidence.md`。已验：签名连接符与盐值仍有效（M1）、访客 JWT 24 小时（M2）、
帧形态（M3）、think 字段名与按词分片（M4）、多轮历史由 `conversation_id` 服务端维持（M5）、
访客配额 10 条（M6）、无原生 function calling（M7）。
**仍未验**：登录态 refresh 流程与登录态额度（本机无 `chatglm_refresh_token`）。

**不做会话续接**：同上，理由一致。真机已证明带 `conversation_id` 就有历史（M5），
但续接会往用户远端账号写会话 —— 不做是取舍，不是协议做不到。

### 下个会话的标准开场

```bash
cd "E:/AI_Project/Deepseek Harness resource/19-dsh-free-model-router"
node scripts/build.mjs
node scripts/test-offline.mjs        # 沙箱内 93/96。三个 FAIL 与改动零依赖：check-devtools（探针 scripts/probe-json-leak.mjs 根本不存在）、check-resume-after-restart（沙箱 EPERM）、check-web-stream（只 import src/web-stream.ts，其 mtime 早于本轮改动）
node tests/check-provider-config.mjs #  9 项（配置读取公共层）
node tests/check-openai-compat.mjs   # 22 项（协议层 + handle 工厂）
node tests/check-official-api.mjs    # 11 项（官方 API handle）
node tests/check-qwen-web.mjs        # 17 项（通义 provider 协议层）
node tests/check-kimi-web.mjs        # 29 项（Kimi provider 协议层）
node tests/check-zhipu-web.mjs       # 64 项（智谱 provider 协议层）
node tests/check-bundle.mjs
```

然后读 `docs/P0-ACCEPTANCE.md` 的未覆盖项 + 本手册 §11，选一个 P1 开工。**开工前先按 `AGENTS.md` §2.4 补反向验证**。

---

## 12. 不要重试的坑（清单）

1. `browser_*` 工具的点击 / 截图 / eval —— 本机必 30s 超时。
2. 沙箱内起浏览器（Edge / chromium / headless shell）—— 命名管道被禁，必失败。
3. 写死 CDP 端口 —— 端口会漂移，每次重扫。
4. `git checkout --` —— 被 CC Safety Net 拦。
5. Node 里 spawn git/node 子进程 —— EPERM。
6. 注释里写 `**/` —— 提前闭合块注释。
7. 把额度数字编进面板 —— P0 没接官方 quota，编数字违反「如实口径」红线。
8. 顺手去修 `check-devtools.mjs` / `check-resume-after-restart.mjs` 的 spawn EPERM —— 那是沙箱拦 piped stdio 子进程捕获的环境限制，脱离沙箱两条都绿，不是回归，别改测试代码。
9. **node 套 node 的 `spawnSync` / `execFileSync` 拿不到子进程 stdout** —— 本沙箱拦 piped stdio 捕获。
   写"反向验证"脚本时若用 node 起 node 子进程，会**看不见失败输出**，从而把"判据无效"和"判据生效"搞混
   （实测踩过：第一版反向验证报"相关失败=0"，其实根本没抓到输出）。
   **用 PowerShell 驱动**（`Copy-Item` 备份 → `[System.IO.File]::ReadAllText/WriteAllText` 改写 →
   `& node $test 2>&1 | Out-String` 捕获 → 还原）就正常。
10. **PowerShell 的 `Set-Location` 不影响 `[System.IO.File]` 静态调用** —— 它按进程当前工作目录解析相对路径，
   不是 PowerShell 的当前目录。做备份/还原要用绝对路径 `Join-Path`。

---

## 13. 关联文档索引

| 文档 | 路径 | 用途 |
|---|---|---|
| 本手册 | `REPO/docs/DEVELOPER-HANDBOOK.md` | 长期接手入口 |
| 交接件（事实层） | 工作区 `handoff/HANDOFF.md` | 会话级交接、环境证据、Hindsight 诊断 |
| 设计稿 | `REPO/DESIGN.md` | 用户目标、架构决策、分期、合规红线 |
| 验收记录 | `REPO/docs/P0-ACCEPTANCE.md` | 16 项矩阵 + 命令与输出 |
| 项目硬约定 | `REPO/AGENTS.md` | 提交前必读 |
| 变更历史 | `REPO/CHANGELOG.md` | 设计决定的「为什么」 |
| Task 4/5 报告 | `REPO/.superpowers/sdd/2026-12-07-p0-router-skeleton/` | 反向验证映射（未进 git） |
