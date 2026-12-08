# dsh-free-model-router 开发者手册

> 面向：接手本项目的新会话 / 新开发者。目标：**读完这一篇就能开工**，不必重放几十轮对话。
> 状态基线：**P0 全部完成并已提交**（HEAD `6822f5b`）；**P1 已起步**——故障转移核心 + 适配器接线已落地并有单测，但尚未提交（工作区改动，见 §11）。
> 写入时间：2026-12-08。事实来源：本仓库源码 + `docs/P0-ACCEPTANCE.md` + 工作区 `handoff/HANDOFF.md`（均已实读核对）。

---

## 0. 30 秒接手版（先看这里）

| 问题 | 答案 |
|---|---|
| 这是什么 | DSH 插件，在基座 `dsh-deepseek-web-login` 之上做「CC Switch 式多供应商路由管理」的骨架 |
| 现在到哪了 | **P0 完成 + P1 推进**：P0 能列出路由、手动选中/启停、面板可见可点、落盘原子写、卸载可回滚；P1 故障转移核心已接进适配器，**第二个 provider（官方 DeepSeek API）已落地并接进 `getHandle`**；但**端到端真机切换未验证、额度还没接真数字、第二步通义千问未开工** |
| 代码在哪 | `E:\AI_Project\Deepseek Harness resource\19-dsh-free-model-router`（下称 `REPO`） |
| 工作树 | 干净（`git status --porcelain` 空），git 身份 `Frank2673 <Frank2673@users.noreply.github.com>` |
| 怎么验证 | `node scripts/build.mjs` → `node scripts/test-offline.mjs`（**沙箱内 85/87，2 条 spawn EPERM 是环境限制；脱离沙箱全绿**）→ `node tests/check-bundle.mjs` |
| 下一步做什么 | 读 §11「P1/P2 路线图」：官方 API provider 已接好，**下一步是第二步（通义千问免费网页登录态）**，以及**端到端真机切换验证**（主 provider 401 → 自动切官方 → 上下文重置） |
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
  node tests/check-bundle.mjs            # 产物核对
  ```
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
| 13 | 离线用例全绿 | **已验证（86/86，脱离沙箱，REAL_EXIT=0）**；沙箱内 84/86 的 2 条 FAIL 是 piped stdio 子进程捕获被沙箱拦截（`check-devtools` 的 `execFileSync`、`check-resume-after-restart` 的 `spawn`），非本次引入、非回归 |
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
  - ⚠️ 但**端到端真机切换仍未验证**（主 provider 401/额度耗尽 → 自动切官方 → 上下文正确重置）；
    完成度是「核心逻辑 + 接线 + 单测 + 产物守护」，不是「真机可用」。

**未完成（接着做）**：

1. **配置官方 API key（用户侧）**：代码已就位，但 key 要用户自己填到 `<DSH_HOME>/web-login/official-api.json`（`{"apiKey":"sk-...","model":"deepseek-chat"}`）。**绝不写进代码/日志**（沿用 `maskIdentifier` 底线）。没填 key 时官方 provider 抛 401 自动落网页版——不影响现有使用，但这条路由在填 key 前不会真出结果。
2. **跨供应商自动切换的端到端验证**：现在已有真实备用 provider（官方 API）可切，实测「主 provider 401/额度耗尽 → 自动切到备用 → 上下文正确重置」，补一条真机或可信桩件的验收记录。
3. **第二步：通义千问免费网页登录态**（用户 2026-12-08 拍板）：web 协议 + 登录态管理，独立大活；逆向难度取决于选哪家，通义已定。
4. **额度真实数字**：实现 `checkQuota` / `noteUsage`（`src/usage.ts` 的 `UsageEntry` 是基础），把面板的「未接入官方接口」换成真数字，**有官方 quota API 才显示官方口径，否则继续标「本地估算」**。
5. **多路由 priority 择优**：`Route.priority` 字段已存在但没人用。

### P2

6. `routes.json` 加 schema 版本号 + 迁移逻辑（当前 `normalizeRoutesState` 靠字段猜）。
7. 面板的 provider 分组 / 搜索 / 排序（CC Switch 式体验的完整形态）。

### 下个会话的标准开场

```bash
cd "E:/AI_Project/Deepseek Harness resource/19-dsh-free-model-router"
node scripts/build.mjs
node scripts/test-offline.mjs        # 脱离沙箱跑：86/86。沙箱内 84/86（check-devtools / check-resume 的子进程捕获被拦，环境限制非回归）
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
8. 顺手去修 `check-devtools.mjs` / `check-resume-after-restart.mjs` 的 spawn EPERM —— 那是沙箱拦 piped stdio 子进程捕获的环境限制，脱离沙箱两条都绿、全量 86/86，不是回归，别改测试代码。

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
