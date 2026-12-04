# Antigravity CLI 方案评审与自动回传迁移

当前仓库已完成 Pi 平台的 Herdr 跨模型方案评审自动回传，以及 Antigravity CLI 的无参 `/trellis-ask` 分屏问答。随着主工作流迁移到 Antigravity CLI（`agy`），需要把**跨模型独立方案评审、受限直写轮次报告、自动回传唤醒与 pane 管理清理**能力完整补齐到 Antigravity CLI，并支持在 `agy` 主会话右侧直接调度 **Pi**（如运行 `gpt-sol-6.1`）或 **Antigravity 原生模型**作为独立评审器。

**目标：在 Antigravity CLI + Herdr Desktop 环境下，以原生接口和公开客户端命令实现“A（`agy`）规划 → 发起独立评审 B（`pi` 或 `agy`）→ B 受限直写 `plan-review/round-<n>.md` → 自动唤醒原 A 核实修订并按需复核 → 最终人工 review”，并提供可诊断、可恢复、可安全清理的 pane 运维能力。**

## 已确认事实（仓库与前期取证）

- **Antigravity 原生 hook 与模板分发**（`packages/cli/src/configurators/antigravity.ts`、`packages/cli/src/types/ai-tools.ts:303-319`、`.agent/hooks.json`、`.agent/hooks/trellis-herdr.cjs`）：
  - `agy 1.5.23` 支持 `SessionStart`、`PreInvocation`（扁平 command 处理器）和 `PreToolUse`（`matcher` + 嵌套 `hooks`）；hook 命令相对 `.agent/` 目录运行（`node hooks/trellis-herdr.cjs`）。
  - `PreInvocation` 原生提供 `conversationId`、`rootConversationId`、`modelName`、`cwd`、`lastUserInput`、`invocationNum`；返回 `{ terminationBehavior: "terminate", injectSteps: [{ errorMessage: { userMessage } }] }` 可在调模型前停止 A（原生历史仍会保留该条输入）。
  - `PreToolUse` 实测可按工具名放行 `read_file`、拒绝 `write_file`（未创建文件）；`allow` 仅委托宿主权限策略，不自动批准弹窗。
  - `AI_TOOLS.antigravity.extraManagedPaths` 当前为 `[".agent/skills", ".agent/hooks", ".agent/hooks.json"]`，`hasHooks` 为 `false`（无 Pi 式的常驻扩展进程或 `before_agent_start` 面包屑注入）。
- **原生会话与 Herdr 公开控制**（见已归档 `archive/2026-12/12-03-herdr-pi-plan-review/research/antigravity-native-migration.md` 与 `.trellis/spec/cli/backend/platform-integration.md`）：
  - `agy acp --stdio` 支持 `session/new`、`session/load`、`session/fork`、`session/set_model`、`session/close`；`agy --conversation <id> --model <modelId>` 可在 Herdr 分屏终端恢复指定会话。
  - 通过 `HC_TERMINAL_ID` 在 `herdr-app ls` 中唯一定位 A 所属 pane 并显式调用 `herdr-app do pane.split`，可将 B 固定创建在 A 所在标签页/项目页面，不抢占用户已切到的页面 C。
  - 已在两个临时 `agy` pane 实测跑通最小唤醒：`B state=done` → `hc send <A-terminal> <通知>` → 空闲 A 开启下一轮（`turn 1 -> 2`）。
- **Pi 侧现有隔离合同可直接复用**（`.pi/extensions/trellis/herdr.ts:19-46,336-351,1687-1781`）：
  - Pi 扩展通过读取 `.trellis/.runtime/herdr/<taskId>.json` 中的 `reviewPane.sessionId` 识别受管理 `plan-review` 子会话，自动生效模型核对、`tool_call` 工具白名单（仅放行 `read/find/grep/ls` 与写入当前轮次 `plan-review/round-<n>.md`）及 `before_agent_start` 角色隔离。

## 需求规格

- **R1（双入口触发）**：
  - **手动入口**：用户在 A 中输入 `/trellis-plan-review [参数]` 时，由 `PreInvocation` hook 拦截并派发评审，通过 `terminationBehavior: "terminate"` 直接停止 A，不消耗 A 的模型轮次（原生客户端历史保留该条命令条目）。
  - **规划流程引导入口**：提供 Antigravity 技能指引（`.agent/skills/trellis-plan-review/SKILL.md`），允许主会话 A 在写完规划初稿、提交用户最终人工 review 之前调用 `node .agent/hooks/trellis-herdr.cjs review ...` 发起首轮评审或阻断复核，派发后立即结束当前轮次，不同步空等 B。
- **R2（双评审后端与项目内默认配置）**：
  - 同时支持 `backend: pi`（例如在 Pi 中运行 `gpt-sol-6.1`）与 `backend: agy`（运行 Antigravity 原生模型）。
  - 项目内新增 `.agent/agents/trellis-plan-review.md`（与 `.pi/agents/trellis-plan-review.md` 风格对称，通过 `collectAntigravityTemplates()` 统一分发，并将 `.agent/agents` 纳入 `AI_TOOLS.antigravity.extraManagedPaths` 以便 `trellis update` 按 modified-file 规则保留用户修改），YAML frontmatter 支持配置默认 `backend`、`model`、`launcher`（`pi` 后端启动器，支持 `--launcher` / `TRELLIS_PI_BIN` 覆写，默认 `pi`）、`thinking`（仅 `pi`）和 `maxRounds`（默认 `3`）；正文承载评审角色指令与报告格式要求。
  - 手动命令与 CLI 均支持按次临时覆盖 `backend`、`model`、`launcher`、`task` 及评审重点说明；未配置且未传参时明确报错，不静默猜模型或降级由 A 自审。
- **R3（跨页面定锚与空白独立会话）**：
  - 无论 `B = pi` 还是 `B = agy`，均以 `HC_TERMINAL_ID` 通过 `herdr-app ls` 唯一定位 A 所属 pane 并显式 `pane.split`，保证 B 落在 A 所在标签页/项目页面，不向用户已切到的页面 C 分屏、不抢 C 焦点；无法唯一定位 A 时停止创建并报错。
  - B 必须使用全新空白会话（**不 `--fork`**），保持评审客观独立，并核对实际运行模型；同任务同后端同模型复核时可复用存活的评审 pane，切换任务或更换模型/后端时新建独立 pane。
- **R4（B 的受限直写与只读隔离）**：
  - B 仅允许只读/搜索工具以及**严格路径锁死到当前轮次 `<任务>/plan-review/round-<n>.md`** 的写入，禁止修改其他文件、执行命令、派发子代理或嵌套开 pane。
  - `B = pi` 时：启动前必须校验项目存在 `.pi/extensions/trellis/herdr.ts`（缺失则拒绝启动，不得裸起无写锁的 Pi），写入兼容 `HerdrTaskState` v1 的 `.trellis/.runtime/herdr/<taskId>.json`，由 Pi 扩展的 `tool_call` 执行写路径锁死与模型校验。
  - `B = agy` 时：经原生 ACP `session/new` + `session/set_model` 创建空白会话并写入 `.trellis/.runtime/herdr/antigravity/<B-sessionId>.json`（`role: "plan-review"`）；由 `.agent/hooks/trellis-herdr.cjs` 的 `SessionStart`/`PreInvocation` 校验模型与防递归，由 `PreToolUse` 放行只读工具并**仅放行写入当前轮次 `plan-review/round-<n>.md`**，拒绝其他写入与所有命令/子代理工具（不以 `--mode plan` 冒充写入边界）。
- **R5（自动回传唤醒与安全门禁）**：
  - 派发成功后启动轻量 detached watcher（同 `(taskId, round)` 互斥，超时自动退出，不常驻空跑），检测：
    1. `<任务>/plan-review/round-<n>.md` 已落盘非空且内容稳定；
    2. `hc get <B-terminal>` 显示 B 不再 `working`（兼容 `status.app` 为 `pi` 或 `antigravity`）；
    3. 目标任务仍处于 `planning` 阶段，且若已绑定 `.trellis/.current-task` 则仍指向该任务；
    4. 当前终端的原生会话记录仍匹配发起时的 `parentSessionId`（A 未更换会话）；
    5. `hc get <A-terminal>` 显示 A 为 `live`、`status.app === "antigravity"` 且 `status.state` 为 `idle | done`（`working`、`blocked`、`unknown`、`error` 均延后）；
    6. `(taskId, round)` 尚未投递唤醒（防重），且符合批次 0 实测确认的草稿保护条件。
  - 全部门禁通过后，先原子记录已投递标记，再通过 `hc send <A-terminal>` 注入包含任务、轮次与报告路径的唤醒指令，由 A 核实逐条意见、写入 `<任务>/plan-review/resolution-<n>.md` 并修订规划。
- **R6（复核轮次上限与人工评审门禁）**：
  - 存在未解决阻断项且未达 `maxRounds`（默认 3）时，A 修订后可再次发起第 `n+1` 轮复核；达到上限或存在需人工裁定的业务争议时，自动流程停在 `planning` 阶段交由用户最终人工 review（用户仍可手动 `/trellis-plan-review` 补审）。
  - 评审通过绝不自动执行 `task.py start` 或绕过用户的实施授权。
- **R7（Pane 保留策略与运维管理）**：
  - B 完成评审后**默认保持打开，绝不自动关闭**，供用户查验、追问或复用复核。
  - 提供 `/trellis-pane status | resume [task] | close <pane|terminal> | cleanup [task]`（`PreInvocation` 拦截不消耗 A 模型）及对应 CLI 子命令，复用 `.trellis/.runtime/herdr/<taskId>.json` 与 `.trellis/.runtime/herdr/antigravity/*.json`：
    - `status`：查看评审与问答 pane 的实时状态、轮次、报告与投递诊断；
    - `resume`：重新校验全部门禁后手动触发未投递/失败轮次的唤醒；
    - `close`：仅关闭运行记录中登记的受管理 pane，保留报告与会话记录；
    - `cleanup`：仅关闭本流程拥有且处于空闲（`idle`/`done`）状态的 pane，仍在工作/等待输入/状态不明的 pane 保留并列清单；绝不关闭 A 或其他任务的 pane。
- **R8（既有能力保护与原生接口边界）**：
  - 严格保持现有无参 `/trellis-ask` 分屏问答的全部行为与测试不受破坏。
  - 只使用 Antigravity 原生接口（hook / ACP / CLI 参数）、Pi 原生参数与 Herdr 公开命令（`herdr-app` / `hc`），禁止读取或改写内部会话存储文件，禁止模拟按键，不自动批准权限弹窗。
- **R9（模板分发对称与仓库同步）**：
  - 所有 `.agent/` 新增与变更文件（`hooks/trellis-herdr.cjs`、`hooks.json`、`agents/trellis-plan-review.md`、`skills/trellis-plan-review/SKILL.md`、`skills/trellis-pane/SKILL.md`）统一由 `collectAntigravityTemplates()` 分发，保证 `init` 与 `update` 文件集一致，并同步仓库自用 `.agent/` 副本。

## 验收条件

- [x] **AC1（R1、R2、R3 — 跨 CLI `agy → pi` 评审）**：在真实 Herdr Desktop 中，从 `agy` 会话 A 发起 `backend: pi` 评审（实测 `piagy` + `business-gpt/gpt-6.1-sol`），在 A 所在标签页右侧拉起独立空白 Pi pane B，模型核对一致、A 会话不变、切到 C 时不抢焦点。
- [x] **AC2（R2、R3、R4 — 同平台 `agy → agy` 评审）**：从 `agy` 会话 A 发起 `backend: agy` 评审，经原生 ACP `session/new` + `session/set_model` 拉起独立空白 `agy` pane B；核实实际模型一致、B 只能读/搜并写入当前轮次 `plan-review/round-<n>.md`，尝试写入其他文件或执行命令被 `PreToolUse` 拒绝且不产生文件。
- [x] **AC3（R4 — 无写锁拒绝）**：项目缺少 `.pi/extensions/trellis/herdr.ts` 时发起 `backend: pi` 评审直接报错停止，不裸起无写入锁的 Pi 进程。
- [x] **AC4（R1、R5 — 双入口与自动唤醒闭环）**：验证手动 `/trellis-plan-review`（单测覆盖 `PreInvocation` 拦截且 A 无模型调用）与 A 规划完调用 `trellis-herdr.cjs review` 后结束轮次；实测 B 写完 `round-1.md` 并结束后，detached watcher 自动唤醒空闲 A（`turn 1 -> 2`），无双方互等。
- [x] **AC5（R5 — 异常门禁与防重）**：覆盖 A 忙碌（`working`）、等待权限/提问（`blocked`）、状态 `unknown`、已切换任务、同一终端已切换新会话、报告未落盘、重复触发同一 `(taskId, round)`、`hc send` 失败等场景，确认不误投、不重放、不丢报告，并可通过 `status` 诊断和 `resume` 核对后恢复。
- [x] **AC6（R6 — 复核与轮次上限）**：验证复核复用同模型 B pane；达到 `maxRounds` 时自动流程停止并交由用户人工 review，且评审通过不触发 `task.py start`。
- [x] **AC7（R7 — Pane 保留与运维管理）**：实测 B 审完保持打开；`status`、`close`、`cleanup` 仅操作登记的本流程 pane，忙碌/等待用户/未登记/A pane 均不被误关，关闭 pane 后报告和会话记录仍可读取。
- [x] **AC8（R8 — `/trellis-ask` 无回归）**：现有 `antigravity-herdr.test.ts`（14/14）与 `pi-herdr.test.ts`（14/14）全部通过，`/trellis-ask` 无参分屏问答及只读隔离行为无回归。
- [x] **AC9（R9 — 模板分发与质量门禁）**：`collectAntigravityTemplates()` 与 `configurePlatform("antigravity", ...)`、`trellis update` 路径登记（含 `.agent/agents`）及仓库自用 `.agent/` 副本逐字节一致；关联测试（85/85）、`pnpm lint`、`pnpm typecheck`、`pnpm --filter @mindfoldhq/trellis build` 全部通过。
- [x] **AC10（真实环境边界透明）**：已将 Windows + Herdr Desktop + `agy` + `pi` 真实冒烟证据、草稿不可观察边界及未单独实测项记录于 `research/antigravity-plan-review-probes.md` 与 `platform-integration.md`。

## 不在范围

- 将 `AI_TOOLS.antigravity.hasHooks` 改为完整 Trellis 主会话上下文注入或子代理派发框架。
- 通用多代理调度平台、跨机器调度、自建消息队列服务。
- 自动批准权限弹窗、自动提交或推送代码、绕过 Trellis 人工实施授权。
- 修改用户全局配置或改造下游业务仓库。
