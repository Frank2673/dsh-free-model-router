# 智谱清言网页版（chatglm.cn）待验证问题清单（O1–O7）

> 整理时间：2026-12-09　配套文件：`README.md`（结论摘要）、`protocol.md`（详细协议）、`evidence.md`（E1–E7 证据清单）
> 本文件**只汇总问题与验证路径**，不修改 `README.md` 与 `protocol.md`；两者若有错，在 §3 指出。
> 置信度沿用 `README.md` §0 三档（已验证（源码级）/ 推断 / 存疑·未验证），并新增一档 **已验证（真机·访客态）**——指本轮用免登录访客态实际发出的请求与服务端真实响应，含义与取证条件见 `evidence.md` §0。

---

## 0. 结论先行

**本轮发现了一条上一轮不存在的证据通道：本机可以直连 chatglm.cn，用访客态（免登录）完成实调。**
所以 O1、O2（访客 JWT 部分）、O3、O4、O5、O7 已经用真机抓包关闭；O6 的访客阈值也关闭了。

| 编号 | 问题 | 上一轮状态 | 本轮之后（2026-12-09 01:22–01:31，**访客态**） |
|---|---|---|---|
| O1 | 签名连接符 `-` 还是 `+`；签名当前是否仍强制 | 存疑（E1 说 `-`，E3 散文说 `+`） | **已关闭**：用 `+` → HTTP 400 `{"status":40014}`；用 `-` → HTTP 200。**服务端当前强制校验签名** |
| O2 | JWT 有效期与刷新策略 | 存疑（24h / 长期有效 / 1h / 2h 四说并存） | **访客 JWT 已关闭**：实测 `exp - iat = 86400` 秒 = **24 小时**。**登录态 refresh 流程仍未验**（无登录态） |
| O3 | think 帧的精确结构 | 存疑（E1 的 client.js 只处理 `text`） | **已关闭**：帧类型 `type:"think"`，载荷字段名是 **`think`**（字符串），与 E2/E3 源码一致 |
| O4 | 多轮传完整 messages 还是只靠 conversation_id | 存疑 | **已关闭**：**只靠 conversation_id**。单独传完整 messages 而 `conversation_id` 为空 → 服务端不认历史 |
| O5 | 正文去重（帧是累积还是增量） | 存疑 | **已关闭，且推翻了既有结论**：真机是**增量分片 + 末尾全量快照**。`protocol.md` §5.3「每一帧是完整累积文本」**与真机不符** |
| O6 | 额度数字与限流阈值 | 存疑（访客 5–10 / 1 条两说；登录态完全没验） | **访客态已关闭**：实测 **10 条可用、第 11 条被拒**。**登录态额度仍缺** |
| O7 | function calling 是否真的完全没有 | 推断（源码未见 tools 字段） | **已关闭**：请求体塞 `tools` 无效，模型明说无法调用；帧里的 `tool_calls` 只有退化形态 |

**仍需登录态才能关闭的只有两项**：O2 的 refresh 流程、O6 的登录态额度数字。

---

## 1. 真机验证前置条件

### 1.1 需要哪种形态的凭证（不索取凭证本身）

| 用途 | 凭证形态 | 从哪里取 | 有效期待验证 |
|---|---|---|---|
| 访客态（免登录） | **不需要任何凭证** | `POST https://chatglm.cn/chatglm/user-api/guest/access` 自铸 JWT | 实测 24 小时 |
| 登录态续接 | `chatglm_refresh_token` **cookie 值**（一串 JWT/长串，形如 `eyJhbGciOi…`） | 浏览器登录 chatglm.cn → F12 → Application → Cookies → `https://chatglm.cn` → `chatglm_refresh_token`；或控制台 `copy(document.cookie.match(/chatglm_refresh_token=([^;]+)/)[1])` | 社区口径 180 天，未验 |
| 登录态直用 | `chatglm_token` **cookie 值**（短效 access） | 同上，Cookie 里 `chatglm_token` | 社区口径约 2 小时，未验 |
| 设备标识 | `x-device-id`（32 位小写 hex/UUID 去横线） | 同一次访客 JWT 的 payload 里就有 `device_id`；登录态取 Cookie `chatglm-deid` | 与会话绑定 |

> ⚠️ **不要把凭证贴进聊天或提交进仓库**。本仓库的既定约定是凭证只落 `~/.dsh/**` 下的本地文件（参考 `19-dsh-free-model-router` 既有账号库约定），日志里也不打印 token/cookie。

### 1.2 用户需要自己在浏览器里做的动作

1. 打开 <https://chatglm.cn>，**登录**（要测登录态才需要；只测访客态可跳过）。
2. F12 → Application → Cookies → `https://chatglm.cn`，**复制 `chatglm_refresh_token` 的 Value**。
   - 若该 cookie 是 HttpOnly、`document.cookie` 读不到，就用 DevTools 面板手工复制；E3 的做法是再查一遍 Local Storage / Session Storage。
   - E3 的探针脚本一次列全三处（cookie / localStorage / sessionStorage）并把命中的值复制到剪贴板。
3. 可选：登录后**发一条消息**，让服务端给这个会话落下 `conversation_id` 与 `x-device-id`。
4. 把上一步得到的值放进本机文件（**不要贴到对话里**）：
   `~/.dsh/storages/zhipu-web/token.txt`（一行即可）—— 这是实现 `zhipu-web` provider 时建议的配置位。

### 1.3 复现用的探测脚手架（访客态，无需任何凭证）

下面这段是本轮实际使用的探测底座（Node 18+ 全局 `fetch`，无第三方依赖）。**只用于取证，不要提交进插件产物**。

```js
// glm-probe.mjs
import { createHash, randomUUID } from 'node:crypto'

const BASE = 'https://chatglm.cn/chatglm'
const SALT = '8a1317a7468aa3ad86e997d08f3f31cb'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

export function modifiedTs (now = Date.now ()) {
  const ts = String(now)
  const digits = ts.split('').map(Number)
  const t = digits.reduce((a, b) => a + b, 0) - digits[digits.length - 2]
  return ts.substring(0, digits.length - 2) + String(t % 10) + ts.substring(digits.length - 1)
}

export function headers (token = '', sep = '-') {
  const timestamp = modifiedTs()
  const nonce = randomUUID().replace(/-/g, '')
  const sign = createHash('md5').update(`${timestamp}${sep}${nonce}${sep}${SALT}`).digest('hex')
  return {
    authorization: token ? `Bearer ${token}` : '',
    'content-type': 'application/json',
    'app-name': 'chatglm',
    'x-lang': 'zh',
    'x-device-id': randomUUID().replace(/-/g, ''),
    'x-app-platform': 'pc',
    'x-app-version': '0.0.1',
    'x-app-fr': 'default',
    'x-request-id': randomUUID().replace(/-/g, ''),
    'x-exp-groups': '',
    'x-device-model': '',
    'x-device-brand': '',
    'x-timestamp': timestamp,
    'x-nonce': nonce,
    'x-sign': sign,
    accept: 'text/event-stream',
    'user-agent': UA,
    referer: 'https://chatglm.cn/main/alltoolsdetail'
  }
}

export async function guestToken () {
  const r = await fetch(`${BASE}/user-api/guest/access`, { method: 'POST', headers: headers(), body: '{}' })
  const j = await r.json()
  return j.result.access_token
}

export function body (messages, { conv = '', model = 'glm-5.3-flash', extra = {} } = {}) {
  return {
    assistant_id: '65940acff94777010aa6b796',
    conversation_id: conv,
    project_id: '',
    chat_type: 'user_chat',
    meta_data: {
      cogview: { rm_label_watermark: false },
      is_test: false,
      input_question_type: 'xxxx',
      channel: '',
      draft_id: '',
      chat_mode: '',
      selected_model: model,
      is_networking: false,
      quote_log_id: '',
      platform: 'pc'
    },
    messages,
    ...extra
  }
}

export async function stream (token, payload) {
  const r = await fetch(`${BASE}/backend-api/assistant/stream`, {
    method: 'POST', headers: headers(token), body: JSON.stringify(payload)
  })
  const ct = r.headers.get('content-type') || ''
  const raw = await r.text()
  if (!ct.includes('text/event-stream')) return { sse: false, status: r.status, ct, raw }
  const frames = []
  for (const line of raw.split('\n')) {
    if (!line.startsWith('data:')) continue
    const s = line.slice(5).trim()
    if (!s || s === 'HEARTBEAT') continue
    try { frames.push(JSON.parse(s)) } catch {}
  }
  return { sse: true, status: r.status, ct, frames, raw }
}
```

运行方式（本机）：把文件放到任意目录，`node .\glm-probe.mjs` 或由别的脚本 `import`。

---

## 2. 逐项问题

### O1 签名连接符是 `-` 还是 `+`；签名当前是否仍强制

**问题是什么**
① `x-sign` 的 MD5 输入串，三个部分用 `-` 还是 `+` 连接？② 服务端当前还在校验这个签名吗（还是已经改成不校验/换算法）？

**现有证据到哪一步**
- 源码级：E1 `sign.js`、`HOW-TO-FIND-SALT.md`、E2 `src/chat.ts:237`、E3 `lib/chatglm.js:114` **四处独立源码都是 `-`**；只有 E3 README 的散文写成了 `+`。
- 真机级（本轮）：`-` → HTTP 200 成功；`+` → HTTP 400 `{"status":40014,"message":"bad request(40014)"}`；把 `x-sign` 改成 `deadbeef` → 同样 400 `40014`；完全不带签名头 → 400 `{"status":40001}`。
- SALT `8a1317a7468aa3ad86e997d08f3f31cb` 当前**仍然有效**（用它签名才能拿到 200）。

**冲突点在哪**
1. `protocol.md` §3.4 把 E3 README 的散文当成了 E3 的实现，写成「E3 用 `+` 连接」——实际 E3 **代码**用 `-`，`+` 只是 README 散文里的笔误。
2. E1 README 写 `JWT expires in ~24h`、E2 写 3600 秒、E3 写 2 小时——这三个不是同一个口径（见 O2）。

**真机怎么验（已跑）**
```js
for (const sep of ['-', '+']) {
  const r = await fetch('https://chatglm.cn/chatglm/user-api/guest/access', {
    method: 'POST', headers: headers('', sep), body: '{}'
  })
  console.log(sep, r.status, (await r.text()).slice(0, 120))
}
```
判据：`-` 必须返回 `{"status":0,...}`；`+` 必须返回 400/40014。反向验证：故意写错 `x-sign` 必须失败——不这样就分不清「签名没生效」和「签名对了」。

**当时为何没验 / 当前状态**
上一轮没验的原因：本机 `~/.dsh/web-login/` 五家网页版都无登录态，只能靠公开源码交叉验证。**当前状态：已关闭（已验证·真机·访客态）**。唯一残留：`protocol.md` §3.4 的连接符表述需要更正（见 §3）。

---

### O2 JWT 有效期与刷新策略

**问题是什么**
① 服务端签发的 access token 到底活多久？② 登录态靠什么续命——`chatglm_refresh_token` 换新、还是 access token 本身长期有效？

**现有证据到哪一步**
- 四个互不相同的口径：E1 README「~24h」；E2 片段「目前看来是长期有效」；E3 `TOKEN_TTL_MS = 2 * 60 * 60 * 1000`（2 小时）；E4「access_token 有效期 1 小时，内存缓存自动续期」。
- 真机级（本轮）：访客 JWT 的 payload 解出来是
  `{"sub":"…","exp":1796836964,"nbf":1796750564,"iat":1796750564,"jti":"…","uid":"…","device_id":"da75569d75ec403ea446c16093d943c9","is_guest":true,"mode":1,"type":"access"}`，
  `exp - iat = 86400` 秒 = **24 小时**（iat 2026-12-08T17:22:44Z，exp 2026-12-09T17:22:44Z）。
- 结论：**E2 的 3600 秒、E3 的 2 小时、E4 的 1 小时，都是各自客户端「access_token 本地缓存 TTL」**，不是服务端 JWT 的真实寿命——四说里只有 E1 的 24h 与服务端口径一致。E2/E3/E4 三者彼此并不矛盾。
- 登录态 refresh 流程（`POST /chatglm/user-api/user/refresh` 换新 access）**未验**：本轮对该端点不带凭证请求只得到 HTTP 400 `{"status":400,"message":"bad request"}`（说明路由在、缺凭证被拒），有真实 `chatglm_refresh_token` 才能验。

**冲突点在哪**
- `protocol.md` §4 写「E3 实测：access 模式直接用写死的 token，**两天后**到期」——E3 源码与 README 都是 **2 小时**，不是两天。
- `protocol.md` §4 把 E2 片段的「长期有效」与 E1 的「~24h」并列为「两者矛盾」——实际是不同层级的概念（服务端 JWT 寿命 vs 客户端缓存 TTL），不应并列为矛盾。

**真机怎么验（已跑）**
```js
const token = await guestToken()
const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString('utf8'))
console.log(payload.exp - payload.iat, '秒')   // 期望 86400
```
登录态 refresh 的验法（需要用户放好 `~/.dsh/storages/zhipu-web/token.txt` 之后）：
```js
const r = await fetch('https://chatglm.cn/chatglm/user-api/user/refresh', {
  method: 'POST', headers: headers(refreshToken), body: '{}'
})
console.log(r.status, (await r.text()).slice(0, 200))
```
判据：应返回 `{"status":0,"result":{"access_token":"…","refresh_token":"…"}}`；重复调用应能连续换出新 token。E3 额外要求 header 集合完整（少 `X-App-*` / `X-Exp-Groups` / `Sec-Ch-Ua*` 会 400 `40001`）。

**当时为何没验 / 当前状态**
上一轮没验的原因：本机无登录态，只能用公开源码推。**当前状态：访客 JWT 已关闭（已验证·真机·访客态）；登录态 refresh 仍为「存疑·未验证」，原因是本机无 `chatglm_refresh_token`**（需 §1.2 第 2 步）。

---

### O3 think 帧的精确结构

**问题是什么**
思考链帧长什么样——`type` 叫什么、载荷字段叫什么、是分片还是累积、是纯文本还是对象？

**现有证据到哪一步**
- 源码级：E2 `src/chat.ts:791-805` 解构 `const { type, text, think, image, code, content: innerContent } = value;` 并在 `type == "think"` 时 `partReasoning += think;`；E3 `lib/chatglm.js:237` 同构 `item.type === 'think' && typeof item.think === 'string'`。→ **载荷字段名是 `think`，不是 `text`**。
- 真机级（本轮）：访客态请求「请先思考再回答：为什么天空是蓝色的？」，`glm-5.3-flash` 的响应里抓到 5 个 think 项，形如
  `{"type":"think","tool_calls":{},"think":"Simple"}`、`{"type":"think","tool_calls":{},"think":" physics"}`……
  载荷确实是 `think` 字符串，且**按词分片**（与正文分片同构）。
- 附带发现：**每个 content item（text / think / tool_calls）都带一个空的 `"tool_calls":{}` 字段**，不只是 tool_calls 类型才有。
- 触发条件未完全确定：本轮 `glm-5.3-flash`（chat_mode 空）、`glm-5.3-flash`（chat_mode `zero`）、`glm-5g` 都出现了 think 帧；`glm-5.3`、`glm-5.3-think` 本轮**没有**出现 think 帧（但两者都返回了正常文本）。`glm-5.3-think` 反而没出 think 帧，说明「模型名带 think 后缀」不是开关。

**冲突点在哪**
- `protocol.md` §5.2 的表格只写了 `type` 取值「`text` / `think`」，没写载荷字段名，实现时会误写成 `item.text`（E1 的 `client.js` 正是这么漏掉 think 的）。
- `protocol.md` §5.2 把 `type:"think"` 描述成「思考链（reasoning）」是对的，但「精确结构」当时是空的——现在补齐：**`{type:"think", think:"<分片文本>", tool_calls:{}}`**。

**真机怎么验（已跑）**
```js
const r = await stream(await guestToken(), body(
  [{ role: 'user', content: [{ type: 'text', text: '请先思考再回答：为什么天空是蓝色的？' }] }]
))
const items = r.frames.flatMap(f => (f.parts || []).flatMap(p => p.content || []))
console.log([...new Set(items.map(i => i.type))])
console.log(items.find(i => i.type === 'think'))
```
判据：出现 `type === 'think'` 且该 item 上有 `think` 字符串字段；**不能用 `item.text` 读 think**。

**当时为何没验 / 当前状态**
上一轮没验的原因：E1 的开源 client 只处理 `text`，没有 think 样本；需要真实响应。**当前状态：已关闭（已验证·真机·访客态）**。残留：think 在不同 model 下的触发条件仍不确定（属新增项，见 §4）。

---

### O4 多轮对话到底传完整 messages 数组，还是只靠 conversation_id

**问题是什么**
服务端的历史是靠 `conversation_id` 在服务端维持，还是靠客户端把 `messages` 全量重发？

**现有证据到哪一步**
- 真机级（本轮），三组对照：
  1. A 轮 `conversation_id: ""`，问「请记住我的幸运数字是 777777」→ 返回 `conversation_id = 6b183eb685a02c04caa20ff1`；
  2. **B1** 带着该 `conversation_id`、`messages` 只放当前问题 → 答「你的幸运数字是 **777777** ✨」→ **服务端有历史**；
  3. **B2** 带着该 `conversation_id`、同时把完整历史（含 assistant 轮）塞进 `messages` → 同样答对；
  4. **B3** `conversation_id` 留空、只塞完整历史 `messages` → 答「我不知道你的幸运数字哦～」→ **服务端不认**。
- 结论：**历史由 `conversation_id` 在服务端维持；`messages` 数组只承载当前轮**（传全量历史既不报错也不生效，且会重复携带）。
- 另一组对照（同轮 T2）：`conversation_id` 为空时新会话完全不知道上一轮内容，与 B3 一致。

**冲突点在哪**
- `protocol.md` §2.2 的开头写「智谱网页版**有真正的 `messages` 数组**（与 Kimi 不同）」——这句话容易让人以为多轮靠数组。实测**数组不承担历史**，承担历史的是 `conversation_id`；Kimi（把历史压成一段文本）与清言（服务端存历史）的差别也在这里。
- `README.md` §2 的对照表写「**有 `messages` 数组 + `conversation_id` 续接**（与 Kimi 相反）」——前半句对多轮机制有误导。

**真机怎么验（已跑）**
```js
const a = await stream(t, body([{ role: 'user', content: [{ type: 'text', text: '我的幸运数字是 777777。' }] }]))
const b1 = await stream(t, body([{ role: 'user', content: [{ type: 'text', text: '我的幸运数字是多少？' }] }], { conv: a.conv }))
const b3 = await stream(t, body([
  { role: 'user',      content: [{ type: 'text', text: '我的幸运数字是 777777。' }] },
  { role: 'assistant', content: [{ type: 'text', text: '好的，我记住了。' }] },
  { role: 'user',      content: [{ type: 'text', text: '我的幸运数字是多少？' }] }
], { conv: '' }))
// 判据：B1 记得住，B3 记不住
```

**当时为何没验 / 当前状态**
上一轮没验的原因：需要真机多轮会话才能区分「服务端存历史」与「客户端重发历史」。**当前状态：已关闭（已验证·真机·访客态）**。

---

### O5 正文去重：帧是累积文本还是增量分片

**问题是什么**
`parts[].content[]` 里 `type:"text"` 的载荷，是「截至当前帧的完整正文」还是「本帧新增的一段」？据此该怎么算 delta？

**现有证据到哪一步**
- 源码级：E1 README/llms.txt 写「Text parts contain **full accumulated text** each time — dedupe with `includes()`」；E1 `client.js:113-119` 就是按 `textBuffer.includes(item.text)` 判断。
- 真机级（本轮，抓「用两句话介绍一下杭州。」）：**20 帧的 text 序列**是
  `"" , "杭州" , "是" , "浙江省" , "省会" , "，" , "位于" , "中国" , "东南" , "沿海" , "、" , "京" , "杭大运河南端，" , "自古有“人间天堂”的美誉，" , "西湖美景闻名于世。" , "它不仅是历史文化名城，" , "更是数字经济之城，" , "阿里巴巴等科技企业让这里成为全球重要的互联网创新中心。" ，然后**连续两帧都是完整全文**（`parts[0].status:"finish"` 与顶层 `status:"finish"` 各一次）。`
  → 前 17 帧是**增量分片**，最后 2 帧是**全量快照**。
- 直接后果：**把 20 帧的 text 顺序拼接起来，同一段正文会出现 3 遍**（本轮实测拼接结果确实重复三遍）。
- E1 那套 `includes()` 逻辑在增量帧下是错的：第 2 帧起 `textBuffer` 会被覆盖成单个分片（「杭州」→「是」→…→「西湖美景闻名于世。」），最后遇到全量快照帧时 `textBuffer.includes(全量)` 为 false，于是 `delta = 全量.slice(textBuffer.length)` —— 会从全量文本中间任意位置截断，正文大段丢失。
- E3 的 `mergeSnapshots`（双向 `startsWith`，取更长者、丢弃迟到的短拷贝）+ `diffDelta`（严格前缀延长只吐尾巴 / 去空白后完全相同视为同内容另一渲染 / 去空白后前缀关系且更长按「实义字符已覆盖数」映射回原始下标补差 / 其余整段吐）+ `normalizeForCompare`（只保留 `\p{L}\p{N}`）**正是为这个形态设计的**；E3 CHANGELOG 0.1.1 的描述（「网页端先逐字给分片（常自带换行），最后再给一份干净的汇总快照」）与本轮实测一致。
- 附带：E3 的 `stripPromptEcho`（剥离新会话里用户提问的回显）在本轮**未复现**——513 字的长 prompt 请求，响应帧里没有出现 prompt 开头；E3 之所以需要它，大概率是其 agent 场景下的特定触发。

**冲突点在哪**
- **`protocol.md` §5.3「**每一帧的 `item.text` 是完整累积文本**，不是增量 delta」——与真机不符。** 这是本轮最重要的一处更正：按这条实现会得到被截断的正文。
- `README.md` §2 的对照表写「正文解析：每帧正文是完整累积文本，必须按 `includes()` 算 delta 去重」——同样需要更正。
- `protocol.md` §5.3 里「建议实现时用更稳的前缀比较（`startsWith` 取 delta）」方向是对的，但只做 `startsWith` 不够：分片阶段是**纯增量**（不是前缀延长），必须能处理「先逐字拼、后给全量」这个两段式。

**真机怎么验（已跑）**
```js
const r = await stream(await guestToken(), body(
  [{ role: 'user', content: [{ type: 'text', text: '用两句话介绍一下杭州。' }] }]
))
const seq = r.frames.map(f => (f.parts || []).flatMap(p => p.content || [])
  .filter(i => i.type === 'text').map(i => i.text).join(''))
console.log(JSON.stringify(seq, null, 1))
// 判据：前若干帧是短分片（如 "杭州"），末尾有两帧是完整全文
```
反向验证：拿 E1 的 `includes()` 逻辑套到上面的 `seq` 上，看输出是否等于完整正文；**不应等于**（会截断），这一步能证明旧判据真的坏掉，而不是「两种写法都行」。

**当时为何没验 / 当前状态**
上一轮没验的原因：E1 的说明与 E3 的实现互相矛盾，必须有真实帧样本才能裁决。**当前状态：已关闭（已验证·真机·访客态）**，且结论是**推翻** `protocol.md` §5.3。

---

### O6 登录态额度数字与限流阈值

**问题是什么**
① 访客态能发几条？② 登录态的真实额度是多少、按什么周期重置？③ 限流响应长什么样（HTTP 状态？SSE 还是裸 JSON？文案？）

**现有证据到哪一步**
- 访客态（真机，本轮）：新铸一个访客 token 后连续发消息，第 **1–10 条全部成功**，**第 11 条**返回
  **HTTP 200** 但 `content-type: application/json`，body 为
  `{"status":500,"message":"您已多次体验过对话, 请登录后继续使用","result":null,"rid":"107948e2e67b4ba0aced80436cbff334"}`
  —— **不是 SSE**，且 **HTTP 状态码是 200**（业务错误藏在 body 的 `status: 500` 里）。
- 额度归属：**再铸一个新访客 token 立刻恢复可用**（本轮实测新 token 第 1 条 HTTP 200 正常）→ 配额跟 **token/账号**走，不跟 IP 走。
- 登录态额度：**未验**（本机无登录态）。E7 描述其自建网关按「每账号 5h/7d Token 限额与每日请求限额」自管，那是它自己的策略，**不是智谱官方的额度规则**，不能当证据。

**冲突点在哪**
1. **限流文案不一致**：真机（与 E1 README 当前文本一致）是「您已多次体验过对话, **请登录后继续使用**」；
   `protocol.md` §5.4 与 `README.md` §1 写的是「您已经多次体验过对话，**请稍后再试**」——**措辞与标点都不同**（多了「已经」，结尾不同，且原文用半角逗号+空格）。
2. **访客条数不一致**：E4 README 说「游客账号每号限 **1** 条消息」，E1 说「~5–10 条」，本轮实测 **10 条**。E4 的说法与真机不符。
3. `protocol.md` §5.4 没写「HTTP 状态码是 200」——实现若只看 `resp.ok` 会把限流当成功，然后解析裸 JSON 失败。

**真机怎么验（已跑）**
```js
const t = await guestToken()
for (let i = 1; i <= 12; i++) {
  const r = await stream(t, body([{ role: 'user', content: [{ type: 'text', text: `测试${i}` }] }]))
  if (!r.sse) { console.log(`第 ${i} 条被拒：HTTP ${r.status} ${r.raw}`); break }
  console.log(`第 ${i} 条 OK`)
  await new Promise(res => setTimeout(res, 1600))   // 别打太快，避免触发并发限流而非条数限流
}
```
判据：被拒时**必须**同时看到 `content-type` 不含 `text/event-stream` 且 body 能解析出 `status: 500`。
登录态额度的验法（需要用户放好 token 之后）：同一脚本换成登录 token 连发，记录第 N 条被拒的 N；**不要求真的把额度用光**，可以每种登录态各测 1 次「换 token 后是否恢复」来区分「周期额度」与「单次配额」。

**当时为何没验 / 当前状态**
上一轮没验的原因：访客态当时没找到可用入口（只读了公开源码），登录态本机没有。**当前状态：访客阈值已关闭（已验证·真机·访客态，实测 10 条）；登录态额度仍是「存疑·未验证」，原因是本机无 `chatglm_refresh_token`。**

---

### O7 function calling 是否真的完全没有

**问题是什么**
请求体能不能塞 `tools`，让服务端做原生 function calling？

**现有证据到哪一步**
- 源码级：E1/E2/E3 的请求体里都没有 `tools` 字段；E3/E4 自己实现了提示词信封（`[function_calls]` / `[call:名]{…}` / `[/call]`，或 `<<<TOOL_CALLS>>>`）来「软实现」工具调用。
- 真机级（本轮）：请求体里塞标准 OpenAI 风格的
  `tools: [{ type:'function', function:{ name:'get_weather', description:'查天气', parameters:{…} } }]`，
  服务端**照常 200 + SSE**，但模型正文回答「**抱歉，我目前无法调用工具查询天气。我的环境中没有可用的 `get_weather` 工具或任何外部工具接口**…」——**没有产生任何指向 `get_weather` 的调用**。
- 帧里的 `tool_calls` 类型确实存在，但内容是退化的：`{"type":"tool_calls","tool_calls":{"name":"finish","arguments":"{}"}}`——**名字恒为 `finish`、参数恒为空对象**。而且**加不加 `tools` 字段都不影响它**：本轮「带 tools」的那次**根本没出现** tool_calls 项，「不带 tools」的那次反而出现了这个退化项。→ 该项是服务端帧结构的固定尾巴，**不是**原生 function calling 的产物。

**冲突点在哪**
- `README.md` §1 把这条记为「推断（源码未见字段）」——现在可以升级为已验证，且**给出了更强的反证**：不只是「源码里没有」，而是「塞进去服务端不认、模型明说没有工具」。
- `README.md` §3 第 6 条写「走 `protocol.ts` 的提示词注入」——与 E3/E4 的做法一致，方向没问题。

**真机怎么验（已跑）**
```js
const r = await stream(await guestToken(), body(
  [{ role: 'user', content: [{ type: 'text', text: '调用 get_weather 查北京天气。' }] }],
  { extra: { tools: [{ type:'function', function:{ name:'get_weather', description:'查天气',
      parameters:{ type:'object', properties:{ city:{type:'string'} }, required:['city'] } } }] } }
))
const items = r.frames.flatMap(f => (f.parts||[]).flatMap(p => p.content||[]))
console.log(items.filter(i => i.type === 'tool_calls'))
console.log(r.frames.at(-1))   // 看正文里模型说了什么
```
判据：不会出现 `name === 'get_weather'` 的 tool_calls；正文会是「无法调用工具」类回答。

**当时为何没验 / 当前状态**
上一轮没验的原因：只能从「源码里没有 tools 字段」间接推。**当前状态：已关闭（已验证·真机·访客态）**。

---

## 3. 与 README.md / protocol.md 的冲突 —— **已全部处理（2026-12-09 02:05–02:08）**

本表原为「只列出冲突、不改原文件」。现在冲突**已逐条改到 README.md / protocol.md 里**，
本表保留作**改动台账**（原表述 → 真机结论 → 落在哪个文件哪一节）。

| # | 位置 | 原表述 | 与本轮真机的冲突 | 处理状态 |
|---|---|---|---|---|
| C1 | `protocol.md` §3.4 | 「E3 描述签名公式略有不同：`sign = md5(timestamp-checkdigit + nonce + SIGN_SECRET)`（用 `+` 连接而非 `-`）」 | E3 **代码** `lib/chatglm.js:114` 是 `-`；`+` 只是 E3 README 散文的一处笔误。实测 `+` 会被服务端拒（400/40014） | ✅ 已改：protocol.md §3.4 加真机 M1 判据表（`-`→200 / `+`→40014 / 错签→40014 / 缺签→40001） |
| C2 | `protocol.md` §5.3 | 「**每一帧的 `item.text` 是完整累积文本**，不是增量 delta」 | **与真机相反**：正文帧是增量分片，只有末尾 2 帧是全量快照。照此实现会截断正文 | ✅ 已改：protocol.md §5.3 整节重写（🔴 标注 + 20 帧逐字序列 + 七态合并表 + 指向实现与用例） |
| C3 | `README.md` §2 | 「正文解析：每帧正文是完整累积文本，必须按 `includes()` 算 delta 去重」 | 同 C2；`includes()` 逻辑在增量分片下必然截断 | ✅ 已改：README.md §2 对照表该行改为「🔴 增量分片 + 末尾两帧全量快照混合 … 用 `mergeZhipuChannel` 七态合并」 |
| C4 | `protocol.md` §5.4 / `README.md` §1 | 限流文案「您已经多次体验过对话，请稍后再试」 | 真机与 E1 README 当前文本均为「**您已多次体验过对话, 请登录后继续使用**」 | ✅ 已改：两处均换成真机逐字文案（protocol.md §5.4、README.md §1 限流行） |
| C5 | `protocol.md` §5.4 | 未写限流响应的 HTTP 状态码 | 真机限流返回 **HTTP 200** + `content-type: application/json` + body `status:500`；只看 `resp.ok` 会误判成功 | ✅ 已改：protocol.md §5.4 明写「HTTP 仍是 200」+「必须先查 content-type」 |
| C6 | `protocol.md` §4 | 「E3 实测：access 模式直接用写死的 token，**两天后**到期」 | E3 源码 `TOKEN_TTL_MS` 与 README 均为 **2 小时** | ✅ 已改：protocol.md §4 改为「两天后」→「2 小时」 |
| C7 | `protocol.md` §2.2 | 「智谱网页版**有真正的 `messages` 数组**（与 Kimi 不同）」 | 多轮历史由 **`conversation_id` 服务端维持**；只传 `messages` 全量历史而 `conversation_id` 为空，服务端不认 | ✅ 已改：protocol.md §2.2 整节重写（真机 B1/B2/B3 三组对照表 + 「刻意不实现续接」说明） |
| C8 | `protocol.md` §6 | 「服务端在 chunk 里返回 `conversation_id` 真值（**UUID**）」 | 真机返回的是 **24 位小写 hex**（如 `6b183eb685a02c04caa20ff1`），不是带横线 UUID；顶层另有同形 `id` 字段 | ✅ 已改：protocol.md §6 第 5 条明写「24 位小写 hex」 |
| C9 | `protocol.md` §2.1 | 模型 ID 列了 `glm-5g`（标注来自 E1 README） | E1 README 当前文本只有 `glm-5.3-flash` 与 `glm-5.3`，**没有 `glm-5g`**；`glm-5g` 是 E2/E7 侧的写法 | ✅ 已处理：protocol.md §2.1 保留 `glm-5g` 但**补上真机 M8 的模型回落表**（`glm-5g`→`moe_53f` 实测存在），并注明"无效 id 静默回落" |
| C10 | `protocol.md` §2.1 | 「E3 实现列出了 **26 个模型 ID**」 | E3 `lib/adapter.js` 只暴露 **2 个 provider 档位**（`glm-web/chat`、`glm-web/deep`），外加「可填 24 位以上小写字母数字的智能体 id」，没有 26 个模型清单 | ⚠️ **未改**：protocol.md §2.1 那句「26 个模型 ID」原样保留（属 E3 侧描述，本轮未取得反证推翻）；以 M8 回落表作为实际可用模型口径 |
| C11 | `README.md` §1 限流行 | 「访客 JWT 约 5–10 条后返回…」 | 实测 **10 条可用、第 11 条被拒**；E4 的「游客每号限 1 条」与真机不符 | ✅ 已改：README.md §1 限流行改为「访客配额 = 10 条，第 11 条被拒」，并补「配额跟 token 走不跟 IP 走」 |
| C12 | `README.md` §0 | 「本机没有登录态，未做真机实调」 | 仍然成立（登录态确实没有），但**访客态实调已可做**，已关闭 O1/O2(访客)/O3/O4/O5/O6(访客)/O7 | ✅ 已改：README.md §0 置信度口径由三档扩为**四档**（新增「已验证（真机·访客态）」），并改写「最重要的一句诚实话」 |
| C13 | `README.md` §0 三档口径 | 只有「已验证（源码级）/ 推断 / 存疑·未验证」 | 需补第四档「已验证（真机·访客态）」，否则本轮结论无处归档 | ✅ 已改：同 C12 |

**另外新增了两条真机修正（不在原 C 表里）**：

| # | 位置 | 内容 | 处理状态 |
|---|---|---|---|
| C14 | `protocol.md` §5.2 / `README.md` §1 | think 载荷字段名是 **`think`**（字符串、按词分片），**不是 `text`** —— 读 `item.text` 会把整条思考链静默丢掉 | ✅ 已改：protocol.md §5.2 表格加「载荷字段」列并写明后果；README.md §1 新增「think 载荷字段名」行 |
| C15 | `protocol.md` §2.2 / §5.4 / §6 | **不做会话续接是刻意取舍，不是协议限制**（M5 已证明带 `conversation_id` 就有历史） | ✅ 已改：protocol.md §2.2 加「刻意不实现续接」说明，§6 末尾加同一句；README.md 新增 §6「会话续接：协议支持，但刻意不做」 |

---

## 4. 本轮新发现（不在 O1–O7 之内，但对实现有直接影响）

| # | 发现 | 证据 | 对实现的影响 |
|---|---|---|---|
| N1 | **无效 model id 不报错，静默回落默认模型** | `selected_model` 传 `not-a-model` → HTTP 200，回帧 `parts[].model = "moe_53f"` | 服务端**不做 model 校验**；provider 必须自己在本地校验白名单，否则用户拼错模型 id 会静默用默认档 |
| N2 | 回帧的 `parts[].model` 与请求的 `selected_model` **不是同一个命名空间** | `glm-5.3-flash`→`moe_53f`；`glm-5.3`→`moe_52`；`glm-5.3-think`→`moe_53f`；`glm-4.7`→`moe_52`；`glm-5g`→`moe_53f` | 想做「按模型分流」只能靠请求侧的 `selected_model`；回帧的 `model` 字段不能当用户可见模型名 |
| N3 | **两个删除会话端点都可用** | `POST /chatglm/backend-api/assistant/conversation/delete`（body `{conversation_id, assistant_id}`）→ 200 `{"message":"success","result":[],"status":0}`；`POST /chatglm/mainchat-api/conversation/bulk_delete`（body `{conversation_ids:[…], assistant_id}`）→ 200 `{"status":0,"message":"success"}` | E1 与 E3 两条路径都活着；E3 的「body 缺 `assistant_id` 会 400」需要在实现里守住 |
| N4 | **`tool_calls` 是帧结构的固定尾巴，不是 function calling** | 每次响应末尾的 tool_calls 项恒为 `{"name":"finish","arguments":"{}"}`；加不加 `tools` 都出现/消失 | 解析器要把这个退化项识别成「无调用」，否则会误生成一次空工具调用 |
| N5 | 每个 content item 都带空的 `"tool_calls":{}` | 抓到 `{"type":"think","tool_calls":{},"think":"Simple"}`、`{"type":"text","text":"1","tool_calls":{}}` | 解析器按 `type` 分流即可，不要把 `tool_calls` 键的存在当成「有工具调用」 |
| N6 | **E1 的「抓 bundle 提取 salt」自救路径当前对本机不可用** | `https://chatglm.cn/main/alltoolsdetail?lang=zh` → 200 但被 Aliyun WAF 脚本替换过，**不含** `main.<hash>.js` 引用；`https://chatglm.cn/main.888d80b8.js` → **404** | SALT 换代时的自救需要真实浏览器（能跑 JS、能过 WAF）；纯 HTTP 客户端现在抓不到 bundle。可行的兜底是**用旧 SALT 直接试签**——本轮实测旧 SALT 仍然有效 |
| N7 | think 是否出现与 model 名无确定关系 | `glm-5.3-flash`、`glm-5g` 出了 think；`glm-5.3`、`glm-5.3-think` 本轮没出 | 能力声明不能按 model 名硬猜「有没有 reasoning」；应按**帧里实际出现 `type:"think"`** 决定是否开 reasoning 通道 |

---

## 5. 下一步（按优先级）

1. **登录态补验**（关掉 O2 refresh、O6 登录态额度）：需要用户按 §1.2 提供 `chatglm_refresh_token`（形态即可，不必贴进对话）。
2. ~~**实现 `zhipu-web` provider 时按 C2/C4/C5/C7 修正协议层**~~ —— ✅ **已做**（2026-12-09）：
   `src/zhipu-web.ts`（882 行）已按真机行为实现协议层，`tests/check-zhipu-web.mjs`（64 项）全绿；
   正文解析走 `mergeZhipuChannel` 七态合并，限流按文案分档且**额度判据排在鉴权判据前面**。
3. ~~**正文 delta 算法照 E3 的 `mergeSnapshots` + `diffDelta` 移植**~~ —— ✅ **已做**，但**没有照抄 E3**：
   实现用的是自写的七态合并（`mergeZhipuChannel`），并**做了反向验证**：
   `scripts/reverse-verify-zhipu.ps1` 把 extend 分支的 delta 从 `b.slice(a.length).join('')` 改成 `incoming`
   后，4 条判据变红（含"末尾全量快照不重复吐（真机 M3 第 19、20 帧）""真机 20 帧完整序列还原成一段正文（不出现 3 遍）"），
   还原后恢复全绿 ⇒ 判据不是白捡的绿灯。
4. ~~**think 通道按 `item.think` 实现**~~ —— ✅ **已做**，并按 N7 用「帧里实际出现 `type:"think"`」决定是否开 reasoning 通道
   （不按 model 名硬猜）。反向验证同样做过：把分流改成只读 `item.text` 后 3 条判据变红。
5. **仍未做**：登录态的两格（O2 refresh、O6 登录态额度）——需要用户放好 `chatglm_refresh_token`。
6. 若要复核 E5（V2EX）与 E6（specialz.org）正文：**本机不可行**——`web.archive.org` 与 `archive.org` 全部连接失败，
   V2EX 被 Cloudflare 拦，specialz.org 域名已过期停放。取证环境限制见 `evidence.md` §4。
