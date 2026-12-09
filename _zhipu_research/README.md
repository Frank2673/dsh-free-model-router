# 智谱清言网页版（chatglm.cn）协议调研 · 结论摘要

> 调研时间：2026-12-09　性质：**只读公开协议分析**（授权自用项目，用本人登录态驱动本地 agent）
> 目标：为 `19-dsh-free-model-router` 新增 `zhipu-web` provider 提供可落地证据。
> 对象：**chatglm.cn 网页版私有协议**，不是 open.bigmodel.cn 官方 API（后者已明确排除）。

> 🔴 **本文档已被真机实测部分推翻**（2026-12-09 同日）。下面凡是标 🔴 的行，都是被真机证据推翻的旧结论，
> 正确版本以本文档里的「真机修正」为准，逐条证据见 `evidence.md` 的 **M1–M8** 与 `open-questions.md` 的冲突清单。
> 实现侧已经落地：`src/zhipu-web.ts`（882 行）+ `tests/check-zhipu-web.mjs`（64 项）。

---

## 0. 置信度口径（先读这个，避免误读）

本目录所有结论的置信度分四档，含义严格如下：

| 档位 | 含义 | 本项目的实际情况 |
|---|---|---|
| **已验证（真机·访客态）** | 在本机对 chatglm.cn **实际发过请求**，拿到了响应 | ✅ M1–M8 已覆盖签名、帧形态、think 字段、配额、多轮归属。**仅访客态**（免登录自铸 JWT） |
| **已验证（源码级）** | 多个独立公开逆向仓库的**源码逐字一致**，且能拿到原始 JS/请求头/响应帧样本 | ✅ 达到 |
| **推断** | 源码里没有明说，但从结构/字段缺失合理推出 | 如"无原生 function calling" —— **已被真机 M7 确认** |
| **存疑 / 未验证** | 多源矛盾，或只有单一来源，或必须登录态才能确认 | 登录态 refresh 流程、登录态额度 |

🔴 **最重要的一句诚实话**：登录态相关的一切**至今仍未验证**（本机没有 `chatglm_refresh_token`，
凭证目录 `~/.dsh/credentials` 被安全网拦住）。但**访客态是真跑过的** —— 2026-12-09 在本机直连
chatglm.cn，用 `POST /chatglm/user-api/guest/access` 自铸 JWT，实测了签名、帧形态、think 通道、
配额、多轮归属。标「已验证（真机·访客态）」的条目**不等于"登录态也验证过"**。

---

## 1. 一句话结论表的证据强度

| 问题 | 结论 | 置信度 |
|---|---|---|
| 主域名 | `https://chatglm.cn`（网页版 BASE = `https://chatglm.cn/chatglm`） | 已验证（真机·访客态 + 源码级） |
| 聊天端点 | `POST https://chatglm.cn/chatglm/backend-api/assistant/stream` | 已验证（真机·访客态） |
| HTTP 方法 | `POST` | 已验证 |
| 协议类型 | **SSE**（`text/event-stream`，`data: {json}` 帧 + `HEARTBEAT` 心跳），**不是 WebSocket、不是 Connect RPC** | 已验证（真机·访客态） |
| 认证方式 | `Authorization: Bearer <JWT>`；JWT 来源①访客 `/chatglm/user-api/guest/access`，②cookie `chatglm_token` / `chatglm_refresh_token`，③`x-device-id`（=`chatglm-deid`） | 已验证（真机·访客态）；**访客 JWT 有效期 = 24 小时**（M2，读 payload `exp - iat = 86400`）；登录态有效期仍未验 |
| **是否签名** | **有签名且当前强制**。`x-timestamp` / `x-nonce` / `x-sign` 三头，`x-sign = MD5(modifiedTs + "-" + xNonce + "-" + SALT)`，SALT=`8a1317a7468aa3ad86e997d08f3f31cb` | **已验证（真机·访客态，M1）**：`-` → 200；`+` → 400/40014；错签 → 400/40014；缺签 → 400/40001（两种错码不同 ⇒ 服务端确实在算签名）。旧 SALT 此刻仍有效 |
| 原生 function calling | **无**。塞 OpenAI 风格 `tools` 后服务端照常 200+SSE，正文回「我目前无法调用工具」；帧里 `tool_calls` 项恒为退化形态 `{"name":"finish","arguments":"{}"}`，**且与是否传 tools 无关** | **已验证（真机·访客态，M7）** —— 原为"推断" |
| 关键请求头 | `app-name: chatglm`、`x-app-platform: pc`、`x-lang: zh`、`x-app-version: 0.0.1`、`x-app-fr: default`、`x-request-id`、`x-exp-groups`、`x-device-model`、`x-device-brand`、`accept: text/event-stream` | 已验证（源码级 + 真机可用） |
| 限流特征 | **访客配额 = 10 条，第 11 条被拒**；返回 `{"status":500,"message":"您已多次体验过对话, 请登录后继续使用"}`，**HTTP 仍是 200，响应是裸 JSON 不是 SSE**；配额跟 token 走（另铸一个访客 token 第 1 条即正常），不跟 IP 走 | **已验证（真机·访客态，M6）**；🔴 旧文案「您已经多次体验过对话，请稍后再试」与真实文案不符 |
| 正文帧形态 | **增量分片 + 末尾两帧全量快照**混合（不是"每帧全量"，也不是"纯增量"） | **已验证（真机·访客态，M3）** —— 🔴 推翻旧结论 |
| think 载荷字段名 | **`think`**（字符串），按词分片 | **已验证（真机·访客态，M4）** |
| 多轮历史归属 | **由 `conversation_id` 服务端维持**；`messages` 数组只承载当前轮，传全量历史不报错也不生效 | **已验证（真机·访客态，M5）** —— 🔴 推翻旧结论 |

---

## 2. 与 Kimi 实现的关键差异（给实现者）

| 维度 | Kimi（kimi-web.ts） | 智谱清言（本次调研） |
|---|---|---|
| 传输 | Connect RPC 二进制帧 `[1B flags][4B 大端长][JSON]` | **标准 SSE 文本帧** `data: {json}`（比 Kimi 简单） |
| 签名 | 无 | **有 MD5 三头签名**（新增工作量）；SALT 与连接符**都已做成配置项**（真机 M1 证明站点会换盐值/连接符，硬编码等于埋雷） |
| 正文解析 | `event.block.text.content`，靠 mask 分通道 | `parts[].content[]`，`type:"text"` 正文 / `type:"think"` 思考链（**载荷字段名是 `think`，不是 `text`**） |
| 文本累积 | `op=set`/`append` | 🔴 **增量分片 + 末尾两帧全量快照混合**（真机 M3）。既不是"每帧全量"也不是"纯增量" ⇒ 任何单条去重规则都会出错，实现用 `mergeZhipuChannel` 七态合并 |
| 多轮 | 无 messages 字段，压成一段文本 | 🔴 **`messages` 数组只承载当前轮，历史由 `conversation_id` 服务端维持**（真机 M5）。数组塞全量历史不报错也不生效 |
| 认证 | JWT + device/session id | Bearer JWT + x-device-id + 签名三头 |
| 心跳 | — | `data: HEARTBEAT` 必须跳过 |
| 限流文案 | — | `您已多次体验过对话, 请登录后继续使用`（真机逐字，HTTP 200 + 裸 JSON） |

---

## 3. 可直接落地的实现骨架（**已落地**，供后续维护者对照）

实现位置：`src/zhipu-web.ts`（882 行）；用例：`tests/check-zhipu-web.mjs`（64 项，全绿）。

1. 配置项：`zhipu-web.json`（cookies / accessToken / deviceId / assistantId / **signSalt** / **signSeparator** / model / baseUrl）。
2. 签名函数 `makeZhipuSign()`：见 `protocol.md` §3，**逐字复刻源码**；时间戳改倒数第二位做校验位。
   盐值与连接符**都从配置读** —— 站点换版本就换盐值，用户改配置即可自救，不用等我们发版。
3. 每次请求现取签名三头 + `crypto.randomUUID()` 去横线做 `x-request-id`。
4. POST `assistant/stream`，`Accept: text/event-stream`，body 见 `protocol.md` §2。
5. SSE 解析：按行读，`data:` 前缀 → JSON；跳过 `HEARTBEAT`；
   `status>=400` 的帧按文案分档（**额度判据必须排在鉴权判据前面** —— 限流文案同时含"多次/体验过"和"请登录"）；
   `parts[].content[]` 按 `type` 分流 `text` → 正文 / `think` → DSH reasoning 块
   （⚠️ 载荷字段名是 `think`，读 `text` 会把思考链整段丢掉）；
   正文喂给 `mergeZhipuChannel` 七态合并器，**不用社区那份 `includes()`**（真机 M3 证明它会吞字）；
   `status==="finish"` 收尾。`conversation_id` 捕获但**不用于续接**（见 §6）。
6. 能力声明：`caps.tools=false`（无原生 function calling，真机 M7 已确认；走 `protocol.ts` 的提示词注入）、
   `reasoningField=true`（有 think 通道，与 Kimi 的 false 不同）、`streaming=true`。
7. 默认关闭：`DSH_WEB_ZHIPU_WEB=1` 才启用（与现有网页版一致的风控谨慎策略）。

---

## 4. 证据来源（详见 evidence-*.md）

| 编号 | 来源 | 用途 |
|---|---|---|
| E1 | [downloaddoctor/chatglm-cn-api](https://github.com/downloaddoctor/chatglm-cn-api) | 主证据：README/sign.js/client.js/HOW-TO-FIND-SALT.md/llms.txt 全文 |
| E2 | [Hello-Application-XH/HelloGML](https://github.com/Hello-Application-XH/HelloGML) | 交叉验证签名机制，src/chat.ts/sse.ts |
| E3 | [Lequait/dsh-glm-web](https://github.com/Lequait/dsh-glm-web) | DSH 生态现成实现，token/限流/401/工具注入细节 |
| E4 | [uicaster/GLM-WebApi](https://github.com/uicaster/GLM-WebApi) | OpenAI 兼容封装，佐证端点 |
| E5 | [V2EX glm 2api 思路](https://global.v2ex.co/t/1163567) | 签名新增、t 参数含义、token 长期有效（正文被 Cloudflare 拦，仅搜索片段） |
| E6 | [specialz.org 签名逆向实录](https://specialz.org/posts/zhipu-qingyan-signature-reverse-engineering/) | 反证：称 glm-free-api 无签名直接可用（域名已过期，仅存搜索片段） |
| E7 | [dywzju09-blip/glm2api](https://github.com/dywzju09-blip/glm2api) | 多账号聚合网关，佐证账号体系 |

---

## 5. 是否足以实现 provider？

**结论：已实现并已在访客态真机跑通；登录态仍是未验的一格。**

- ✅ 实现落盘：`src/zhipu-web.ts`（882 行）+ `tests/check-zhipu-web.mjs`（64 项全绿）。
- ✅ **真机实调（访客态，2026-12-09）**：M1–M8 逐项实测，证据在 `evidence.md`。
  覆盖：签名连接符与盐值仍有效（M1）、访客 JWT 24 小时（M2）、**帧形态是增量分片 + 末尾全量快照**（M3）、
  **think 载荷字段名与按词分片**（M4）、**历史由 conversation_id 服务端维持**（M5）、
  **访客配额 10 条 / 第 11 条裸 JSON 限流**（M6）、**无原生 function calling**（M7）、模型回落与删除接口（M8）。
- ⚠️ **仍未验证**：登录态 `chatglm_refresh_token` 刷新流程、登录态额度与限流文案。
  本机没有登录态（凭证目录被安全网拦住），**这两格不能用访客态结论代替**。
- 取舍：SALT / assistantId / model / **signSeparator** 全部做成配置可覆盖，服务端换代时用户能自救，不必等发版；
  会话续接**刻意不做**（真机 M5 证明带 `conversation_id` 就有历史，但续接会往用户远端账号写会话）。

## 6. 会话续接：协议支持，但刻意不做

真机 M5 已证明：带上一轮的 `conversation_id` 再问，服务端会记得前文（答对了前一轮的数字）。
也就是说**协议层面完全支持续接**。我们仍然不做，理由与 Kimi 一致：续接会在用户远端账号里落会话记录，
属于"替用户做了没被要求的动作"；而 DSH 的 agent 场景里，多花一点 token 线性化历史更安全。
`conversation_id` 会被捕获并记进日志（便于用户自己排查），但**不写回配置、不用于下一轮**。
