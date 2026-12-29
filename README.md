# 靠谱模式（Reliable Mode）

中文 | [English](README.en.md)

为 DeepSeek Harness 增加一个可配置的“靠谱模式”Agent 预设：在靠谱模式中，AI 要把任务实现为可运行、可复现的代码，而不是只给文字方案；每次交付都要通过校验并留下可追踪的回执。

当前版本基于 DSH `0.4.0-rc.1`，不依赖第三方 npm 包，也不需要构建步骤。

## 项目介绍

一句话概括：

> **靠谱模式不是靠“更聪明的模型”变可靠，而是把任务执行从一次不可见的文本生成，改造成“写代码 → 执行 → 验证 → 反馈”的可检查流程。**

这里的对比对象是“直接让大模型一次性回答或执行任务”。如果另一个 Agent 已经强制使用计算器、测试和验收流程，两者差距会缩小；靠谱模式的价值是把这套流程**固定成模式约束**。

## 1. 直接执行：一次前向生成，过程不可检查

大模型生成文本时，本质上是根据上下文预测下一个 token。让它直接回答“89×66 等于几”，它输出的是：

```text
89 × 66 = 5874
```

即使答案正确，你看到的仍然只是一个结果：

- 没有确定的计算步骤可以复核；
- 中间过程不可观察，无法知道它是算出来的还是猜出来的；
- 错了通常也很难定位错在哪；
- 模型往往不知道“自己不确定”，容易自信地说“完成了”。

这条路是**开环**的：生成完就交付，没有外部反馈。

## 2. 靠谱模式：把“生成”与“执行”分开

```text
直接执行：
输入 → LLM 黑盒生成 → 文本回答

靠谱模式：
输入 → LLM 写参数化代码 → 解释器/运行环境执行
     → 多组测试用例比对输出
     → 通过才给回执；失败则修正
```

也就是：

> **模型负责写，运行环境负责算，参数白盒可以改。**

这样带来了几个结构性的变化。

### ① 计算从“模型心算”转到运行时

LLM 不擅长逐位精确计算；代码由解释器执行，乘法和数据处理遵循确定的程序语义。

在 89×66 这个例子里：

```python
a = 89
b = 66
print(a * b)
```

`a`、`b` 是显式输入，乘法由 Python 执行。模型可以写错公式，但不会因为“心算失误”把 5874 猜成别的数字。

### ② 参数显式暴露，错误可以定位和调试

直接回答只有一个结果；代码则有输入、过程和输出。

参数化之后，你可以：

- 把 `b` 从 66 改成 67，再运行一次；
- 检查期望输出是不是 `5963`；
- 看公式是否把乘法写成了加法；
- 一眼看出变量定义有没有错。

错误从“藏在模型里的黑盒答案”变成“可以修改、重新运行的代码”。

### ③ 多组测试用例形成外部反馈

当前默认的策略要求：

- 暴露 `parameters`；
- 提供带 `{a}`、`{b}` 占位符的 `debug_command`；
- 至少两组 `test_cases`，其中至少一组覆盖默认参数。

比如：

```yaml
test_cases:
  - expect_stdout: "89 × 66 = 5874"
  - parameters: { b: 67 }
    expect_stdout: "89 × 67 = 5963"
```

如果代码只是硬编码：

```python
print("89 × 66 = 5874")
```

第一组能通过，第二组就会失败，拿不到交付回执。

这相当于给模型加了一个**外部反馈信号**：闭环比一次性生成多了一次纠错机会。

### ④ 交付回执和交付检查，防止“口头完成”

在靠谱模式里：

- 文件必须真实存在、非空、在工作区内；
- 必须通过语法检查和调试用例；
- 只有全部通过，才获得 `code_delivery_submit` 回执；
- 回合结束前没有有效回执或允许的豁免，交付检查会提醒模型继续补交；
- 重试次数有上限，不会无限循环。

这解决的不是模型“不会做”，而是模型**没做也说做了、没跑也说跑过了**。

## 3. 从系统论看，是三种转变

| 维度 | 直接让 LLM 执行 | 靠谱模式 |
|---|---|---|
| 执行方式 | 黑盒生成 | 写代码 + 运行时执行 |
| 反馈方式 | 开环，一次性输出 | 闭环，测试失败会反馈 |
| 错误形态 | 一个不可查的答案 | 可检查、可定位的代码或测试失败 |
| 可调试性 | 只能重新问模型 | 改参数、改公式、重跑 |
| 过程记录 | 只有回答文本 | 参数、调试命令、用例、回执 |
| 停止条件 | 模型说完成 | 通过校验拿到回执，提醒次数有上限 |

本质上这是把**不可观测的概率生成**，放进了一个**确定性的执行与验证框架**里。

## 4. 但必须理解它的边界

靠谱模式不是让模型不犯错，它降低的是两类风险：

1. **心算型错误**：把计算结果交给代码执行；
2. **假装完成型错误**：没有代码、没有通过用例，就不给回执。

它不能自动保证：

- 模型写的公式一定对；
- 模型写的 `expect_stdout` 一定对；
- 测试用例覆盖了所有边界。

例如模型写了错误公式，又给出同样错误的期望输出，测试仍然可能通过。所以靠谱模式提高的是**可检查性、可复现性和交付过程的可靠性**，不是数学意义上的绝对正确。

一句话总结：

> **直接让 LLM 执行，是相信一次黑盒生成；  
> 靠谱模式，是让模型写代码、让运行时计算、让用例验证、让回执留痕。**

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
