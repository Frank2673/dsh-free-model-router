/**
 * 凭据解析链 —— 回答一个问题：某个 ref 名对应的密钥是什么？
 *
 * ── 为什么要做成"链"而不是直接读一个文件 ─────────────────────────────
 *
 * DSH 生态里同名的密钥可能出现在三个地方，优先级不同、可用性也不同：
 *
 *   1. **宿主凭据服务**（`ctx.credentials.resolve(credentialRef(name))`）
 *      —— 最权威，且写入有独占锁。但它是**异步注入**的，插件初始化早期拿不到。
 *   2. **`<DSH_HOME>/.credentials.yaml` 的 `refs:` 段**（明文内联）
 *      —— 宿主 CLI 装插件时写的那份，实测今天就在用。⚠️ 这是宿主的**私有格式**，
 *         字段结构随时可能变；所以它只当"可用但脆"的一环，且解析失败**不抛错**。
 *   3. **进程环境变量**
 *      —— container / CI 场景。
 *
 * 设计要点：链上任一环失败都**继续下一环**，整体拿不到才回 null。
 * 缺凭据是常态（用户可能只装了两家），不是异常 —— 抛错会让"逐家报告状态"变成"一次全挂"。
 *
 * ── 为什么不缓存解析结果 ───────────────────────────────────────────
 *
 * 密钥可能被用户中途替换（重新登录 / 换 Key）。缓存会让"改了不生效、也不报错"。
 * 但每次请求都读盘也太傻 —— 所以按**文件 mtime + size** 做键：文件没变就复用，
 * 变了就重读。这一层缓存只影响性能，不影响正确性（mtime 变了一定重读）。
 */

import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { resolveDshHome } from './paths.ts'

/** ref 名的合法形状：大写字母、数字、下划线。与宿主的命名习惯一致。 */
const REF_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/** 一次解析的结果：ref → 明文。**绝不含调试输出**。 */
type RefMap = Map<string, string>

interface CacheEntry {
  key: string
  refs: RefMap
}

let cache: CacheEntry | null = null

/** 凭据文件路径（`DSH_HOME` 优先，与插件其它状态目录同一套解析）。 */
export function credentialsFilePath(): string {
  return join(resolveDshHome(), '.credentials.yaml')
}

/**
 * 逐行解析 `refs:` 段。
 *
 * 只认这一种形状（实测得到的真实结构）：
 * ```yaml
 * version: 1
 * refs:
 *   SOME_API_KEY: sk-xxxx
 *   OTHER_ACCOUNT_ABC: '{"token":"…"}'
 * records:
 *   ...
 * ```
 *
 * 三条刻意的实现选择：
 *  - **不引入 YAML 库**：只解析一段扁平的 `KEY: value`，值也可能是带引号的 JSON 串。
 *    为此引一个 YAML 依赖，等于为 20 行代码增加一个攻击面与升级负担。
 *  - **`indent === 0` 即视为离开 refs 段**：refs 的子项一定带缩进，顶格就是下一个顶层键。
 *    （这条踩过坑：最初用 `refsIndent = -1` 初始化，导致读到 0 个 ref，整轮全 SKIP。）
 *  - **去引号但不动内容**：值里可能有 `{` `}` `"`，只剥最外层成对的引号。
 */
export function parseRefs(text: string): RefMap {
  const refs: RefMap = new Map()
  let inRefs = false
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const indent = line.length - line.trimStart().length

    if (!inRefs) {
      if (trimmed === 'refs:') inRefs = true
      continue
    }
    // 顶格 = 离开 refs 段（records: / version: 等）。
    if (indent === 0) break

    const match = /^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(trimmed)
    if (!match) continue
    const name = match[1]
    let value = match[2].trim()
    if (value.length >= 2) {
      const first = value[0]
      const last = value[value.length - 1]
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        value = value.slice(1, -1)
      }
    }
    if (value) refs.set(name, value)
  }
  return refs
}

/** 读 refs 段，带 mtime+size 缓存。文件不存在/读失败 ⇒ 空表（不抛）。 */
function loadRefs(): RefMap {
  const file = credentialsFilePath()
  let stamp: string
  try {
    const stat = statSync(file)
    stamp = `${stat.mtimeMs}:${stat.size}`
  } catch {
    cache = null
    return new Map()
  }
  if (cache && cache.key === stamp) return cache.refs
  let refs: RefMap
  try {
    refs = parseRefs(readFileSync(file, 'utf8'))
  } catch {
    refs = new Map()
  }
  cache = { key: stamp, refs }
  return refs
}

/** 测试用：清掉缓存（改完凭据文件不换 mtime 的场景）。 */
export function resetCredentialCache(): void {
  cache = null
}

/**
 * 从宿主凭据库读一个 ref。
 *
 * `refName` 必须是大写字母/数字/下划线 —— 顺手挡掉 `../` 这类路径穿越尝试
 * （虽然这里只做 Map 查表，但调用方可能把用户输入的名字传进来）。
 */
export function resolveFromCredentialStore(refName: string): string | null {
  if (!REF_NAME.test(refName)) return null
  return loadRefs().get(refName) ?? null
}

/**
 * 合成解析器：宿主注入 > 凭据库文件 > 环境变量。
 *
 * `host` 是可选注入点 —— 接上宿主服务后它自然取得最高优先级，
 * 没接上时退回文件解析，行为不会退化。
 */
export function createCredentialResolver(deps: {
  /** 宿主凭据服务（同步取值版）；拿不到返回 null。 */
  host?: (refName: string) => string | null
  env?: Record<string, string | undefined>
} = {}): (refName: string) => string | null {
  const env = deps.env ?? process.env
  return (refName: string) => {
    if (deps.host) {
      try {
        const value = deps.host(refName)
        if (value) return value
      } catch {
        // 宿主服务抛错（未注入/版本不符）不应拖垮整条链。
      }
    }
    const fromStore = resolveFromCredentialStore(refName)
    if (fromStore) return fromStore
    const fromEnv = env[refName]
    return typeof fromEnv === 'string' && fromEnv.trim() ? fromEnv.trim() : null
  }
}

/**
 * 该 ref 有没有配（不暴露值）。
 *
 * 面板与诊断只要这个布尔 —— 让它单独成函数，是为了**没有别的地方需要用值**
 * 时也不会顺手把值传出去。
 */
export function hasCredential(refName: string, deps: { host?: (n: string) => string | null; env?: Record<string, string | undefined> } = {}): boolean {
  return createCredentialResolver(deps)(refName) !== null
}

/** 已配置的 ref 名清单（只给名字，不给值）。 */
export function listConfiguredRefs(): string[] {
  return [...loadRefs().keys()]
}
