/** Configuration schema, derived prompt text, and delivery conventions. */

export const PLUGIN_NAME = 'dsh-reliable-mode'
export const PRESET_ID = 'code-delivery'
export const POLICY_ROW_ID = 'code-delivery-policy'
export const PROJECTION_KEY = 'codeDelivery'
export const PROJECTION_STATE_VERSION = 1
export const NUDGE_MARKER = '[code-delivery-gate]'

export const ALLOWED_VALUES = Object.freeze({
  artifact_kind: ['auto', 'script', 'patch'],
  language: ['auto', 'python', 'javascript', 'typescript', 'shell'],
  chat_surface: ['auto', 'full_code', 'entrypoint'],
  explanation_style: ['none', 'comments', 'brief'],
  dependency_policy: ['stdlib_first', 'workspace_first', 'any'],
  verify_level: ['structure', 'syntax', 'smoke'],
  enforcement: ['gate', 'prompt'],
  exemptions: ['safety_warning', 'clarification_needed', 'user_requested_plain_text'],
})

export const DEFAULTS = Object.freeze({
  artifact_kind: 'auto',
  language: 'auto',
  chat_surface: 'auto',
  inline_max_lines: 120,
  explanation_style: 'comments',
  dependency_policy: 'stdlib_first',
  verify_level: 'syntax',
  smoke_timeout_seconds: 45,
  require_code_computation: true,
  enforcement: 'gate',
  max_repair_attempts: 2,
  exemptions: Object.freeze(['safety_warning', 'clarification_needed', 'user_requested_plain_text']),
})

export const INTEGER_BOUNDS = Object.freeze({
  inline_max_lines: [20, 500],
  smoke_timeout_seconds: [5, 300],
  max_repair_attempts: [0, 5],
})

export const SUPPORTED_LANGUAGES = Object.freeze(['python', 'javascript', 'typescript', 'shell'])

const EXTENSION_LANGUAGE = Object.freeze({
  '.py': 'python',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.sh': 'shell',
  '.bash': 'shell',
})

const EXEMPTION_TEXT = Object.freeze({
  safety_warning: 'a safety warning must be given instead of code',
  clarification_needed: 'essential user input is missing and a clarification question is required',
  user_requested_plain_text: 'the user explicitly requested a plain-text answer instead of code',
})

const VERIFICATION_TEXT = Object.freeze({
  structure: 'the plugin will check that the entry and listed files exist, are non-empty, and stay inside the session working directory',
  syntax: 'the plugin will check file shape and the entry file syntax for the selected supported language',
  smoke: 'after structural and syntax checks, the plugin will request approval and run smoke_command from the working directory; exit code 0 is required',
})

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Validate the policy row and fill defaults. Unknown keys and invalid values
 * fail activation instead of being silently ignored.
 */
export function resolveConfig(raw = {}) {
  if (raw === undefined || raw === null) raw = {}
  if (!isRecord(raw)) throw new Error('code-delivery-policy config must be an object')

  const unknown = Object.keys(raw).filter(key => !(key in DEFAULTS))
  if (unknown.length > 0) throw new Error(`code-delivery-policy has unknown config key(s): ${unknown.join(', ')}`)

  const config = { ...DEFAULTS, ...raw, exemptions: raw.exemptions === undefined ? [...DEFAULTS.exemptions] : raw.exemptions }

  for (const key of ['artifact_kind', 'language', 'chat_surface', 'explanation_style', 'dependency_policy', 'verify_level', 'enforcement']) {
    if (!ALLOWED_VALUES[key].includes(config[key])) {
      throw new Error(`code-delivery-policy.${key} must be one of ${ALLOWED_VALUES[key].join(', ')}; got ${JSON.stringify(config[key])}`)
    }
  }

  for (const [key, [minimum, maximum]] of Object.entries(INTEGER_BOUNDS)) {
    const value = config[key]
    if (!Number.isInteger(value) || value < minimum || value > maximum) {
      throw new Error(`code-delivery-policy.${key} must be an integer from ${minimum} to ${maximum}; got ${JSON.stringify(value)}`)
    }
  }

  if (typeof config.require_code_computation !== 'boolean') {
    throw new Error(`code-delivery-policy.require_code_computation must be a boolean; got ${JSON.stringify(config.require_code_computation)}`)
  }

  if (!Array.isArray(config.exemptions)) {
    throw new Error('code-delivery-policy.exemptions must be an array')
  }
  if (new Set(config.exemptions).size !== config.exemptions.length) {
    throw new Error('code-delivery-policy.exemptions must not contain duplicates')
  }
  for (const reason of config.exemptions) {
    if (!ALLOWED_VALUES.exemptions.includes(reason)) {
      throw new Error(`code-delivery-policy.exemptions contains unsupported value ${JSON.stringify(reason)}; allowed: ${ALLOWED_VALUES.exemptions.join(', ')}`)
    }
  }

  return Object.freeze({
    artifact_kind: config.artifact_kind,
    language: config.language,
    chat_surface: config.chat_surface,
    inline_max_lines: config.inline_max_lines,
    explanation_style: config.explanation_style,
    dependency_policy: config.dependency_policy,
    verify_level: config.verify_level,
    smoke_timeout_seconds: config.smoke_timeout_seconds,
    require_code_computation: config.require_code_computation,
    enforcement: config.enforcement,
    max_repair_attempts: config.max_repair_attempts,
    exemptions: Object.freeze([...config.exemptions]),
  })
}

/** Return the supported language implied by a file extension, if any. */
export function languageForPath(filePath) {
  const lower = String(filePath).toLowerCase()
  for (const [extension, language] of Object.entries(EXTENSION_LANGUAGE)) {
    if (lower.endsWith(extension)) return language
  }
  return undefined
}

/** Apply the configured language constraint to an entry path. */
export function resolveLanguage(config, entry) {
  const inferred = languageForPath(entry)
  if (inferred === undefined) {
    throw new Error(`不支持入口文件 ${JSON.stringify(entry)}：目前只支持 ${SUPPORTED_LANGUAGES.join('、')} 的源码后缀（Python .py；JavaScript .js/.mjs/.cjs；TypeScript .ts/.mts/.cts；Bash .sh/.bash，不支持 JSX/TSX）`)
  }
  if (config.language !== 'auto' && inferred !== config.language) {
    throw new Error(`入口文件 ${JSON.stringify(entry)} 是 ${inferred}，但当前策略 language=${config.language}`)
  }
  return inferred
}

/** Count lines in one UTF-8 source file without treating a trailing newline as an extra line. */
export function countTextLines(text) {
  if (text.length === 0) return 0
  const parts = text.split(/\r\n|\r|\n/)
  return parts.at(-1) === '' ? parts.length - 1 : parts.length
}

/** Resolve auto chat display to a concrete final-message contract. */
export function resolveChatSurface(config, lineCount) {
  if (config.chat_surface === 'full_code') return 'full_code'
  if (config.chat_surface === 'entrypoint') return 'entrypoint'
  return lineCount <= config.inline_max_lines ? 'full_code' : 'entrypoint'
}

/** Build the model-facing mode policy from config; tool details stay in tool schemas. */
export function generatePolicyPrompt(config) {
  const artifactRule = config.artifact_kind === 'auto'
    ? 'Use form `script` for a standalone runnable code file, or form `patch` for changes to an existing project. Pass that form to code_delivery_submit.'
    : config.artifact_kind === 'script'
      ? 'Only form `script` is accepted: deliver a standalone runnable code file in the session working directory.'
      : 'Only form `patch` is accepted: change the existing project and name a runnable or test entry in it.'

  const languageRule = config.language === 'auto'
    ? `Choose one supported language that fits the project and task: ${SUPPORTED_LANGUAGES.join(', ')}. The entry file extension determines the language.`
    : `Use ${config.language} for the entry file and its matching supported extension. Other languages are rejected.`

  const surfaceRule = config.chat_surface === 'auto'
    ? `Auto display: the final reply shows complete code when the listed code files total at most ${config.inline_max_lines} lines; otherwise it shows only the minimal run or apply command. The successful receipt gives the resolved final_surface—follow it.`
    : config.chat_surface === 'full_code'
      ? 'Final chat surface: always reply with the complete code in fenced code block(s).'
      : 'Final chat surface: always reply with only the minimal runnable or apply command(s); do not dump the full code.'

  const explanationRule = config.explanation_style === 'none'
    ? 'Do not write explanatory prose outside code, commands, or tool calls.'
    : config.explanation_style === 'comments'
      ? 'Put any explanation in code comments, docstrings, or program output, not in prose outside the code.'
      : 'A brief amount of necessary prose may accompany the code; keep code as the main delivery.'

  const dependencyRule = config.dependency_policy === 'stdlib_first'
    ? 'Prefer the standard library and avoid new dependencies unless the task genuinely requires one.'
    : config.dependency_policy === 'workspace_first'
      ? 'Prefer the existing project language, pinned dependencies, and established patterns before introducing anything new.'
      : 'You may propose any fitting dependency, but do not install packages automatically; normal sandbox and approval rules still apply.'

  const exemptionRule = config.exemptions.length === 0
    ? 'No exemption is allowed. Every normal user turn must have a successful code_delivery_submit receipt.'
    : `If and only if one of these applies, call code_delivery_waive with that reason instead of submitting code: ${config.exemptions.map(reason => `${reason} (${EXEMPTION_TEXT[reason]})`).join('; ')}. Do not use a waiver to avoid ordinary implementation work.`

  const gateRule = config.enforcement === 'gate'
    ? `Before a normal turn closes, the delivery check reads the durable log for a successful receipt or allowed waiver from this turn. Missing validation triggers a logged correction message tagged ${NUDGE_MARKER}; repair or submit, or waive if allowed, and then finish. After ${config.max_repair_attempts} correction(s) the turn may close as unmet.`
    : 'This mode relies on instructions rather than a turn-end delivery check. Still obtain a receipt or an allowed waiver before finishing.'

  const computationRule = config.require_code_computation
    ? 'Computation rule (mandatory): do not perform arithmetic, calculations, data transformations, or other result-producing steps in your head. Implement them in runnable code and let the runtime produce every result. Never hardcode computed results or intermediate values instead of deriving them from inputs. Expose every key input as an explicit parameter with a default value. Provide a debug_command that forwards every parameter through {name} placeholders, plus at least two test_cases with expected stdout; at least one case must override a parameter from its default. The plugin will execute those cases under approval and reject the delivery unless all outputs match. For a math task, compute from parameters (for example a and b); do not print a precomputed number.'
    : 'Computation rule: code delivery is still required as described above; parameterized debug cases are not mandatory under the current policy. Still derive results from code rather than relying on mental arithmetic.'

  const submitFields = config.require_code_computation
    ? 'code_delivery_submit requires form, entry, run, parameters, debug_command, and test_cases.'
    : 'code_delivery_submit requires form, entry, and run.'

  return [
    '## 靠谱模式 (Reliable Mode)',
    'Deliver every task as working code, not only a prose description. Write the real file(s) first and validate the delivery with code_delivery_submit before finishing the turn. Never fabricate a receipt.',
    artifactRule,
    languageRule,
    `Dependencies: ${dependencyRule}`,
    `Verification: ${VERIFICATION_TEXT[config.verify_level]}. Call code_delivery_submit only after the files are ready.`,
    computationRule,
    `${submitFields} ${surfaceRule}`,
    explanationRule,
    exemptionRule,
    gateRule,
  ].join('\n\n')
}

/** Build the logged correction message used by the delivery check. */
export function generateGateMessage(config, usedAttempts, maxAttempts) {
  const attempt = usedAttempts + 1
  const waiver = config.exemptions.length === 0
    ? '当前策略不允许豁免。'
    : `若确实属于允许的豁免（${config.exemptions.join('、')}），调用 code_delivery_waive 并给出原因；否则继续完成代码交付。`
  const computation = config.require_code_computation
    ? '把关键输入暴露成参数，准备好带 {name} 占位符的 debug_command 和至少两组能验证计算结果的 test_cases。'
    : ''
  return `${NUDGE_MARKER} 交付检查发现本轮还没有成功回执或允许的豁免（第 ${attempt}/${maxAttempts} 次纠正）。请继续处理用户任务，并在完成真实代码文件后调用 code_delivery_submit；${computation}若提交失败，按错误修正后重试。${waiver}不要只重复代码或解释，也不要伪造回执。`
}

/** Build the tool result message and final-surface guidance for an accepted receipt. */
export function generateReceiptMessage(config, receipt) {
  const surface = receipt.chatSurface === 'full_code'
    ? 'Final surface: full_code—reply with the complete code in fenced code block(s), following the configured explanation rule.'
    : 'Final surface: entrypoint—reply with only the minimal runnable or apply command(s); do not dump the full code.'
  const explanation = config.explanation_style === 'none'
    ? 'Do not add explanatory prose.'
    : config.explanation_style === 'comments'
      ? 'Keep explanations in code comments, docstrings, or program output.'
      : 'Brief necessary prose is allowed beside the code.'
  const debug = receipt.testCount > 0
    ? ` parameters=${receipt.parameterSummary}; debug_command=${receipt.debugCommand}; debug_cases_passed=${receipt.testCount}.`
    : ''
  return `Code delivery accepted (${receipt.id}); form=${receipt.form}; entry=${receipt.entry}; language=${receipt.language}; verification=${receipt.verifyLevel}; code lines=${receipt.lineCount}.${debug} ${surface} ${explanation} Do not call code_delivery_submit again for this delivery.`
}

/** Build the tool result message for an allowed, recorded waiver. */
export function generateWaiverMessage(waiver) {
  return `Code-delivery waiver recorded (${waiver.id}) for reason ${waiver.reason}. Finish the turn with the response required by that exemption; do not claim a code delivery unless one was submitted.`
}

/** Human-readable effective policy for the /code-policy command. */
export function formatPolicy(config) {
  return Object.entries(config)
    .map(([key, value]) => `${key}: ${Array.isArray(value) ? (value.length === 0 ? '[]' : value.join(', ')) : value}`)
    .join('\n')
}

export function isPlainRecord(value) {
  return isRecord(value)
}
