import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULTS,
  NUDGE_MARKER,
  countTextLines,
  generateGateMessage,
  generatePolicyPrompt,
  languageForPath,
  resolveChatSurface,
  resolveConfig,
  resolveLanguage,
} from '../lib/policy.js'
import { applyProjectionEvent, deriveDeliveryStatus, emptyState, parsePersistedState } from '../lib/state.js'

test('defaults validate and are immutable', () => {
  const config = resolveConfig()
  assert.equal(config.artifact_kind, 'auto')
  assert.equal(config.verify_level, 'syntax')
  assert.equal(config.require_code_computation, true)
  assert.equal(config.enforcement, 'gate')
  assert.equal(config.max_repair_attempts, 2)
  assert.deepEqual(config.exemptions, DEFAULTS.exemptions)
  assert.ok(Object.isFrozen(config))
  assert.ok(Object.isFrozen(config.exemptions))
})

test('invalid config is rejected at activation', () => {
  assert.throws(() => resolveConfig({ unknown: true }), /unknown config key/)
  assert.throws(() => resolveConfig({ verify_level: 'magic' }), /verify_level must be one of/)
  assert.throws(() => resolveConfig({ inline_max_lines: 19 }), /inline_max_lines must be an integer from 20 to 500/)
  assert.throws(() => resolveConfig({ max_repair_attempts: 6 }), /max_repair_attempts must be an integer from 0 to 5/)
  assert.throws(() => resolveConfig({ smoke_timeout_seconds: 4.5 }), /smoke_timeout_seconds must be an integer/)
  assert.throws(() => resolveConfig({ require_code_computation: 'yes' }), /require_code_computation must be a boolean/)
  assert.throws(() => resolveConfig({ exemptions: 'safety_warning' }), /must be an array/)
  assert.throws(() => resolveConfig({ exemptions: ['safety_warning', 'safety_warning'] }), /must not contain duplicates/)
  assert.throws(() => resolveConfig({ exemptions: ['anything'] }), /unsupported value/)
  assert.equal(resolveConfig({ exemptions: [] }).exemptions.length, 0)
})

test('language, line count, and chat surface decisions are deterministic', () => {
  assert.equal(languageForPath('main.py'), 'python')
  assert.equal(languageForPath('dir/Main.MJS'), 'javascript')
  assert.equal(languageForPath('main.d.ts'), 'typescript')
  assert.equal(languageForPath('deploy.sh'), 'shell')
  assert.equal(languageForPath('README.md'), undefined)
  assert.throws(() => resolveLanguage(resolveConfig(), 'main.rs'), /不支持入口文件/)
  assert.throws(() => resolveLanguage(resolveConfig({ language: 'python' }), 'main.js'), /language=python/)
  assert.equal(resolveLanguage(resolveConfig({ language: 'typescript' }), 'main.ts'), 'typescript')
  assert.equal(countTextLines(''), 0)
  assert.equal(countTextLines('a\nb\n'), 2)
  assert.equal(countTextLines('a\nb'), 2)
  assert.equal(resolveChatSurface(resolveConfig({ inline_max_lines: 20 }), 20), 'full_code')
  assert.equal(resolveChatSurface(resolveConfig({ inline_max_lines: 20 }), 21), 'entrypoint')
  assert.equal(resolveChatSurface(resolveConfig({ chat_surface: 'entrypoint', inline_max_lines: 500 }), 1), 'entrypoint')
  assert.equal(resolveChatSurface(resolveConfig({ chat_surface: 'full_code', inline_max_lines: 20 }), 10000), 'full_code')
})

test('policy prompt is generated from config rather than hard-coded defaults', () => {
  const prompt = generatePolicyPrompt(resolveConfig({
    artifact_kind: 'patch',
    language: 'typescript',
    chat_surface: 'entrypoint',
    explanation_style: 'none',
    dependency_policy: 'workspace_first',
    verify_level: 'smoke',
    enforcement: 'prompt',
    exemptions: ['safety_warning'],
  }))
  assert.match(prompt, /Only form `patch` is accepted/)
  assert.match(prompt, /Use typescript/)
  assert.match(prompt, /Final chat surface: always reply with only the minimal/)
  assert.match(prompt, /Do not write explanatory prose/)
  assert.match(prompt, /Prefer the existing project language/)
  assert.match(prompt, /request approval and run smoke_command/)
  assert.match(prompt, /Computation rule \(mandatory\): do not perform arithmetic/)
  assert.match(prompt, /Never hardcode computed results/)
  assert.match(prompt, /code_delivery_submit requires form, entry, run, parameters, debug_command, and test_cases/)
  assert.match(prompt, /relies on instructions rather than a turn-end delivery check/)
  assert.match(prompt, /safety_warning/)
  assert.doesNotMatch(prompt, /clarification_needed/)
  assert.ok(prompt.indexOf('## 靠谱模式 (Reliable Mode)') === 0)

  const legacyPrompt = generatePolicyPrompt(resolveConfig({ require_code_computation: false }))
  assert.match(legacyPrompt, /parameterized debug cases are not mandatory under the current policy/)
  assert.doesNotMatch(legacyPrompt, /Computation rule \(mandatory\)/)
})

test('delivery check message carries the stable marker and current exemption list', () => {
  const message = generateGateMessage(resolveConfig({ exemptions: ['safety_warning'] }), 0, 2)
  assert.ok(message.startsWith(NUDGE_MARKER))
  assert.match(message, /第 1\/2 次纠正/)
  assert.match(message, /交付检查/)
  assert.match(message, /debug_command/)
  assert.match(message, /test_cases/)
  assert.match(message, /safety_warning/)
  assert.doesNotMatch(message, /user_requested_plain_text/)
  assert.match(generateGateMessage(resolveConfig({ exemptions: [] }), 1, 2), /不允许豁免/)
})

test('projection folds receipts, waivers, and marker nudges into current-turn state', () => {
  const config = resolveConfig({ enforcement: 'gate', max_repair_attempts: 2 })
  let state = emptyState()
  const unrelated = { type: 'step/start', data: { turn: 99, step: 1 } }
  assert.equal(applyProjectionEvent(state, unrelated), state)

  state = applyProjectionEvent(state, { type: 'turn/start', data: { turn: 1 } })
  assert.equal(state.currentTurn, 1)
  assert.equal(state.turnOpen, true)
  assert.equal(deriveDeliveryStatus(state, config).kind, 'awaiting')

  const markerMessage = {
    type: 'user/message',
    data: {
      role: 'user',
      id: 'm1',
      content: [{ type: 'text', text: `${NUDGE_MARKER} fix the submission` }],
      source: { kind: 'user' },
    },
  }
  state = applyProjectionEvent(state, markerMessage)
  assert.equal(state.nudges, 1)
  state = applyProjectionEvent(state, {
    type: 'user/message',
    data: { role: 'user', id: 'm2', content: [{ type: 'text', text: 'ordinary user text' }], source: { kind: 'user' } },
  })
  assert.equal(state.nudges, 1)

  const receipt = {
    kind: 'code_delivery_receipt', version: 1, id: 'cd-1', form: 'script', entry: 'main.py',
    files: ['main.py'], run: 'python3 main.py', language: 'python', verifyLevel: 'syntax',
    chatSurface: 'full_code', lineCount: 3, message: 'accepted',
  }
  const afterReceipt = applyProjectionEvent(state, { type: 'tool/result', data: { turn: 1, meta: receipt } })
  assert.equal(afterReceipt.receipts.length, 1)
  assert.equal(deriveDeliveryStatus(afterReceipt, config).satisfied, true)
  assert.equal(applyProjectionEvent(afterReceipt, { type: 'tool/result', data: { turn: 1, meta: receipt } }).receipts.length, 1)

  const waiver = { kind: 'code_delivery_waiver', version: 1, id: 'cw-1', reason: 'safety_warning', message: 'waived' }
  const waived = applyProjectionEvent(
    applyProjectionEvent(state, { type: 'turn/start', data: { turn: 2 } }),
    { type: 'tool/result', data: { turn: 2, meta: waiver } },
  )
  assert.equal(waived.receipts.length, 0)
  assert.equal(waived.waivers[0].reason, 'safety_warning')
  assert.equal(deriveDeliveryStatus(waived, config).kind, 'waiver')

  const endedWithout = applyProjectionEvent(
    applyProjectionEvent(emptyState(), { type: 'turn/start', data: { turn: 3 } }),
    { type: 'turn/end', data: { turn: 3 } },
  )
  assert.equal(deriveDeliveryStatus(endedWithout, config).kind, 'closed_missing')
  assert.equal(deriveDeliveryStatus(endedWithout, resolveConfig({ enforcement: 'prompt' })).kind, 'prompt_only')
})

test('persisted projection state validates shape and rejects corruption', () => {
  const state = {
    currentTurn: 2,
    turnOpen: true,
    receipts: [{
      id: 'cd-1', form: 'script', entry: 'main.py', files: ['main.py'], run: 'python3 main.py',
      language: 'python', verifyLevel: 'syntax', chatSurface: 'full_code', lineCount: 2,
    }],
    waivers: [],
    nudges: 1,
  }
  assert.deepEqual(parsePersistedState(state), state)
  assert.equal(parsePersistedState(state).receipts.length, 1)
  assert.throws(() => parsePersistedState({ ...state, nudges: -1 }), /non-negative/)
  assert.throws(() => parsePersistedState({ ...state, receipts: [{ ...state.receipts[0], language: 'ruby' }] }), /invalid codeDelivery receipt/)
  assert.throws(() => parsePersistedState({ ...state, waivers: [{ id: '', reason: 'x' }] }), /invalid codeDelivery waiver/)
})
