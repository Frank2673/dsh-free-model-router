/**
 * 网页版的**事件流装配层** —— 把「帧」与「DSH 事件」之间的那段公共逻辑抽出来。
 *
 * ── 这条分界线是怎么定的（不是先想出来的，是先写错一遍才定下来的）──
 *
 * 先看四家网页端**真正**不同的地方：
 *
 * | 家 | 建会话 | 帧格式 | 文本位置 |
 * |---|---|---|---|
 * | 通义 | 要先 POST /chats/new 拿 chat_id | 标准 `data:` 单行 | `choices[0].delta.content` + `phase` |
 * | 豆包 | 不用，一次 POST 就够 | `id:`+`event:`+`data:` 三行 | `patch_op[].patch_value.content_block[].content.text_block.text` |
 * | Kimi | 待定 | 待定 | 待定 |
 * | 智谱 | 待定 | 待定 | 待定 |
 *
 * 但再往上看一层，四家**完全一样**的是：
 *
 *   1. 都按块（block）组织输出，块的 index 必须单调递增、不能回头；
 *   2. 正文与思考是两条并行通道，思考里的代码示例**绝不能**当工具调用执行；
 *   3. 文本要先过 `ToolCallStreamFilter`（网页端没有原生 function calling，工具靠提示词注入）；
 *   4. 流结束时必须 `flush()` —— 否则被截断的半截工具块整块丢失，
 *      用户只看到「它说要做，然后没做」；
 *   5. 结尾要按「有没有产生过工具调用」给出 `finish.reason`，并标 `callShape: 'bare'`。
 *
 * 这段有 ~90 行，每家抄一遍就是五份，而**五份里只要有一份漏了 flush，症状是静默的**。
 * 所以把它做成 `createWebStreamWriter()`：provider 只管"这一帧文本是什么"，
 * 上面四件事由本模块统一保证。
 *
 * ── 刻意不做的事 ───────────────────────────────────────────────
 *
 *   - 不解析帧。四家的帧格式差异太大（豆包的三行格式会让只认 `data:` 的通用解析器
 *     **静默丢掉全部内容**），把它塞进来只会得到一个满是 `if` 的空壳。
 *   - 不管 HTTP、不管建会话、不管请求头。那些属于传输层。
 *
 * 于是每个 provider 的 stream 变成一个「读帧 → 调 writer.text() / writer.reasoning()」的循环，
 * 收尾统一调 `writer.finish()`。
 */

import {
  collectToolParamNames,
  ToolCallStreamFilter,
  type ToolSchemaLike,
} from './protocol.ts'

/** 一个网页版 provider 在「产出事件」这件事上需要暴露的最小接口。 */
export interface WebStreamWriter {
  /** 追加一段**正文**。会先过工具解析器。 */
  text(chunk: string): Iterable<any>
  /** 追加一段**思考**内容。只上屏，不过工具解析器。 */
  reasoning(chunk: string): Iterable<any>
  /** 记录服务端回报的用量（各家字段名不同，由 provider 归一后再交进来）。 */
  setUsage(usage: {
    inputTokens: number
    outputTokens: number
    reasoningTokens?: number
  }): void
  /**
   * 收尾。必须调一次，且只能调一次。
   *
   * 它会 flush 工具解析器、补发 usage、给出 finish 事件。
   */
  finish(): Iterable<any>
}

export interface WebStreamWriterOptions {
  /** 本轮下发的工具 schema（用于收窄参数键名，见 adapter.ts 的同类注释）。 */
  tools?: readonly ToolSchemaLike[]
}

/**
 * 创建事件流装配器。
 *
 * ⚠️ 所有返回 `Iterable<any>` 的方法都返回**生成器**而不是数组：调用方用
 * `yield* writer.text(chunk)` 直接展开，不必中间落一个数组。生成器还有一个好处 ——
 * 不迭代就什么都不做，测试里可以只取前两个事件。
 */
export function createWebStreamWriter(options: WebStreamWriterOptions = {}): WebStreamWriter {
  // 块下标：正文块与思考块各自只在首次出现时分配一次，之后复用。
  // 单调递增是宿主侧的要求（同一个 index 不可以在两个块类型之间来回跳）。
  let nextIndex = 0
  let textBlock: number | null = null
  let reasoningBlock: number | null = null
  let toolCallCount = 0
  let usage: { inputTokens: number; outputTokens: number; reasoningTokens?: number } | null = null
  let finished = false

  // 只认本轮真正下发的 schema：网页端是提示词注入的"裸 JSON"，参数键名靠 schema 收窄，
  // 否则模型把任意键都当参数，解析出来的 arguments 会带着一堆幻觉字段。
  const toolParams = collectToolParamNames(options.tools ?? [])
  const filter = new ToolCallStreamFilter(undefined, toolParams)

  /** 取正文块下标；首次调用时先发 block-start。 */
  const openText = function* (): Generator<any, number, void> {
    if (textBlock === null) {
      textBlock = nextIndex++
      yield { type: 'block-start', index: textBlock, blockType: 'text' }
    }
    return textBlock
  }
  const openReasoning = function* (): Generator<any, number, void> {
    if (reasoningBlock === null) {
      reasoningBlock = nextIndex++
      yield { type: 'block-start', index: reasoningBlock, blockType: 'reasoning' }
    }
    return reasoningBlock
  }

  /** 把工具解析器的输出（文本 + 已完成的调用）摊成事件。 */
  const emitParsed = function* (output: {
    text: string
    calls: readonly any[]
  }): Generator<any> {
    if (output.text) {
      const index = yield* openText()
      yield { type: 'text-delta', index, text: output.text }
    }
    for (const call of output.calls) {
      const index = nextIndex++
      toolCallCount += 1
      yield { type: 'block-start', index, blockType: 'tool-call' }
      yield {
        type: 'tool-call-delta',
        index,
        id: call.id,
        name: call.name,
        argumentsDelta: call.arguments,
      }
      yield {
        type: 'block-end',
        index,
        block: { type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments },
      }
    }
  }

  return {
    *text(chunk: string) {
      if (!chunk) return
      yield* emitParsed(filter.push(chunk))
    },

    *reasoning(chunk: string) {
      if (!chunk) return
      const index = yield* openReasoning()
      yield { type: 'reasoning-delta', index, text: chunk }
    },

    setUsage(value) {
      usage = value
    },

    *finish() {
      // 防御：重复调用会产生两套 finish 事件，宿主侧的 block 状态会被打乱。
      if (finished) return
      finished = true

      // 🔴 flush 不是可选项。模型把调用块吐到一半就被截断（网页端很常见：
      // 限流、换行、服务端主动收尾都会发生）时，靠它做宽容解析，
      // 否则那一轮的调用会整块丢失 —— 而用户看到的是"它说了要做然后没做"。
      yield* emitParsed(filter.flush())

      if (usage) {
        yield { type: 'usage', usage: { ...usage, serverTotal: true } }
      }
      if (toolCallCount > 0) {
        // 网页端是**提示词注入**的裸 JSON，不是围栏协议 ⇒ callShape 记 'bare'。
        yield { type: 'finish', reason: { kind: 'tool-calls' }, callShape: 'bare' }
      } else {
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    },
  }
}
