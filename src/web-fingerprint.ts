/**
 * 浏览器指纹的**一致性构造** —— 网页版接入里最容易静默失败的一层。
 *
 * ── 为什么需要这个模块（不是风格问题，是踩出来的）──────────────
 *
 * 豆包网页端实测：请求头里 UA 写 Chrome 但结尾没有 `SamanthaDoubao/<版本>`，
 * 服务端返回的是
 *
 *     {"code":710022004,"message":"rate limited"}
 *
 * ——**它说限流，但根本没受理请求**。你按限流去处理（退避重试、换账号、降低频率），
 * 全部无效；真实原因只是「你不是桌面客户端」。这类错误最贵的地方在于它**指错方向**。
 *
 * 同一次实测里第二个坑：`Referer: https://www.doubao.com/` 也不行，必须是
 * `chrome://doubao-chat/`。https 的 referer 等于自证"我是浏览器"，而它要的是 app。
 *
 * ── 所以这里的做法 ─────────────────────────────────────────────
 *
 * 不再让每个 provider 手写一堆 header，而是**声明一个指纹档案**，由本模块生成全部头。
 * 档案里的字段互相印证（UA 里的 Chrome 版本 == `sec-ch-ua` 里的版本号 == `sec-ch-ua-platform`
 * 与 `Sec-Fetch-*` 的组合），改一处就不会漏改另一处。
 *
 * `check-fingerprint.mjs` 守着这条：它会真的解析生成出来的 UA 与 sec-ch-ua，断言两者版本相同、
 * 平台串一致、Referer 的 scheme 与 profile 声明的形态相符。**写歪了会红**。
 *
 * ── 边界 ─────────────────────────────────────────────────────
 *
 * 只生成"声明式"的静态头。动态值（cookie、一次性令牌、请求 id）由调用方在
 * `extra` 里给 —— 本模块不认识任何具体站点，也不读磁盘。
 */

/** 一个站点的客户端形态。决定 Referer 的 scheme 与 UA 尾巴。 */
export interface ClientShape {
  /**
   * `web`   = 普通浏览器：Referer 用 https，UA 是标准 Chrome 串。
   * `electron` = 桌面客户端：Referer 用协议 scheme（如 `chrome://doubao-chat/`），
   *              UA 末尾追加客户端标识 —— 这两件事必须同时发生，拆开就会被识破。
   */
  kind: 'web' | 'electron'
  /** `electron` 形态下 UA 末尾的客户端标识，如 `SamanthaDoubao/2.31.4`。 */
  appToken?: string
  /** 站点 origin（不带尾斜杠），如 `https://www.doubao.com`。 */
  origin: string
  /** `electron` 形态下要伪装成的内部页面，如 `chrome://doubao-chat/`。 */
  appReferer?: string
}

/** 一份可复用的浏览器身份。同一份档案生成的头彼此一致。 */
export interface FingerprintProfile {
  /** 档案名，写进日志便于排查（如 `doubao-desktop`）。 */
  id: string
  /** Chrome 主版本号。UA 与 sec-ch-ua 都由它派生，**不要在两处各写一遍**。 */
  chromeVersion: number
  /** 完整版本号（UA 里用），缺省 `${chromeVersion}.0.0.0`。 */
  chromeFullVersion?: string
  platform: 'Windows' | 'macOS' | 'Linux'
  /** GPU 品牌串；缺省按平台给一个常见值。 */
  gpuVendor?: string
  /** 语言头。 */
  languages?: string
  /** 站点客户端形态。 */
  shape: ClientShape
}

/** 平台 → 缺省 GPU 串（这些是真实浏览器会报的常见值，不是编的）。 */
const DEFAULT_GPU: Record<FingerprintProfile['platform'], string> = {
  Windows: '"Google Inc. (Intel)"',
  macOS: '"Google Inc. (Apple)"',
  Linux: '"Google Inc. (Mesa)"',
}

/** 平台 → `sec-ch-ua-platform` 的字面值（带引号，这是头里真实的样子）。 */
const PLATFORM_HEADER: Record<FingerprintProfile['platform'], string> = {
  Windows: '"Windows"',
  macOS: '"macOS"',
  Linux: '"Linux"',
}

/** 平台 → UA 里的系统段。macOS 的 UA 把版本号写成固定 `10_15_7`，这是 Chrome 的既有行为。 */
const PLATFORM_UA: Record<FingerprintProfile['platform'], string> = {
  Windows: 'Windows NT 10.0; Win64; x64',
  macOS: 'Macintosh; Intel Mac OS X 10_15_7',
  Linux: 'X11; Linux x86_64',
}

/**
 * 生成一份档案对应的全部请求头。
 *
 * 返回的头**不含** cookie / authorization / 请求 body 相关的字段 —— 那些是凭证与业务，
 * 不是指纹，混在一起会让"这份档案到底伪装了什么"变得看不出来。
 */
export function buildFingerprintHeaders(profile: FingerprintProfile): Record<string, string> {
  const full = profile.chromeFullVersion ?? `${profile.chromeVersion}.0.0.0`
  const gpu = profile.gpuVendor ?? DEFAULT_GPU[profile.platform]
  const isElectron = profile.shape.kind === 'electron'

  // UA 的两个形态差异只有尾巴：客户端形态要追加 app token。
  // （`navigator.userAgent` 在 Electron 里就是长这样。）
  const uaBase =
    `Mozilla/5.0 (${PLATFORM_UA[profile.platform]}) AppleWebKit/537.36 ` +
    `(KHTML, like Gecko) Chrome/${full} Safari/537.36`
  const userAgent =
    isElectron && profile.shape.appToken ? `${uaBase} ${profile.shape.appToken}` : uaBase

  // Referer 在两种形态下完全不同：
  //   web      → 用站点首页；少一个它有些站点会 403
  //   electron → 必须用内部 scheme，写成 https 反而被当成浏览器拒掉
  const referer =
    isElectron && profile.shape.appReferer
      ? profile.shape.appReferer
      : `${profile.shape.origin}/`

  const headers: Record<string, string> = {
    'User-Agent': userAgent,
    Referer: referer,
    Origin: profile.shape.origin,
    'accept-language': profile.languages ?? 'zh-CN,zh;q=0.9',
    // 下面三个必须与 UA 的版本号一致；写死数字就会与 UA 打架。
    'sec-ch-ua': `"Chromium";v="${profile.chromeVersion}", "Not.A/Brand";v="8", ${gpu};v="${profile.chromeVersion}"`,
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': PLATFORM_HEADER[profile.platform],
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
  }
  return headers
}

/**
 * 自检：档案内部有没有互相矛盾的地方。
 *
 * 为什么要在**生成之后**再解析一遍而不只信构造逻辑：构造逻辑只保证"我按同一个变量算了两处"，
 * 不保证"这两处在语法上真的等价"。比如有人把 `gpuVendor` 传成不带引号的 `Google Inc. (Intel)`，
 * 生成的 `sec-ch-ua` 就会缺引号、整条头非法 —— 那种错只有解析一遍才看得见。
 *
 * 返回空数组表示没问题；否则每条是一句人话，直接可以放进错误消息。
 */
export function auditFingerprint(profile: FingerprintProfile): string[] {
  const problems: string[] = []
  const headers = buildFingerprintHeaders(profile)
  const ua = headers['User-Agent'] ?? ''

  // 1) UA 里的 Chrome 主版本是否与档案一致
  const uaVersion = /Chrome\/(\d+)/.exec(ua)?.[1]
  if (uaVersion !== String(profile.chromeVersion)) {
    problems.push(`UA 的 Chrome 主版本是 ${uaVersion ?? '缺失'}，档案声明 ${profile.chromeVersion}`)
  }

  // 2) sec-ch-ua 的版本是否与 UA 一致（这是最常被写歪的一对）
  //
  // ⚠️ 只比「Chromium」那一段。`"Not.A/Brand";v="8"` 是 Chrome 固定塞进去的
  // GREASE 假品牌（版本号 8 十几代不变，与浏览器版本无关）—— 把它一起比会得到
  // 「147/8/147 与 147 不一致」这种假报警，而这正是加校验要避免的事：
  // 一条永远在响的警报，会训练人忽略真警报。
  const secUa = headers['sec-ch-ua'] ?? ''
  const chromiumSeg = /"Chromium";v="(\d+)"/.exec(secUa)?.[1]
  if (!chromiumSeg) {
    // 退一步：没有 Chromium 段时用"去掉 GREASE 段后剩下的版本"，
    // 至少还能发现"整个 sec-ch-ua 都没写版本号"这种情况。
    const rest = secUa.replace(/"Not\.A\/Brand";v="\d+"/g, '')
    const restVersions = [...rest.matchAll(/v="(\d+)"/g)].map((m) => m[1])
    if (restVersions.length === 0) {
      problems.push('sec-ch-ua 里没有可解析的版本号')
    } else if (restVersions.some((v) => v !== String(profile.chromeVersion))) {
      problems.push(`sec-ch-ua 的版本 ${restVersions.join('/')} 与档案 ${profile.chromeVersion} 不一致`)
    }
  } else if (chromiumSeg !== String(profile.chromeVersion)) {
    problems.push(`sec-ch-ua 的 Chromium 版本 ${chromiumSeg} 与档案 ${profile.chromeVersion} 不一致`)
  }

  // 3) electron 形态必须同时有 UA 尾巴与协议 scheme 的 Referer —— 拆开就会被识破
  if (profile.shape.kind === 'electron') {
    /**
     * ⚠️ 这里原先写的是 `if (!ua.includes('/'))` —— **那条检查永远不会响**。
     * 标准 UA 里 `Mozilla/5.0`、`AppleWebKit/537.36` 全都带斜杠，`includes('/')` 恒为真。
     * 也就是说：UA 尾巴漏了，这条"守卫"照样沉默。
     * 现在改成两段式：先看有没有声明 appToken，再看 UA 是不是真的以它结尾。
     */
    const token = profile.shape.appToken
    if (!token) {
      problems.push(
        'electron 形态没有声明 appToken —— UA 会缺少客户端标识，服务端会把它当成浏览器',
      )
    } else {
      if (!/^[A-Za-z][\w.-]*\/\d+/.test(token)) {
        problems.push(`appToken "${token}" 不是 \`Name/x.y.z\` 的形状`)
      }
      if (!ua.endsWith(token)) {
        problems.push(`UA 没有以声明的客户端标识 "${token}" 结尾，实际结尾是 "${ua.slice(-40)}"`)
      }
    }
    const referer = headers.Referer ?? ''
    if (!referer || referer.startsWith('https://') || referer.startsWith('http://')) {
      problems.push(`electron 形态的 Referer 必须是协议 scheme，当前是 "${referer}"`)
    }
  }

  // 4) web 形态不该出现协议 scheme
  if (profile.shape.kind === 'web') {
    const referer = headers.Referer ?? ''
    if (referer && !/^https?:\/\//.test(referer)) {
      problems.push(`web 形态的 Referer 应当是 http(s)，当前是 "${referer}"`)
    }
  }

  // 5) sec-ch-ua-platform 的引号必须成对（少了引号整条头在服务端解析不出来）
  const platformHeader = headers['sec-ch-ua-platform'] ?? ''
  if (!/^".*"$/.test(platformHeader)) {
    problems.push(`sec-ch-ua-platform 缺少引号："${platformHeader}"`)
  }

  return problems
}

/**
 * 合成最终请求头：档案头 < 调用方的站点头 < 凭证头。
 *
 * 顺序是刻意的 —— 越靠后越具体：
 *   - 档案是"这个浏览器长什么样"，不该被站点覆盖；
 *   - 站点头是"这个接口额外要什么"（如豆包的 `agw-js-conv`）；
 *   - 凭证是"我是谁"，永远最后写。
 *
 * `extra` 里值为 `undefined` 的键会被跳过，方便调用方写 `{ cookie: maybeCookie }`。
 */
export function composeHeaders(
  profile: FingerprintProfile,
  extra: Record<string, string | undefined> = {},
): Record<string, string> {
  const out: Record<string, string> = { ...buildFingerprintHeaders(profile) }
  for (const [name, value] of Object.entries(extra)) {
    if (value === undefined || value === '') continue
    out[name] = value
  }
  return out
}

/** 把 cookie 对象写成 `k=v; k2=v2`。值里含 `;` 的会被跳过（写进去只会把整条头弄坏）。 */
export function cookieHeader(cookies: Record<string, string> | undefined): string | undefined {
  if (!cookies) return undefined
  const parts: string[] = []
  for (const [name, value] of Object.entries(cookies)) {
    if (!name || typeof value !== 'string' || value === '') continue
    if (/[;\r\n]/.test(value)) continue
    parts.push(`${name}=${value}`)
  }
  return parts.length > 0 ? parts.join('; ') : undefined
}
