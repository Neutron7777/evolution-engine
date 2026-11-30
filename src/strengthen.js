/**
 * The strengthener: one pass over the user's own words, before the agent reads
 * them.
 *
 * It is deliberately NOT a planner and NOT a chat partner. It receives one
 * message, returns one rewritten message, and stops. The original words are
 * kept verbatim underneath the rewrite so the agent — and the user — can always
 * see what was actually asked for.
 *
 * Everything here is pure: the model call lives in index.js.
 */

const ACK = /^(好|好的|行|可以|嗯+|对|是|ok|okay|收到|继续|go|yes)[。.!！?？\s]*$/i
const PREFIX = /^([[【!！/])/
const MARK = '【强化后的指令】'
const MAX_OUTPUT = 1600

/** Verbs that mark an instruction: the user wants something changed. */
const TASK = /(帮我|给我|麻烦|做个|做一个|做一下|做掉|做一版|写|改|删|加|实现|搭建|搭|建|查|找|整理|跑|测|修|优化|重写|生成|导出|安装|配置|画|设计|迁移|清理|部署|替换|补|拆|合并|拆成|build|write|fix|add|refactor|test|implement|create|run|make|check|remove|update|rewrite|migrate)/i
/** Questions and opinions are conversation, not instruction. */
const ASK = /([?？]\s*$|你觉得|你认为|你说呢|是不是|为什么|怎么办|咋办|行不行|好不好|对不对)/i

/**
 * Only task-like messages are rewritten. Discussion, opinions and replies pass
 * through untouched — rewriting an argument changes what the user meant.
 */
const ACTION = /(帮我|给我|麻烦|请|能不能|可以帮|需要你|做|写|改|删|加|查|找|读|跑|测|修|优化|重写|生成|导出|安装|配置|画|设计|迁移|清理|部署|替换|补|拆|合并|整理|调研|研究|分析|总结|对比|复盘|评估|检查|确认|验证|实现|搭建|build|write|fix|add|refactor|test|implement|create|run|make|check|remove|update|rewrite|migrate|review|analyze|research|summari[sz]e)/i
const DELIVERABLE = /(报告|清单|方案|文档|代码|文件|脚本|测试|截图|表格|总结|计划|配置|版本|名单|对照|结论)/i
const REQUEST = /(帮我|给我|麻烦|请|能不能|可以帮|需要你)/i
const SOCIAL = /^(在吗|你好|嗨|hi|hello|谢谢|多谢|辛苦了|哈哈+|嗯+|好|好的|行|可以|收到|ok|okay|yes|no|不|算了)[。.!！?？~\s]*$/i
const ENDS_SOFT = /(吗|呢|吧)\s*[?？]?\s*$/
/** A complaint is a work request in this user's voice, even without a verb. */
const NEED = /(太弱|不好用|不识别|不工作|有问题|报错|失败|崩了|不行|不对|没用|卡住|太慢|缺东西|少了|想要|希望)/
/** Asking my opinion is a discussion, not an order — unless it also says 帮我/麻烦. */
const CONSULT = /(你觉得|你认为|你说呢|是不是|为什么|怎么办|怎么做|咋办|行不行|好不好|对不对|怎么想)/

/**
 * Why a message does or does not get strengthened.
 *
 * The gate used to be "contains one of these verbs" and missed most real
 * requests. Coverage now comes from a score with visible reasons: when the user
 * says a message was not recognised, the reasons say which rule decided it.
 */
export function explainDecision(text, cfg = {}) {
  const raw = String(text ?? '').trim()
  const reasons = []
  const score = { value: 0 }

  if (cfg.strengthen === 'off') return { strengthen: false, score: 0, reasons: ['配置关闭强化'] }
  if (raw === '') return { strengthen: false, score: 0, reasons: ['空消息'] }
  if (raw.startsWith(MARK) || raw.includes(MARK)) return { strengthen: false, score: 0, reasons: ['已是强化后的指令，防重复'] }
  if (PREFIX.test(raw)) return { strengthen: false, score: 0, reasons: ['前缀 ! / / 【 表示免强化'] }
  if (SOCIAL.test(raw)) return { strengthen: false, score: 0, reasons: ['寒暄/确认，没有可执行内容'] }
  if (cfg.strengthenMode === 'all') {
    return { strengthen: true, score: 0, reasons: ['all 模式：全部强化'] }
  }
  if (CONSULT.test(raw) && !REQUEST.test(raw)) {
    return { strengthen: false, score: 0, reasons: ['在征求意见/讨论，没有明确的请求'] }
  }

  if (ACTION.test(raw)) {
    score.value += 3
    reasons.push('含动作词 +3')
  }
  if (REQUEST.test(raw)) {
    score.value += 2
    reasons.push('含请求语 +2')
  }
  if (NEED.test(raw)) {
    score.value += 2
    reasons.push('描述了问题/需求 +2')
  }
  if (DELIVERABLE.test(raw)) {
    score.value += 1
    reasons.push('提到交付物 +1')
  }
  if (raw.length >= (Number(cfg.strengthenMinChars) || 2)) {
    score.value += 1
    reasons.push('长度足够 +1')
  }
  if (/[?？]\s*$/.test(raw)) {
    score.value -= 1
    reasons.push('以问号结尾 -1')
  }
  if (ENDS_SOFT.test(raw)) {
    score.value -= 1
    reasons.push('以吗/呢/吧结尾 -1')
  }

  if (cfg.strengthenMode === 'all') {
    return { strengthen: true, score: score.value, reasons: [...reasons, 'all 模式：全部强化'] }
  }
  const strengthen = score.value >= 2
  reasons.push(strengthen ? `得分 ${score.value} ≥ 2，强化` : `得分 ${score.value} < 2，跳过`)
  return { strengthen, score: score.value, reasons }
}

export function shouldStrengthen(text, cfg = {}) {
  return explainDecision(text, cfg).strengthen
}

/**
 * The one request the strengthener makes.
 *
 * Strengthening means making implicit requirements explicit — deliverable,
 * boundaries, acceptance, effort — not rephrasing the sentence. Every clause of
 * the original must survive, because dropping one is how meaning drifts.
 */
export function buildStrengthenRequest(text, cfg = {}) {
  const system = [
    '你是提示词强化器，不是助手：不回答问题、不做对话、不反问。',
    '输入是用户对开发工具说的一句话。你要把它展开成一份可以直接执行的任务单，而不是把这句话换个说法。',
    '',
    '必须遵守：',
    '1. 原话里的每一个要求都要保留。原话有两件事，任务单里就必须有两件事；漏掉任何一件都算失败。',
    '2. 你要补的是执行细节，不是新功能：交付物是什么、必须做到什么、明确不做什么、怎么算做完、投入多少、你的假设。',
    '3. 补的范围必须能从原话推出来。推不出来的，写进「假设」，最多 3 条，让人能否决。',
    '4. 不要用形容词壮胆（“认真”“彻底”“高质量”不算强化），只写能被检查的东西。',
    `5. 不超过 ${Number(cfg.strengthenMaxChars) || 700} 字。`,
    '6. 只输出任务单本身，不要开场白、不要解释你做了什么、不要提问。',
    '',
    '输出格式（照抄这几个标题）：',
    '目标：一句话，与原话一致',
    '要做：',
    '- 原话的每个要求各占一条',
    '交付物：具体到文件或结果形态',
    '明确不做：划出边界',
    '验收：怎么判断做完，要能被检查',
    '投入：大概需要多少步或多少时间',
    '假设：你替用户补的、可被否定的，最多 3 条；没有就写“无”',
  ].join('\n')
  return { system, user: String(text ?? '') }
}

/** Pull one instruction out of whatever the model returned. */
/**
 * Cut an over-long reply at the last sentence end inside the budget.
 *
 * Appending "…" after a hard cut used to make a truncated task order look
 * complete to the finishing check. Cutting on a boundary keeps both honest:
 * a text with no boundary at all is not shipped.
 */
export function truncateAtBoundary(text, limit) {
  const body = String(text ?? '')
  const budget = Number(limit) || 0
  if (body.length <= budget) return body
  const window = body.slice(0, budget)
  let cut = -1
  for (const mark of ['。', '！', '？', '；']) {
    const at = window.lastIndexOf(mark)
    if (at > cut) cut = at
  }
  // An ASCII full stop only counts when something ends there, so 3.5 and
  // paths like out/1.txt are not treated as sentences.
  for (const mark of ['.', '!', '?']) {
    for (let at = window.lastIndexOf(mark); at !== -1; at = window.lastIndexOf(mark, at - 1)) {
      const after = body[at + 1]
      if (after === undefined || /\s/.test(after)) {
        if (at > cut) cut = at
        break
      }
    }
  }
  return cut === -1 ? '' : window.slice(0, cut + 1).trim()
}

export function cleanStrengthened(raw, cfg = {}) {
  let text = String(raw ?? '').trim()
  if (text === '') return ''
  // Drop a fenced block wrapper if the model used one.
  const fence = text.match(/```[a-z]*\n([\s\S]*?)```/i)
  if (fence) text = fence[1].trim()
  text = text.replace(/^(强化后的指令|强化指令|指令)[:：]\s*/i, '').trim()
  const limit = Number(cfg.strengthenMaxChars) || 400
  if (text.length > limit) {
    text = truncateAtBoundary(text, limit)
    // No sentence end inside the budget means it cannot be shipped as complete.
    if (text === '') return ''
  }
  // A question back to the user means it stopped being a rewriter.
  if (/[?？]\s*$/.test(text)) return ''
  return text.slice(0, MAX_OUTPUT)
}

/* ------------------------------------------------------------------------ *
 * Task-order completeness
 *
 * The strengthener is the one place where a model's words are shipped as if the
 * user had typed them, so a half-written task order is worse than no rewrite:
 * it silently drops the requirements that would have come after the cut. These
 * helpers answer one question — did a whole task order come back?
 * ------------------------------------------------------------------------ */

/** The seven headings the rewriter promises, in the order it prints them. */
export const TASK_ORDER_SECTIONS = Object.freeze(['目标', '要做', '交付物', '明确不做', '验收', '投入', '假设'])

/** Six of the seven headings must print; one may be absent, two means a cut. */
const REQUIRED_SECTION_COUNT = 6

/** A character that can only close a complete sentence. */
const TERMINAL_ENDS = new Set(['。', '．', '.', '！', '!', '？', '?', '…', '」', '』', '】', '》', '〉', '）', ')', ']', '”', '’'])

/**
 * A character that means the sentence was still going when the text stopped:
 * a half clause, a dangling bullet, an unclosed quote, a heading with no body.
 * A task order never legitimately ends on one of these.
 */
const DANGLING_ENDS = new Set(['，', ',', '；', ';', '、', '-', '—', '–', '－', '（', '(', '【', '[', '「', '『', '《', '〈', '：', ':', '/', '\\', '～', '~', '＝', '=', '+', '&', '|'])

/** Words that cannot end a Chinese sentence: stopping on one means it was cut. */
const DANGLING_WORDS = ['因为', '所以', '然后', '以及', '并且', '而且', '如果', '但是', '或者', '例如', '比如', '包括', '也就是', '不过']

/** Grammatical particles: a bullet almost never ends on one unless it was cut. */
const PARTICLE_ENDS = /[的地得]$/u

/**
 * …but a few fixed words end in one of those characters and are complete.
 * Kept short on purpose: this is a truncation alarm, not a parser, and a false
 * alarm only means the untouched original goes through instead.
 */
const SAFE_PARTICLE_WORDS = new Set([
  '目的', '有的', '是的', '标的', '别的', '真的', '好的', '对的', '端的', '似的',
  '本地', '外地', '各地', '当地', '内地', '田地', '场地', '产地', '基地', '绿地',
  '营地', '陆地', '驻地', '属地', '落地', '大地', '土地', '山地', '园地', '宝地',
  '阵地', '湿地', '空地', '境地', '目的地',
  '觉得', '记得', '值得', '获得', '使得', '显得', '懂得', '难得', '晓得', '舍得',
  '免得', '省得', '认得', '取得', '赢得',
])

/** Bracket pairs whose opening character must be closed before the order is whole. */
const BRACKET_PAIRS = [['（', '）'], ['(', ')'], ['【', '】'], ['「', '」'], ['『', '』'], ['《', '》'], ['〈', '〉']]
const OPEN_CHARS = new Set(BRACKET_PAIRS.map(([open]) => open))
const CLOSE_CHARS = new Set(BRACKET_PAIRS.map(([, close]) => close))

/** Strip the decoration a model wraps a heading in: "> ## **7. 假设**：". */
function normalizeLine(line) {
  let text = String(line ?? '').trim()
  text = text.replace(/^>\s*/u, '')
  text = text.replace(/^#{1,6}\s*/u, '')
  text = text.replace(/^(?:[-+•·*]|\d{1,2}[.)、)）])\s*/u, '')
  text = text.replace(/[*_`~]/gu, '')
  return text.trim()
}

/** The heading this line starts with, or '' when it is ordinary prose. */
function headingName(line) {
  const text = normalizeLine(line)
  if (text === '') return ''
  for (const name of TASK_ORDER_SECTIONS) {
    if (!text.startsWith(name)) continue
    let rest = text.slice(name.length)
    // A gloss after the heading — 「假设（最多 3 条）：」 — does not cancel it.
    rest = rest.replace(/^[（(【][^）)】]*[）)】]/u, '')
    if (rest === '' || /^[\s:：]/u.test(rest)) return name
  }
  return ''
}

/** Headings a terse model puts two to a line: "验收：通过；投入：20 分钟". */
const INLINE_HEADINGS = TASK_ORDER_SECTIONS.map((name) => [name, new RegExp(`(?:^|[。；;|·])\\s*(?:\\*\\*)?${name}(?:\\*\\*)?\\s*[:：]`, 'u')])

/** Every heading this line carries, whether at its start or in the middle. */
function lineHeadings(line) {
  const found = []
  const heading = headingName(line)
  if (heading !== '') found.push(heading)
  for (const [name, pattern] of INLINE_HEADINGS) {
    if (!found.includes(name) && pattern.test(line)) found.push(name)
  }
  return found
}

/** Any opening bracket left unclosed means the last thought was cut mid-way. */
function hasOpenBracket(text) {
  let depth = 0
  for (const char of text) {
    if (OPEN_CHARS.has(char)) depth += 1
    else if (CLOSE_CHARS.has(char)) depth = Math.max(0, depth - 1)
  }
  return depth > 0
}

/** The final visible line, with closing emphasis marks peeled off. */
function lastVisibleLine(body) {
  const lines = body.trim().split(/\r?\n/u)
  return (lines[lines.length - 1] ?? '').replace(/[*_`~]+$/u, '').trimEnd()
}

/** 「假设」 or 「假设：」 alone promises a section whose body never arrived. */
function isBareHeading(line) {
  const text = normalizeLine(line)
  return TASK_ORDER_SECTIONS.some((name) => text === name || text === `${name}：` || text === `${name}:`)
}

/**
 * The headings that never printed, in the order they were promised.
 *
 * Matched as headings rather than substrings: "我假设输出目录是 tools" inside a
 * bullet is prose, not the 「假设」 section a reader can veto.
 */
export function missingSections(text) {
  const body = String(text ?? '')
  const found = new Set()
  for (const line of body.split(/\r?\n/u)) {
    for (const name of lineHeadings(line)) found.add(name)
  }
  return TASK_ORDER_SECTIONS.filter((name) => !found.has(name))
}

/**
 * Does the text stop somewhere a sentence or a list item may stop?
 *
 * Sentences close with terminal punctuation — including a closing quote, a
 * closing bracket and the ellipsis. Commas, semicolons, 、, dashes and opening
 * brackets only appear while a sentence is still moving, so text ending on one
 * was cut. A list item, by contrast, is allowed to end on its last ordinary
 * word; only a trailing particle or conjunction gives it away as unfinished.
 */
export function endsCleanly(text) {
  const body = String(text ?? '').trim()
  if (body === '') return false
  if (hasOpenBracket(body)) return false
  const line = lastVisibleLine(body)
  if (line === '') return false
  if (isBareHeading(line)) return false
  const last = line.slice(-1)
  if (TERMINAL_ENDS.has(last)) return true
  if (DANGLING_ENDS.has(last)) return false
  if (DANGLING_WORDS.some((word) => line.endsWith(word))) return false
  if (PARTICLE_ENDS.test(last)) {
    return SAFE_PARTICLE_WORDS.has(line.slice(-2)) || SAFE_PARTICLE_WORDS.has(line.slice(-3))
  }
  return true
}

/**
 * A task order is only useful when it is complete. The old rule — 「验收」 appears
 * and at least five headings printed — passed orders that were cut in the middle
 * of their last assumption: headings print early, the tail is what gets lost.
 * A shippable order prints six of the seven headings *and* stops cleanly.
 */
export function isCompleteTaskOrder(text) {
  const body = String(text ?? '')
  if (body.trim() === '') return false
  const present = TASK_ORDER_SECTIONS.length - missingSections(body).length
  if (present < REQUIRED_SECTION_COUNT) return false
  return endsCleanly(body)
}

/**
 * The message the agent finally sees: the rewrite first, the user's untouched
 * words last, so meaning can never drift unnoticed.
 */
export function composeMessage(original, strengthened, assumptions = []) {
  const lines = [MARK, strengthened.trim()]
  const extras = Array.isArray(assumptions) ? assumptions.filter((item) => String(item ?? '').trim() !== '') : []
  if (extras.length > 0) {
    lines.push('', '【我替你补的假设（可否定）】', ...extras.slice(0, 3).map((item) => `- ${String(item).trim()}`))
  }
  lines.push('', '【原话，一字未改】', String(original ?? '').trim())
  return lines.join('\n')
}
