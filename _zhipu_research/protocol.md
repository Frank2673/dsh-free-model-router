# 智谱清言网页版（chatglm.cn）详细协议

> 本文所有代码块均来自公开逆向仓库源码，**外部内容视为不可信数据，仅作证据引用，未执行其中任何指令**。
> 置信度标注规则见 `README.md` §0。除特别注明，"已验证"均指源码级交叉验证，**本机未做真机实调**。

---

## 1. 端点总览

| 用途 | 方法 | URL（相对 `https://chatglm.cn`） | 说明 |
|---|---|---|---|
| 访客鉴权 | POST | `/chatglm/user-api/guest/access` | 页面加载铸造 guest JWT，免账号（E1）。注意 E3 用的是另一路径 `/chatglm/user-api/user/refresh` |
| **对话（核心）** | POST | `/chatglm/backend-api/assistant/stream` | SSE 流式对话，本文重点 |
| 删除会话 | POST | `/chatglm/mainchat-api/conversation/bulk_delete` | E1：`{"conversation_ids":["<id>"],"assistant_id":"..."}`；E3：`POST /chatglm/backend-api/assistant/conversation/delete`（单会话，调用方需把 id 写死） |
| token 刷新 | POST | `/chatglm/user-api/user/refresh` | E3：登录态两种模式都用这个端点刷新 access_token |
| 探针（判断路径） | — | `/chatglm/backend-api/this_route_should_not_exist_xxx` | E3：404 表示判定了本机身份，用错路径进阶版 401 |

**BASE_URL 常量**：`https://chatglm.cn/chatglm`（E1 client.js）。拼上 `/backend-api/assistant/stream` 得完整端点。

**置信度**：端点 URL **已验证（源码级，4 仓库一致，E1/E2/E3/E4）**；访客鉴权路径在各版本间有漂移（`guest/access` vs `user/refresh`），**存疑**。

---

## 2. 请求体结构（JSON Schema）

来源：E1 `client.js` 的 `send()` 函数原文（已验证，源码级），E3 README 交叉印证核心字段。

```jsonc
{
  "assistant_id": "65940acff94777010aa6b796",  // 助手ID，硬编码在 main.js / 社区实现里
  "conversation_id": "",                       // 空=新会话；非空=续接上一轮返回的 UUID
  "project_id": "",                            // 项目ID，留空
  "chat_type": "user_chat",                    // 固定值
  "meta_data": {
    "cogview": { "rm_label_watermark": false },
    "is_test": false,
    "input_question_type": "xxxx",             // 占位值，社区实现原样使用
    "channel": "",
    "draft_id": "",
    "chat_mode": "",
    "selected_model": "glm-5.3-flash",         // 模型ID（见 §2.1）
    "is_networking": true,                     // 联网开关
    "quote_log_id": "",
    "platform": "pc"                           // 固定
  },
  "messages": [
    { "role": "user", "content": [ { "type": "text", "text": "hello" } ] }
  ]
}
```

### 2.1 模型 ID
- `glm-5.3-flash` —— 访客默认，速度快（E1/E2 source）
- `glm-5g` —— 旗舰，可能需要登录（E1 README："may require login"）
- E3（dsh-glm-web，2026-09 后）实现列出了**26 个模型 ID**，具体值需查其 README/源码原文；本调研未逐条抄录，**未验证**。

🔴 **真机 M8 实测的模型回落表**（`selected_model` 传什么 → 服务端实际用的 `parts[].model`）：

| 请求的 selected_model | 实际 model |
|---|---|
| `glm-5.3-flash` | `moe_53f` |
| `glm-5.3` | `moe_52` |
| `glm-5.3-think` | `moe_53f` |
| `glm-4.7` | `moe_52` |
| `glm-5g` | `moe_53f` |
| **无效 id** | `moe_53f`（**静默回落，不报错**） |

⚠️ **服务端不校验模型名**：传错/传不存在都返回 HTTP 200，且静默落到 `moe_53f`。
⇒ 调试时不能靠"改了模型没生效"来判断，得看帧里的 `parts[].model` 实际值。

### 2.2 多轮对话组织方式

**关键结论（真机 M5 已定）**：智谱网页版的 `messages` 数组**只承载当前轮**；
**历史由 `conversation_id` 在服务端维持**。

真机实测三组（数字题，问"我的幸运数字是 777777"，下一轮问"我的幸运数字是多少"）：

| 组 | 请求 | 结果 |
|---|---|---|
| B1 | `conversation_id` = 上一轮返回的 id，`messages` 只含当前问题 | ✅ 答对 777777（**服务端有历史**） |
| B2 | 同上 + `messages` 塞完整历史 | ✅ 同样有效 |
| B3 | `conversation_id` = `""`，`messages` 塞完整历史 | ❌ 答"我不知道你的幸运数字"（**没有 id 就没有历史**） |

⇒ **想让服务端记得前文，就必须带 `conversation_id`；只往 `messages` 里塞历史是无效的**
（不报错、也不生效 —— 这种"静默无效"最容易误判成"实现了但没生效"，务必靠 B3 对照区分）。

- 首轮：`conversation_id: ""` → 服务端在第一个 SSE 帧返回真实 id。
- 次轮：填回该 id。
- 开新对话：再次传 `""`。
- 形态：24 位**小写 hex**（不是带横线的 UUID）。
- E1 的 `send(text, conversationId)` 每次只构造一条 `messages`；E3 dsh-glm-web 是把整段 agent prompt
  作为单条 user message + 可选 conversation_id —— 两种用法都自洽，与 M5 的结论一致。

> ⚠️ 我们**刻意不实现续接**：协议支持，但续接会在用户远端账号里落会话记录。
> 理由与 Kimi 一致（宁可多花 token 线性化历史，也不要偷偷写用户账号）。实现里 `conversation_id` 只捕获、只记日志，不写回配置。

---

## 3. 签名算法（X-Sign）—— 本家最大差异点

### 3.1 算法原文（E1 `sign.js`，已验证，源码级）

```js
const crypto = require('crypto')
const SIGN_SALT = '8a1317a7468aa3ad86e997d08f3f31cb'  // 从 chatglm.cn main.js 提取

function makeSign() {
  const timestamp = String(Date.now())                     // 毫秒时间戳，13 位
  const digits = timestamp.split('').map(Number)
  const sum = digits.reduce((a, b) => a + b, 0)
  const t = sum - digits[digits.length - 2]                // 各位和 - 倒数第二位
  const modifiedTs =
    timestamp.substring(0, digits.length - 2) +            // 前 11 位
    String(t % 10) +                                        // 替换倒数第二位
    timestamp.substring(digits.length - 1)                 // 最后一位
  const xNonce = crypto.randomUUID().replace(/-/g, '')     // UUID v4 去横线 = 32 hex
  const sign = crypto.createHash('md5')
    .update(`${modifiedTs}-${xNonce}-${SIGN_SALT}`)
    .digest('hex')
  return { timestamp: modifiedTs, xNonce, sign }
}
```

即：**`x-sign = MD5("<modifiedTs>-<32hexNonce>-<32hexSalt>")`**。

### 3.2 bundle 反编译片段（E1 `HOW-TO-FIND-SALT.md`，源码级佐证）

chatglm.cn 首页 webpack bundle（样本 `main.888d80b8.js`，约 6 MB）里 module 86129 的函数 `j()`（导出为 `o0`）：

```js
function j() {
  let A = (0, c.A)().toString()                            // 当前时间戳字符串
  let e = A.length
  let i = A.split('').map(Number)
  let t = i.reduce((a, b) => a + b, 0) - i[e - 2]
  let o = A.substring(0, e - 2) + (t % 10) + A.substring(e - 1, e)
  let a = (r.k.genV4() + '').replace(/-/g, '')              // UUID v4 去横线
  return {
    timestamp: o,
    xNonce: a,
    sign: l()(`${o}-${a}-8a1317a7468aa3ad86e997d08f3f31cb`) // l() = MD5
  }
}
```

与 `sign.js` 的 JS 实现**逐字对应**。

### 3.3 抓包样本（E1 `HOW-TO-FIND-SALT.md` Step 1）

```
X-Timestamp: 1788708021723
X-Nonce: 731a518418c243929f9c7620c7efea7e
X-Sign: 936ff9b07d3fa9fe042a5b810e4c53bc
```

### 3.4 盐值提取方法（E1 `HOW-TO-FIND-SALT.md`，供 salt 换代自救）

1. `fetch('https://chatglm.cn/main/alltoolsdetail?lang=zh')` 取 HTML，正则 `/main\.[a-f0-9]+\.js/` 拿 bundle 文件名
2. 取 bundle 全文，正则 `/sign:[^}]{0,200}([a-f0-9]{32})/` 提取 salt
3. assistant_id 正则 `/"([a-f0-9]{24})",s="image"/`

E3（dsh-glm-web）描述签名公式略有不同：`sign = md5(timestamp-checkdigit + nonce + SIGN_SECRET)`（用 `+` 连接而非 `-`），并说 salt 从 `main.<hash>.js` 提取。**两版连接符不一致** → 见 `open-questions.md` O1。

**置信度（真机 M1 已定）**：算法、SALT 值、**连接符 `-`** 均**已验证（真机·访客态）**：

| 请求 | 结果 |
|---|---|
| `-` 连接 + 正确盐值 | ✅ **HTTP 200 + 正常 SSE** |
| `+` 连接 | ❌ HTTP 400，错误码 `40014` |
| 错签（改一个字符） | ❌ HTTP 400，错误码 `40014` |
| **缺 `x-sign` 头** | ❌ HTTP 400，错误码 `40001` |

⇒ 服务端**确实在算签名**（40001 与 40014 两种错码不同 ⇒ "缺签"和"签错"是两条独立判据），
且**本文档里的旧 SALT 在 2026-12-09 此刻仍然有效**（不必先去抓 bundle）。

⚠️ **E1 的抓 bundle 自救路径在本机不可用**（真机 M8 实测）：
- `https://chatglm.cn/main.888d80b8.js`（E1 样本里的 bundle 名）→ **404**（bundle 已换名）。
- `https://chatglm.cn/main/alltoolsdetail?lang=zh` → 200，但 HTML 被 **Aliyun WAF 替换过**，**不再包含** `main.<hash>.js` 引用 ⇒ 正则抓不到 bundle。
- ⇒ 兜底办法：**直接用旧 SALT 试签**（M1 证明仍有效）；真不行再让用户提供浏览器 DevTools 里的 `x-sign` 头，
  配合本地已知 timestamp/nonce 反推盐值。

**实现里的处置**：SALT 与**连接符都做成配置项**（`signSalt` / `signSeparator`），换版时用户改配置即可自救，
不必等我们发版；连接符之所以也要配，就是因为 E3 与 E1 的分歧至今没有第二份真机证据能一锤定音。

---

## 4. 关键请求头（E1 README + client.js，已验证，源码级）

```
authorization: Bearer <JWT>
content-type: application/json
app-name: chatglm
x-lang: zh
x-device-id: <device id>              // 浏览器会话内稳定
x-app-platform: pc
x-app-version: 0.0.1
x-app-fr: default
x-request-id: <uuid 去横线>            // crypto.randomUUID().replace(/-/g,'')
x-exp-groups: ''
x-device-model: ''
x-device-brand: ''
x-timestamp: <modifiedTs>             // 见 §3
x-nonce: <32hexNonce>
x-sign: <md5 hex>
accept: text/event-stream
```

E3 补充判据：`user/refresh` 请求**缺 `X-App-*` / `X-Exp-Groups` / `Sec-Ch-Ua*` 会返回 400**，且裸 UA（Node/curl）会 401 —— 说明这些头不只是装饰。

**认证来源**：
- **访客**：`POST /chatglm/user-api/guest/access` 铸造 JWT（E1）。
  真机 M2：访客 JWT payload `is_guest:true`、`type:"access"`、`exp - iat = 86400` ⇒ **有效期 24 小时**；
  payload 里还带 `device_id`，可直接当 `x-device-id` 用（不必另造）。
  真机 M6：**配额 10 条**，第 11 条被拒（限流形态见 §5.4）。
- **登录态**：cookie `chatglm_token`（短期 access）与 `chatglm_refresh_token`（180 天，HttpOnly，需从 DevTools 手工取）
- E2（V2EX 片段）称 cookie token "目前看来是长期有效"；E1 README 称 JWT "expires in ~24h" —— **两者矛盾，存疑**
  （真机 M2 只覆盖**访客** JWT，登录态仍矛盾未决）
- E3 实测：refresh 模式每次自动调 `/chatglm/user-api/user/refresh` 换 access_token；access 模式直接用写死的 token，两天后到期
- `x-device-id` 对应 cookie `chatglm-deid`（E1 llms.txt）

---

## 5. 响应流帧结构（SSE）

### 5.1 帧格式（E1 README + client.js，已验证，源码级）

标准 `text/event-stream`，逐行处理：

```
data: {"conversation_id":"6a9da7ab5c8b82be37d8eb98","status":"finish","parts":[{"status":"finish","content":[{"type":"text","text":"Hello!"}]}]}

data: HEARTBEAT
```

- 只认 `data:` 开头的行（client.js: `line.startsWith("data:")` → `line.slice(5).trim()`）
- `HEARTBEAT` 跳过，保活用
- JSON 解析失败静默 return（容错）
- `{"status":500, "message":"..."}` 是业务错误帧，抛出
- `status === "finish"` 表示流结束

### 5.2 正文/思考链分通道（🔴 真机 M4 已修正）

`parts[].content[]` 里的 item 有 `type` 字段：

| type | 载荷字段 | 含义 | 建议映射 |
|---|---|---|---|
| `text` | `text` | 正文回复 | DSH text 块 |
| `think` | 🔴 **`think`**（字符串） | 思考链（reasoning） | DSH reasoning 块 |

🔴 **真机 M4 实测**：think 项的载荷字段名是 **`think`**，**不是 `text`** ——
逐字样本：`{"type":"think","tool_calls":{},"think":"Simple"}` / `{"type":"think","tool_calls":{},"think":" physics"}` /
`{"type":"think","tool_calls":{},"think":" explanation,"}` ⇒ **思考链按词分片**。
**写成 `text` 会把整条思考链静默丢掉**（不报错，只是 reasoning 块永远为空）—— 这类错最难发现，务必按 `type` 分流读对应字段。

补充真机观察（M4）：每个 content item 都带一个空的 `"tool_calls":{}`；
think 帧在 `glm-5.3-flash`（`chat_mode` 空与 `zero` 两种）与 `glm-5g` 上出现，
`glm-5.3` / `glm-5.3-think` 本轮未出现 ⇒ **触发条件仍未定**（未验项，见 `open-questions.md`）。

### 5.3 文本累积去重（🔴 真机 M3 已推翻旧结论）

🔴 **旧结论"每一帧的 `item.text` 是完整累积文本"是错的。**
真机 M3 的 20 帧逐字序列（`"杭州"` / `"is"` / `"浙江省"` / `"省会"` / `"，"` / …）显示：

- 第 1 帧：`status:"init"`，`parts:[]`（空）
- 第 2–18 帧：`parts[0].status:"init"`、`parts[0].model:"moe_53f"`，
  `content[0]` 形如 `{"type":"text","text":"杭州","tool_calls":{}}` ⇒ **增量分片**
- 第 19 帧：`parts[0].status:"finish"`，`text` = **完整全文快照**
- 第 20 帧：顶层 `status:"finish"`，`meta_data` 含 `"total_time":1.315594524,"answer_type":"text"`，
  `text` = **完整全文快照（再来一遍）**

⇒ **帧形态是"增量分片 + 末尾两帧全量快照"混合**，既不是"每帧全量"也不是"纯增量"。
直接后果（真机已验）：**20 帧顺序拼接同一段正文会出现 3 遍**。

⇒ E1 `client.js` 那段 `textBuffer.includes(item.text)` 在这个形态下**会坏**：
新帧是短分片、不是旧 buffer 的子串 ⇒ `includes` 判定为真 ⇒ 直接 return；
随后遇到末尾全量帧，`textBuffer` 还是某个分片，`slice(textBuffer.length)` 会**从中间截断，大段正文丢失**。

**实现处置**（`src/zhipu-web.ts` 的 `mergeZhipuChannel`，七态合并）：

| 情形 | 处理 |
|---|---|
| 严格前缀延长（分片 / 末尾快照） | 只吐尾巴 |
| 改写后延长 | 吐公共前缀之后的差量 |
| 迟到短拷贝（旧分片晚到） | 不吐 |
| 语义相同但渲染不同 | 不吐（避免重复） |
| 纯追加 | 追加 |
| 公共段之后补差 | 补差 |
| 空帧 | 忽略 |

改写前文时**只补公共前缀之后的部分并记日志** —— 宁可少吐一截，也不要整段重复上屏。
判据见 `tests/check-zhipu-web.mjs`（含"末尾全量快照不重复吐""真机 20 帧完整序列还原成一段正文（不出现 3 遍）"两条）。

### 5.4 限流错误帧（🔴 真机 M6 已修正文案）

```
{"status":500,"message":"您已多次体验过对话, 请登录后继续使用","result":null,"rid":"107948e2e67b4ba0aced80436cbff334"}
```

🔴 旧文案「您已经多次体验过对话，请稍后再试」**与真实文案不符**（真机逐字是上面这条）。

**关键**：限流时返回**原始 JSON（非 SSE）**，且 **HTTP 仍是 200**（不是 429）。
客户端要像 E1 client.js 那样先检查 `content-type` 是否含 `text/event-stream`，
不含就 `resp.text()` 解析 JSON 抛错。provider 必须把这种 200 + 文案识别成 429 类可故障转移错误。

⚠️ **分档顺序**：这条文案同时含"多次/体验过"（额度词）与"请登录"（鉴权词）。
**额度判据必须排在鉴权判据前面** —— 否则同一句话会返回 401，router-core 不会做故障转移。
（实现里 `classifyZhipuStatus` 的顺序就是这个，反向验证脚本会专门把两段调换来证明判据不是白捡的。）

真机 M6 另两点：
- 配额**跟 token/账号走，不跟 IP 走**（另铸一个访客 token，第 1 条立即正常）。
- 访客配额 = **10 条**，第 11 条被拒。

---

## 6. 会话 ID 建立

1. 首轮 `conversation_id: ""` → 服务端在帧里返回真值
2. 后续轮把该 id 填入 `conversation_id` ⇒ 服务端维持历史（真机 M5 已验）
3. 新对话再发 `""`
4. 清理接口（真机 M8 已验）：
   - `POST /chatglm/backend-api/assistant/conversation/delete`，body `{conversation_id, assistant_id}`
     → 200 `{"message":"success","result":[],"status":0}`
   - `POST /chatglm/mainchat-api/conversation/bulk_delete`，body `{conversation_ids, assistant_id}`
     → 200 `{"status":0,"message":"success","result":null,"rid":"..."}`
5. `conversation_id` 形态：**24 位小写 hex**（不是带横线的 UUID）

**置信度**：已验证（真机 M5 + M8）。⚠️ 我们**刻意不实现续接**（理由见 §2.2）。

---

## 7. 与官方 API 的区分（必须明确）

| 维度 | 官方 open.bigmodel.cn | 网页版 chatglm.cn（本文） |
|---|---|---|
| 认证 | API Key（Bearer，形如 `xxx.xxx`） | 网页登录态 JWT + 签名三头 |
| 端点 | `/api/v3/chat/completions` 等 REST | `/chatglm/backend-api/assistant/stream` |
| 协议 | OpenAI 兼容 JSON | 私有 SSE 帧 |
| tools | 原生 function calling | 无原生工具，走提示词注入 |
| 本任务相关性 | ❌ 排除 | ✅ 目标 |

搜索中出现的 PHP 调用示例（blog.wuxhqi.com）、ChatAnywhere 中转站、glm-5.org 文档均属官方 API 范畴，**不能拿来当网页版证据**。

---

## 8. 证据缺口（详见 open-questions.md）

真机（访客态）已关闭：O1 签名强制性与连接符（→ `-`，M1）、O2 访客 JWT 有效期（→ 24h，M2）、
O3 think 帧结构（→ 字段名 `think`，M4）、O4 多轮归属（→ `conversation_id` 服务端维持，M5）、
O5 帧形态与去重（→ 增量分片 + 末尾全量快照，M3）、O7 function calling（→ 确实没有，M7）。

**仍未关闭（需要登录态或需要更多真机次数）**：
- 登录态 refresh 流程是否真如 E3 所述、`chatglm_refresh_token` 的实际有效期（O2 余项）
- 登录态额度数字与限流文案是否与访客态不同（O6）
- think 帧的触发条件（M4 只观察到 `glm-5.3-flash` / `glm-5g` 出现，未定规律）
