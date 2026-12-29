# Reliable Mode (靠谱模式)

English | [中文](README.md)

Reliable Mode adds a configurable agent preset to DeepSeek Harness: in Reliable Mode, the AI must implement tasks as runnable, reproducible code instead of giving a text-only proposal; every delivery must pass validation and leave a traceable receipt.

This version targets DSH `0.4.0-rc.1`, has no third-party npm dependencies, and requires no build step.

## Project introduction

In one sentence:

> **Reliable Mode does not become reliable by using a “smarter model”; it transforms task execution from a single invisible text generation into an inspectable process of “write code → execute → verify → feedback”.**

The comparison here is against “asking the LLM to answer or execute a task directly in one shot.” If another Agent already enforces calculators, tests, and an acceptance process, the gap narrows; the value of Reliable Mode is making this process a **fixed mode constraint**.

### 1. Direct execution: a single forward pass with no inspectable process

When a large language model generates text, it is essentially predicting the next token from context. If you ask it directly “What is 89×66?”, it outputs:

```text
89 × 66 = 5874
```

Even if the answer is correct, all you see is a result:

- There are no determinate calculation steps to review;
- The intermediate process is unobservable; you cannot tell whether it calculated the answer or guessed it;
- If it is wrong, it is usually hard to locate where the error is;
- The model often does not know “I am uncertain” and confidently says “done”.

This path is **open-loop**: it delivers as soon as generation ends, with no external feedback.

### 2. Reliable Mode: separating “generation” from “execution”

```text
Direct execution:
Input → black-box LLM generation → text answer

Reliable Mode:
Input → LLM writes parameterized code → interpreter/runtime executes
      → compare outputs across multiple test cases
      → receipt only on pass; otherwise revise
```

In other words:

> **The model writes, the runtime computes, and the parameters are white-box and editable.**

This brings several structural changes.

#### ① Computation moves from “model mental arithmetic” to the runtime

LLMs are not good at exact digit-by-digit arithmetic; code is executed by an interpreter, and multiplication and data processing follow deterministic program semantics.

In the 89×66 example:

```python
a = 89
b = 66
print(a * b)
```

`a` and `b` are explicit inputs; Python performs the multiplication. The model can write a wrong formula, but it will not turn 5874 into another number because of a “mental arithmetic slip”.

#### ② Explicit parameters make errors locatable and debuggable

A direct answer has only a result; code has inputs, process, and output.

Once parameterized, you can:

- Change `b` from 66 to 67 and run it again;
- Check whether the expected output is `5963`;
- See whether the formula wrote addition instead of multiplication;
- Spot an incorrect variable definition at a glance.

The error changes from “a black-box answer hidden in the model” to “code you can modify and rerun”.

#### ③ Multiple test cases create external feedback

The current default policy requires:

- Exposing `parameters`;
- Providing a `debug_command` with `{a}` and `{b}` placeholders;
- At least two `test_cases`, at least one of which overrides a default parameter.

For example:

```yaml
test_cases:
  - expect_stdout: "89 × 66 = 5874"
  - parameters: { b: 67 }
    expect_stdout: "89 × 67 = 5963"
```

If the code simply hardcodes:

```python
print("89 × 66 = 5874")
```

The first case passes, the second fails, and no delivery receipt is issued.

This adds an **external feedback signal** to the model: a closed loop gives it one more chance to correct than one-shot generation.

#### ④ Delivery receipts and the delivery check prevent “claimed completion”

In Reliable Mode:

- Files must really exist, be non-empty, and be inside the workspace;
- Syntax checks and debug cases must pass;
- Only when all checks pass does the agent obtain a `code_delivery_submit` receipt;
- If there is no valid receipt or allowed waiver before the turn ends, the delivery check reminds the model to finish the submission;
- Retries are capped, so there is no infinite loop.

What this solves is not the model's inability to do the task, but the model **claiming it did something when it did not, or claiming it ran something when it did not**.

### 3. From a systems perspective, three shifts are taking place

| Dimension | Letting the LLM execute directly | Reliable Mode |
|---|---|---|
| Execution | Black-box generation | Write code + runtime execution |
| Feedback | Open-loop, one-shot output | Closed-loop; failing tests feed back |
| Error shape | An uninspectable answer | Inspectable, locatable code or test failure |
| Debuggability | Only by asking the model again | Change parameters, change formulas, rerun |
| Process record | Only answer text | Parameters, debug command, test cases, receipts |
| Stop condition | Model says “done” | Validation passes and receipt is issued; reminder count is capped |

Fundamentally, this places **unobservable probabilistic generation** inside a **deterministic execution and verification framework**.

### 4. But its boundaries must be understood

Reliable Mode does not make the model infallible; it reduces two kinds of risk:

1. **Arithmetic-slip errors**: handing calculation results over to code execution;
2. **Claimed-completion errors**: no code or no passing cases means no receipt.

It cannot automatically guarantee:

- That the formula written by the model is correct;
- That the `expect_stdout` written by the model is correct;
- That test cases cover every boundary.

For example, if the model writes a wrong formula and also supplies matching wrong expected outputs, the tests may still pass. So Reliable Mode improves **inspectability, reproducibility, and the reliability of the delivery process**, not mathematical certainty.

In one sentence:

> **Directly letting an LLM execute a task means trusting a single black-box generation;  
> Reliable Mode makes the model write code, the runtime compute, test cases verify, and receipts leave a trace.**

## Installation

Requires DSH `0.4.0-rc.1` (the verified version). This project has no third-party npm dependencies and no build step.

```bash
git clone https://github.com/bruce2612/dsh-reliable-mode.git
```

Open DSH's Plugins page, add a local plugin, and select the cloned `dsh-reliable-mode` directory. After installation, this bundle adds an Agent preset whose display name is **靠谱模式**.

## Usage

1. Start a **new** session and choose **靠谱模式** in the preset selector. Existing sessions keep the preset they started with; Standard mode is unaffected.
2. State your task directly. The AI writes real files, calls `code_delivery_submit` to obtain a receipt, and then replies according to the final surface resolved by the receipt:
   - `full_code`: reply with the complete code;
   - `entrypoint`: reply with only the minimal run/apply command.
3. Enter `/code-policy` in the session to inspect the effective parameters, the current turn's receipt/waiver count, and the delivery-check reminder count.

The 靠谱模式 preset is based on DSH's built-in `standard` preset with `plan-mode` removed and this plugin added. To use Plan mode, switch back to Standard or another preset.

For compatibility with existing sessions and configuration, the internal preset ID remains `code-delivery`, and the policy child-row ID remains `code-delivery-policy`.

## How it works

- **Policy prompt**: `lib/policy.js` generates the system prompt from the configuration and appends it after the base prompt; it does not override safety, tool, or working-directory guidance.
- **`code_delivery_submit`**: checks that the entry and listed files really exist, are non-empty, and are inside the session working directory, then performs shape, syntax, or smoke verification according to `verify_level`. With the default `require_code_computation=true`, the submission must also contain `parameters`, a `debug_command` with `{name}` placeholders, and at least two `test_cases` (at least one overriding a default parameter); after **approval**, the plugin actually runs every debug case and compares stdout character by character, and returns a receipt only if all pass. `run` is still only a recorded reproduction command and is not executed automatically by the plugin; an additional `smoke_command` runs only when `verify_level=smoke`.
- **`code_delivery_waive`**: registered only when exemptions are allowed by configuration; `reason` must be one of `exemptions`.
- **Logged receipts**: `sessionProjections` derives each turn's receipts and waivers from committed `tool/result` metadata; correction messages sent by the delivery check carry a fixed `[code-delivery-gate]` marker, and the projection counts marked messages. Resume, fork, and replay do not depend on in-process state.
- **Delivery check**: enabled only when `enforcement=gate`. When a normal turn is about to close without a successful receipt or an allowed waiver, it appends a correction message through `agent.steer()`, up to `max_repair_attempts` times; once exhausted, the turn may close, a warning is logged, and `/code-policy` shows “unmet delivery”. Aborted or failed turns are not forced to produce code.

The final surface carried by a receipt is a deterministic value resolved by the plugin; the model should follow it when writing the final reply.

## Strategy parameters

All parameters live in the `config` field of the `code-delivery-policy` child row inside the `code-delivery` preset. Defaults are:

```yaml
artifact_kind: auto
language: auto
chat_surface: auto
inline_max_lines: 120
explanation_style: comments
dependency_policy: stdlib_first
verify_level: syntax
smoke_timeout_seconds: 45
require_code_computation: true
enforcement: gate
max_repair_attempts: 2
exemptions:
  - safety_warning
  - clarification_needed
  - user_requested_plain_text
```

| Parameter | Default | Purpose and tuning advice |
|---|---|---|
| `artifact_kind` | `auto` | `auto` allows a standalone script (`script`) or a project patch (`patch`); `script` accepts only a standalone runnable file; `patch` accepts only modifications to an existing project with a run/test entry. Fix it to `script` for a portable tool, or `patch` when mainly editing a repository. |
| `language` | `auto` | Supports `python`, `javascript`, `typescript`, and `shell`; `auto` chooses from the supported languages. A fixed language requires a matching entry suffix and gives more predictable syntax coverage; to add another language, extend the plugin's enum and validation adapters. |
| `chat_surface` | `auto` | `full_code` always gives the complete code in the final reply; `entrypoint` gives only the minimal run/apply command; `auto` switches by `inline_max_lines`. Set `full_code` to copy code straight from chat, or `entrypoint` for a shorter reply on large changes. |
| `inline_max_lines` | `120` (20–500) | Effective only with `chat_surface=auto`: if the total lines in the delivered supported code files are within this limit, show the full code; otherwise show only the entrypoint command. Higher values make messages longer; lower values make replies shorter but require opening files to read code. |
| `explanation_style` | `comments` | `none` writes no explanation outside code; `comments` places explanations in comments, docstrings, or program output; `brief` allows a small amount of necessary prose. This is mainly enforced by the prompt; the delivery check does not judge prose semantics. |
| `dependency_policy` | `stdlib_first` | `stdlib_first` prefers the standard library; `workspace_first` prefers the project's existing dependencies and toolchain; `any` permits proposing new dependencies, but the plugin never installs them automatically and normal sandbox and approval rules still apply. |
| `verify_level` | `syntax` | `structure` checks that files exist, are non-empty, inside the workspace, and have a supported suffix; `syntax` also checks entry syntax; `smoke` additionally runs `smoke_command` after approval and requires exit code 0. Keep `syntax` for scripts with heavier side effects; use `smoke` for repeatable computations or pure-function tools. |
| `smoke_timeout_seconds` | `45` (5–300) | Effective only with `verify_level=smoke`: timeout in seconds for one smoke command; a timeout counts as failure and enters repair. Raise it for slow startup or compilation; lower it for faster failure. |
| `require_code_computation` | `true` | Enables the strict computation contract by default: every submission must expose `parameters`, provide a `debug_command` with `{name}` placeholders that forwards all parameters, and include at least two `test_cases` (at least one overriding a default). After approval, the plugin actually runs the cases and compares stdout; failure means no receipt. Suited to computation, scripts, and data-processing tasks; set it explicitly to `false` to fall back to the original file + syntax/smoke flow when parameterized debugging is unnecessary. |
| `enforcement` | `gate` | `gate` runs the delivery check before a normal turn closes, checks receipts/waivers, and corrects up to `max_repair_attempts` times; `prompt` only writes the prompt and provides tools without a turn-end delivery check. |
| `max_repair_attempts` | `2` (0–5) | Effective only with `gate`: maximum marked correction messages per turn. `0` checks once without correction; once exhausted, the turn may end and is recorded as unmet delivery. Raising it to 2–3 can improve completion, at the cost of more turns, latency, and tokens. |
| `exemptions` | all three | Reasons for calling `code_delivery_waive`: safety warning, necessary clarification, or an explicit user request for plain text. An empty array accepts no exemptions. Keeping `safety_warning` is recommended. |

Invalid configuration (unknown fields, invalid enums, out-of-range integers, duplicate or unsupported exemption items) fails at preset activation and names the field; it never silently falls back to defaults.

### How to change parameters

**Do not edit the plugin JS.** Modify the `config` of the item with `id: code-delivery-policy` inside `config.plugins` of the `preset-code-delivery` declaration:

1. During development: edit `config` in this bundle's `cordis.patch.yml`.
2. After installation: through DSH's preset/composition editor or the user configuration layer, override the `config` of the matching child plugin by `id` inside `config.plugins` of `preset-code-delivery`. Changes affect subsequent preset revisions and new sessions only; running older sessions keep their old policy. Do not edit generated files directly under `$DSH_HOME` or the profile directory; let DSH's configuration editor write them back.
3. After saving, start a **new** 靠谱模式 session, enter `/code-policy` to verify effective values, then test a submission, a missing submission, a waiver, and an invalid configuration.

Example:

```yaml
# config of code-delivery-policy inside preset-code-delivery's config.plugins
artifact_kind: patch
language: auto
chat_surface: entrypoint
dependency_policy: workspace_first
verify_level: syntax
require_code_computation: true
enforcement: gate
max_repair_attempts: 2
exemptions:
  - safety_warning
  - clarification_needed
```

Common trade-offs:

- **Stricter**: `verify_level: smoke`, `explanation_style: none`, `enforcement: gate`, `max_repair_attempts: 3`; keep `safety_warning` and remove other exemptions as needed.
- **Lighter**: `enforcement: prompt`, `verify_level: syntax`, `require_code_computation: false`, `max_repair_attempts: 0`; turn off parameterized debug cases and keep only file and syntax checks, with no turn-end reminders.
- **Personal projects, copy-and-run from chat**: `chat_surface: auto`, `inline_max_lines: 200`, `dependency_policy: stdlib_first`.

## Verification and environment boundaries

- **This mode does not “absolutely ban prose”**: the delivery check verifies a successful receipt or an allowed waiver; it cannot semantically determine whether the final chat message contains only code. Neither `explanation_style=brief` nor prose after the correction cap is blocked by the delivery check; measure prose compliance with a separate evaluator or human review.
- **A waiver is a declaration, not proof**: the model may declare an allowed exemption reason. The delivery check records it and accepts it according to policy, but cannot prove that a safety warning or clarification was genuinely necessary.
- **Task correctness is not verified**: `syntax`/`smoke` check only syntax, exit codes, or given outputs, and cannot prove that formulas or business logic are correct. The `expect_stdout` values of debug cases come from the submitting model's tool arguments; they can catch hardcoded default results and verify computation across parameter sets, but a wrong formula paired with wrong expectations can still pass. Independent tests and human review remain necessary. `run` is only recorded and displayed; the plugin does not execute it automatically.
- **Debug cases and smoke can have side effects and require approval**: both run from the working directory under the current sandbox policy; parameterized debug cases are combined into one approval, and an additional smoke requires its own approval. They fail closed without an approval channel. The `approval`, `shell`, and `sandboxPolicy` services must be available. They do not pass under a read-only sandbox or denied approval. Setting `require_code_computation: false` falls back to the old flow without execution verification.
- **Language support**: Python is checked by compiling via `python3`; JavaScript via `node --check`; TypeScript is parsed in memory by Node's built-in `stripTypeScriptTypes` (type syntax supported; JSX/TSX unsupported); Bash via `bash -n`. JavaScript syntax checking follows Node's module-type detection. Python/JavaScript/Bash checks with `verify_level=syntax` need the `shell` service; when unavailable, they fail explicitly rather than silently downgrading.
- **Only the local session directory is handled**: entry and file paths must be relative and, after resolution (including symlinks), remain inside the session working root. Sessions on remote execution hosts are rejected rather than verified on the wrong machine.
- **File limits**: at most 32 files per delivery (including the automatically added `entry`), at most 1 MiB per file, and at most 8 MiB in total.
- **Subagents**: only Agents using this preset are constrained; whether subagents inherit it follows DSH's preset composition rules. The first version does not separately audit subagents' internal output.
- **Preset maintenance**: this preset copies the DSH 0.4.0-rc.1 standard composition and removes plan-mode. After upgrading DSH, compare it with the new standard composition, update `cordis.patch.yml`, and rerun the regression tests; it does not automatically gain new child plugins added to standard.
- **Policy is not hot-changed inside a session**: preset composition is fixed per session; verbal requests do not change configuration. Modify it as described above and start a new session.

## Developer verification

```bash
node --test test/*.test.mjs
```

Tests cover parameter validation, prompt generation, automatic final-surface resolution, file boundaries, invalid submissions, Python/JavaScript/TypeScript syntax checks, waivers, delivery-check reminder caps, smoke approval and failure paths, and the strict computation contract: parameter and debug-command validation, multi-case execution, rejection of hardcoded default results by overriding cases, approval denial, and validation of restored projection state.

Directory layout:

```text
index.js                policy plugin entry inside the preset (prompt, tools, delivery check, command)
lib/policy.js           parameter schema, validation, prompt and format generation
lib/state.js            log projection, receipts/waivers/correction counts, state parsing
cordis.patch.yml        declares the code-delivery preset (based on standard, without plan-mode)
locale/en.json          English dictionary and plugin description
locale/zh.json          Chinese dictionary and plugin description
icon.svg                36×36 transparent-background icon
test/                   tests for Node's built-in test runner
```

## License

This project uses the [MIT + No Capture License (MITNC-1.1)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE); the complete terms are in [LICENSE](LICENSE).

Note: MITNC-1.1 is a **source-available** license, not an OSI-approved open-source license. It grants MIT-style rights to non-Excluded Parties—including use, modification, distribution, and commercial use—while reserving rights against the Excluded Parties and related uses defined in the license; the definitions, safe harbors, termination, and cure rules in [LICENSE](LICENSE) govern.
