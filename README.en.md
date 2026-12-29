# Reliable Mode (靠谱模式)

English | [中文](README.md)

靠谱模式 (Reliable Mode, formerly Code Delivery) adds a selectable DeepSeek Harness agent preset in which the agent implements tasks as real, runnable code, validates each delivery with `code_delivery_submit`, and leaves a log-backed receipt or an allowed waiver.

Built for DSH `0.4.0-rc.1`; no third-party npm dependencies or build step.

## Advantages

The point of Reliable Mode is not to make the model “smarter”; it turns code delivery into a process that is **verifiable, correctable, traceable, and tunable**.

| Advantage | What it means in practice |
|---|---|
| **Real deliverables** | The agent normally writes real code files or changes an existing project instead of stopping at a prose plan or pseudocode. |
| **No self-certification** | The agent must call `code_delivery_submit` for a receipt. Missing or empty files, paths outside the workspace, and syntax errors all reject the submission. |
| **Automatic follow-up** | If a normal turn ends without a successful receipt or an allowed waiver, the delivery check prompts the agent to finish the delivery—up to two reminders by default. |
| **A bounded stop** | After the reminder cap the turn may close, but it is recorded as unmet. It neither loops forever nor silently counts as success. |
| **Traceable state** | Receipts, waivers, and reminder counts come from the session log and are rebuilt across resume, fork, and replay. |
| **Tunable strategy** | Configure language, standalone scripts versus project patches, final code surface, explanation style, dependency policy, check strength, reminder cap, and exemptions. |
| **Safe defaults** | The default `verify_level: syntax` checks file shape and syntax without executing the code. Only `smoke` runs a command, after approval and under the current sandbox policy. |
| **Explicit escape hatches** | Allowed waivers cover safety warnings, necessary clarification, and explicit requests for plain text instead of forcing code into unsuitable turns. |
| **No effect on ordinary chat** | It only adds the 靠谱模式 preset; Standard and other modes stay unchanged, and each session keeps its pinned preset version. |
| **Team-wide conventions** | A team can standardize on standard-library-first code, existing project dependencies, entrypoint-only replies, or required smoke checks without restating them every time. |

### Good fits

Data processing, automation scripts, reusable small tools, changes to an existing project with a runnable or testable entry, and team tasks that need a consistent delivery format and acceptance record.

> “Reliable” means the delivery process is controllable; it does not prove the code logic is correct. See **Limits** for the exact boundaries.

## Demo: 89 × 66

Ask in 靠谱模式:

> 计算一下89x66

In the recorded session, the agent did not stop at a bare number:

1. It wrote a runnable `multiply.py` that implements the calculation in code.
2. It ran the code and got `89 × 66 = 5874`.
3. It called `code_delivery_submit` with entry `multiply.py`, passed the `syntax` check, and received a delivery receipt.
4. Following the receipt's resolved `full_code` surface, it delivered the complete code as the final answer.

![Reliable Mode computes 89 × 66 with Python code, a run result, and multiply.py](docs/demo-math.png)

Running `/code-policy` then shows the effective settings and this turn's result: one successful delivery receipt, `0/2` delivery-check reminders, entry `multiply.py`, and verification level `syntax`.

![Running /code-policy to inspect the successful receipt and delivery-check status](docs/demo-delivery-check.png)

The point is not that arithmetic requires a program; the demo shows how Reliable Mode makes the workflow controllable:

- **Reproducible delivery**: the answer is runnable code whose inputs can be changed and rerun, not just a one-off number.
- **Evidence behind the result**: the code is actually run and submitted for validation, leaving an inspectable receipt.
- **Visible policy**: defaults such as `verify_level: syntax` and `enforcement: gate` are in effect and can be inspected with `/code-policy`.
- **Traceable process**: receipts and delivery-check status come from the session log, not from the model's verbal claim.

For a quick one-off question such as 89 × 66, a normal chat answer is faster. Reliable Mode is most useful when the task grows complex enough to need a code deliverable and an auditable acceptance record.

The screenshots above show the v1.0.0 demonstration. Since v1.1.0, the default `require_code_computation: true` policy additionally requires explicit parameters, a parameterized `debug_command`, and at least two executed `test_cases` (one overriding a default). For example, a strict `multiply.py` accepts `--a` and `--b`, uses a `debug_command` of `python3 multiply.py --a {a} --b {b}`, and declares cases `89×66 → 5874` plus `89×67 → 5963`. The plugin runs both cases under approval and rejects a hardcoded `print(5874)`.

## Installation

Requires DSH `0.4.0-rc.1` (the verified version). There are no third-party npm dependencies and no build step.

```bash
git clone https://github.com/bruce2612/dsh-reliable-mode.git
```

Open DSH's Plugins page, add a local plugin, and choose the cloned `dsh-reliable-mode` directory. The bundle adds an agent preset whose display name is **靠谱模式**.

## Use

Start a **new** session and choose the **靠谱模式** preset. Standard sessions are unchanged. The preset is based on the shipped standard composition with `plan-mode` removed.

For each delivery the agent calls `code_delivery_submit` with a workspace-relative entry file, reproducible `run` command, and optional supporting files. With the default strict computation policy it must also supply `parameters`, a `debug_command` whose `{name}` placeholders forward every parameter, and at least two `test_cases` with expected stdout (one overriding a default). Under one approval the plugin executes all cases and compares actual stdout; only then does it issue a receipt and resolve the final surface:

- `full_code`: show the complete code in the final reply;
- `entrypoint`: show only the minimal run/apply command.

Use `/code-policy` in the session to view effective parameters and current-turn receipts, waivers, and correction count.

For compatibility with existing sessions and configuration, the internal preset ID remains `code-delivery` and the policy child row ID remains `code-delivery-policy`.

## Parameters

Edit `config.plugins` of `preset-code-delivery`, on the child row with `id: code-delivery-policy`, then start a new session. Preset revisions are fixed per session. Invalid values fail preset activation rather than silently falling back.

| Parameter | Default | Meaning |
|---|---|---|
| `artifact_kind` | `auto` | `auto`, `script` (standalone runnable file), or `patch` (changes to an existing project). |
| `language` | `auto` | `auto`, `python`, `javascript`, `typescript`, or `shell`. The entry extension must match a fixed choice. |
| `chat_surface` | `auto` | `full_code`, `entrypoint`, or `auto` (by `inline_max_lines`). |
| `inline_max_lines` | `120` (20–500) | Auto-surface threshold over total supported code lines in listed files. |
| `explanation_style` | `comments` | `none`, `comments` (explanation inside code), or `brief` (allows short prose). |
| `dependency_policy` | `stdlib_first` | `stdlib_first`, `workspace_first`, or `any`. The plugin never installs packages itself. |
| `verify_level` | `syntax` | `structure` (files), `syntax` (+ entry syntax), or `smoke` (+ approved smoke command returning 0). |
| `smoke_timeout_seconds` | `45` (5–300) | Smoke command timeout; used only with `verify_level: smoke`. |
| `require_code_computation` | `true` | Requires explicit `parameters`, a parameterized `debug_command`, and at least two `test_cases` (one overriding defaults). Under approval, the plugin runs the cases and checks stdout before issuing a receipt. Set `false` for the earlier file + syntax/smoke-only flow. |
| `enforcement` | `gate` | `gate` runs the delivery check before normal turn close and steers corrections; `prompt` is instruction-only. |
| `max_repair_attempts` | `2` (0–5) | Maximum logged delivery-check corrections per turn. After the cap the turn may close with an unresolved status. |
| `exemptions` | all three | Allowed waiver reasons: `safety_warning`, `clarification_needed`, `user_requested_plain_text`; `[]` accepts none. |

## Limits

- The delivery check validates receipts/waivers and artifacts, **not** whether the final message contains only code or whether the task is semantically correct.
- Waivers are declarations by the agent, not verified proof that an exemption truly applies.
- `require_code_computation` executes submitted debug cases and may have side effects. `smoke` does the same. Both require approval, use the current sandbox policy, and fail closed when approval, shell, or sandbox enforcement is unavailable.
- Expected stdout values in `test_cases` are submitted by the model. Multiple executed cases with an overridden parameter catch default-result hardcoding, but a wrong formula paired with wrong expectations can still pass. Independent tests and human review remain necessary.
- Supported checks: Python via `python3`, JavaScript via `node --check`, TypeScript via Node's in-memory `stripTypeScriptTypes` (no JSX/TSX), Bash via `bash -n`. Python/JavaScript/Bash syntax checks need the `shell` service.
- Artifact checks are local-only and reject absolute paths, files outside the session working directory (including symlink escapes), missing or empty files, and files over 1 MiB. A delivery has at most 32 files and 8 MiB total.
- Subagents are not separately audited; whether they inherit the preset follows DSH composition rules.
- The preset copies the DSH 0.4.0-rc.1 standard composition minus plan-mode. Recheck it against newer standard presets when upgrading DSH.

## Development

Run `npm test` or `node --test test/*.test.mjs` from this directory. Tests cover configuration, prompt generation, final-surface resolution, file boundaries, invalid submissions, Python/JavaScript/TypeScript syntax checks, waivers, the correction cap, smoke approval/failure paths, strict computation rules (parameter/debug-command validation, multi-case execution, hardcoded-result rejection, approval denial), and persisted projection validation.

## License

This project is licensed under the [MIT + No Capture License (MITNC-1.1)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE). The complete terms are in [LICENSE](LICENSE).

Note: MITNC-1.1 is a **source-available** license, not an OSI-approved open-source license. It grants MIT-style rights to non-Excluded Parties—including use, modification, distribution, and commercial use—while reserving rights against the Excluded Parties and related uses defined in the license. The definitions, safe harbors, termination, and cure rules in [LICENSE](LICENSE) control.
