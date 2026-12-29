# 靠谱模式（Reliable Mode）

中文 | [English](README.en.md)

为 DeepSeek Harness 增加一个可配置的“靠谱模式”Agent 预设：在靠谱模式中，AI 要把任务实现为可运行、可复现的代码，而不是只给文字方案；每次交付都要通过校验并留下可追踪的回执。

当前版本基于 DSH `0.4.0-rc.1`，不依赖第三方 npm 包，也不需要构建步骤。

## 优势

靠谱模式的核心不是让模型“更聪明”，而是把代码交付变成一套**可验收、可纠正、可追溯、可调整**的流程。

| 优势 | 具体表现 |
|---|---|
| **交付物更实在** | 默认要求写出真实代码文件或修改现有项目，而不是只给一段方案或伪代码。 |
| **不靠口头保证** | AI 必须调用 `code_delivery_submit` 获得验收回执；文件不存在、为空、越出工作区或语法错误都会导致提交失败。 |
| **不靠心算** | 默认 `require_code_computation: true`：必须把关键输入暴露为参数，提供 `debug_command` 和至少两组 `test_cases`；插件在审批后运行并比对实际 stdout，计算由代码执行器完成。 |
| **失败会自动补做** | 回合结束时如果没有成功回执或允许的豁免，交付检查会提醒 AI 继续补齐，默认最多提醒 2 次。 |
| **有明确终点** | 提醒次数用完后允许回合结束，但会记录“未满足交付”，不会无限重试，也不会悄悄算作成功。 |
| **过程可追溯** | 回执、豁免和提醒记录都来自会话日志；恢复会话、分叉或重放时仍能重建状态。 |
| **策略可调整** | 可以控制语言、交付形态、最终回复给全文还是只给命令、说明方式、依赖策略、校验强度、提醒次数和豁免范围。 |
| **安全执行** | 参数化调试用例与可选 `smoke` 都在审批通过后运行，并沿用当前沙箱；没有审批通道时失败关闭。 |
| **特殊任务可豁免** | 安全提醒、必要澄清、用户明确要求纯文字时，可以调用 `code_delivery_waive`，不会被机械地逼着写代码。 |
| **不影响普通对话** | 只新增一个「靠谱模式」预设，Standard 等其他模式保持不变；每个会话固定使用自己的预设版本。 |
| **便于统一规范** | 团队可以统一规定优先使用标准库、复用项目依赖、最终只给入口命令、必须通过 smoke 等，不必每次临时交代。 |

### 适合的任务

数据处理、自动化脚本、可重复运行的小工具、修改现有项目并附带运行或测试入口，以及需要统一交付格式和验收记录的团队任务。

> “靠谱”指的是交付流程可控，并不代表代码逻辑必然正确。具体边界见「校验与环境边界」。

## 示范案例：计算 89 × 66

在靠谱模式下输入：

> 计算一下89x66

> 说明：下面两张截图来自 v1.0.0 的 89×66 示范；v1.1.0 默认策略会在此基础上进一步要求参数化 `debug_command` 与至少两组 `test_cases`，示例见本节末尾。

在这次实际会话中，AI 没有只返回一个数字，而是：

1. 写入了可运行文件 `multiply.py`，把计算实现为代码；
2. 运行代码，得到 `89 × 66 = 5874`；
3. 调用 `code_delivery_submit` 提交入口 `multiply.py`，通过 `syntax` 检查并拿到交付回执；
4. 按回执解析出的 `full_code` 形态，把完整代码作为最终交付。

![靠谱模式计算 89 × 66：Python 代码、运行结果与 multiply.py](docs/demo-math.png)

再输入 `/code-policy`，可以直接核对生效策略和本回合的交付结果：有 1 个成功交付回执，交付检查提醒为 `0/2`，入口是 `multiply.py`，校验等级为 `syntax`。

![运行 /code-policy 查看靠谱模式的成功回执与交付检查状态](docs/demo-delivery-check.png)

这个案例展示的不是“算 89 × 66 必须写程序”，而是靠谱模式怎样把工作过程变得更可控：

- **交付可复现**：最终交付的是能修改参数、能重复运行的代码，而不只是一次性的数字；
- **结果有依据**：代码写完后实际运行，并调用交付工具提交验收，最终结果有回执可查；
- **策略看得见**：默认的 `verify_level: syntax`、`enforcement: gate` 等策略实际生效，用户可以随时用 `/code-policy` 核对；
- **过程可追溯**：回执和交付检查状态来自会话日志，不依赖模型口头声明。

**v1.1.0 的严格计算示例**

默认 `require_code_computation: true` 时，`multiply.py` 应把输入做成参数并真正用代码计算：

```python
import argparse

parser = argparse.ArgumentParser()
parser.add_argument("--a", type=int, default=89)
parser.add_argument("--b", type=int, default=66)
args = parser.parse_args()
print(f"{args.a} × {args.b} = {args.a * args.b}")
```

提交时还要带参数定义、调试命令模板和至少两组期望输出：

```yaml
parameters:
  - { name: a, default: 89, description: 第一个乘数 }
  - { name: b, default: 66, description: 第二个乘数 }
debug_command: "python3 multiply.py --a {a} --b {b}"
test_cases:
  - expect_stdout: "89 × 66 = 5874"
  - parameters: { b: 67 }
    expect_stdout: "89 × 67 = 5963"
```

插件在审批后会执行两组用例并比对 stdout；`print("5874")` 这种硬编码默认结果的脚本会在第二组用例失败，拿不到回执。把 `b` 改成 `68` 再运行，就是一次直接的参数调试。第二组用例的期望值最终仍由提交者给出，因此它不能替代独立测试或人工审查，但能有效拦住“只对默认输入硬编码一个答案”的做法。

如果只想快速知道 89 × 66 等于几，普通对话直接回答会更轻快；靠谱模式更适合任务开始变复杂、需要交付代码并保留验收记录的时候。

## 安装

需要 DSH `0.4.0-rc.1`（当前验证版本）。本项目没有第三方 npm 依赖，也不需要构建步骤。

```bash
git clone https://github.com/bruce2612/dsh-reliable-mode.git
```

打开 DSH 的插件页，添加本地插件并选择克隆下来的 `dsh-reliable-mode` 目录。安装后，本 bundle 会新增一个显示名为「靠谱模式」的 Agent 预设。

## 使用

1. 新建会话，在预设选择器中选择 **靠谱模式**。已有会话仍使用其启动时的预设，Standard 模式不受影响。
2. 直接提出任务。AI 会写真实文件，调用 `code_delivery_submit` 获取回执，然后按回执建议的最终形态回复：
   - `full_code`：最终回复给完整代码；
   - `entrypoint`：最终回复只给最小可运行或应用命令。
3. 在会话中输入 `/code-policy` 可以查看当前会话的生效参数、本回合回执/豁免数量和交付检查提醒次数。

靠谱模式预设以 DSH 自带的 `standard` 预设为基础，移除了 `plan-mode`，并加入本插件。需要使用 Plan mode 时请切回 Standard 等其他预设。

为兼容已有会话和配置，预设内部 ID 仍为 `code-delivery`，策略子插件行 ID 仍为 `code-delivery-policy`。

## 工作方式

- **策略提示**：`lib/policy.js` 根据配置生成系统提示，加到原有基础提示之后，不覆盖安全、工具和工作目录说明。
- **`code_delivery_submit`**：校验入口和所列文件真实存在、非空并位于会话工作区内，然后按 `verify_level` 做形态、语法或 smoke 校验。默认 `require_code_computation=true` 时，还必须提交 `parameters`、带 `{name}` 占位符的 `debug_command` 和至少两组 `test_cases`，其中至少一组覆盖默认参数；插件在**审批通过后**实际运行全部调试用例并逐字比对 stdout，全部通过才返回回执。`run` 仍然只是记录和复现命令，不会被插件自动执行；额外的 `smoke_command` 只在 `verify_level=smoke` 时运行。
- **`code_delivery_waive`**：仅当配置允许豁免时注册；`reason` 必须是 `exemptions` 中的一项。
- **日志回执**：`sessionProjections` 从已提交的 `tool/result` 元数据推导每回合的回执与豁免；交付检查发出的纠正消息带固定标记 `[code-delivery-gate]`，投影按标记消息计数。恢复、分叉和重放不依赖进程内状态。
- **交付检查**：仅 `enforcement=gate` 时启用。正常回合准备结束时，如果没有成功回执或允许的豁免，就通过 `agent.steer()` 追加一条纠正消息，最多 `max_repair_attempts` 次；用尽后允许回合结束，并记录警告，`/code-policy` 显示“未满足交付”。中止或异常结束的回合不强行补跑代码要求。

回执里携带的最终形态是插件解析出的确定值，模型应按它写最终回复。

## 策略参数

所有参数都是预设 `code-delivery` 中 `code-delivery-policy` 子插件行的 `config` 字段。默认值如下：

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

| 参数 | 默认值 | 作用与修改建议 |
|---|---|---|
| `artifact_kind` | `auto` | `auto` 允许独立脚本（`script`）或项目补丁（`patch`）；`script` 只接受独立可运行文件；`patch` 只接受对现有项目的修改并给出运行/测试入口。总是要可带走的小工具就固定为 `script`，主要改仓库就固定为 `patch`。 |
| `language` | `auto` | 支持 `python`、`javascript`、`typescript`、`shell`；`auto` 从受支持语言里选。固定语言后入口后缀必须匹配，语法检查覆盖也更确定；需要其他语言时要扩展插件枚举和校验适配器。 |
| `chat_surface` | `auto` | `full_code` 总是在最终回复给完整代码；`entrypoint` 只给最小运行/应用命令；`auto` 依据 `inline_max_lines` 自动切换。聊天里要直接复制代码就设 `full_code`，大改动想简短就设 `entrypoint`。 |
| `inline_max_lines` | `120`（20–500） | 仅 `chat_surface=auto` 生效：交付中受支持代码文件的总行数不超过该值就展示全文，否则只展示入口命令。调高消息更长；调低回复更短但要打开文件看代码。 |
| `explanation_style` | `comments` | `none` 不写代码外说明；`comments` 把说明放在注释、文档字符串或程序输出里；`brief` 允许少量必要正文。此项主要靠提示词约束，交付检查不判断正文语义。 |
| `dependency_policy` | `stdlib_first` | `stdlib_first` 优先标准库；`workspace_first` 优先项目现有依赖和工具链；`any` 可提出新依赖，但插件不会自动安装，仍受正常沙箱和审批约束。 |
| `verify_level` | `syntax` | `structure` 只检查文件存在、非空、在工作区内及后缀；`syntax` 再检查入口文件语法；`smoke` 再在审批后运行 `smoke_command`，退出码必须为 0。副作用较大的脚本建议保留 `syntax`，可重跑的计算/纯函数工具可用 `smoke`。 |
| `smoke_timeout_seconds` | `45`（5–300） | 仅 `verify_level=smoke` 生效：单次 smoke 命令超时秒数，超时按失败进入修复。慢启动/编译可调高；想快速失败就调低。 |
| `require_code_computation` | `true` | 默认开启严格计算约束：每次提交必须暴露 `parameters`，提供带 `{name}` 占位符、转发所有参数的 `debug_command`，以及至少两组 `test_cases`（至少一组覆盖默认参数）。插件审批后实际运行用例并比对 stdout，不通过不给回执。适合计算、脚本和数据处理任务；确实不需要参数化调试时可显式改为 `false`，退回原来的文件 + 语法/smoke 校验流程。 |
| `enforcement` | `gate` | `gate` 在正常回合结束前运行交付检查，核对回执/豁免并最多纠正 `max_repair_attempts` 次；`prompt` 只写提示并提供工具，不做结束时的交付检查。 |
| `max_repair_attempts` | `2`（0–5） | 仅 `gate` 生效：每回合最多发送多少次带标记的纠正消息。`0` 表示只检查一次、不纠正；用尽后回合可以结束并记录未满足交付。调到 2–3 可提高补齐率，但会增加回合、延迟和 token。 |
| `exemptions` | 三项全开 | 允许调用 `code_delivery_waive` 的原因：安全提示、必须澄清、用户明确要求纯文字。空数组表示不接受任何豁免。建议保留 `safety_warning`。 |

非法配置（未知字段、错误枚举、越界整数、重复或不受支持的豁免项）会在预设激活时报错并指出字段，不会静默回退到默认值。

### 怎样修改参数

**不要改插件 JS。** 修改 `preset-code-delivery` 声明的 `config.plugins` 中 `id: code-delivery-policy` 那一项的 `config`：

1. 开发时：改本 bundle 的 `cordis.patch.yml` 里的 `config`。
2. 安装后：通过 DSH 的预设/组合编辑器或用户配置层，按 `id` 覆盖 `preset-code-delivery` 的 `config.plugins` 中对应子插件的 `config`。修改只影响之后的预设版本和新会话；进行中的旧会话继续使用原策略。不要直接改 `$DSH_HOME` 或 profile 目录里的生成文件；交给 DSH 的配置编辑能力写回。
3. 保存后在**新建**的“靠谱模式”会话里输入 `/code-policy` 核对生效值，再测试提交、缺失提交、豁免和非法配置。

示例：

```yaml
# preset-code-delivery 的 config.plugins 中 code-delivery-policy 的 config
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

常用取舍：

- **更严格**：`verify_level: smoke`、`explanation_style: none`、`enforcement: gate`、`max_repair_attempts: 3`；保留 `safety_warning`，按需删去其他豁免。
- **更轻量**：`enforcement: prompt`、`verify_level: syntax`、`require_code_computation: false`、`max_repair_attempts: 0`；关闭参数化调试用例，只保留文件与语法校验，不会在回合结束时催交。
- **个人项目、聊天即拿即用**：`chat_surface: auto`、`inline_max_lines: 200`、`dependency_policy: stdlib_first`。

## 校验与环境边界

- **该模式不是“绝对禁止正文文字”**：交付检查验证的是成功回执或获准豁免，不能语义判断最终聊天消息是否只含代码。`explanation_style=brief` 或模型在纠正次数用尽后给出文字，都不会被交付检查拦住；需要正文合规率时请另设评审器/人工验收。
- **豁免是声明，不是证明**：模型可以声明允许的豁免原因。交付检查会记录并按策略接受，但无法证明安全提醒或澄清是否真的必要。
- **不验证任务正确性**：`syntax`/`smoke` 只验证语法、退出码或给定输出，不能证明公式和业务逻辑必然正确。调试用例的 `expect_stdout` 由提交模型的调用参数给出，能拦住硬编码默认结果并验证多组参数计算，但错误的公式配错误期望值仍可能同时通过；独立测试和人工审查仍然必要。`run` 只是被记录和展示，不会由插件自动执行。
- **调试用例和 smoke 有副作用并需要审批**：它们都在当前沙箱策略下从工作目录运行；参数化调试用例合并为一次审批，额外 smoke 另行审批。没有审批通道时失败关闭。需要 `approval`、`shell`、`sandboxPolicy` 服务可用。只读沙箱或拒绝审批时不会通过。设置 `require_code_computation: false` 可退回不做执行校验的旧流程。
- **语言支持**：Python 通过 `python3` 编译检查；JavaScript 通过 `node --check`；TypeScript 通过 Node 内置 `stripTypeScriptTypes` 在内存中解析（支持类型语法，不支持 JSX/TSX）；Bash 通过 `bash -n`。JavaScript 的语法检查按 Node 对模块类型的识别执行。`verify_level=syntax` 的 Python/JavaScript/Bash 检查需要 `shell` 服务；不可用时明确失败，不会悄悄降级。
- **只处理本地会话目录**：入口和文件路径必须是相对路径，且解析后（包括符号链接）仍在会话工作根内。远程执行主机上的会话会被拒绝，不会在错误的机器上验收。
- **文件上限**：每次交付最多 32 个文件（含自动加入的 `entry`），单个文件最多 1 MiB，总计最多 8 MiB。
- **子代理**：只约束采用本预设的 Agent；是否继承给子代理由 DSH 的预设组合规则决定。首版不单独审计子代理内部输出。
- **预设维护**：本预设复制了 DSH 0.4.0-rc.1 的 standard 组合并移除了 plan-mode。升级 DSH 后应比对新版 standard 组合，再更新 `cordis.patch.yml` 并重跑回归；不会自动获得新版 standard 新增的子插件。
- **不会在会话中热改策略**：预设组合按会话固定；口头要求不会改变配置，请按上面的配置方式修改后新建会话。

## 开发者验证

```bash
node --test test/*.test.mjs
```

测试覆盖参数校验、提示生成、自动最终形态、文件边界、无效提交、Python/JavaScript/TypeScript 语法检查、豁免、交付检查提醒上限、smoke 审批与失败路径，以及严格计算约束：参数与调试命令校验、多组用例执行、硬编码默认结果被覆盖用例拒绝、审批拒绝，以及日志投影恢复时的状态校验。

目录结构：

```text
index.js               预设内策略插件入口（提示、工具、交付检查、命令）
lib/policy.js          参数 schema、校验、提示与格式生成
lib/state.js           日志投影、回执/豁免/纠正计数、状态解析
cordis.patch.yml       声明 code-delivery 预设（基于 standard，无 plan-mode）
locale/en.json         英文字典与插件说明
locale/zh.json         中文字典与插件说明
icon.svg               36×36 透明背景图标
test/                  Node 内置测试运行器的测试
```

## 许可证

本项目采用 [MIT + No Capture License（MITNC-1.1）](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)，完整条款见 [LICENSE](LICENSE)。

注意：MITNC-1.1 是 **source-available** 许可证，不是 OSI 认证的开源许可证。它按 MIT 风格授予非 Excluded Party 使用、修改、分发和商用等权利，同时对许可证中定义的 Excluded Party 及其相关使用保留权利；具体定义、安全港、终止和恢复规则以 [LICENSE](LICENSE) 原文为准。
