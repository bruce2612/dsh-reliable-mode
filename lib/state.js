/** Log-backed projection for delivery receipts, waivers, and corrective nudges. */
import {
  ALLOWED_VALUES,
  NUDGE_MARKER,
  PROJECTION_KEY,
  PROJECTION_STATE_VERSION,
  SUPPORTED_LANGUAGES,
  isPlainRecord,
} from './policy.js'

export function emptyState() {
  return {
    currentTurn: null,
    turnOpen: false,
    receipts: [],
    waivers: [],
    nudges: 0,
  }
}

function isNonEmptyString(value, maximum = 4000) {
  return typeof value === 'string' && value.trim() !== '' && value.length <= maximum
}

function normalizeReceipt(value) {
  if (!isPlainRecord(value)) return undefined
  if (!isNonEmptyString(value.id, 200) || !ALLOWED_VALUES.artifact_kind.slice(1).includes(value.form)) return undefined
  if (!isNonEmptyString(value.entry, 500) || !isNonEmptyString(value.run, 2000)) return undefined
  if (!Array.isArray(value.files) || value.files.length === 0 || value.files.length > 100) return undefined
  if (!value.files.every(file => isNonEmptyString(file, 500))) return undefined
  if (!SUPPORTED_LANGUAGES.includes(value.language) || !ALLOWED_VALUES.verify_level.includes(value.verifyLevel)) return undefined
  if (!['full_code', 'entrypoint'].includes(value.chatSurface)) return undefined
  if (!Number.isInteger(value.lineCount) || value.lineCount < 0) return undefined
  const receipt = {
    id: value.id,
    form: value.form,
    entry: value.entry,
    files: [...value.files],
    run: value.run,
    language: value.language,
    verifyLevel: value.verifyLevel,
    chatSurface: value.chatSurface,
    lineCount: value.lineCount,
  }
  if (typeof value.parameterSummary === 'string') receipt.parameterSummary = value.parameterSummary
  if (typeof value.debugCommand === 'string') receipt.debugCommand = value.debugCommand
  if (Number.isInteger(value.testCount) && value.testCount >= 0) receipt.testCount = value.testCount
  return receipt
}

function normalizeWaiver(value) {
  if (!isPlainRecord(value)) return undefined
  if (!isNonEmptyString(value.id, 200) || !isNonEmptyString(value.reason, 200)) return undefined
  return { id: value.id, reason: value.reason }
}

/**
 * Recognize a persisted tool result emitted by this plugin. A tool result's
 * presentationMeta is the only success evidence folded by the projection.
 */
export function summarizeToolMeta(meta) {
  if (!isPlainRecord(meta) || meta.version !== 1) return undefined
  if (meta.kind === 'code_delivery_receipt') {
    const receipt = normalizeReceipt(meta)
    return receipt === undefined ? undefined : { kind: 'receipt', receipt }
  }
  if (meta.kind === 'code_delivery_waiver') {
    const waiver = normalizeWaiver(meta)
    return waiver === undefined ? undefined : { kind: 'waiver', waiver }
  }
  return undefined
}

function messageText(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => isPlainRecord(block) && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

/**
 * Pure synchronous fold. Unrelated events return the exact same state object.
 */
export function applyProjectionEvent(state, event) {
  if (!isPlainRecord(event)) return state

  if (event.type === 'turn/start') {
    const turn = event.data?.turn
    if (!Number.isInteger(turn)) return state
    return {
      currentTurn: turn,
      turnOpen: true,
      receipts: [],
      waivers: [],
      nudges: 0,
    }
  }

  if (event.type === 'turn/end') {
    if (!state.turnOpen || event.data?.turn !== state.currentTurn) return state
    return { ...state, turnOpen: false }
  }

  if (event.type === 'tool/result') {
    if (!state.turnOpen || event.data?.turn !== state.currentTurn) return state
    const summary = summarizeToolMeta(event.data?.meta)
    if (summary === undefined) return state
    if (summary.kind === 'receipt') {
      if (state.receipts.some(item => item.id === summary.receipt.id)) return state
      return { ...state, receipts: [...state.receipts, summary.receipt] }
    }
    if (state.waivers.some(item => item.id === summary.waiver.id)) return state
    return { ...state, waivers: [...state.waivers, summary.waiver] }
  }

  if (event.type === 'user/message') {
    if (!state.turnOpen || !messageText(event.data?.content).includes(NUDGE_MARKER)) return state
    return { ...state, nudges: state.nudges + 1 }
  }

  return state
}

function parseReceiptSummary(value) {
  const receipt = normalizeReceipt(value)
  if (receipt === undefined) throw new Error('invalid codeDelivery receipt in persisted state')
  return receipt
}

function parseWaiverSummary(value) {
  const waiver = normalizeWaiver(value)
  if (waiver === undefined) throw new Error('invalid codeDelivery waiver in persisted state')
  return waiver
}

/** Validate a state restored from a projection checkpoint. */
export function parsePersistedState(value) {
  if (!isPlainRecord(value)) throw new Error('codeDelivery state must be an object')
  const currentTurn = value.currentTurn
  if (currentTurn !== null && (!Number.isInteger(currentTurn) || currentTurn < 1)) {
    throw new Error('codeDelivery.currentTurn must be null or a positive integer')
  }
  if (typeof value.turnOpen !== 'boolean') throw new Error('codeDelivery.turnOpen must be boolean')
  if (!Number.isInteger(value.nudges) || value.nudges < 0) throw new Error('codeDelivery.nudges must be a non-negative integer')
  if (!Array.isArray(value.receipts) || !Array.isArray(value.waivers)) throw new Error('codeDelivery receipts and waivers must be arrays')
  return {
    currentTurn,
    turnOpen: value.turnOpen,
    receipts: value.receipts.map(parseReceiptSummary),
    waivers: value.waivers.map(parseWaiverSummary),
    nudges: value.nudges,
  }
}

/** Minimal synchronous parser; this is the only shape `sessionProjections` uses. */
export const codeDeliveryStateSchema = {
  parse(value) {
    return parsePersistedState(value)
  },
  safeParse(value) {
    try {
      return { success: true, data: parsePersistedState(value) }
    } catch (error) {
      return { success: false, error }
    }
  },
}

/** Production projection definition; host-only because the state never leaves the Host. */
export function createProjectionDefinition() {
  return {
    key: PROJECTION_KEY,
    stateVersion: PROJECTION_STATE_VERSION,
    stateSchema: codeDeliveryStateSchema,
    init: () => emptyState(),
    apply: applyProjectionEvent,
  }
}

/**
 * Convert current-turn log facts into the status shown by the delivery check and command.
 */
export function deriveDeliveryStatus(state, config) {
  if (state.currentTurn === null) {
    return {
      kind: 'no_turns',
      label: '尚无回合记录',
      satisfied: false,
      needsCorrection: false,
      remaining: config.max_repair_attempts,
    }
  }
  if (state.receipts.length > 0) {
    return {
      kind: 'receipt',
      label: '已通过：本回合有代码交付回执',
      satisfied: true,
      needsCorrection: false,
      remaining: Math.max(0, config.max_repair_attempts - state.nudges),
    }
  }
  if (state.waivers.length > 0) {
    return {
      kind: 'waiver',
      label: '已通过：本回合使用了允许的豁免',
      satisfied: true,
      needsCorrection: false,
      remaining: Math.max(0, config.max_repair_attempts - state.nudges),
    }
  }
  if (config.enforcement === 'prompt') {
    return {
      kind: 'prompt_only',
      label: '提示模式：本回合没有回执或豁免（不强制验收）',
      satisfied: false,
      needsCorrection: false,
      remaining: 0,
    }
  }
  if (!state.turnOpen) {
    return {
      kind: 'closed_missing',
      label: '本回合已结束但没有回执或豁免（可能用尽纠正次数或异常结束）',
      satisfied: false,
      needsCorrection: false,
      remaining: 0,
    }
  }
  const remaining = Math.max(0, config.max_repair_attempts - state.nudges)
  if (remaining === 0) {
    return {
      kind: 'exhausted_open',
      label: '已无剩余纠正次数；回合结束时会记录为未满足交付',
      satisfied: false,
      needsCorrection: false,
      remaining: 0,
    }
  }
  return {
    kind: 'awaiting',
    label: `尚未提交；交付检查还可纠正 ${remaining} 次`,
    satisfied: false,
    needsCorrection: true,
    remaining,
  }
}
