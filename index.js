/**
 * 靠谱模式 (Reliable Mode, formerly Code Delivery): configurable delivery contract, validation tools, a
 * log-backed receipt projection, a turn-end delivery check, and a read-only status command.
 *
 * Registered inside the `code-delivery` agent preset, so every contribution is
 * scoped to that preset and removed when the plugin unloads.
 */
import { randomUUID } from 'node:crypto'
import { stripTypeScriptTypes } from 'node:module'
import { isAbsolute } from 'node:path'
import {
  ALLOWED_VALUES,
  NUDGE_MARKER,
  PLUGIN_NAME,
  SUPPORTED_LANGUAGES,
  countTextLines,
  formatPolicy,
  generateGateMessage,
  generatePolicyPrompt,
  generateReceiptMessage,
  generateWaiverMessage,
  languageForPath,
  resolveChatSurface,
  resolveConfig,
  resolveLanguage,
} from './lib/policy.js'
import {
  createProjectionDefinition,
  deriveDeliveryStatus,
  summarizeToolMeta,
} from './lib/state.js'

export { resolveConfig } from './lib/policy.js'
export { createProjectionDefinition } from './lib/state.js'

export const name = PLUGIN_NAME
export const inject = ['tools', 'systemPrompt', 'sessionProjections', 'workingDirectory', 'fs']

const MAX_FILES = 32
const MAX_FILE_BYTES = 1024 * 1024
const MAX_TOTAL_BYTES = 8 * 1024 * 1024
const MAX_PATH_LENGTH = 500
const MAX_RUN_LENGTH = 2000
const MAX_SMOKE_LENGTH = 4000
const OUTPUT_LIMIT = 1800
const SYNTAX_TIMEOUT_MS = 15000

const SUBMIT_PARAMETERS = {
  type: 'object',
  properties: {
    form: {
      type: 'string',
      enum: ['script', 'patch'],
      description: 'Delivery shape: script for a standalone runnable code file, patch for changes to an existing project. Must be allowed by the configured artifact_kind.',
    },
    entry: {
      type: 'string',
      description: 'Required workspace-relative path to the main code file (or runnable/test entry for a patch). It must exist, be non-empty, stay inside the session working directory, and use a supported language extension.',
    },
    run: {
      type: 'string',
      description: 'Required reproducible command that executes, tests, or applies the delivery from the session working directory. The plugin records it; it does not run this command.',
    },
    files: {
      type: 'array',
      items: { type: 'string' },
      description: `Optional main files created or changed, all workspace-relative. Up to ${MAX_FILES} files; entry is added automatically. Every listed path is checked.`,
    },
    smoke_command: {
      type: 'string',
      description: 'Required only when verify_level is smoke. A command run from the working directory that must exit 0; it should be safe to rerun and requires approval. Not run for lower verify levels.',
    },
  },
  required: ['form', 'entry', 'run'],
  additionalProperties: false,
}

const RECEIPT_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', enum: ['code_delivery_receipt'] },
    version: { type: 'integer' },
    id: { type: 'string' },
    form: { type: 'string', enum: ['script', 'patch'] },
    entry: { type: 'string' },
    files: { type: 'array', items: { type: 'string' } },
    run: { type: 'string' },
    language: { type: 'string', enum: [...SUPPORTED_LANGUAGES] },
    verifyLevel: { type: 'string', enum: ['structure', 'syntax', 'smoke'] },
    chatSurface: { type: 'string', enum: ['full_code', 'entrypoint'] },
    lineCount: { type: 'integer' },
    message: { type: 'string' },
  },
  required: [
    'kind', 'version', 'id', 'form', 'entry', 'files', 'run', 'language',
    'verifyLevel', 'chatSurface', 'lineCount', 'message',
  ],
}

const WAIVER_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', enum: ['code_delivery_waiver'] },
    version: { type: 'integer' },
    id: { type: 'string' },
    reason: { type: 'string' },
    message: { type: 'string' },
  },
  required: ['kind', 'version', 'id', 'reason', 'message'],
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function clip(text, limit = OUTPUT_LIMIT) {
  const value = String(text).trim()
  if (value.length <= limit) return value
  return `…${value.slice(-limit)}`
}

function normalizeRelativePath(raw, field = 'entry') {
  if (typeof raw !== 'string') throw new Error(`${field} 必须是工作区相对路径字符串。`)
  let value = raw.trim()
  if (value === '') throw new Error(`${field} 不能为空；请填写相对会话工作目录的文件路径。`)
  if (value.includes('\0')) throw new Error(`${field} 不能包含 NUL 字符。`)
  while (value.startsWith('./')) value = value.slice(2)
  if (value === '' || value === '.') throw new Error(`${field} 必须指向一个具体文件，而不能是当前目录。`)
  if (isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value)) {
    throw new Error(`${field} 必须是相对会话工作目录的路径，不能是绝对路径：${raw}`)
  }
  if (value.length > MAX_PATH_LENGTH) throw new Error(`${field} 路径过长（最多 ${MAX_PATH_LENGTH} 个字符）。`)
  return value
}

function validateSubmitArgs(args, config) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('code_delivery_submit 参数必须是一个对象。')
  }
  const allowedKeys = new Set(['form', 'entry', 'run', 'files', 'smoke_command'])
  for (const key of Object.keys(args)) {
    if (!allowedKeys.has(key)) throw new Error(`code_delivery_submit 不接受参数 ${key}。`)
  }

  if (typeof args.form !== 'string' || !['script', 'patch'].includes(args.form)) {
    throw new Error('form 必须是 script 或 patch。')
  }
  if (config.artifact_kind !== 'auto' && args.form !== config.artifact_kind) {
    throw new Error(`当前策略 artifact_kind=${config.artifact_kind}，提交的 form=${args.form} 不符合要求。`)
  }

  const entry = normalizeRelativePath(args.entry, 'entry')

  if (typeof args.run !== 'string' || args.run.trim() === '') {
    throw new Error('run 不能为空；请提供从会话工作目录可复现运行、测试或应用该交付的命令。')
  }
  if (args.run.length > MAX_RUN_LENGTH) throw new Error(`run 过长（最多 ${MAX_RUN_LENGTH} 个字符）。`)
  const run = args.run.trim()

  let smokeCommand
  if (args.smoke_command !== undefined) {
    if (typeof args.smoke_command !== 'string') throw new Error('smoke_command 必须是字符串。')
    const trimmed = args.smoke_command.trim()
    if (trimmed.length > MAX_SMOKE_LENGTH) throw new Error(`smoke_command 过长（最多 ${MAX_SMOKE_LENGTH} 个字符）。`)
    if (trimmed !== '') smokeCommand = trimmed
  }
  if (config.verify_level === 'smoke' && smokeCommand === undefined) {
    throw new Error('当前策略 verify_level=smoke，必须提供非空 smoke_command；命令必须从工作目录运行并以 0 退出。')
  }

  const files = [entry]
  if (args.files !== undefined) {
    if (!Array.isArray(args.files)) throw new Error('files 必须是字符串数组。')
    if (args.files.length > MAX_FILES) throw new Error(`files 最多列出 ${MAX_FILES} 个文件。`)
    for (const raw of args.files) {
      const file = normalizeRelativePath(raw, 'files')
      if (!files.includes(file)) files.push(file)
    }
  }
  if (files.length > MAX_FILES) throw new Error(`entry 加 files 后超过 ${MAX_FILES} 个文件。`)

  return { form: args.form, entry, files, run, smokeCommand }
}

function validateWaiveArgs(args, config) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('code_delivery_waive 参数必须是一个对象。')
  }
  for (const key of Object.keys(args)) {
    if (key !== 'reason') throw new Error(`code_delivery_waive 不接受参数 ${key}。`)
  }
  if (typeof args.reason !== 'string' || !config.exemptions.includes(args.reason)) {
    const allowed = config.exemptions.length === 0 ? '当前策略不允许任何豁免' : `当前策略只允许：${config.exemptions.join(', ')}`
    throw new Error(`reason 无效；${allowed}。`)
  }
  return args.reason
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`
}

function processRelativePath(file) {
  return file.startsWith('.') ? file : `./${file}`
}

function buildNodeCheckCommand(entry) {
  return `ELECTRON_RUN_AS_NODE=1 ${shellQuote(process.execPath)} --check ${shellQuote(processRelativePath(entry))}`
}

function buildPythonCheckCommand(entry) {
  const program = 'import sys; p=sys.argv[-1]; compile(open(p, "rb").read(), p, "exec")'
  return `python3 -c ${shellQuote(program)} -- ${shellQuote(processRelativePath(entry))}`
}

function buildShellCheckCommand(entry) {
  return `bash -n -- ${shellQuote(processRelativePath(entry))}`
}

function shellSuccess(result) {
  return result.exitCode === 0
    && result.timedOut !== true
    && result.aborted !== true
    && result.sandbox?.denied !== true
    && result.sandbox?.runnerFailed !== true
}

function shellResultText(result) {
  const parts = []
  const stderr = typeof result.stderr?.text === 'string' ? result.stderr.text.trim() : ''
  const stdout = typeof result.stdout?.text === 'string' ? result.stdout.text.trim() : ''
  if (stderr !== '') parts.push(`stderr:\n${clip(stderr)}`)
  if (stdout !== '') parts.push(`stdout:\n${clip(stdout)}`)
  if (result.timedOut === true) parts.push(`命令在 ${result.timeoutMs ?? '设定'} ms 后超时。`)
  if (result.sandbox?.denied === true) parts.push(`文件访问被沙箱拒绝（mode=${result.sandbox.mode}）。`)
  if (result.sandbox?.runnerFailed === true) parts.push('沙箱运行器失败，命令可能没有执行。')
  return parts.join('\n')
}

function describeShellFailure(label, result) {
  const head = `${label}失败：exitCode=${result.exitCode ?? 'null'}${result.signal ? `，signal=${result.signal}` : ''}。`
  const detail = shellResultText(result)
  return detail === '' ? head : `${head}\n${detail}`
}

/**
 * Run a trusted, plugin-built syntax command or an approved smoke command with
 * the session's current sandbox policy. No new execution authority is invented.
 */
async function runShell(ctx, exec, { command, cwd, timeoutMs, label }) {
  const signal = exec.signal
  if (signal?.aborted) signal.throwIfAborted()
  const shell = typeof ctx.get === 'function' ? ctx.get('shell') : undefined
  if (shell === undefined) {
    throw new Error(`${label}需要 shell 执行器，但当前预设没有可用的 shell 服务；请把 verify_level 改为 structure，或补齐 shell 能力后重试。`)
  }

  const sandboxPolicy = typeof ctx.get === 'function' ? ctx.get('sandboxPolicy') : undefined
  let policy
  if (sandboxPolicy !== undefined) {
    policy = sandboxPolicy.resolve({
      ...(exec.agent?.session === undefined ? {} : { session: exec.agent.session }),
      ...(exec.parent === undefined ? {} : { parent: exec.parent.token }),
    })
  }

  try {
    const spec = shell.resolve({
      command,
      workdir: cwd,
      timeoutMs,
      onExpiry: 'kill',
      stdoutMaxBytes: 32000,
      signal,
      ...(policy === undefined ? {} : { sandboxPolicy: policy }),
    })
    const handle = await shell.execute(spec)
    const result = await handle.result()
    if (signal?.aborted) signal.throwIfAborted()
    return result
  } catch (error) {
    if (signal?.aborted) throw error
    throw new Error(`${label}无法完成：${errorMessage(error)}`)
  }
}

function verifyTypeScriptSyntax(source, entry) {
  try {
    // Parse/transform in memory only. No emitted code is written or executed.
    stripTypeScriptTypes(source, { mode: 'transform' })
  } catch (error) {
    throw new Error(`TypeScript 语法检查失败（${entry}）：${clip(errorMessage(error))}`)
  }
}

async function verifySyntax(ctx, config, exec, { language, entry, source, cwd }) {
  if (language === 'typescript') {
    verifyTypeScriptSyntax(source, entry)
    return
  }

  const command = language === 'python'
    ? buildPythonCheckCommand(entry)
    : language === 'javascript'
      ? buildNodeCheckCommand(entry)
      : buildShellCheckCommand(entry)
  const result = await runShell(ctx, exec, {
    command,
    cwd,
    timeoutMs: Math.min(SYNTAX_TIMEOUT_MS, config.smoke_timeout_seconds * 1000),
    label: `${language} 语法检查`,
  })
  if (!shellSuccess(result)) throw new Error(describeShellFailure(`${language} 语法检查`, result))
}

async function verifySmoke(ctx, exec, { smokeCommand, cwd, timeoutMs }) {
  const approval = typeof ctx.get === 'function' ? ctx.get('approval') : undefined
  if (approval === undefined) {
    throw new Error('smoke 校验需要审批服务，但当前组合没有 approval 服务；已失败关闭，未执行 smoke 命令。请把 verify_level 改为 syntax 或补齐审批能力。')
  }
  const outcome = await approval.request({
    agent: exec.agent,
    toolName: 'code_delivery_submit',
    callId: exec.callId,
    reason: `运行代码交付的 smoke 校验命令（可能产生副作用）：${smokeCommand}`,
    displayReason: {
      en: 'Run the submitted smoke command to verify the code delivery. It may change files or use network within the current sandbox.',
      zh: '运行代码交付的 smoke 校验命令，验证代码是否可执行；命令可能在当前沙箱内写入文件或访问网络。',
    },
    signal: exec.signal,
  })
  if (outcome !== 'allowed-once') {
    const detail = outcome === 'unavailable'
      ? '当前没有可用的审批回答者'
      : outcome === 'rejected'
        ? '用户拒绝了 smoke 校验'
        : '审批请求被取消'
    throw new Error(`smoke 校验未获批准（${outcome}）：${detail}。代码交付未通过验收，未执行 smoke 命令。`)
  }
  const result = await runShell(ctx, exec, {
    command: smokeCommand,
    cwd,
    timeoutMs,
    label: 'smoke 校验',
  })
  if (!shellSuccess(result)) throw new Error(describeShellFailure('smoke 校验', result))
}

async function inspectEntryFile(ctx, { cwd, rootTarget, file, signal }) {
  const target = await ctx.fs.resolve(file, { cwd, signal })
  if (!ctx.fs.contains(rootTarget, target)) {
    throw new Error(`文件 ${JSON.stringify(file)} 最终解析到会话工作目录之外，拒绝验收。请使用工作区内的相对路径。`)
  }
  const info = await ctx.fs.stat(target, signal)
  if (info === undefined) throw new Error(`文件 ${JSON.stringify(file)} 不存在；请先写好真实代码文件再提交。`)
  if (info.type !== 'file') throw new Error(`路径 ${JSON.stringify(file)} 不是普通文件。`)
  if (info.size === 0) throw new Error(`文件 ${JSON.stringify(file)} 是空文件，不能作为代码交付。`)
  if (typeof info.size === 'number' && info.size > MAX_FILE_BYTES) {
    throw new Error(`文件 ${JSON.stringify(file)} 过大（${info.size} 字节）；单文件上限为 ${MAX_FILE_BYTES} 字节。`)
  }
  return { target, info }
}

async function acceptDelivery(ctx, config, args, exec) {
  const agent = exec.agent
  const session = agent?.session
  if (session === undefined) throw new Error('code_delivery_submit 必须在具有工作目录的 Agent 会话中调用。')
  if (exec.host !== undefined || (typeof ctx.workingDirectory.host === 'function' && ctx.workingDirectory.host(session) !== undefined)) {
    throw new Error('code_delivery_submit 目前只校验本地会话工作目录，不支持远程执行主机。')
  }
  const signal = exec.signal
  if (signal?.aborted) signal.throwIfAborted()

  let cwd
  try {
    cwd = ctx.workingDirectory.get(session)
  } catch (error) {
    throw new Error(`无法确定会话工作目录：${errorMessage(error)}`)
  }
  const rootTarget = await ctx.fs.resolve(cwd, { signal })

  const inspected = new Map()
  let totalBytes = 0
  for (const file of args.files) {
    const entry = await inspectEntryFile(ctx, { cwd, rootTarget, file, signal })
    totalBytes += typeof entry.info.size === 'number' ? entry.info.size : 0
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw new Error(`交付文件总大小超过上限 ${MAX_TOTAL_BYTES} 字节，请缩小交付范围或拆分任务。`)
    }
    inspected.set(file, entry)
  }

  const language = resolveLanguage(config, args.entry)
  const sources = new Map()
  let lineCount = 0
  for (const file of args.files) {
    if (languageForPath(file) === undefined) continue
    let text
    try {
      text = await ctx.fs.readText(inspected.get(file).target, signal)
    } catch (error) {
      throw new Error(`无法以 UTF-8 读取代码文件 ${JSON.stringify(file)}：${errorMessage(error)}`)
    }
    if (text.trim() === '') throw new Error(`代码文件 ${JSON.stringify(file)} 没有有效内容。`)
    sources.set(file, text)
    lineCount += countTextLines(text)
  }

  const chatSurface = resolveChatSurface(config, lineCount)
  if (config.verify_level !== 'structure') {
    await verifySyntax(ctx, config, exec, {
      language,
      entry: args.entry,
      source: sources.get(args.entry),
      cwd,
    })
  }
  if (config.verify_level === 'smoke') {
    await verifySmoke(ctx, exec, {
      smokeCommand: args.smokeCommand,
      cwd,
      timeoutMs: config.smoke_timeout_seconds * 1000,
    })
  }

  const receipt = {
    kind: 'code_delivery_receipt',
    version: 1,
    id: `cd-${randomUUID()}`,
    form: args.form,
    entry: args.entry,
    files: [...args.files],
    run: args.run,
    language,
    verifyLevel: config.verify_level,
    chatSurface,
    lineCount,
  }
  receipt.message = generateReceiptMessage(config, receipt)
  return receipt
}

function acceptWaiver(config, args) {
  const reason = validateWaiveArgs(args, config)
  const waiver = {
    kind: 'code_delivery_waiver',
    version: 1,
    id: `cw-${randomUUID()}`,
    reason,
  }
  waiver.message = generateWaiverMessage(waiver)
  return waiver
}

function renderValue(_args, value) {
  return [{ type: 'text', text: value.message }]
}

function createSubmitTool(ctx, config) {
  return {
    name: 'code_delivery_submit',
    description:
      'Validate and register this turn\'s code delivery in 靠谱模式 (Reliable Mode). Call it after writing the real files and before the final reply. '
      + 'Success returns an auditable receipt and the resolved final chat surface; failure returns an actionable error. '
      + 'If an allowed exemption applies instead, use code_delivery_waive rather than this tool.',
    parameters: SUBMIT_PARAMETERS,
    output: {
      schema: RECEIPT_OUTPUT_SCHEMA,
      render: renderValue,
      presentationMeta: (_args, value) => value,
    },
    async execute(args, exec) {
      const normalized = validateSubmitArgs(args, config)
      return acceptDelivery(ctx, config, normalized, exec)
    },
  }
}

function createWaiveTool(config) {
  const waiverParameters = {
    type: 'object',
    properties: {
      reason: {
        type: 'string',
        enum: [...config.exemptions],
        description: 'Why this turn does not deliver code. Must be one of the exemptions allowed by the current 靠谱模式 policy.',
      },
    },
    required: ['reason'],
    additionalProperties: false,
  }
  const waiverOutputSchema = {
    ...WAIVER_OUTPUT_SCHEMA,
    properties: {
      ...WAIVER_OUTPUT_SCHEMA.properties,
      reason: { type: 'string', enum: [...ALLOWED_VALUES.exemptions] },
    },
  }
  return {
    name: 'code_delivery_waive',
    description:
      'Record an allowed exemption for the current turn in 靠谱模式 (Reliable Mode). Use only when the configured exemption genuinely applies; '
      + 'it replaces a code delivery receipt for this turn. The reason is recorded in the turn log.',
    parameters: waiverParameters,
    output: {
      schema: waiverOutputSchema,
      render: renderValue,
      presentationMeta: (_args, value) => value,
    },
    async execute(args) {
      return acceptWaiver(config, args)
    },
  }
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

/** A logged, scoped steer message; the marker is counted by the projection. */
function createNudgeMessage(config, usedAttempts) {
  return deepFreeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: generateGateMessage(config, usedAttempts, config.max_repair_attempts) }],
    source: { kind: 'user' },
  })
}

function describeCurrentTurn(state, config) {
  const status = deriveDeliveryStatus(state, config)
  const turn = state.currentTurn === null
    ? '尚无'
    : `${state.currentTurn}（${state.turnOpen ? '进行中' : '已结束'}）`
  const lines = [
    '## 靠谱模式',
    '',
    '当前会话生效策略：',
    '```text',
    formatPolicy(config),
    '```',
    '',
    '当前回合验收状态：',
    `- 回合：${turn}`,
    `- 状态：${status.label}`,
    `- 成功交付回执：${state.receipts.length} 个`,
    `- 豁免记录：${state.waivers.length} 个`,
    `- 交付检查提醒：${state.nudges}/${config.enforcement === 'gate' ? config.max_repair_attempts : '不适用（prompt）'}`,
  ]
  const receipt = state.receipts.at(-1)
  if (receipt !== undefined) {
    lines.push(`- 最近回执：${receipt.id}；入口 ${receipt.entry}；校验 ${receipt.verifyLevel}；建议最终形态 ${receipt.chatSurface}；代码行数 ${receipt.lineCount}`)
  }
  const waiver = state.waivers.at(-1)
  if (waiver !== undefined) lines.push(`- 最近豁免：${waiver.id}；原因 ${waiver.reason}`)
  lines.push(
    '',
    '改策略：编辑预设「靠谱模式」中 id=code-delivery-policy 的 config（preset-code-delivery → config.plugins），保存后新建一个“靠谱模式”会话。当前会话固定沿用启动时的预设版本，不会中途换规则。',
    '说明：交付检查只确认日志中的成功回执或豁免，不判断最终消息是否只有代码；未满足时不会伪造成功。',
  )
  return lines.join('\n')
}

/**
 * Apply the scoped 靠谱模式 plugin. Config validation happens before any
 * contribution is registered, so an invalid policy fails preset activation.
 */
export async function apply(ctx, rawConfig = {}) {
  const config = resolveConfig(rawConfig)
  const projection = await ctx.sessionProjections.register(createProjectionDefinition())

  if (config.enforcement === 'gate') {
    ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
      if (signal?.aborted) return
      let state
      try {
        state = projection.stateOf(agent.session)
      } catch (error) {
        ctx.logger?.warn?.(`dsh-reliable-mode: unable to read delivery state at turn close: ${errorMessage(error)}`)
        return
      }
      if (state.currentTurn !== turn || !state.turnOpen) {
        ctx.logger?.warn?.(`dsh-reliable-mode: delivery state is not aligned with closing turn ${turn}; delivery check skipped`)
        return
      }
      const status = deriveDeliveryStatus(state, config)
      if (status.kind === 'awaiting') {
        agent.steer(createNudgeMessage(config, state.nudges))
        return
      }
      if (!status.satisfied) {
        ctx.logger?.warn?.(
          `dsh-reliable-mode: turn ${turn} closed without a valid delivery or waiver (corrections ${state.nudges}/${config.max_repair_attempts})`,
        )
      }
    })
  }

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'code-delivery:policy',
    order: ctx.systemPrompt.getSectionOrder('PLAN_POLICY') - 50,
    text: generatePolicyPrompt(config),
  }))

  ctx.effect(() => ctx.tools.register(createSubmitTool(ctx, config)))
  if (config.exemptions.length > 0) {
    ctx.effect(() => ctx.tools.register(createWaiveTool(config)))
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['commands'], commandCtx => {
      commandCtx.commands.register({
        name: 'code-policy',
        description: '查看靠谱模式的生效策略与本回合验收状态',
        handler: ({ agent }) => {
          try {
            const state = projection.stateOf(agent.session)
            return { kind: 'success', text: describeCurrentTurn(state, config) }
          } catch (error) {
            return { kind: 'error', text: `无法读取靠谱模式状态：${errorMessage(error)}` }
          }
        },
      })
    })
  }
}

// Re-exported only for focused unit tests and local diagnostics.
export const __test = Object.freeze({
  NUDGE_MARKER,
  buildNodeCheckCommand,
  buildPythonCheckCommand,
  buildShellCheckCommand,
  normalizeRelativePath,
  shellQuote,
  summarizeToolMeta,
})
