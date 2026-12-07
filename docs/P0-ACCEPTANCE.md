# P0 端到端验收记录

- **插件**：`dsh-free-model-router` v0.1.0（仓库 `19-dsh-free-model-router`）
- **验收日期**：2026-12-08（宿主运行于 `http://127.0.0.1:3080`，DSH `0.2.1-rc.5` / commit `d4db512`）
- **验收基线 commit**：`f367180 test(p0): tighten router task assertions against false-green mutants`
- **执行方式**：本机真实宿主（`dsh web`）+ 真实浏览器（Edge 158）CDP 直连，非 mock

---

## 一句话结论

P0 的四个交付面（host API / 设置面板 / 注入卸载 / 落盘与回滚）在真实宿主里**全部跑通**，
面板可见、可点、交互闭环成立；卸载后无僵尸路由残留。
唯一遗留问题在**注入器侧**（不是本插件代码）：`dev_uninject_plugin` 往 profile patch 里写的
`disabled: true` 残留条目无法被自动删除，会屏蔽未来的官方装配路径 —— 已交付清理脚本（见第六节）。

---

## 二、验收矩阵（证据分档）

| # | 验收项 | 结论 | 证据 |
|---|---|---|---|
| 1 | 注入后 host fiber 注册、client bundle 可取 | **已验证** | 第三节 |
| 2 | `GET /free-model-router/api/routes` 返回路由表 | **已验证** | 第三节 |
| 3 | 未知子路由返回 404 + 结构化错误 | **已验证** | 第三节 |
| 4 | 非法 id / 缺 id 返回 400 且**不落盘** | **已验证** | 第四节 |
| 5 | 设置页出现「免费模型路由」分区（order 47） | **已验证** | 第五节 + 截图 |
| 6 | 面板列出 1 条 `deepseek-web` 路由、徽章正确 | **已验证** | 第五节 + 截图 |
| 7 | 面板按钮可点、点后 host API 与落盘同步变化 | **已验证** | 第五节 |
| 8 | 面板不伪造额度数字 | **已验证** | 第五节（文案「未接入官方接口」） |
| 9 | 面板无 console error | **已验证** | 第五节（无本插件条目） |
| 10 | 卸载后 fiber 消失、host API 变 404（无僵尸路由） | **已验证** | 第六节 |
| 11 | 卸载不删用户配置 | **已验证** | 第六节（`routes.json` 保留） |
| 12 | 重新注入后完全恢复可用 | **已验证** | 第六节 |
| 13 | 离线用例全绿 | **部分验证** | 第七节（82/84，2 个 FAIL 为环境限制） |
| 14 | `imageRequestTarget` 真实调用路径 | **未验证** | 第八节 |
| 15 | 官方 API provider / 跨供应商切换 / 真实额度 | **未验证（P1/P2）** | 第八节 |
| 16 | profile patch 残留清理 | **未验证（需用户执行）** | 第六节 |

---

## 三、Step 1 注入 + host API

### 3.1 注入

```bash
dev_inject_plugin "E:/AI_Project/Deepseek Harness resource/19-dsh-free-model-router"
```

```
OK: dsh-free-model-router 已注入（junction=C:\Users\hr173\.dsh\profiles\web\node_modules\dsh-free-model-router）- host ✓ - client ✓ (lib/client.js)
```

`dev_plugin_status` 中该插件条目状态为 `[injected]`。
provider id 为 `deepseek-web`，与基座插件 `dsh-deepseek-web-login` 的 provider 不冲突，
本机另一个在跑的 `dsh-our-free-model` 用的是 `our-free-model` / `our-free-model-region`，同样不冲突。

### 3.2 client bundle 可取

```bash
curl -g -o /dev/null -w "HTTP=%{http_code} size=%{size_download}\n" \
  "http://127.0.0.1:3080/plugins/??dsh-free-model-router/client.js&rev=7b690ae703c7"
```

```
HTTP=200 size=175272
```

（combo URL 必须用 `&rev=`，不是 `?rev=`；curl 需要 `-g` 关闭括号解析。）

### 3.3 host API

```bash
curl -s -w "\nHTTP=%{http_code}\n" http://127.0.0.1:3080/free-model-router/api/routes
```

```
{"currentId":"deepseek-web","routes":[{"id":"deepseek-web","provider":"deepseek-web","enabled":true,"priority":0,"quotaLimit":null}]}
HTTP=200
```

```bash
curl -s -w "\nHTTP=%{http_code}\n" http://127.0.0.1:3080/free-model-router/api/nope
```

```
{"ok":false,"error":"unknown route /nope"}
HTTP=404
```

该前缀不经宿主登录认证（裸 curl 即可访问），便于诊断。

---

## 四、写入路径与错误语义

```bash
# 非法 id
curl -s -X POST -H 'content-type: application/json' -d '{"id":"nope"}' \
  http://127.0.0.1:3080/free-model-router/api/routes/select      # → 400
# 缺 id
curl -s -X POST -H 'content-type: application/json' -d '{}' \
  http://127.0.0.1:3080/free-model-router/api/routes/select      # → 400
# 非法 toggle
curl -s -X POST -H 'content-type: application/json' -d '{"id":"nope"}' \
  http://127.0.0.1:3080/free-model-router/api/routes/toggle      # → 400
```

三次 400 之后 `~/.dsh/free-model-router/` 目录**不存在** ⇒ 非法输入不落盘（符合 Task 3 契约）。

合法写入：

```bash
curl -s -X POST -H 'content-type: application/json' -d '{"id":"deepseek-web"}' \
  http://127.0.0.1:3080/free-model-router/api/routes/select
curl -s -X POST -H 'content-type: application/json' -d '{"id":"deepseek-web"}' \
  http://127.0.0.1:3080/free-model-router/api/routes/toggle
```

`~/.dsh/free-model-router/routes.json` 真实生成（原子写：写 `.tmp` 再 `rename`）：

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

---

## 五、Step 2 设置页面板（真实 UI）

### 5.1 面板位置与打开方式

设置页左侧分区列表里「免费模型路由」排在「DeepSeek 网页登录」之后（order 47 vs 46）。

⚠️ **本机打开设置页的入口不是侧栏齿轮**：宿主自带的齿轮 fallback 被 account 插件的
账号菜单占用了 `settings.launcher` 槽位，页面上只渲染出一行占位、不渲染齿轮按钮
（DOM 里只有 `..._triggerRow`，没有 `..._trigger`）。真实路径是
**点左下角账号头像 → 菜单里选「设置」**（快捷键 `Ctrl+Alt+,`）。

这属于宿主侧插件交互，**不是本插件问题**。

### 5.2 面板 DOM 断言

用 CDP `Runtime.evaluate` 在真实页面里取值：

| 检查项 | 结果 |
|---|---|
| `document.querySelectorAll('[class*=dswr]')` | **18 个节点** |
| `document.getElementById('dsh-free-model-router-styles')` | **存在**（自带样式表已幂等注入） |
| `data-slot` 集合 | 含 `settings.section` |

面板实际文案：

```
免费模型路由
统一管理各个免费模型供应商：手动切换当前路由，或单独启停某一条。
当前为 P0 骨架：网页登录态接入违反 DeepSeek 服务条款，风险自负；每日额度尚未接入官方接口，这里不显示数字。
[刷新]
deepseek-web   [当前使用] [已启用]   deepseek-web
今日额度：未接入官方接口（P1 提供真实数值）
[已是当前]  [停用]
```

要点：
- 额度行**只写「未接入官方接口」**，没有任何编造的数字（AGENTS.md 2.5 / P0 约束）。
- 风险提示直接写在面板顶部，不藏在文档里。
- 样式全部走 `--dsw-alias-*`，无 `--theme-*`（AGENTS.md 2.1）。

### 5.3 交互闭环

| 动作 | 观测结果 |
|---|---|
| 点「停用」 | host API `enabled:false`；卡片自动重绘为「已停用」，按钮变「启用」 |
| 点「启用」 | host API `enabled:true`；卡片显示「已启用」 |

⇒ 面板 → host API → 落盘 → 面板重绘 的完整链路在真实 UI 里成立。

> 复核提示：POST 是异步的，点击后立刻 curl 可能读到旧值，复核请 sleep 2~3s 再读。

### 5.4 console

`browser_console` 里**没有本插件相关的任何条目**（错误全部来自其它插件：
skin-center 切换皮肤时 stylesheet 超时、dsh-pet 的 AbortError、we-live 的
`cannot get property "remote.session" without inject`）。

### 5.5 截图

- 归档：`docs/assets/p0-router-panel.png`（1280×800）
- 原始出处：`E:\AI_Project\Deepseek Harness resource\.tmp\router-panel-visible.png`

![P0 路由面板](assets/p0-router-panel.png)

---

## 六、Step 3 卸载回滚

### 6.1 卸载

```bash
dev_uninject_plugin dsh-free-model-router
```

```
OK: 卸载完成
- entry 已卸载
- profile patch 已写 disabled（阻断自装配，防 refresh 加回）
- registry 已清理
- junction 已删除
- client 模块表已清理
```

### 6.2 卸载后核查（无残留）

| 检查 | 结果 |
|---|---|
| `dev_plugin_status` | loader entries 里 `dsh-free-model-router` **条目已消失**；统计 `uninject 6✓/0✗` |
| `GET /free-model-router/api/routes` | **HTTP 404 空 body**（卸载前是 200 + JSON）⇒ 无僵尸路由 |
| `profiles/web/node_modules/` 下 | 本插件 junction **已删除**（只剩 `dsh-our-free-model`） |
| `~/.dsh/free-model-router/routes.json` | **仍在**（用户配置不因卸载而丢） |

### 6.3 重新注入 → 完全恢复

```bash
dev_inject_plugin "E:/AI_Project/Deepseek Harness resource/19-dsh-free-model-router"
# → OK: 已注入（junction=...）- host ✓ - client ✓
```

- `GET /free-model-router/api/routes` → 200，路由表完整
- client bundle → 200 / 175272 B（与卸载前同尺寸）

### 6.4 ⚠️ 遗留问题：profile patch 的 `disabled` 残留

**现象**：`dev_uninject_plugin` 会往 `~/.dsh/profiles/web/cordis.patch.yml` 追加：

```yaml
# 已卸载插件（dsh-free-model-router）：disabled 阻断其 bundle patch 自装配
- id: dsh-free-model-router
  disabled: true
```

**根因**：注入器 `dsh-super-injector/lib/index.js` 的 `writePatch`（约 `:7359`）**只追加**，
按 id 去重，**没有任何删除条目的函数**（`grep removePatch|deletePatch|unlinkPatch` = 0 命中）。
`writePatch` 的调用点只有两处：卸载时写 `disabled: true`（约 `:8451`）与 self-test（约 `:9537`）。
⇒ 卸载→重装循环后，这条 `disabled: true` 会**永久残留**。

**当前影响**：对走 loader 幽灵 entry 的注入路径**无害**（本次重装实测 host/client 均正常）。
但它会屏蔽**官方装配路径**（`dsh plugin add` / `dev_install_package`）——
那条路径读的正是 patch 文件里的 `disabled`。

**处置**：Agent 不擅自改 `~/.dsh/**`（AGENTS.md 写入边界），改为交付幂等清理脚本：

```bash
# 先看会删什么（默认 dry-run，不改任何文件）
node scripts/clean-profile-patch.mjs --dry-run --plugin dsh-free-model-router

# 真正清理（会先备份成 <file>.bak-<时间戳>）
node scripts/clean-profile-patch.mjs --plugin dsh-free-model-router
```

脚本只动 `~/.dsh/profiles/*/cordis.patch.yml`，只删「id 命中目标」且「块内含 `disabled: true`」的块，
删前自动备份，幂等。**该命令需用户手动执行**（Agent 只交付，不代跑）。

dry-run 实跑输出：

```
[web] C:\Users\hr173\.dsh\profiles\web\cordis.patch.yml
  - 删残留条目: id=dsh-free-model-router（含 disabled: true）

扫描 profile 数: 4；命中残留的文件数: 1；模式: dry-run（未改任何文件）
```

> 注：宿主里另一个插件 `dsh-whale-heart` 也有同类残留，属于同一注入器问题，未处理。

---

## 七、测试证据

### 7.1 本插件相关用例（全部实跑，全绿）

```
check-router-api           通过 9 项，全部通过 OK
check-router-panel         通过 9 项，全部通过 OK
check-provider-adapter     通过 10 项，全部通过 OK
check-router-routes        通过 12 项，全部通过 OK
check-ui-copy              通过 13 项，全部通过 ✅
```

### 7.2 全量离线回归

```
node scripts/test-offline.mjs
[test] 82/84 个用例文件通过
  FAIL check-devtools.mjs
  FAIL check-resume-after-restart.mjs
```

两个 FAIL 均为 `spawn EPERM`（沙箱不允许 Node 派生子进程），
本轮**未改动**这两个文件，基座未改动时同样失败 ⇒ **非回归**。
但 `test-offline.mjs` 的整体退出码为 1，故「全量整体通过」**不记为已验证**。

### 7.3 Task 4 反向验证（承接）

`PASS 21 / FAIL 0 / SKIP 0` —— 每条关键判据都在「把实现改坏 → 对应测试必须变红 →
还原 → 复跑确认恢复后绿」的循环里验证过（详见 `.superpowers/sdd/2026-12-07-p0-router-skeleton/task-4-report.md`）。

---

## 八、P0 未覆盖（留给 P1/P2）

| 项 | 归属 | 现状 |
|---|---|---|
| 官方 API provider（如 DeepSeek 官方 key 通道） | **P1** | 未实现；当前只有 `deepseek-web` 网页登录态通道 |
| 跨供应商自动切换（多 provider 间按策略择优） | **P1** | 未实现；`routes.json` 的 `priority` 字段已预留但**无语义** |
| 额度真实数字（`checkQuota` / `noteUsage`） | **P1** | 未接入；`ProviderAdapter` 接口留了位置，面板显示「未接入官方接口」 |
| 多条 enabled 路由的 priority 择优语义 | **P1** | 待定：`toggleRoute` 目前保留 `currentId` 不变 |
| 自动故障转移 | **P1** | 未实现 |
| `routes.json` schema 版本号 | **P2** | 当前无版本字段 |
| `imageRequestTarget` 的真实调用路径 | **未验证** | 已实现且有单测覆盖语义，但本轮没有真实图片请求流经 registry；属 Task 4 遗留项 |

---

## 九、给下一位接手的人

1. 装插件走 `dev_inject_plugin`（注入路径），不要走 `dsh plugin add`——
   后者会被第六节那条 patch 残留挡住。
2. 打开设置页走**账号头像 → 设置**，侧栏齿轮在本机不渲染。
3. 改完面板记得 `node scripts/build.mjs` 再 `dev_reload_package dsh-free-model-router`，
   否则浏览器拿到的是旧 bundle（`rev` 会变）。
4. 判据别只测正常路径：沿用 Task 4 的反向验证习惯，先问「实现坏了这条测试会红吗」。
