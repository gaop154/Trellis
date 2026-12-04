# Pi 与 Herdr 方案评审及独立问答设计

主会话需要保留规划和执行的连续性，而评审需要独立判断，人工 review 的临时问题需要能够自由追问。将两者都塞进主模型会增加上下文负担；把全部协调交给终端文本注入，又无法可靠区分消息已发送、模型已开始与意见已处理。

**全面借鉴 Trellis 现有机制：用 `workflow.md` 的 `[workflow-state:planning*]` 面包屑串联自动触发与复核，用 `.pi/agents/` 配置 B 模型与只读角色，用原子文件落盘 + Pi 原生唤醒回传评审，用原生命令保持人工问答会话隔离。**

本文为候选设计，随 PRD 提交评审；任务保持 `planning`。能力来源及尚未验证的部分见 [调研记录](research/herdr-pi-capabilities.md)。

```mermaid
flowchart LR
    W["[workflow-state:planning*] 面包屑"] --> A[主会话 A 写完规划初稿]
    A -->|自动调 trellis_pane.review| B[新 Pi 评审 pane]
    B -->|writeFileAtomic 落盘 round-N.md| R[按轮次评审报告]
    R -->|A 扩展空闲门禁后 sendMessage 唤醒| A
    A -->|无阻断项后停下| U[最终人工 review]
    U -->|/trellis-ask 独立提问| Q[新 Pi 问答 pane]
    Q -->|回答与追问| U
    U -->|批准 start 或选取结论| A
```

## 工作流串联与入口（借鉴 Trellis 原生方式）

完全复用 Trellis 现有的 **「磁盘状态 + `before_agent_start` 注入 `[workflow-state:*]` 面包屑 + `.pi/agents/` 角色定义」** 体系，不新增 `task.json.status` 状态值：

1. **自动触发怎么串（`workflow.md` 面包屑）**：提供可选工作流模板 `marketplace/workflows/herdr-pi-plan-review/workflow.md`（经 `trellis workflow --template herdr-pi-plan-review` 切换，不强改默认 `native` 模板）。其 `[workflow-state:planning-inline]`（与 `[workflow-state:planning]`）将原“写完规划直接找用户 review”改为：
   - 完成 `prd.md`（复杂任务含 `design.md`、`implement.md`）初稿后，若尚未经过当前版本评审，主会话先调用 `trellis_pane`（`action: "review"`）发起 B 评审并结束当前轮次；
   - B 回传唤醒 A 后，A 按面包屑逐条核实意见、写入处置结论并修订规划文档；仍有阻断项则继续调用 `review` 发起下一轮复核；
   - 无阻断项（或仅剩需用户裁定的争议）时，停下来请用户做**最终人工 review**；获批后再执行 `task.py start`。
   - 面包屑内含子会话自豁免（同 `workflow-state-contract.md` 规范）：仅主会话可派发 `review`，评审/问答子会话忽略该派发指令。
2. **B 模型与角色配置在哪（复用 `.pi/agents/` + `parseAgentFM`）**：新增 `.pi/agents/trellis-plan-review.md` 与 `.pi/agents/trellis-ask.md`，沿用现有 Pi agent YAML frontmatter 配置默认 `model`、`thinking`、`tools: read, find, grep` 及 `## Recursion Guard`。用户直接改 `.pi/agents/trellis-plan-review.md` 的 `model:` 即可固化默认 B 模型（`trellis update` 按 modified-file 保留用户修改），无需在 `config.yaml` 另造配置解析。

以下名称是本任务的拟定入口，不是当前已存在的命令。

| 入口 | 主要使用者 | 行为 |
| --- | --- | --- |
| `trellis_pane` 的 `review` 动作 | 主模型 A（由 `planning` 面包屑自动驱动） | 读取 `.pi/agents/trellis-plan-review.md` 默认模型（或显式入参），创建/复用该任务的评审 pane，派发后立即结束当前轮次 |
| `/trellis-plan-review` | 用户（按需手动补审/换模型） | 手动触发或覆盖 B 模型发起同一评审流程；未配默认模型时弹出选择器 |
| `/trellis-ask [问题]` | 用户（梳理流程/人工 review 追问） | 原生命令在模型输入前直接拦截，通过 `--fork` 克隆 A 当前会话上下文到右侧独立只读 pane（全新 `--session-id`），不带参数直接打开待提问，带参数则投递首问并切焦点过去追问 |
| `/trellis-pane status / resume / close / cleanup` | 用户 / 收尾流程 | 查看工作 pane、显式恢复未投递评审、关闭指定 pane、归档收尾清理 |

`/trellis-ask` 的参数整体作为问题原文，不解析为 shell；不带参数时直接打开已 fork 的右侧问答 pane，切焦点过去由用户自由输入。问答通过 Pi 原生 `--fork <A会话文件> --session-id <新ID>` 克隆当前主会话的对话历史到新分支会话文件，原会话 A 文件只读不改；这样新 pane 天生知道 A 刚梳理的业务流程和上下文，同时所有追问绝不污染主会话 A。

评审（`plan-review`）不传 `--fork`、使用空白全新会话以保证评审视角独立客观，且必须指定完整的 `provider/model`。问答（`ask`）默认继承 A 的当前模型（可在 `.pi/agents/trellis-ask.md` 覆盖），每次创建都分配全新 `--session-id`，不改写主会话 A 的身份和任务指针。

自动评审保持 A 的焦点；人工问答完成初始输入投递后切换到问答 pane。用户在新 pane 中正常提问、追问及切换视角。问答回答默认保留在 Pi 自身会话记录中，不自动生成报告、不回调 A；需要采用结论时，用户选取结论交给 A。首版不增加问答自动总结、自动导出或自动修改代码。

主会话仅可显示不进入模型上下文的状态提示。`/trellis-ask` 本身、问题、回答和追问均不得形成 A 的新模型轮次；开 pane 失败也不能降级为让 A 回答。

## 扩展和分发边界

在现有 `.pi/extensions/trellis/` 内增加一个 `herdr.ts` 模块，集中处理上述命令、工具动作、文件交接与 pane 清理。现有 `index.ts` 负责注册模块、提供已解析的项目根和会话身份，并在受管理的子会话中应用专用角色边界。该模块只服务本任务，不再拆 controller、provider、队列服务或通用 agent 调度接口。

正式来源为 `packages/cli/src/templates/pi/`；由 `getHerdrExtensionTemplate()` 和 `collectPiTemplates()` 将模块加入模板 Map，使 `init` 与 `update` 使用相同文件集合。沿用当前 settings 对 `extensions/trellis/index.ts` 的加载方式，无需新增全局扩展注册。同步仓库 `.pi/` 的自用副本，不能只改生成文件或 npm 安装目录。

不新增 `task.json.status` 写路径，不改 Pi 的 inline/sub-agent 模式，不复用 `trellis_subagent`。角色定义与默认模型放在 `.pi/agents/trellis-plan-review.md` 和 `.pi/agents/trellis-ask.md`（随 `collectPiTemplates()` 统一分发），任务上下文拼装复用 `index.ts` 现有的 `parseAgentFM()` 与 `buildContext()`。受管理子会话隔离 `TRELLIS_CONTEXT_ID`，不把“读取目标任务”改写为主会话指针，也不再次触发建任务或实施引导。

启动顺序如下（适配实测的 Herdr Desktop：`herdr-app` + `hc`）：

1. 检查 `HC_TERMINAL_ID` 与 `HC_TERMINAL_SOCKET`（确认处于 Herdr Desktop 托管终端），用 `herdr-app ls` 按来源终端 ID 查找其真实 pane，不能把 `herdr-app status.focused_pane` 当作来源身份；未找到唯一来源时停止创建。
2. 收集目标任务、模型、问题及必要文件引用；解析 Pi 启动命令（优先 `TRELLIS_PI_BIN`，其次自动检测当前父进程使用的命令如 `piagy`，兜底 `pi`）；任务和路径先校验，取消选择时不创建 pane。
3. 建立或更新 `.trellis/.runtime/herdr/<taskId>.json` 运行记录及新的子会话 ID，调用原生 `herdr-app do pane.split`（`pane: <A的真实pane ID>`、`direction: "right"`、`argv: [<piBin>, "--provider", ..., "--model", ..., "--session-id", ..., "--no-mcp", "--tools", ...]`），明确在 A 所在标签页分屏并继承 A 的工作目录，解析真实返回 ID。自动评审不 fork，问答另加 `--fork <A会话文件>`。
4. 调用 `hc wait <terminal>` 等待子 Pi 就绪。仅当当前焦点仍为刚创建的 B 时，自动评审才恢复 A 的焦点；问答仅在焦点仍为 A/B 时切入 B。用户已切到 C 时保持 C 的页面和焦点，不在启动结束后强行切回。
5. 通过 `hc send <terminal> <启动提示>` 投递包含运行角色、任务路径、轮次与问题/引用的首条指令（不把用户原文拼进 shell 命令）。
6. 子会话扩展根据 `.trellis/.runtime/herdr/` 的运行记录与自身 session ID 识别为受管理 `plan-review` 或 `ask` 角色：强制工具白名单与只读隔离、核对实际 `ctx.model`、隔离 `TRELLIS_CONTEXT_ID` 不改写主会话任务指针。

## 自动评审如何交接

登记版 R4 提出由 B 经 Herdr 向 A 提交文本。安装版说明明确指出 `agent prompt --wait` 不关联具体轮次，而且 terminal prompt 最终仍写入终端。候选方案将 R4 收敛为“B 完整提交后自动唤醒原 A”：Herdr 管理 pane，跨会话文件作为通知凭据，A 的扩展负责 Pi 原生唤醒。此取舍须与本设计一并评审，不能宣称已验证。

A 的发起工具只等待 pane 启动和派发结果，随即返回轮次与运行标识，A 结束当前模型轮次。B 读取规划、项目规范和必要源码，通过原生 `write` 工具直接将本轮报告写入 `<任务>/plan-review/round-<n>.md`；B 会话的 `tool_call` 钩子将 `write` 路径严格锁死在当前轮次的 `round-<n>.md`，拒绝写入其他任何文件（且不开放 `edit`/`bash`/`trellis_pane`），无需维护额外的 `complete_review` 工具或 `result.json`。

A 扩展对本会话发出的待回传评审轮次做轻量检查，并在 `session_start` 和 `agent_settled` 时尝试恢复；无待处理轮次时不保留轮询。唤醒前必须满足：

- 项目、目标任务、原 A session ID、预期轮次 `round-<n>` 匹配，且 `round-<n>.md` 已落盘非空。
- B 的评审 pane 已完成本轮工作（`hc get <B-terminal>` 不处于 `working`），防止在 B 仍在修改报告时提前唤醒。
- A 当前任务仍为目标任务，且 `task.json.status === "planning"`。A 未绑定任务或已切到其他任务时仅显示待处理提示。
- A 的 `ctx.isIdle()` 为真，Herdr 可可靠判断为 `idle` 或 `done`，没有已排队用户消息，编辑器没有未提交输入；`working`、compact、`blocked`、`unknown` 均延后。
- A 的 Pi session entry 中尚未记录该 `(taskId, round)` 已唤醒投递。

通过后，先在 `appendEntry` 记录 `(taskId, round)` 已投递，再用 Pi 原生 `sendMessage(..., { triggerTurn: true })` 注入包含任务、轮次和报告路径的消息触发 A 新轮次。A 新轮次启动时，由 `index.ts` 原有的 `before_agent_start` 刷新 `<workflow-state>` 与 `<trellis-task-context-update>`，驱动 A 逐条核实意见、在同一轮目录写入 `resolution-<n>.md` 并修订规划文件——不再额外引入 `ack_review` 确认工具或复杂多态状态机。

存在可验证的阻断问题时仍停留 `planning`；A 修订后按面包屑再次调用 `trellis_pane.review` 进入 `round-(n+1)`（复用该任务的 B pane）。复核只验证前轮问题及修订影响，设置轮次上限防死循环；无法裁定的业务取舍或阻断争议停下交由用户。无阻断项后停在规划阶段，交给用户做最终人工 review。

## 最小文件与身份合同

不需要数据库，也不拆冗余握手文件；仅保留跨进程交接、去重与 pane 归属所需的最小文件：

| 记录 | 写入者 | 内容与消费者 | 生命周期 |
| --- | --- | --- | --- |
| `.trellis/.runtime/herdr/<taskId>.json` | A 宿主 | 任务身份、A session ID、当前复用的评审 pane 与问答 pane 列表（含 Herdr pane ID、子 session ID、模型）、当前待回传轮次 `pendingRound` | 原子替换更新；任务 `archive` 清理 pane 后移除 |
| `<任务>/plan-review/round-<n>.md` | B 宿主（`complete_review`） | 第 `n` 轮评审意见（问题编号、证据、是否阻断、建议）；文件出现即代表写完 | 随任务归档保留 |
| `<任务>/plan-review/resolution-<n>.md` | A | 对第 `n` 轮每条问题的核实结论、采纳/不采纳依据与修订说明 | 随任务归档保留 |
| A 的 Pi 自定义 session entry | A 宿主 | 已投递唤醒的 `(taskId, round)` 记录；经 `appendEntry` 持久化，不进模型上下文 | 随 A 会话保留，compact 后仍可防重 |
| 独立问答 Pi session | Pi | 问答全文及追问，不回流主会话 | 遵循现有 Pi 会话保存策略；关闭 pane 不删会话文件 |

所有状态和报告统一走同目录临时文件 + `rename` 原子写入，路径经项目根目录包含校验。

## 接收幂等与异常恢复

同一 `(taskId, round)` 最多触发一次自动唤醒：投递前核对 session entry 与会话内已有自定义消息，避免 compact、reload 或崩溃重启后重复重放同一轮评审。

| 情况 | 行为 |
| --- | --- |
| A 忙碌、自动重试或 compact | `round-<n>.md` 留在磁盘；等到 `agent_settled` 且 `ctx.isIdle()` 为真后再投递 |
| A 等待权限/提问或状态 unknown | 不投递、不回答、不发按键；恢复可接收状态后再检查 |
| A 编辑器有草稿或有待处理用户消息 | 暂缓唤醒，不覆盖用户输入，不抢先启动模型 |
| B 崩溃或未调 `complete_review` | `round-<n>.md` 不存在，不误唤醒；可用 `/trellis-pane status` 查看 B pane 状态 |
| A 切换任务/会话或旧轮次到达 | 核对当前任务与 `pendingRound`，不串入其他任务或旧轮次 |
| 原生唤醒异常或中断后未继续 | 报告已在磁盘，用户执行 `/trellis-pane resume` 核对后重新唤醒当前轮 |
| 复核达到轮次上限或存在业务争议 | 停下交给用户最终人工 review，不无限循环 |
| B 启动失败或模型不符 | 报错并展示已创建 pane；不静默换模型，不降级由 A 自审/自答 |

用户用 `resume` 恢复时，仍重新验证当前任务、会话身份与 `round-<n>.md`，不能因“手动恢复”绕过门禁。

## 工具限制与会话隔离

两种子会话共享项目文件，且都通过全新 `--session-id` 与主会话 A 保持写入隔离（不改写 A 的会话文件与 `TRELLIS_CONTEXT_ID` 任务指针）：
- 自动评审（`plan-review`）：空白独立上下文（不 `--fork`），避免受 A 历史倾向影响；
- 过程/人工 review 问答（`ask`）：通过 Pi 原生 `--fork <A会话文件>` 只读克隆 A 的历史上下文到新分支会话文件，使答疑理解当前会话梳理的业务流程，同时所有提问与追问不回流、不污染 A。

首版将问答子会话限定为纯只读（`read,find,grep,ls`）；自动评审 B 仅额外开放受路径锁死的 `write`（`tool_call` 钩子仅放行写入当前轮次的 `<任务>/plan-review/round-<n>.md`，其他任何路径直接拦截并提示正确路径），禁止 `edit`、`bash`、`trellis_pane` 及无关 MCP 写操作。全局扩展动态注册也不能重新开启写工具，必须在启动/每轮工具调用前检查实际工具集合。能力不符时停止子会话发起，不声称具有系统级文件沙箱。

A 才能发起评审、查看/关闭/清理 pane；B 无任何 `trellis_pane` 权限。角色由宿主运行记录与 Pi session ID 决定，不能由模型请求参数自报。现有权限扩展继续处理必要审批，首版不增加全局白名单或自动许可。

## 收尾、兼容与简化取舍

**B 完成评审后默认保持打开，绝不自动关闭其 pane**——方便用户随时切过去查看评审过程、继续追问或直接复用该 pane 做复核。每次人工独立提问创建新的问答会话，避免不同问题串成一条隐式主会话。用户可随时用 `/trellis-pane close` 主动关闭本流程创建的指定工作 pane。

仅在用户显式调用 `/trellis-pane cleanup` 或任务真正完成执行 finish-work 收尾清理时，按 `.trellis/.runtime/herdr/<taskId>.json` 逐个核对项目、任务、pane、terminal 与状态（`hc get <terminal>`），仅关闭本流程拥有且已空闲的 pane；被移动、正在工作、等待用户输入或状态不明的 pane 保留并列入清单。A 和其他任务的 pane 永不列入关闭目标。`task.py finish` 仅清除当前任务指针，不触发关闭。

| 选择 | 保留理由或删减收益 |
| --- | --- |
| `[workflow-state:planning*]` 驱动首轮与复核 | 100% 沿用 Trellis 现有面包屑编排机制，零新增 `task.json.status`，写完初稿自动过 B 再进人工最终 review |
| `.pi/agents/` 配置默认 B 模型与角色 | 复用现有 `parseAgentFM()` + `buildContext()` 与 `trellis update` 用户修改保护，不另造 `config.yaml` 解析 |
| 原子写 `round-<n>.md` + Pi 原生唤醒 | `writeFileAtomic` 一步防半写，直接砍掉 `result.json`、SHA-256、`ack_review` 工具和 6 态状态机 |
| 原生命令处理人工问答 | 在模型输入之前拦截，避免主会话先读一遍问题 |
| 使用现有 Pi session entry 去重 | 持久化 `(taskId, round)` 投递记录且不进入 LLM，避免再造收件箱日志 |
| 绑定 `archive` / finish-work 收尾清理 | 严格对齐 `workflow-state-contract.md`（`finish` 仅清指针不关 pane，`archive` 才代表任务结束） |

历史迁移为 N/A：功能尚未实施，没有既有运行记录要迁移；保留现有任务和 Pi 会话格式。旧版本或协议不支持时显示不兼容，不猜测字段含义。回退时停止本模块轮询和新派发，保留已提交报告、处理记录及 Pi 会话，再按归属核对清理 pane；单独回退模板不会撤销已有 pane 或报告。

## Antigravity CLI 无参问答入口

用户已确认允许 A 保留一条无问题内容的 `/trellis-ask` 命令记录。原生 `PreInvocation` 在输入落入历史后运行，因此只接无参入口；问题在 B 中输入。停止使用官方的 `terminationBehavior: "terminate"`，配合仅显示给用户的 `errorMessage` 提示，不把 hook 状态交给 A 的模型处理。依据见 `research/antigravity-native-migration.md`。

正式脚本放在 CLI Antigravity 模板中，由配置器统一分发 `.agent/hooks/trellis-herdr.cjs`、`.agent/hooks.json` 和 `.agent/skills/trellis-ask/SKILL.md`。仓库同步自用副本；原有 IDE 工作流分发不变，`hasHooks` 不因一个问答专用 hook 改成完整 Trellis 上下文注入能力。

主链路：检查无参原始输入及 Herdr 来源 → 从 `herdr-app ls` 唯一定位 A → 原生 ACP `initialize`、`session/load`、`session/fork` → 仅对 B 设置／核对当前 A 的原生模型 → 原子保存受管理 B 的身份记录 → `pane.split` 明确指定 A → `hc wait/get` 核对 B 就绪 → 焦点仍为 A/B 时进入 B，已在 C 则保持 C。ACP 连接关闭只释放本连接的会话句柄；不调用 `session/prompt`，不让协调过程调用模型。

运行记录仅保留在 `.trellis/.runtime/herdr/antigravity/<B会话ID>.json`，供 B 的 hook 以原生 `conversationId` 识别自己的只读角色及预期模型，包含项目根、A/B 身份、模型和已创建 pane 信息。它不是主任务指针或对话存储，不能通过模型参数自报角色。创建失败保留已成功创建的 pane 和诊断，不自动关闭用户已有资源。

B 在 `SessionStart`／`PreInvocation` 获得独立只读问答角色；`PreToolUse` 仅放行原生文件读取／搜索工具，并继续委托宿主权限策略，其他工具返回 `deny`。B 不能再次派发问答或使用 shell。记录缺损或模型不符时停止，不以 plan 模式代替执行边界。

验证依次覆盖真实 hook 输入和停止、处理器行为及 init/update 分发、类型/lint/构建，最后通过 Herdr 临时 A/B/C pane 验证继承上下文、模型、只读写入拦截及分屏归属。关闭实验资源只使用原生客户端、只针对实验新建的资源。

## 验证合同与实施门槛

| 需求 | 保证位置 | 可观察断言 |
| --- | --- | --- |
| R1、R2、R11 | 命令入口、启动记录、子会话身份核对 | 指定任务/模型实际生效，A 模型与 session 不变，新 B session 不继承 A 身份 |
| R3、R6 | `writeFileAtomic` 轮次报告、接收 entry | 未落盘完成不触发，同一 `(taskId, round)` 不重放，旧任务/旧轮次结果不被应用 |
| R4、R5 | 文件观察与原生消息门禁 | A 先结束派发轮次；B 提交后 A 自动开始新轮次；忙碌、compact、审批、草稿不被打断 |
| R7 | 问题处置文件、主流程门禁 | 阻断项仍留规划；意见全部有处置；评审通过不触发 task start |
| R8 | 归属清理与完成任务核对 | 清理只影响拥有且空闲的工作 pane，其他 pane 和 A 保持可用 |
| R9、R10、R12 | 原生命令、问答角色与工具集合 | 问题和追问只在新 pane，A 无对应模型请求，失败不会回退到 A 作答 |

实施者在正式编码前先在获授权的 Herdr 内完成最小能力实验，确认安装版 Pi API、`agent_settled`、Herdr Pi integration 的状态/会话识别、模型参数、只读工具集合和权限扩展行为。实验不需先完成整个产品；若任一能力不能满足上述断言，回到本设计修订，不能以帮助文本或静态检查宣称通过。

当前设计成熟度为 `CANDIDATE`，等待规划评审。授权实施与能力实验分别是后续门槛；本文件没有授予安装、全局配置修改、提交或推送权限。
