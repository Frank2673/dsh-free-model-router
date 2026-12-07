/**
 * CCG 五要素（P0 Task 4）：
 * 条件＝host 端多个 webServer 前缀都要读 JSON 请求体并回 JSON 响应；
 * 动作＝把基座原有的 BodyError / readJsonBody / sendJson 原样搬到这里，
 *       src/index.ts 与 src/router-api.ts 各自 import，不再互相 import（避免循环依赖）；
 * 目标＝路由 API 与基座 API 共用同一套错误语义（413/400/408）与响应头；
 * 验证＝tests/check-round2.mjs（F16 三条：只 close 要结算、超限报 413、正常解析）
 *       + tests/check-router-api.mjs（错误码映射）；
 * 边界＝只搬代码，不改行为；限额（256 KiB）与 10 秒超时保持原值。
 */

/**
 * 读取并解析 JSON 请求体。
 *
 * ⚠️ 审计 F16 修的三件事：
 *  - **生命周期**：客户端只触发 `close`/`aborted`（不发 `end`/`error`）时，旧实现会**永不结算**，
 *    那个 Promise 连同它的监听器一起挂着；现在把 close/aborted 也当"结束"，并且**每种结局都清监听**。
 *  - **应用层超时**：慢速上传没有 deadline，一个连接可以永远占着；现在 10 秒截止。
 *  - **结构化错误**：超限旧实现是 `destroy()` 后 resolve(undefined)，调用方只能报"缺少 payload"，
 *    客户端更可能只看到断连。现在抛带状态码的 BodyError，由 handler 统一回 413/400/408。
 */
export class BodyError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export async function readJsonBody(req: any, limitBytes = 256 * 1024): Promise<any> {
  return await new Promise((resolve, reject) => {
    let size = 0
    let settled = false
    const chunks: Buffer[] = []
    const cleanup = () => {
      clearTimeout(timer)
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      req.off('aborted', onAborted)
      req.off('close', onClose)
    }
    const done = (error?: Error, value?: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      if (error) {
        // 主动把剩余请求体丢掉，避免连接卡在"客户端还在写、我们已不读"的状态
        try {
          req.resume?.()
        } catch {}
        reject(error)
      } else {
        resolve(value)
      }
    }
    const onData = (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += bytes.byteLength
      if (size > limitBytes) {
        done(new BodyError(413, `请求体过大（上限 ${Math.floor(limitBytes / 1024)} KiB）`))
        return
      }
      chunks.push(bytes)
    }
    const onEnd = () => {
      if (chunks.length === 0) {
        done(undefined, {})
        return
      }
      try {
        done(undefined, JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        done(new BodyError(400, '请求体不是合法 JSON'))
      }
    }
    const onError = () => done(new BodyError(400, '读取请求体失败'))
    const onAborted = () => done(new BodyError(400, '请求已中止'))
    const onClose = () => {
      // `close` 在正常结束之后也会触发 —— 只有"还没收完就关了"才算中止
      if (!req.complete) onAborted()
    }
    const timer = setTimeout(() => done(new BodyError(408, '读取请求体超时')), 10_000)
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
    req.on('close', onClose)
  })
}

export function sendJson(res: any, status: number, payload: unknown): void {
  const text = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(text)
}
