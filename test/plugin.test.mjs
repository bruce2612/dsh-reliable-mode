import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn } from 'node:child_process'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { apply } from '../index.js'
import { NUDGE_MARKER, resolveConfig } from '../lib/policy.js'

function makeShell() {
  let runCount = 0
  return {
    get runCount() {
      return runCount
    },
    service: {
      resolve(request) {
        return {
          command: request.command,
          workdir: request.workdir ?? process.cwd(),
          timeoutMs: request.timeoutMs ?? 60000,
          onExpiry: request.onExpiry ?? 'kill',
          stdoutMaxBytes: request.stdoutMaxBytes ?? 32000,
          signal: request.signal,
          sandboxPolicy: request.sandboxPolicy,
        }
      },
      async execute(spec) {
        runCount += 1
        const child = spawn('bash', ['-c', spec.command], {
          cwd: spec.workdir,
          env: { ...process.env },
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let stdout = ''
        let stderr = ''
        let timedOut = false
        let settled = false
        let timer
        child.stdout.setEncoding('utf8')
        child.stderr.setEncoding('utf8')
        child.stdout.on('data', chunk => { stdout += chunk })
        child.stderr.on('data', chunk => { stderr += chunk })
        const result = new Promise(resolveResult => {
          const finish = (exitCode, signal) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolveResult({
              exitCode,
              signal,
              timedOut,
              aborted: false,
              timeoutMs: spec.timeoutMs,
              stdout: { text: stdout, truncated: false },
              stderr: { text: stderr, truncated: false },
              ...(spec.sandboxPolicy === undefined
                ? {}
                : { sandbox: { mode: spec.sandboxPolicy.mode, denied: false } }),
            })
          }
          child.on('error', error => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolveResult({
              exitCode: null,
              signal: null,
              timedOut,
              aborted: false,
              timeoutMs: spec.timeoutMs,
              stdout: { text: stdout, truncated: false },
              stderr: { text: error.message, truncated: false },
            })
          })
          child.on('close', (code, signal) => finish(code, signal))
          if (typeof spec.timeoutMs === 'number' && spec.timeoutMs > 0 && Number.isFinite(spec.timeoutMs)) {
            timer = setTimeout(() => {
              timedOut = true
              child.kill('SIGKILL')
            }, spec.timeoutMs)
          }
        })
        return { result: () => result }
      },
    },
  }
}

function makeFsService() {
  return {
    async resolve(path, opts = {}) {
      const absolute = resolve(opts.cwd ?? process.cwd(), path)
      let targetKey = absolute
      try {
        targetKey = realpathSync(absolute)
      } catch {
        // A missing path still resolves; stat() reports it as absent.
      }
      return { targetKey, displayPath: path }
    },
    contains(parent, child) {
      const rel = relative(parent.targetKey, child.targetKey)
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
    },
    async stat(target) {
      try {
        const info = statSync(target.targetKey)
        return {
          version: 'test',
          type: info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other',
          size: info.size,
        }
      } catch {
        return undefined
      }
    },
    async readText(target, signal) {
      if (signal?.aborted) signal.throwIfAborted()
      return readFileSync(target.targetKey, 'utf8')
    },
  }
}

async function makeHarness(t, configOverrides = {}, options = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-code-delivery-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const shell = makeShell()
  const approval = {
    outcome: options.approvalOutcome ?? 'allowed-once',
    requests: [],
    async request(request) {
      this.requests.push(request)
      return this.outcome
    },
  }
  const tools = new Map()
  const commands = new Map()
  const gates = []
  const sections = []
  const warnings = []
  const steers = []
  const states = new Map()
  const disposers = []
  let definition

  const session = { id: options.sessionId ?? 'session-test' }
  const agent = {
    session,
    steer(message) {
      steers.push(message)
    },
  }

  const ctx = {
    tools: {
      register(tool) {
        if (tools.has(tool.name)) throw new Error(`duplicate test tool ${tool.name}`)
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    },
    systemPrompt: {
      section(section) {
        sections.push(section)
        return () => {}
      },
      getSectionOrder(name) {
        assert.equal(name, 'PLAN_POLICY')
        return 500
      },
    },
    sessionProjections: {
      async register(candidate) {
        definition = candidate
        return {
          stateOf(targetSession) {
            const id = targetSession.id
            if (!states.has(id)) states.set(id, definition.init())
            return states.get(id)
          },
          async dispose() {},
        }
      },
    },
    workingDirectory: {
      get() {
        return dir
      },
      host() {
        return undefined
      },
    },
    fs: makeFsService(),
    effect(callback) {
      const disposer = callback()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    on(event, listener) {
      if (event === 'agent/turn-stopping') gates.push(listener)
      return () => {
        const index = gates.indexOf(listener)
        if (index >= 0) gates.splice(index, 1)
      }
    },
    inject(names, callback) {
      if (!names.includes('commands')) return
      callback({
        commands: {
          register(command) {
            commands.set(command.name, command)
            return () => commands.delete(command.name)
          },
        },
      })
    },
    get(name) {
      if (name === 'shell') return shell.service
      if (name === 'approval') return approval
      if (name === 'sandboxPolicy') {
        return {
          resolve() {
            return { mode: 'workspace-write', workspaceRoot: dir }
          },
        }
      }
      return undefined
    },
    logger: {
      warn(...args) {
        warnings.push(args.map(value => typeof value === 'string' ? value : JSON.stringify(value)).join(' '))
      },
    },
  }

  // Existing regression tests exercise the legacy verification flow; the
  // strict computation contract is covered explicitly below.
  await apply(ctx, { require_code_computation: false, ...configOverrides })

  const push = (event, sessionId = session.id) => {
    const current = states.get(sessionId) ?? definition.init()
    states.set(sessionId, definition.apply(current, event))
  }

  const createExec = (callId = 'call-1') => ({
    callId,
    agent,
    signal: new AbortController().signal,
    parent: undefined,
    host: undefined,
  })

  const write = (relativePath, content) => {
    const absolute = join(dir, relativePath)
    mkdirSync(dirname(absolute), { recursive: true })
    writeFileSync(absolute, content, 'utf8')
  }

  const recordResult = (turn, args, value, toolName = 'code_delivery_submit') => {
    const tool = tools.get(toolName)
    assert.ok(tool, `tool ${toolName} must be registered`)
    const meta = tool.output.presentationMeta(args, value)
    push({ type: 'tool/result', data: { turn, meta } })
  }

  const closeGate = (turn) => {
    for (const listener of [...gates]) {
      listener({ agent, turn, signal: new AbortController().signal })
    }
  }

  return {
    dir,
    agent,
    session,
    ctx,
    tools,
    commands,
    sections,
    gates,
    steers,
    warnings,
    approval,
    shell,
    write,
    push,
    recordResult,
    closeGate,
    createExec,
    get state() {
      return states.get(session.id) ?? definition.init()
    },
    dispose() {
      for (const disposer of disposers.reverse()) disposer()
    },
  }
}

test('valid Python script: receipt resolves surface, projection satisfies delivery check, command reports status', async (t) => {
  const h = await makeHarness(t, {
    language: 'python',
    verify_level: 'structure',
    inline_max_lines: 20,
  })
  h.write('solution.py', 'print(6 * 7)\n')
  h.push({ type: 'turn/start', data: { turn: 1 } })

  const args = { form: 'script', entry: 'solution.py', run: 'python3 solution.py' }
  const submit = h.tools.get('code_delivery_submit')
  const receipt = await submit.execute(args, h.createExec())

  assert.equal(receipt.kind, 'code_delivery_receipt')
  assert.match(receipt.id, /^cd-/)
  assert.equal(receipt.form, 'script')
  assert.equal(receipt.entry, 'solution.py')
  assert.deepEqual(receipt.files, ['solution.py'])
  assert.equal(receipt.language, 'python')
  assert.equal(receipt.verifyLevel, 'structure')
  assert.equal(receipt.chatSurface, 'full_code')
  assert.equal(receipt.lineCount, 1)
  assert.match(receipt.message, /Final surface: full_code/)
  assert.deepEqual(submit.output.render(args, receipt), [{ type: 'text', text: receipt.message }])

  h.recordResult(1, args, receipt)
  assert.equal(h.state.receipts.length, 1)
  assert.equal(h.gates.length, 1)
  h.closeGate(1)
  assert.equal(h.steers.length, 0)

  const command = h.commands.get('code-policy')
  assert.ok(command)
  const output = command.handler({ agent: h.agent })
  assert.equal(output.kind, 'success')
  assert.match(output.text, /verify_level: structure/)
  assert.match(output.text, /## 靠谱模式/)
  assert.match(output.text, /交付检查提醒：/)
  assert.match(output.text, /已通过：本回合有代码交付回执/)
  assert.match(output.text, /最近回执：cd-/)
  assert.match(output.text, /chat_surface.*auto/)
})

test('auto chat surface switches to entrypoint when total code lines exceed threshold', async (t) => {
  const h = await makeHarness(t, {
    language: 'python',
    verify_level: 'structure',
    chat_surface: 'auto',
    inline_max_lines: 20,
  })
  h.write('long.py', Array.from({ length: 21 }, (_, index) => `value_${index} = ${index}`).join('\n') + '\n')
  const submit = h.tools.get('code_delivery_submit')
  const receipt = await submit.execute(
    { form: 'script', entry: 'long.py', run: 'python3 long.py' },
    h.createExec(),
  )
  assert.equal(receipt.lineCount, 21)
  assert.equal(receipt.chatSurface, 'entrypoint')
  assert.match(receipt.message, /Final surface: entrypoint/)
})

test('invalid submissions fail with actionable errors and never count as receipts', async (t) => {
  const h = await makeHarness(t, {
    artifact_kind: 'script',
    language: 'auto',
    verify_level: 'structure',
  })
  h.push({ type: 'turn/start', data: { turn: 1 } })
  h.write('main.py', 'print("ok")\n')
  h.write('README.md', '# docs\n')
  const submit = h.tools.get('code_delivery_submit')
  const exec = h.createExec()

  await assert.rejects(
    submit.execute({ form: 'script', entry: 'missing.py', run: 'python3 missing.py' }, exec),
    /不存在/,
  )
  await assert.rejects(
    submit.execute({ form: 'script', entry: '../outside.py', run: 'python3 outside.py' }, exec),
    /工作目录之外/,
  )
  await assert.rejects(
    submit.execute({ form: 'script', entry: join(h.dir, 'main.py'), run: 'python3 main.py' }, exec),
    /相对会话工作目录/,
  )
  await assert.rejects(
    submit.execute({ form: 'script', entry: 'README.md', run: 'cat README.md' }, exec),
    /不支持入口文件/,
  )
  await assert.rejects(
    submit.execute({ form: 'patch', entry: 'main.py', run: 'python3 main.py' }, exec),
    /artifact_kind=script/,
  )
  await assert.rejects(
    submit.execute({ form: 'script', entry: 'main.py', run: '   ' }, exec),
    /run 不能为空/,
  )
  await assert.rejects(
    submit.execute({ form: 'script', entry: 'main.py', run: 'python3 main.py', files: ['../x.py'] }, exec),
    /工作目录之外/,
  )
  await assert.rejects(
    submit.execute({ form: 'script', entry: 'main.py', run: 'python3 main.py', extra: 1 }, exec),
    /不接受参数 extra/,
  )
  assert.equal(h.state.receipts.length, 0)
})

test('syntax verification checks Python, JavaScript, and TypeScript entry files', async (t) => {
  const python = await makeHarness(t, { language: 'python', verify_level: 'syntax' })
  python.write('bad.py', 'def broken(:\n  pass\n')
  const pythonSubmit = python.tools.get('code_delivery_submit')
  await assert.rejects(
    pythonSubmit.execute({ form: 'script', entry: 'bad.py', run: 'python3 bad.py' }, python.createExec()),
    /python 语法检查失败/,
  )
  python.write('good.py', 'def ok():\n    return 42\n\nprint(ok())\n')
  const pyReceipt = await pythonSubmit.execute(
    { form: 'script', entry: 'good.py', run: 'python3 good.py' },
    python.createExec(),
  )
  assert.equal(pyReceipt.language, 'python')
  assert.equal(pyReceipt.verifyLevel, 'syntax')
  assert.ok(python.shell.runCount >= 2)

  const javascript = await makeHarness(t, { language: 'javascript', verify_level: 'syntax' })
  javascript.write('bad.mjs', 'export const = ;\n')
  await assert.rejects(
    javascript.tools.get('code_delivery_submit').execute(
      { form: 'script', entry: 'bad.mjs', run: 'node bad.mjs' },
      javascript.createExec(),
    ),
    /javascript 语法检查失败/,
  )
  javascript.write('good.mjs', 'export const answer = 42\nconsole.log(answer)\n')
  const jsReceipt = await javascript.tools.get('code_delivery_submit').execute(
    { form: 'script', entry: 'good.mjs', run: 'node good.mjs' },
    javascript.createExec(),
  )
  assert.equal(jsReceipt.language, 'javascript')

  const typescript = await makeHarness(t, { language: 'typescript', verify_level: 'syntax' })
  typescript.write('bad.ts', 'const answer: = 42\n')
  await assert.rejects(
    typescript.tools.get('code_delivery_submit').execute(
      { form: 'script', entry: 'bad.ts', run: 'node --experimental-strip-types bad.ts' },
      typescript.createExec(),
    ),
    /TypeScript 语法检查失败/,
  )
  typescript.write('good.ts', 'interface Answer { value: number }\nconst answer: Answer = { value: 42 }\nexport { answer }\n')
  const tsReceipt = await typescript.tools.get('code_delivery_submit').execute(
    { form: 'script', entry: 'good.ts', run: 'node --experimental-strip-types good.ts' },
    typescript.createExec(),
  )
  assert.equal(tsReceipt.language, 'typescript')
  assert.equal(tsReceipt.verifyLevel, 'syntax')
})

test('waivers are restricted to configured exemptions and satisfy the delivery check', async (t) => {
  const h = await makeHarness(t, {
    verify_level: 'structure',
    exemptions: ['safety_warning', 'clarification_needed'],
  })
  h.push({ type: 'turn/start', data: { turn: 1 } })
  const waive = h.tools.get('code_delivery_waive')
  assert.ok(waive)
  await assert.rejects(waive.execute({ reason: 'user_requested_plain_text' }, h.createExec()), /reason 无效/)
  await assert.rejects(waive.execute({ reason: 'clarification_needed', extra: true }, h.createExec()), /不接受参数 extra/)
  const waiver = await waive.execute({ reason: 'clarification_needed' }, h.createExec())
  assert.equal(waiver.kind, 'code_delivery_waiver')
  assert.match(waiver.id, /^cw-/)
  assert.match(waiver.message, /clarification_needed/)
  h.recordResult(1, { reason: 'clarification_needed' }, waiver, 'code_delivery_waive')
  h.closeGate(1)
  assert.equal(h.steers.length, 0)
  assert.match(h.commands.get('code-policy').handler({ agent: h.agent }).text, /已通过：本回合使用了允许的豁免/)

  const noWaiver = await makeHarness(t, { verify_level: 'structure', exemptions: [] })
  assert.equal(noWaiver.tools.has('code_delivery_waive'), false)
  assert.match(noWaiver.sections[0].text, /No exemption is allowed/)
})

test('delivery check nudges up to cap, counts logged corrections, and records unmet closure', async (t) => {
  const h = await makeHarness(t, {
    verify_level: 'structure',
    exemptions: ['safety_warning'],
    enforcement: 'gate',
    max_repair_attempts: 2,
  })
  h.push({ type: 'turn/start', data: { turn: 7 } })
  h.closeGate(7)
  assert.equal(h.steers.length, 1)
  assert.ok(h.steers[0].content[0].text.startsWith(NUDGE_MARKER))
  assert.match(h.steers[0].content[0].text, /第 1\/2 次纠正/)
  assert.match(h.steers[0].content[0].text, /交付检查/)
  assert.match(h.commands.get('code-policy').handler({ agent: h.agent }).text, /尚未提交/)

  h.push({ type: 'user/message', data: h.steers[0] })
  h.closeGate(7)
  assert.equal(h.steers.length, 2)
  assert.match(h.steers[1].content[0].text, /第 2\/2 次纠正/)

  h.push({ type: 'user/message', data: h.steers[1] })
  h.closeGate(7)
  assert.equal(h.steers.length, 2)
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /turn 7 closed without a valid delivery or waiver/)
  assert.equal(h.state.nudges, 2)
  assert.match(h.commands.get('code-policy').handler({ agent: h.agent }).text, /已无剩余纠正次数/)

  h.push({ type: 'turn/end', data: { turn: 7, reason: { kind: 'completed' } } })
  assert.match(h.commands.get('code-policy').handler({ agent: h.agent }).text, /本回合已结束但没有回执或豁免/)
})

test('prompt enforcement registers no turn-end delivery check', async (t) => {
  const h = await makeHarness(t, { enforcement: 'prompt', max_repair_attempts: 2 })
  assert.equal(h.gates.length, 0)
  assert.equal(h.tools.has('code_delivery_submit'), true)
  assert.match(h.sections[0].text, /relies on instructions rather than a turn-end delivery check/)
  h.push({ type: 'turn/start', data: { turn: 1 } })
  assert.match(h.commands.get('code-policy').handler({ agent: h.agent }).text, /提示模式/)
})

test('smoke verification requires an explicit command, approval, and exit code zero', async (t) => {
  const h = await makeHarness(t, {
    language: 'javascript',
    verify_level: 'smoke',
    smoke_timeout_seconds: 10,
  })
  h.write('main.mjs', 'console.log("ok")\n')
  const submit = h.tools.get('code_delivery_submit')
  const exec = h.createExec()

  await assert.rejects(
    submit.execute({ form: 'script', entry: 'main.mjs', run: 'node main.mjs' }, exec),
    /必须提供非空 smoke_command/,
  )
  assert.equal(h.approval.requests.length, 0)

  h.approval.outcome = 'rejected'
  await assert.rejects(
    submit.execute({ form: 'script', entry: 'main.mjs', run: 'node main.mjs', smoke_command: 'exit 0' }, exec),
    /未获批准（rejected）/,
  )
  assert.equal(h.approval.requests.length, 1)
  assert.equal(h.approval.requests[0].toolName, 'code_delivery_submit')
  assert.match(h.approval.requests[0].reason, /exit 0/)

  h.approval.outcome = 'allowed-once'
  await assert.rejects(
    submit.execute({ form: 'script', entry: 'main.mjs', run: 'node main.mjs', smoke_command: 'exit 7' }, exec),
    /smoke 校验失败：exitCode=7/,
  )
  const receipt = await submit.execute(
    { form: 'script', entry: 'main.mjs', run: 'node main.mjs', smoke_command: 'exit 0' },
    exec,
  )
  assert.equal(receipt.verifyLevel, 'smoke')
  assert.equal(receipt.language, 'javascript')
  assert.equal(h.approval.requests.length, 3)

  h.approval.outcome = 'unavailable'
  await assert.rejects(
    submit.execute({ form: 'script', entry: 'main.mjs', run: 'node main.mjs', smoke_command: 'exit 0' }, exec),
    /未获批准（unavailable）/,
  )
})

test('missing shell fails syntax verification closed and keeps structure usable', async (t) => {
  const h = await makeHarness(t, { language: 'python', verify_level: 'syntax' })
  h.write('main.py', 'print("ok")\n')
  const ctx = h.ctx
  const originalGet = ctx.get
  ctx.get = (name) => name === 'shell' ? undefined : originalGet(name)
  await assert.rejects(
    h.tools.get('code_delivery_submit').execute({ form: 'script', entry: 'main.py', run: 'python3 main.py' }, h.createExec()),
    /需要 shell 执行器/,
  )
  ctx.get = originalGet
  assert.equal(h.state.receipts.length, 0)
})

test('strict computation mode runs parameterized debug cases before issuing a receipt', async (t) => {
  const h = await makeHarness(t, {
    require_code_computation: true,
    language: 'python',
    verify_level: 'syntax',
  })
  h.write('multiply.py', [
    'import argparse',
    '',
    'parser = argparse.ArgumentParser()',
    'parser.add_argument("--a", type=int, default=89)',
    'parser.add_argument("--b", type=int, default=66)',
    'args = parser.parse_args()',
    'print(f"{args.a} × {args.b} = {args.a * args.b}")',
    '',
  ].join('\n'))
  h.push({ type: 'turn/start', data: { turn: 1 } })

  const args = {
    form: 'script',
    entry: 'multiply.py',
    run: 'python3 multiply.py --a 89 --b 66',
    parameters: [
      { name: 'a', default: 89, description: '第一个乘数' },
      { name: 'b', default: 66, description: '第二个乘数' },
    ],
    debug_command: 'python3 multiply.py --a {a} --b {b}',
    test_cases: [
      { expect_stdout: '89 × 66 = 5874' },
      { parameters: { b: 67 }, expect_stdout: '89 × 67 = 5963' },
    ],
  }

  const receipt = await h.tools.get('code_delivery_submit').execute(args, h.createExec())
  assert.equal(receipt.parameterSummary, 'a=89, b=66')
  assert.equal(receipt.debugCommand, 'python3 multiply.py --a {a} --b {b}')
  assert.equal(receipt.testCount, 2)
  assert.match(receipt.message, /parameters=a=89, b=66/)
  assert.match(receipt.message, /debug_cases_passed=2/)
  assert.equal(h.approval.requests.length, 1)
  assert.match(h.approval.requests[0].reason, /共 2 组/)
  assert.equal(h.state.receipts.length, 0)

  h.recordResult(1, args, receipt)
  h.closeGate(1)
  assert.equal(h.steers.length, 0)
  assert.equal(h.state.receipts.length, 1)
  assert.equal(h.state.receipts[0].testCount, 2)
  assert.match(
    h.commands.get('code-policy').handler({ agent: h.agent }).text,
    /参数与调试：a=89, b=66；2 组调试用例通过/,
  )
})

test('hardcoded default output fails the overridden debug case and gets no receipt', async (t) => {
  const h = await makeHarness(t, {
    require_code_computation: true,
    language: 'python',
    verify_level: 'syntax',
  })
  h.write('hardcoded.py', 'print("89 × 66 = 5874")\n')
  h.push({ type: 'turn/start', data: { turn: 1 } })
  const args = {
    form: 'script',
    entry: 'hardcoded.py',
    run: 'python3 hardcoded.py --a 89 --b 66',
    parameters: [
      { name: 'a', default: 89 },
      { name: 'b', default: 66 },
    ],
    debug_command: 'python3 hardcoded.py --a {a} --b {b}',
    test_cases: [
      { expect_stdout: '89 × 66 = 5874' },
      { parameters: { b: 67 }, expect_stdout: '89 × 67 = 5963' },
    ],
  }
  await assert.rejects(
    h.tools.get('code_delivery_submit').execute(args, h.createExec()),
    /调试用例 2\/2 输出不匹配/,
  )
  assert.equal(h.state.receipts.length, 0)
})

test('strict computation contract rejects missing parameters, incomplete debug commands, and no overrides', async (t) => {
  const h = await makeHarness(t, {
    require_code_computation: true,
    language: 'python',
    verify_level: 'syntax',
  })
  h.push({ type: 'turn/start', data: { turn: 1 } })
  h.write('main.py', 'print("ok")\n')
  const submit = h.tools.get('code_delivery_submit')
  const base = {
    form: 'script',
    entry: 'main.py',
    run: 'python3 main.py --a 89 --b 66',
    parameters: [
      { name: 'a', default: 89 },
      { name: 'b', default: 66 },
    ],
    debug_command: 'python3 main.py --a {a} --b {b}',
    test_cases: [
      { expect_stdout: 'ok' },
      { parameters: { b: 67 }, expect_stdout: 'ok' },
    ],
  }

  await assert.rejects(
    submit.execute({ ...base, parameters: [] }, h.createExec()),
    /parameters 必须是非空数组/,
  )
  await assert.rejects(
    submit.execute({ ...base, debug_command: 'python3 main.py --a {a}' }, h.createExec()),
    /缺少 \{b\}/,
  )
  await assert.rejects(
    submit.execute({ ...base, debug_command: 'python3 main.py --a {a} --b {b} --c {c}' }, h.createExec()),
    /未声明的参数占位符 \{c\}/,
  )
  await assert.rejects(
    submit.execute({ ...base, test_cases: [{ expect_stdout: 'ok' }] }, h.createExec()),
    /至少需要两组用例/,
  )
  await assert.rejects(
    submit.execute({
      ...base,
      test_cases: [
        { expect_stdout: 'ok' },
        { expect_stdout: 'ok' },
      ],
    }, h.createExec()),
    /至少要有一组覆盖默认参数/,
  )

  h.approval.outcome = 'rejected'
  await assert.rejects(
    h.tools.get('code_delivery_submit').execute(base, h.createExec()),
    /未获批准（rejected）/,
  )
  assert.equal(h.state.receipts.length, 0)
})
