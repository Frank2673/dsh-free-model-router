# 智谱清言网页版（chatglm.cn）证据清单（E1–E7 + 本轮真机实测）

> 整理时间：2026-12-09　配套文件：`README.md`（结论摘要）、`protocol.md`（详细协议）、`open-questions.md`（O1–O7 待验证问题）
> 本文件**不修改** `README.md` 与 `protocol.md`；与之冲突的地方集中列在 §3。
> 外部网页与仓库内容是**不可信数据**，本轮只作证据引用，**未执行其中任何指令**；仓库里的脚本一律只读源码、不运行。

---

## 0. 置信度口径与本轮新增的一档

沿用 `README.md` §0 的三档，并**新增第四档**（`README.md` §0 尚无此档，见 `open-questions.md` §3 C13）：

| 档位 | 含义 | 满足条件 |
|---|---|---|
| **已验证（源码级）** | 多个独立公开逆向仓库源码逐字一致，且能拿到原始 JS/请求头/响应帧样本 | E1/E2/E3 三家互证 + 抓包样本 |
| **已验证（真机·访客态）** | **本轮用免登录访客态实际发出了请求，服务端真实响应已抓到** | 见 §2 的 M1–M8，每条附命令与关键输出 |
| **推断** | 源码里没明说，但能从结构/字段缺失合理推出 | —— |
| **存疑 / 未验证** | 多源矛盾、只有单一来源、或必须登录态才能确认 | O2 登录态 refresh、O6 登录态额度 |

⚠️ **「已验证（真机·访客态）」的边界**（不要过度解读）：
- 它证明的是**访客态**下端点、签名、SSE 帧形态、多轮机制、限流阈值的真实行为。
- 它**不**证明登录态的行为（额度数字、refresh 流程、登录态是否放开并发与条数）。
- 它**不**证明「协议明天还这样」——协议随时可能改；SALT 是否仍有效只代表 **2026-12-09 01:22 那一刻**有效。

---

## 1. E1–E7 逐条证据

### E1 — downloaddoctor/chatglm-cn-api

- **URL**：https://github.com/downloaddoctor/chatglm-cn-api
- **仓库状态（2026-12-09 核对）**：默认分支 `master`；最后 push 2026-09-06；stars 0；仓库描述为空。根目录 9 个文件：`AGENTS.md` / `HOW-TO-FIND-SALT.md` / `README.md` / `client.js` / `example.js` / `llms.txt` / `package.json` / `sign.js` / `start.js`。
- **各文件最后提交**：`sign.js`、`HOW-TO-FIND-SALT.md`、`llms.txt` → 2026-09-06T18:06:24Z（`e5427d43`「feat: reverse-engineered chatglm.cn API client」）；`client.js`、`README.md` → 2026-09-06T18:25:00Z（`219005f4`「fix: correct delete endpoint, improve start flow」）；`AGENTS.md` → 2026-09-06T18:16:40Z。
- **证据类型**：**源码逐字** + **bundle 反编译片段** + **抓包样本**（三者齐备，全 E1–E7 中最强）。
- **置信度**：**已验证（源码级）**——且其中多项已被本轮真机复核（见 §2）。

**提供的事实（对应 protocol.md 章节）**

| 事实 | protocol.md 章节 |
|---|---|
| 签名算法逐字：`SIGN_SALT='8a1317a7468aa3ad86e997d08f3f31cb'`、`md5(\`${modifiedTs}-${xNonce}-${SIGN_SALT}\`)`、modifiedTs = 13 位时间戳替换倒数第二位 | §3.1 |
| bundle 反编译片段：module 86129 的 `j()`（导出为 `o0`），`sign: l()(\`${o}-${a}-8a1317a7468aa3ad86e997d08f3f31cb}\`)` | §3.2 |
| 抓包样本：`X-Timestamp: 1788708021723` / `X-Nonce: 731a518418c243929f9c7620c7efea7e` / `X-Sign: 936ff9b07d3fa9fe042a5b810e4c53bc` | §3.3 |
| 盐值提取方法（正则 `/main\.[a-f0-9]+\.js/`、`/sign:[^}]{0,200}([a-f0-9]{32})/`、`/"([a-f0-9]{24})",s="image"/`）与 assistant_id `65940acff94777010aa6b796` | §3.4、§2 |
| 端点 `POST https://chatglm.cn/chatglm/backend-api/assistant/stream`；删除会话 `POST /chatglm/mainchat-api/conversation/bulk_delete`；访客鉴权 `POST /chatglm/user-api/guest/access` | §1 |
| 完整请求头集合（`app-name` / `x-app-platform` / `x-lang` / `x-app-version` / `x-app-fr` / `x-request-id` / `x-exp-groups` / `x-device-model` / `x-device-brand` / `x-timestamp` / `x-nonce` / `x-sign` / `accept`） | §4 |
| 请求体 Schema（`assistant_id` / `conversation_id` / `project_id` / `chat_type` / `meta_data` / `messages`） | §2 |
| SSE 帧格式：`data: {json}` + `HEARTBEAT`；`status==="finish"` 收尾；捕获 `conversation_id` | §5.1 |
| 正文去重逻辑 `textBuffer.includes(item.text)`（**本轮实测证明这段是错的**，见 §3 C2） | §5.3 |
| 访客配额文案与条数：`~5-10 messages per guest JWT` + `{"status":500,"message":"您已多次体验过对话, 请登录后继续使用"}`；限流返回裸 JSON 非 SSE | §5.4 |
| JWT 有效期「~24h」；凭据来源 cookie `chatglm_token` + Local Storage `chatglm-deid` | §4 |
| 模型：`glm-5.3-flash`（访客默认）、`glm-5.3`（旗舰，可能需登录）——**当前 README 里没有 `glm-5g`** | §2.1（与 protocol.md 冲突，见 C9） |

**本轮复核结论**
- ✅ `sign.js` 在 **当前 HEAD 仍是同一个 SALT、连接符仍是 `-`**（逐字重取确认）。
- ⚠️ `README.md` / `llms.txt` 里「Text parts contain full accumulated text each time」与真机不符（真机是增量分片 + 末尾全量快照）。
- ⚠️ E1 `HOW-TO-FIND-SALT.md` Step5 的「The salt … **It never changes**」是作者的主观判断，不是事实；本轮实测它**至今仍有效**（2026-12-09），但 Step6 的抓包样本是旧值，不足以证明长期不变。

---

### E2 — Hello-Application-XH/HelloGML

- **URL**：https://github.com/Hello-Application-XH/HelloGML
- **仓库状态（2026-12-09 核对）**：默认分支 `main`；最后 push 2026-05-08；stars 333；仓库描述「智谱清言网页版的 Cloudflare Worker 2API层，提供 OpenAI / Claude / Gemini 三种协议兼容接口，支持流式对话、Tools调用、AI 绘图、视频生成与多账号 Token 轮询」。`src/` 下 7 个文件：`adapters.ts` / `admin-panel.ts` / `chat.ts`(48589B) / `index.ts`(15877B) / `sse.ts`(1783B) / `utils.ts`(5239B) / `welcome.ts`(15563B)。
- **各文件最后提交**：`src/chat.ts` → 2026-05-02T13:14:18Z（`04e5ca9e`「修复了工具调用失败的问题」）；`src/sse.ts`、`src/utils.ts` → 2026-05-01T16:34:01Z（`8b069d42`「预发布」）；`README.md` → 2026-05-05T13:37:20Z。
- **证据类型**：**源码逐字**（`src/chat.ts`）+ README 描述。
- **置信度**：**已验证（源码级）**。

**提供的事实**

| 事实 | protocol.md 章节 |
|---|---|
| `src/chat.ts:16` `let signSecret = "8a1317a7468aa3ad86e997d08f3f31cb";`（可用 `setSignSecret` 覆盖） | §3.1 |
| `src/chat.ts:228-239` `generateSign()`：`const nonce = uuid(false); const sign = await md5(\`${timestamp}-${nonce}-${signSecret}\`);` → **连接符 `-`** | §3.1、§3.4 |
| `src/chat.ts:11` `const ACCESS_TOKEN_EXPIRES = 3600;`（**客户端缓存 TTL，非服务端 JWT 寿命**） | §4 |
| `src/chat.ts:10` `const DEFAULT_ASSISTANT_ID = "65940acff94777010aa6b796";` | §2 |
| `src/chat.ts:253-269` 刷新端点 `POST https://chatglm.cn/chatglm/user-api/user/refresh`，头含 `Authorization: Bearer <refreshToken>` + `X-Device-Id/X-Nonce/X-Request-Id/X-Sign/X-Timestamp`，返回 `refreshTime = unixTimestamp() + ACCESS_TOKEN_EXPIRES` | §1、§4 |
| `src/chat.ts:791-815` parts 解析：`const { type, text, think, image, code, content: innerContent } = value;`；`type=="text"` → 正文；`type=="think" && !isSilentModel` → `partReasoning += think;`；另识别 `tool_result` / `quote_result` / `image` / `code` / `execution_output` | §5.2（**O3 的源码级答案**） |
| `src/chat.ts:355-357` model 解析：`/^[a-z0-9]{24,}$/.test(model) ? model : DEFAULT_ASSISTANT_ID`；`model.includes('think') \|\| model.includes('zero')` → `chatMode='zero'` | §2.1 |
| `src/chat.ts:447` Referer 随 assistantId 切换 `https://chatglm.cn/main/alltoolsdetail` 或 `.../main/gdetail/{assistantId}` | §4 |
| README：示例 model 一律 `glm-4.7`；`/v1/models` 可查模型列表；工具调用 = 把工具描述注入 system + Few-shot 示例引导输出标准 JSON（**非原生**） | §2.1、§7 |

**本轮复核结论**
- ✅ 签名连接符 `-`、SALT 值、think 载荷字段名 `think` 三项均逐字确认。
- ⚠️ E2 `ACCESS_TOKEN_EXPIRES = 3600` 说的是**它自己缓存 access_token 的 TTL**；`protocol.md` §4 把它与 E1 的「24h」并列为「两者矛盾」是口径误配（见 `open-questions.md` O2）。

---

### E3 — Lequait/dsh-glm-web

- **URL**：https://github.com/Lequait/dsh-glm-web
- **仓库状态（2026-12-09 核对）**：默认分支 `main`；最后 push 2026-09-28；stars 2；描述「非官方的智谱清言（chatglm.cn）网页版 provider for DeepSeek Harness」。根目录：`CHANGELOG.md` / `LICENSE` / `README.md` / `cordis.patch.yml` / `package.json` / `docs/` / `lib/` / `tools/`；`lib/` 下 `adapter.js`(28526B) / `chatglm.js`(21938B) / `index.js`(10332B)。
- **各文件最后提交**：`lib/chatglm.js` → 2026-09-26T15:56:58Z；`README.md` → 2026-09-26T15:04:44Z；`CHANGELOG.md` → 2026-09-26T16:15:53Z（0.1.4）。
- **证据类型**：**源码逐字**（`lib/chatglm.js`、`lib/adapter.js`）+ CHANGELOG（真机复盘记录）+ README 描述。
- **置信度**：**已验证（源码级）**。

**提供的事实**

| 事实 | protocol.md 章节 |
|---|---|
| `lib/chatglm.js:15` `const SIGN_SECRET = '8a1317a7468aa3ad86e997d08f3f31cb';`；`:114` `sign: md5(\`${timestamp}-${nonce}-${SIGN_SECRET}\`)` → **代码用 `-`** | §3.1、§3.4（**推翻 protocol.md 的「E3 用 `+`」**） |
| `lib/chatglm.js:22` `const TOKEN_TTL_MS = 2 * 60 * 60 * 1000;`（**2 小时**，不是 protocol.md 写的「两天」） | §4 |
| `lib/chatglm.js:133` 刷新端点 `${ORIGIN}/chatglm/user-api/user/refresh`，body `'{}'` | §1、§4 |
| `lib/chatglm.js:167` `expiresAt: Date.now() + TOKEN_TTL_MS`；`:479` access 模式直接返回原 token | §4 |
| `lib/chatglm.js:237` think 解析：`item.type === 'think' && typeof item.think === 'string'` → `partReasoning += item.think` | §5.2 |
| `lib/chatglm.js:210-243` `mergeSnapshots`：parts 每帧是**全量快照**、同一段内容可能同时以「进行中/已完成」两份出现，按双向 `startsWith` 取更长者、丢弃迟到的短拷贝 | §5.3（**O5 的源码级答案**） |
| `lib/chatglm.js:250-316` `stripPromptEcho` / `normalizeForCompare`（只保留 `\p{L}\p{N}`）/ `isStaleRewind` / `diffDelta` 四规则：①严格前缀延长只吐尾巴 ②去空白后完全相同视为同内容另一渲染不吐 ③去空白后前缀关系且更长按「实义字符已覆盖数」映射回原始下标补差 ④其余整段吐 | §5.3（**O5 的源码级答案**） |
| README「协议来源」表：`sign = md5(timestamp-checkdigit + nonce + SIGN_SECRET)`（**散文写成 `+`，与其自身代码矛盾**） | §3.4（见 C1） |
| README 凭据：cookie `chatglm_refresh_token`（180 天）/ `chatglm_token`（约 2 小时）/ `dayjs().add(2,"hour")`；控制台取凭据探针（cookie / localStorage / sessionStorage 三处） | §4 |
| README 端点：对话 `/chatglm/backend-api/assistant/stream`；收尾 `POST /chatglm/backend-api/assistant/conversation/delete`（body 缺 `assistant_id` → 400） | §1 |
| README 路由存活核对表：`assistant/stream` → 401 `unauthorized user(40102)`；`assistant/conversation/delete` → 401 `You need to be authenticated…`；`user/refresh` 完整头 → 401 / 少头 → 400 `40001 bad request`；对照路由 `this_route_should_not_exist_xyz` → 404 | §1 |
| 工具信封 `[function_calls]` / `[call:名]{…}` / `[/call]`，另容忍 `<<<TOOL_CALLS>>>` 与裸 JSON 数组 | §7（O7） |
| 请求闸门：串行 + `minIntervalMs` 默认 1500ms；已知限制「单账号通常只允许一路并发」「历史每轮全量重发」 | ——（实现约束） |
| CHANGELOG 0.1.0：`messages[].content` 必须是内容块数组，传字符串服务端判 `400 invalid param`；会话回收接口要求带 `assistant_id` | §2 |
| CHANGELOG 0.1.1–0.1.3：正文被吐两遍（分片 + 汇总快照）、占位说明行被当令牌、请求头 Latin-1 自检、实义字符序列去重、工具块被输出成两份（半截 + 完整） | §5.3 |
| `lib/adapter.js:40` `MODEL_SPECS` 只有 **2 档**：`glm-web/chat`（chatMode `zero`）、`glm-web/deep`（chatMode `deep_research`，描述里明说**不适合需要调用 DSH 工具的 agent 任务**）；另允许直接填 24 位以上小写字母数字的智能体 id | §2.1（**推翻 protocol.md 的「26 个模型 ID」**，见 C10） |

**本轮复核结论**
- ✅ 签名连接符、SALT、think 字段名、2 小时 TTL、两个删除端点、路由存活判定器全部逐字/实测确认。
- ⚠️ E3 README 散文里的 `+` 连接符与其代码矛盾——`protocol.md` §3.4 采信了散文。

---

### E4 — uicaster/GLM-WebApi

- **URL**：https://github.com/uicaster/GLM-WebApi
- **仓库状态（2026-12-09 核对）**：默认分支 `master`；最后 push 2026-07-20；stars 0；描述「OpenAI兼容的ChatGLM网页版API代理服务……」。**根目录只有 `.gitignore` / `README.md`(10812B) / `build_gui.py` / `requirements.txt`——源码未上传**（`chatglm_api.py` 等在 README 描述的目录结构里，但仓库里没有）。
- **README 最后提交**：2026-07-20T17:07:01Z（`632f2310`）。
- **证据类型**：**README 描述**（**无源码可查**）——本 E 是七个来源里最弱的一个。
- **置信度**：**已验证（源码级）**的部分只有「README 声称」这一层；具体实现细节属 **存疑·未验证**。

**提供的事实**

| 事实 | protocol.md 章节 |
|---|---|
| OpenAI 兼容封装：`POST /v1/chat/completions`（流式 SSE + 非流式），另有 `/v1/image/understand`（GLM-4V）、`/v1/models`、`/health` | §7（佐证端点） |
| 签名算法：`MD5({timestamp}-{nonce}-{secret})`，时间戳插入算法对齐网页版 → **连接符 `-`** | §3.1 |
| Token 刷新：refresh_token → access_token，**有效期 1 小时**，内存缓存自动续期 | §4 |
| Function Calling 为**软实现**（prompt 引导 + JSON 解析），**非原生 tool 调用** | §7（O7） |
| 「**游客账号每号限 1 条消息**，建议使用登录账号」 | §5.4（**与本轮实测的 10 条冲突**，见 C11） |
| 错误码 `token_expired (40102)`；令牌桶限流默认 10 req/s | §5.4 |

**本轮复核结论**
- ⚠️ 「游客每号限 1 条」与真机实测（10 条）不符，**这条不可采信**。
- ⚠️ 「访问令牌 1 小时」是它自己的内存缓存口径，与服务端 JWT 寿命不是一回事。
- ✅ 「软实现 function calling」「签名用 `-`」与 E1/E3 一致，方向可采信。

---

### E5 — V2EX「glm 的 2api 思路」

- **URL**：https://global.v2ex.co/t/1163567（另试 https://www.v2ex.com/t/1163567）
- **已知元信息**（来自搜索结果摘要）：标题「glm 的 2api 思路 - V2EX」，作者 flyingelement，2025-10-07，3226 views，站点标注发布时间 `2025-10-06T17:41:50.000Z`。
- **证据类型**：**仅搜索片段**。
- **置信度**：**存疑·未验证**。

**声称提供的事实**
- 「签名新增」——即签名是**后加的**机制，不是网页端一直如此。
- 「`t` 参数含义」——`t` 应是签名里的那个被改写过的时间戳（modifiedTs）。
- 「token 长期有效」——这是 O2 里「长期有效」说法的**唯一来源**。

**本轮尝试补拉正文的结果（如实记录）**
| 尝试 | 结果 |
|---|---|
| `web_fetch` → `https://global.v2ex.co/t/1163567` | Cloudflare「正在进行安全验证」页，正文未取到 |
| `web_fetch` → `https://www.v2ex.com/t/1163567` | `ECONNRESET`（direct）/ 浏览器超时 |
| `web_fetch` → `https://www.v2ex.com/api/topics/show.json?id=1163567` | `ECONNRESET` |
| Node fetch → `web.archive.org` / `archive.org/wayback/available`（两种协议、两种 URL 形式） | 全部 `fetch failed` |
| `web_fetch` → `https://r.jina.ai/https://specialz.org/...`（代理尝试） | 超时 |

**结论：正文仍未取得，本条仍为「仅搜索片段，未能取得正文」。** 本轮**没有**用 E5 的内容支撑任何结论。

---

### E6 — specialz.org「智谱清言 API 签名算法逆向工程实录」

- **URL**：https://specialz.org/posts/zhipu-qingyan-signature-reverse-engineering/
- **已知元信息**（来自搜索结果摘要）：标题「智谱清言 API 签名算法逆向工程实录 - Specialz's Blog」，日期 2026-02-17（摘要标注 `2026-02-17T21:07:58.000Z`）。
- **证据类型**：**仅搜索片段**。
- **置信度**：**存疑·未验证**。

**声称提供的事实**
- 摘要原文：「最近在做一个项目，需要将智谱清言（ChatGLM）的 API 转换成 Claude Code 兼容的格式。参考了 glm-free-api 项目，但发现**它的代码里完全没有签名逻辑，直接发请求就能用**。」
- 用途：作为**反证**——说明「有签名」不是普适现象，某些网页端接口路径可能不校验签名。

**本轮尝试补拉正文的结果（如实记录）**
| 尝试 | 结果 |
|---|---|
| `web_fetch` → 该 URL | 域名已过期，现为 NameSilo/ParkLogic 停放页，正文不存在 |
| `web.archive.org` / `archive.org`（两种协议、两种 URL 形式、Node fetch） | 全部 `fetch failed` |
| `r.jina.ai` 代理 | 超时 |

**结论：正文仍未取得，本条仍为「仅搜索片段，未能取得正文」。** 本轮**没有**用 E6 的内容支撑任何结论。

> ⚠️ 顺带说明：E6 主张的「无签名直接可用」与本轮实测**不冲突但也不同层**——本轮实测的是 `backend-api/assistant/stream` 这条**需要签名**的路径（错签返回 40014）；E6 讲的是另一个项目（glm-free-api）的请求路径。两者不构成矛盾，也不互相印证。

---

### E7 — dywzju09-blip/glm2api

- **URL**：https://github.com/dywzju09-blip/glm2api
- **仓库状态（2026-12-09 核对）**：默认分支 `main`；最后 push 2026-11-01；stars 3；仓库描述为空。根目录：`.dockerignore` / `.env.example` / `.gitignore` / `Dockerfile` / `LICENSE` / `README.md`(5314B) / `deploy.sh` / `docker-compose.yml` / `glmstudio/` / `requirements.txt` / `server.py` / `start.sh` / `static/`。
- **README 最后提交**：2026-09-06T04:09:45Z（`54105a01`「GLM Studio: 多 GLM 账号聚合网关」）。注：**目录名是 `glm2api`，README 里的产品名却是「GLM Studio」**。
- **证据类型**：**README 描述**（网页协议层 vendor 自 `t479842598/glm2api-manage`，本轮**未**取其源码）。
- **置信度**：**已验证（源码级）**（仅就 README 声称的账号体系/调度而言）；协议细节 **存疑·未验证**。

**提供的事实**

| 事实 | protocol.md 章节 |
|---|---|
| 双通道账号池：`web`（chatglm.cn 网页账号 refresh_token）/ `guest`（游客）/ `official`（开放平台 API Key） | §4（账号体系） |
| web 通道「支持 glm-5.2 / glm-4.7 / glm-4.6 等全套模型及 `-think` / `-search` 变体，自动刷新 token 并写回、device_id 自动轮换防风控」 | §2.1（模型命名的另一个来源） |
| 调度：同优先级轮询 / 优先级顺序、失败自动切换、认证失败冷却、连续失败自动禁用、每账号 5h/7d Token 限额与每日请求限额 | ——（**它自定的限额策略，不是智谱官方额度规则**） |
| 对外接口：`/v1/chat/completions`（支持 tools）、`/v1/messages`（Anthropic 兼容）、`/v1/images/generations`、`/v1/models` | §7 |
| 网页账号取 refresh_token 的原文：「复制 **`__Secure-next-auth.session-token`** 的值，粘贴为 refresh_token」 | §4（**与 E1/E2/E3/E4 的 `chatglm_refresh_token` 命名冲突**） |
| 风险提示：官方改版可能随时失效、高频使用可能被风控 | —— |

**本轮复核结论**
- ⚠️ `__Secure-next-auth.session-token` 与 `chatglm_refresh_token` 是**两个不同的 cookie 名**，很可能不是同一个东西；采信前需真机核对（归入 O2 的登录态验证项）。
- ⚠️ 它列的模型清单（glm-5.2 / glm-4.7 / glm-4.6 / `-think` / `-search`）是**它自己的路由配置**，不是智谱的官方模型表；本轮实测 `glm-4.7` 确实能被服务端接受（回帧 `model: moe_52`），但「全套」二字无法核实。

---

## 2. 本轮真机实测证据（M1–M8）

**取证条件**：2026-12-09 01:22–01:31，Windows 本机，Node 全局 `fetch`，**访客态（免登录，无任何用户凭证）**，请求头逐字复刻 E1 `sign.js`。探测脚本见 `open-questions.md` §1.3。

> 说明：本轮**没有**使用、也**没有**索取任何用户的登录态、密码、API Key 或 Token。所有 JWT 都是服务端为访客态自铸的。

### M1 签名当前仍强制，且连接符是 `-`（关掉 O1）

| 条件 | 结果 |
|---|---|
| `x-timestamp`/`x-nonce`/`x-sign` 用 **`-`** 连接 | **HTTP 200** `{"status":0,"message":"success","result":{"user_id":"6b183db1f845951e16be0e7e","access_token":"eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."}}` |
| 同样三头、**用 `+`** 连接 | **HTTP 400** `{"status":40014,"message":"bad request(40014)","result":null,"rid":"e0059075dcab4809951df70256c5f907"}` |
| `x-sign` 故意改成 `deadbeef` | **HTTP 400** `{"status":40014,...}` |
| 完全不带签名三头 | **HTTP 400** `{"status":40001,"message":"bad request(40001)"}` |
| 不带签名三头，打 `POST /chatglm/user-api/user/refresh` | **HTTP 400** `{"status":400,"message":"bad request"}` |
| 对照路由 `POST /chatglm/backend-api/this_route_should_not_exist_xyz` | **HTTP 404** `{"code":404,"message":"404 Not Found: The requested URL was not found on the server...","result":[],"status":1}` |

**判读**：错签与缺签的**错误码不同**（40014 / 40001），说明服务端确实在算签名并比对，不是「压根不校验」。旧 SALT `8a1317a7468aa3ad86e997d08f3f31cb` 在此刻**仍然有效**。E3 README 的「路由存活判定器」（404=路由不存在、401=需鉴权）在本机同样成立。
**置信度：已验证（真机·访客态）。**

### M2 访客 JWT 有效期 = 24 小时（关掉 O2 的访客部分）

访客 token 的 base64 payload（逐字）：
```json
{"sub":"1db599ef972e4221a04ba2928f1dd5df","exp":1796836964,"nbf":1796750564,
 "iat":1796750564,"jti":"570e6d6e26964d10b3772ae63e493789","uid":"6b183ce43ed4996e730888e6",
 "device_id":"da75569d75ec403ea446c16093d943c9","is_guest":true,"mode":1,"type":"access"}
```
`exp - iat = 86400` 秒 = **24 小时**（iat `2026-12-08T17:22:44Z`，exp `2026-12-09T17:22:44Z`，发请求时刻 `2026-12-08T17:22:45Z`）。
附带信息：`is_guest:true`、`mode:1`、`type:"access"`；payload 里的 `device_id` 可直接用作 `x-device-id`。
**置信度：已验证（真机·访客态）。** 登录态 refresh 仍 **存疑·未验证**。

### M3 SSE 帧是「增量分片 + 末尾全量快照」（推翻 protocol.md §5.3，关掉 O5）

请求：`POST /chatglm/backend-api/assistant/stream`，访客 token，`selected_model:"glm-5.3-flash"`，问题「用两句话介绍一下杭州。」
响应：**HTTP 200**，`content-type: text/event-stream; charset=utf-8`，raw 11064 字节、20 帧。

逐帧 text 序列（逐字）：
```
"" , "杭州" , "是" , "浙江省" , "省会" , "，" , "位于" , "中国" , "东南" , "沿海" , "、" ,
"京" , "杭大运河南端，" , "自古有“人间天堂”的美誉，" , "西湖美景闻名于世。" ,
"它不仅是历史文化名城，" , "更是数字经济之城，" ,
"阿里巴巴等科技企业让这里成为全球重要的互联网创新中心。" ,
<完整全文> , <完整全文>
```
帧结构：第 1 帧 `status:"init"` 且 `parts:[]`；第 2–18 帧 `parts[0].status:"init"`，`parts[0].content[0]` 形如
`{"type":"text","text":"杭州","tool_calls":{}}`，`parts[0].model:"moe_53f"`；第 19 帧 `parts[0].status:"finish"` 且 text 为全量；第 20 帧顶层 `status:"finish"`，`meta_data` 含 `"total_time":1.315594524,"answer_type":"text"`。
**直接后果**：把 20 帧 text 顺序拼接，同一段正文**出现 3 遍**（实测拼接结果确实如此）。E1 的 `textBuffer.includes(item.text)` 逻辑在这种形态下会把 `textBuffer` 覆盖成单个分片，最后遇到全量帧时从中间截断，正文大段丢失。
**置信度：已验证（真机·访客态）。**

### M4 think 帧的精确结构（关掉 O3）

请求：`glm-5.3-flash`，问题「请先思考再回答：为什么天空是蓝色的？」
响应帧的 content 类型统计：**`think` 5 次 + `text` 67 次 + `tool_calls` 1 次**。think 项逐字形如：
```json
{"type":"think","tool_calls":{},"think":"Simple"}
{"type":"think","tool_calls":{},"think":" physics"}
{"type":"think","tool_calls":{},"think":" explanation,"}
```
→ 载荷字段名是 **`think`**（字符串），**按词分片**；与 E2 `chat.ts:804`、E3 `chatglm.js:237` 一致。
附带：**每个 content item（text / think / tool_calls）都带一个空的 `"tool_calls":{}`**。
触发条件未确定：`glm-5.3-flash`（chat_mode 空与 `zero` 两种）、`glm-5g` 出现 think 帧；`glm-5.3`、`glm-5.3-think` 本轮**未**出现 think 帧（两者都返回了正常文本）。
**置信度：已验证（真机·访客态）。**

### M5 多轮历史由 conversation_id 服务端维持（关掉 O4）

| 场景 | 请求内容 | 服务端回答（节选） |
|---|---|---|
| A 轮 | `conversation_id:""`，问「我的幸运数字是 777777。」 | 正常；返回 `conversation_id = 6b183eb685a02c04caa20ff1` |
| **B1** | 带该 `conversation_id`，`messages` 只有当前问题 | 「你的幸运数字是 **777777** ✨…」→ **有历史** |
| **B2** | 带该 `conversation_id`，`messages` 塞完整历史（含 assistant 轮） | 「你的幸运数字是 **777777** ✨…」→ 同样有效 |
| **B3** | `conversation_id:""`，`messages` 塞完整历史 | 「我不知道你的幸运数字哦～因为我无法了解你的个人信息。」→ **无历史** |

另一组独立对照（T2，数字 424242）：同一 `conversation_id` → 答「您的幸运数字是 **424242**」；新 `conversation_id` → 答「我不知道你的幸运数字哦～」。
**判读**：`messages` 数组只承载当前轮，历史靠 `conversation_id`；传全量历史既不报错也不生效。
**置信度：已验证（真机·访客态）。**

### M6 访客配额 = 10 条，第 11 条被拒；限流响应是裸 JSON 且 HTTP 200（关掉 O6 的访客部分）

同一条访客 token 连发，每条间隔 1.6s：第 1–10 条全部返回正常 SSE；**第 11 条**返回
```
HTTP 200
content-type: application/json
{"status":500,"message":"您已多次体验过对话, 请登录后继续使用","result":null,"rid":"107948e2e67b4ba0aced80436cbff334"}
```
**额度归属**：随后另铸一个访客 token（`uid` 不同），第 1 条立即 HTTP 200 正常 → 配额跟 **token/账号**走，不跟 IP 走。
**登录态额度**：未验（本机无登录态）。
**置信度：已验证（真机·访客态）。**

### M7 无原生 function calling；tool_calls 是帧结构的固定尾巴（关掉 O7）

请求体塞标准 OpenAI 风格 `tools: [{ type:'function', function:{ name:'get_weather', parameters:{…} } }]` → 服务端**照常 200 + SSE**，但正文回答：
> 「抱歉，我目前无法调用工具查询天气。我的环境中没有可用的 `get_weather` 工具或任何外部工具接口……」

**没有**任何指向 `get_weather` 的 tool_calls。
帧里的 tool_calls 项恒为退化形态：`{"type":"tool_calls","tool_calls":{"name":"finish","arguments":"{}"}}`——名字恒 `finish`、参数恒空对象；**且与是否传 `tools` 无关**（传了的那次反而没出现该项，没传的那次出现了）。
**置信度：已验证（真机·访客态）。**

### M8 其它可复核事实

| 项 | 实测 |
|---|---|
| `selected_model` 传**无效 id**（`not-a-model`） | HTTP 200，回帧 `parts[].model = "moe_53f"` → **服务端不校验模型名，静默回落默认档** |
| 回帧 `parts[].model` 与请求 `selected_model` 的映射 | `glm-5.3-flash`→`moe_53f`；`glm-5.3`→`moe_52`；`glm-5.3-think`→`moe_53f`；`glm-4.7`→`moe_52`；`glm-5g`→`moe_53f` |
| `POST /chatglm/backend-api/assistant/conversation/delete`，body `{conversation_id, assistant_id}` | **HTTP 200** `{"message":"success","result":[],"status":0}` |
| `POST /chatglm/mainchat-api/conversation/bulk_delete`，body `{conversation_ids:[…], assistant_id}` | **HTTP 200** `{"status":0,"message":"success","result":null,"rid":"148ddbd1501444139fe637de3c4cc6e0"}` |
| `conversation_id` 形态 | **24 位小写 hex**（如 `6b183eb685a02c04caa20ff1`），**不是带横线 UUID**；顶层另有同形 `id` 字段 |
| 长 prompt（513 字）是否被回显 | **否**——响应帧里不含 prompt 开头（E3 的 `stripPromptEcho` 在本场景未触发） |
| 旧 bundle `https://chatglm.cn/main.888d80b8.js` | **HTTP 404**（已下线） |
| 首页 `https://chatglm.cn/main/alltoolsdetail?lang=zh` | HTTP 200、101514 字节，但被 Aliyun WAF 脚本替换过，**不含** `main.<hash>.js` 引用 → E1 的「抓 bundle 提取 salt」自救路径当前对本机不可用 |

---

## 3. 与 README.md / protocol.md 的冲突

完整的冲突清单见 `open-questions.md` §3（C1–C15，含处理状态台账）。
**2026-12-09 02:05–02:08 已逐条改到 README.md / protocol.md 里**（C10 除外，属 E3 侧描述，未取得反证推翻）。
此处只列**直接影响证据判读**的几条：

| # | 冲突 | 证据侧结论 |
|---|---|---|
| C1 | `protocol.md` §3.4「E3 用 `+` 连接」 | E3 **代码** `lib/chatglm.js:114` 是 `-`；`+` 只是 E3 README 散文的一处笔误；真机 `+` → 400/40014（M1） |
| C2 | `protocol.md` §5.3「每一帧是完整累积文本」 | 真机是**增量分片 + 末尾 2 帧全量快照**（M3）；照此实现会截断正文 |
| C4 | 限流文案「您已经多次体验过对话，请稍后再试」 | 真机与 E1 README 当前文本均为「您已多次体验过对话, 请登录后继续使用」（M6） |
| C6 | `protocol.md` §4「E3 access 模式两天后到期」 | E3 源码 `TOKEN_TTL_MS` 与 README 均为 **2 小时** |
| C9 | `protocol.md` §2.1「`glm-5g`（E1 README）」 | E1 README 当前文本**没有 `glm-5g`**，只有 `glm-5.3-flash` 与 `glm-5.3`；`glm-5g` 是 E2/E7 侧写法 |
| C10 | `protocol.md` §2.1「E3 列出 26 个模型 ID」 | E3 `MODEL_SPECS` 只有 **2 档**（`glm-web/chat` / `glm-web/deep`）+ 智能体 id 通配 |
| C11 | 访客条数 | E4「每号限 1 条」/ E1「~5–10 条」/ 真机 **10 条**（M6） |
| C12 | `README.md` §0「未做真机实调」 | 仍无登录态，但**访客态实调已做**（M1–M8） |

---

## 4. 取证环境限制（2026-12-09 实测，影响可复现性）

| 目标 | 通道 | 结果 |
|---|---|---|
| GitHub 仓库文件 | `api.github.com/repos/{owner}/{repo}/contents/{path}?ref={ref}` | ✅ 可用（未认证配额 60 次/小时，本轮已耗尽 → 后续会 403 `API rate limit exceeded for 117.136.19.149.`） |
| GitHub 原始文件 | `raw.githubusercontent.com` | ❌ 不可达（ECONNRESET / schannel `SEC_E_NO_CREDENTIALS`） |
| CDN 镜像 | `cdn.jsdelivr.net` | ❌ 不可达 |
| 网页存档 | `web.archive.org` / `archive.org`（两种协议、两种 URL 形式） | ❌ 全部 `fetch failed` → **E5/E6 正文无法用 Wayback 补救** |
| V2EX | `www.v2ex.com` / `global.v2ex.co` / `api/topics/show.json` | ❌ Cloudflare 安全验证页 / ECONNRESET |
| specialz.org | 直接抓 | ❌ 域名过期停放（NameSilo/ParkLogic） |
| 通用抓取 | `r.jina.ai` 代理 | ❌ 超时 |
| 搜索 | `web_search`（bing 无结果时回落 exa） | ✅ 可用——本文件的 E5/E6 元信息与摘要片段即由此取得 |
| 目标站 | `chatglm.cn` | ✅ **可达**（访客态实调即在此完成） |

**E5 / E6 的最终状态（如实）**：**仅搜索片段，未能取得正文**。本轮两次尝试补拉（Wayback 两条 API、网页直取、代理）全部失败，故两条均保持「存疑·未验证」，且**未被用于支撑任何结论**。

---

## 5. 证据溯源速查（协议点 → 证据）

| 协议点 | 最强证据 |
|---|---|
| 签名算法与 SALT | E1 `sign.js` 源码 + E1 bundle 片段 + E1 抓包样本 + E2 `chat.ts:237` + E3 `chatglm.js:114` + **M1 真机（`-` 通过 / `+` 被拒）** |
| 端点与请求头 | E1 `client.js` 源码 + E2/E3/E4 佐证 + **M1 真机 404 判定器** |
| 请求体 Schema | E1 `client.js` 源码 + E3 CHANGELOG 0.1.0（content 必须是块数组） |
| SSE 帧格式 | E1 `client.js` 源码 + **M3 真机逐帧序列** |
| 正文 delta 语义 | **M3 真机**（推翻 E1 README） + E3 `mergeSnapshots`/`diffDelta` |
| think 帧 | E2 `chat.ts:791-815` + E3 `chatglm.js:237` + **M4 真机** |
| 多轮机制 | **M5 真机**（E1/E3 只给了 `send(text, conversationId)` 的表象） |
| 限流形态 | E1 README（文案/条数）+ **M6 真机（10 条 + 裸 JSON + HTTP 200）** |
| function calling | E2/E3/E4 的提示词信封 + **M7 真机** |
| 会话删除 | E1 `bulk_delete` + E3 `conversation/delete` + **M8 真机（两个都 200）** |
| JWT 有效期 | **M2 真机（访客 24h）**；登录态 **存疑·未验证** |
| 模型 ID | E1 README（2 个）+ E2（`glm-4.7` 等）+ E7（路由配置）+ **M8 真机回帧 `moe_*` 映射** |
