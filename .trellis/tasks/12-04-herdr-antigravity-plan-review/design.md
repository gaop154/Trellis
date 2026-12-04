# Antigravity CLI 方案评审与自动回传迁移设计

Antigravity CLI 已经具备原生 hook（`.agent/hooks/trellis-herdr.cjs`）和无参 `/trellis-ask` 分屏问答，但缺少与 Pi 对等的跨模型方案评审闭环；与 Pi 不同的是，Antigravity 没有常驻内存扩展进程，也不自带 `before_agent_start` 面包屑注入，同时还需要支持在 `agy` 主会话右侧直接调度 **Pi（如 `gpt-sol-6.1`）** 或 **Antigravity 原生模型** 作为评审器 B。

**核心方案：扩展现有的单文件 `.agent/hooks/trellis-herdr.cjs` 同时承担原生 hook、CLI 子命令与轻量 detached 回传 watcher 三种角色；通过 `.agent/agents/trellis-plan-review.md` 统一配置 `pi` / `agy` 双后端，复用 Pi 既有的 `.trellis/.runtime/herdr/<taskId>.json` 合同，用最小增量打通双入口派发、受限直写、自动唤醒与 pane 清理。**

```mermaid
flowchart LR
    U1["用户 /trellis-plan-review"] -->|PreInvocation 拦截并 terminate| H["trellis-herdr.cjs"]
    A1["主会话 A (agy) 写完初稿"] -->|run_command 调用 review 并结束本轮| H
    H -->|"读取配置 .agent/agents/trellis-plan-review.md"| CFG["backend: pi | agy"]
    CFG -->|backend=pi| BPI["Herdr pane.split 启动 Pi B<br/>(复用 herdr.ts 写锁)"]
    CFG -->|backend=agy| BAGY["ACP session/new + pane.split 启动 agy B<br/>(PreToolUse 写锁)"]
    BPI -->|受限直写| R["plan-review/round-N.md"]
    BAGY -->|受限直写| R
    H -->|派发后启动 detached| W["轻量 watch 子进程"]
    W -->|"核对报告+B非working+A空闲/同会话/未重投"| SEND["hc send 唤醒 A"]
    SEND --> A2["主会话 A 核实写 resolution-N.md<br/>修订规划 / 复核 / 人工 review"]
```

## 入口与主会话身份桥接

沿用单文件脚本 `.agent/hooks/trellis-herdr.cjs`，按调用方式自然分流：无位置参数时按 stdin JSON 作为 Antigravity 原生 hook 运行；带位置参数（`review` / `watch` / `status` / `resume` / `close` / `cleanup`）时作为 CLI/watcher 运行。这样避免拆出多份脚本和跨文件模板同步负担。

| 入口 | 调用方 | 执行路径 | A 是否消耗模型 |
| --- | --- | --- | --- |
| `/trellis-plan-review [选项]` | 用户（手动发起/补审） | `PreInvocation` 拦截 → 派发评审 → `terminate` | 否（历史保留该命令条目） |
| `node .agent/hooks/trellis-herdr.cjs review [...]` | 主会话 A（规划技能引导） | CLI 派发评审 → 打印轮次与报告路径 → A 结束本轮 | 仅完成本次派发调用即结束轮次 |
| `/trellis-pane status\|resume\|close\|cleanup [...]` | 用户（运维管理） | `PreInvocation` 拦截 → 执行并返回报告 → `terminate` | 否 |
| `node .agent/hooks/trellis-herdr.cjs status\|resume\|close\|cleanup [...]` | 用户或收尾脚本 | CLI 直接执行并输出诊断 | 不经过模型 |
| `/trellis-ask` | 用户（既有独立问答） | 保持现有无参 fork 逻辑完全不变 | 否 |

**CLI 模式下如何准确获取 A 的原生会话 ID（不猜“最近会话”）**：
- Antigravity 执行 `run_command` 调用 `review` 时，环境变量只有 `HC_TERMINAL_ID` 而没有 `conversationId`。
- 在 `SessionStart` 与 `PreInvocation` hook 触发时，若当前会话不是受管理子会话且 `rootConversationId === conversationId`，且存在 `HC_TERMINAL_ID`，hook 将本终端当前活跃原生会话原子写入 `.trellis/.runtime/herdr/antigravity/terminals/<HC_TERMINAL_ID>.json`（含 `terminalId`、`conversationId`、`modelName`、`projectRoot`、`updatedAt`）。
- CLI 模式读取当前 `HC_TERMINAL_ID` 对应的绑定文件即可拿到精确的 `parentSessionId`；若该文件缺失或 `projectRoot` 不匹配，直接报错停止，绝不回退去猜历史或内部文件。
- 同一绑定文件同时作为 watcher 的**会话未切换门禁**：用户在同一终端新开或切换了会话时，新的 `SessionStart`/`PreInvocation` 会更新 `conversationId`，watcher 立即识别失配并停止自动投递。

## 双评审后端配置与启动链路

新增 `.agent/agents/trellis-plan-review.md`（与 `.pi/agents/trellis-plan-review.md` 对称），由 `collectAntigravityTemplates()` 分发；在 `packages/cli/src/types/ai-tools.ts` 的 `AI_TOOLS.antigravity.extraManagedPaths` 中补充 `".agent/agents"`，确保 `trellis update` 按 modified-file 策略保护用户的自定义模型配置。

配置 frontmatter 字段及优先级：
- `backend`: `pi` 或 `agy`（优先级：命令行 `--backend` > frontmatter `backend`；若仅传了含 `/` 的模型名且未设 backend，不做隐式猜测，须显式指定 `backend` 以免误判）。
- `model`: 必填（命令行 `--model` > frontmatter `model`）；`pi` 要求 `<provider>/<model>`（如 `<provider>/gpt-sol-6.1`），`agy` 为原生模型 ID（如 `gemini-4-carbon-low`）。
- `launcher`: 仅 `pi` 使用（命令行 `--launcher` > `TRELLIS_PI_BIN` > frontmatter `launcher` > 默认 `pi`）。
- `thinking`: 仅 `pi` 使用（可选，透传 `--thinking`）。
- `maxRounds`: 自动复核上限，默认 `3`（仅限制 A 自动复核；用户手动 `/trellis-plan-review` 仍可补审）。

派发时通用前置步骤：
1. 校验处于 Herdr Desktop 环境（`HC_TERMINAL_ID`、`HC_TERMINAL_SOCKET`）且当前不是受管理子会话或子代理。
2. 通过 `herdr-app ls` 按 `HC_TERMINAL_ID` 唯一定位 A 的 `parentPaneId`（缺失或歧义直接停止，绝不读 `focused_pane` 作为来源）。
3. 解析目标任务（`--task` 优先，其次 `.trellis/.current-task`；仅允许 `planning` 阶段任务），校验无进行中的未落盘 `pendingRound`（同一任务串行占用评审槽）。
4. 若已有存活的 `reviewPane` 且 `backend` 与 `model` 均一致，直接复用该 pane 进入 `round-(n+1)`；否则按后端新建空白评审 pane：

### 后端 1：`backend = pi`（例如 `agy → pi` 跑 `gpt-sol-6.1`）
1. **写锁前置门禁**：检查 `<root>/.pi/extensions/trellis/herdr.ts` 存在；不存在则直接报错拒绝启动，确保不会裸起无写入锁的 Pi 进程。
2. 校验 `model` 符合 `provider/model` 格式，生成全新 `childSessionId`（`trellis-review-<random>`）。
3. 先原子保存 `.trellis/.runtime/herdr/<taskId>.json`（兼容 Pi 的 `HerdrTaskState` v1 字段，包含 `reviewPane`、`currentRound`、`pendingRound`），确保 Pi 启动时 `findManagedChild` 立刻识别该会话。
4. 调用 `herdr-app do pane.split` 在 `parentPaneId` 右侧启动：
   `[launcher, "--provider", provider, "--model", model, "--session-id", childSessionId, "--no-mcp", "--tools", "read,find,grep,ls,write", ...(thinking ? ["--thinking", thinking] : [])]`。
5. `hc wait <terminal>` 后校验 `hc get` 为 `live`、`status.app === "pi"`、`status.state` 为 `idle | done`。
6. 若刚创建的 B 抢走了 A 的焦点（`focused_pane === opened.pane` 且派发前在 A），恢复焦点到 A；若用户已切到 C，则保持 C 不动。
7. 通过 `hc send <B-terminal>` 投递包含任务目录、轮次和精确写入目标 `<taskRelPath>/plan-review/round-<n>.md` 的首条指令，随后由 Pi 扩展既有的 `session_start` / `tool_call` / `before_agent_start` 执行全套隔离与单文件写锁。

### 后端 2：`backend = agy`（`agy → agy` 原生模型）
1. 通过原生 ACP `initialize` → `session/new`（**全新空白会话，不 fork**）→ `session/set_model`（指定原生评审模型 ID）→ `session/close`（绝不调用 `session/prompt`）。
2. 同时原子写入：
   - `.trellis/.runtime/herdr/<taskId>.json`（任务与轮次主合同，`reviewPane.backend = "agy"`）；
   - `.trellis/.runtime/herdr/antigravity/<B-sessionId>.json`（`version: 1, role: "plan-review", taskId, taskRelPath, model, projectRoot, parentSessionId, parentTerminalId, parentPaneId, paneId, terminalId`）。
3. 调用 `herdr-app do pane.split` 在 `parentPaneId` 右侧启动：
   `["agy", "--conversation", B-sessionId, "--model", model]`（不依赖 `--mode plan` 作为只读边界，由 `PreToolUse` 执行精确路径写锁）。
4. `hc wait <terminal>` 后校验 `hc get` 为 `live`、`status.app === "antigravity"`、`status.state` 为 `idle | done`，按相同焦点策略保留 A 或 C，再用 `hc send <B-terminal>` 投递首条评审指令。

## B 侧工具限制（`agy` 后端 `PreToolUse` 写锁）

扩展 `.agent/hooks/trellis-herdr.cjs` 中的 `managedRecord`，区分 `role: "ask"`（原只读逻辑一字不放宽）与 `role: "plan-review"`：

- **`SessionStart` / `PreInvocation`**（`role === "plan-review"`）：
  - 核对 `input.modelName === child.model`，不符即 `terminate` 报错，不静默换模型。
  - 拦截 `/trellis-ask`、`/trellis-plan-review`、`/trellis-pane` 防止子会话递归开 pane。
  - 读取 `.agent/agents/trellis-plan-review.md` 正文（带兜底内置约束），注入 `systemMessage` 明确只读职责与报告格式。
- **`PreToolUse`**（`role === "plan-review"`）：
  - `READ_TOOLS`（`read_file`, `view_file`, `view_file_outline`, `view_code_item`, `list_dir`, `find_by_name`, `grep_search`）：返回 `{ decision: "allow" }`（委托宿主权限策略，不自动批准）。
  - `WRITE_TOOLS`（`write_file`, `write_to_file`）：
    1. 加载 `.trellis/.runtime/herdr/<child.taskId>.json`，读取 `pendingRound`（无有效 `pendingRound` 直接 `deny`）；
    2. 从 `input.toolCall` 提取目标文件路径（精确字段路径在批次 0 实测锁定，兼容大小写 `Path` / `path` / `TargetFile` 候选字段仅以实测为准，不凭空臆造未验证别名）；
    3. 计算目标绝对路径并做项目根包含校验与大小写/分隔符归一化（Windows 不区分大小写），**仅当精确等于 `<projectRoot>/<taskRelPath>/plan-review/round-<pendingRound>.md`** 时返回 `{ decision: "allow" }`；
    4. 其他任何路径、路径穿越、空路径均返回 `{ decision: "deny", reason: "仅允许写入当前轮次报告 <expectedRel>" }`。
  - 其他一切工具（`edit_file`、`run_command`、`invoke_subagent`、MCP 写工具、未知工具）：一律 `{ decision: "deny" }`。

## 共享运行时文件与向后兼容合同

| 文件 | 写入者 | 关键字段与用途 | 兼容性与生命周期 |
| --- | --- | --- | --- |
| `.trellis/.runtime/herdr/<taskId>.json` | A（`trellis-herdr.cjs` 或 Pi `herdr.ts`） | 沿用 Pi `HerdrTaskState` v1；`reviewPane` 可选新增 `backend: "pi" \| "agy"`，顶层可选新增 `parentPlatform`、`watcherPid`、`deliveryError` | 100% 向后兼容 Pi `loadTaskState` / `findManagedChild`；任务 `cleanup` 全清后移除 |
| `.trellis/.runtime/herdr/antigravity/<B-sessionId>.json` | A（`trellis-herdr.cjs`） | `role: "ask" \| "plan-review"`、`model`、`projectRoot`、`paneId`、`terminalId`、`taskId?`、`taskRelPath?` | 沿用现有 `/trellis-ask` 目录；`close`/`cleanup` 后同步清理 |
| `.trellis/.runtime/herdr/antigravity/terminals/<HC_TERMINAL_ID>.json` | A 原生 hook | `terminalId`、`conversationId`、`modelName`、`projectRoot`、`updatedAt` | 每次主会话 `SessionStart`/`PreInvocation` 原子更新，不进 git |
| `<任务>/plan-review/round-<n>.md` | B（受限直写） | 第 `n` 轮评审意见与阻断结论 | 随任务归档保留 |
| `<任务>/plan-review/resolution-<n>.md` | A | 对第 `n` 轮每条意见的核实结论与修订说明 | 随任务归档保留 |

所有 JSON 状态文件均使用同目录临时文件 + `renameSync` 原子替换；路径均经项目根目录包含校验。

## 自动回传 watcher、安全门禁与幂等恢复

派发评审后，通过 `spawn(process.execPath, [__filename, "watch", ...], { detached: true, stdio: "ignore", windowsHide: true })` + `unref()` 启动短生命周期后台观察进程，并在 `taskState.watcherPid` 记录 PID（启动新 watcher 前若同轮旧 watcher 仍存活则不重复拉起；超过上限时间如 30 分钟仍未完成则记录超时诊断后自动退出）。

watcher 轮询间隔 2 秒，唤醒 A 前**逐条核验以下门禁**（任一条不满足即延后或退出）：

1. **任务与轮次匹配**：重读 `<taskId>.json`，`pendingRound === round` 且 `lastDeliveredRound !== round`（防重）；若状态已变更或已被 `resume` 投递，watcher 直接退出。
2. **报告落盘且稳定**：`<taskRelPath>/plan-review/round-<n>.md` 存在且去除空白后非空，且连续两次轮询的 `(size, mtimeMs)` 一致（防 B 正在写入时读到半截内容）。
3. **B 已完成本轮**：`hc get <B-terminal>` 显示 B 不再 `working`（`status.state` 为 `done` 或 `idle`，或者 B 终端已退出但报告已稳定存在）。
4. **任务阶段与当前绑定一致**：目标任务 `task.json.status === "planning"`；若 `.trellis/.current-task` 存在且非空，必须仍指向该任务（若已切换到其他任务，写 `deliveryError` 说明“已切换任务，切回后执行 `/trellis-pane resume`”并延后）。
5. **A 会话未切换**：读取 `terminals/<parentTerminalId>.json`，确认 `conversationId === state.parentSessionId`（若已切换新会话，写诊断并停止自动投递）。
6. **A 处于可接收空闲状态**：`hc get <A-terminal>` 显示 `state === "live"`、`status.app === "antigravity"` 且 `status.state` 为 `idle | done`；遇到 `working`、`blocked`（审批/提问弹窗）、`error`、`unknown` 一律延后，绝不抢占或代答审批。
7. **未提交草稿检查**：在批次 0 实测 `hc get` / `hc read` 对 `agy` 输入框草稿的可观察性；若可可靠识别输入草稿则延后投递，若宿主不暴露草稿状态则在文档与测试中显式声明此边界（绝不伪造检查）。

门禁全部通过后：
- 先原子写入 `taskState`：`lastDeliveredRound = round`、`pendingRound = undefined`、`deliveryError = undefined`、`watcherPid = undefined`（**先记账再发消息，保证崩在发送后也不重复重放**）。
- 再调用 `hc send <A-terminal> <唤醒消息>`（不带 `--force` / `--wait`），消息携带 `<trellis-plan-review-ready task="..." round="...">`、报告路径、要求逐条写 `resolution-<n>.md` 及是否复核/停下人工 review 的指引。
- 若 `hc send` 失败，将错误写入 `taskState.deliveryError` 并保留 `lastDeliveredRound` 不自动循环重试；用户通过 `/trellis-pane status` 查看原因，确认安全后运行 `/trellis-pane resume [task]` 重新校验全部门禁并补发。

## Pane 运维管理与安全清理

- **保留策略**：B 审完后**绝不自动关闭**。
- **`status [task]`**：汇总展示任务级 `reviewPane`（后端、模型、当前/待回传轮次、报告是否存在、B/A 的实时 `hc` 状态、上次投递错误）以及 `.trellis/.runtime/herdr/antigravity/` 下的受管理问答 pane。
- **`resume [task]`**：按当前任务或指定任务定位未投递/投递失败的已落盘 `round-<n>.md`，**完整重跑上述门禁**（不因手动调用而绕过状态/身份校验）后执行唤醒。
- **`close <pane|terminal>`**：仅当目标存在于受管理记录（`reviewPane` 或 `antigravity/*.json`）且不等于任何父 `parentPaneId`/`parentTerminalId` 时，调用 `herdr-app do pane.close` 并清理对应记录；保留评审报告与原始会话。
- **`cleanup [task]`**：仅对已归档/完成或用户显式指定的任务执行；逐个核对登记的工作 pane 的实时 `hc get` 状态——已关闭视为成功，`live` 且 `idle | done` 才关闭，仍在 `working` / `blocked` / 状态不明的 pane 保留并在清单中报告；A 和其他任务的 pane 永不列入关闭目标。

## 消融取舍与回退边界

| 设计取舍 | 为什么这样选（消融依据） |
| --- | --- |
| 复用单文件 `trellis-herdr.cjs` 同时承载 hook + CLI + watcher | 去掉多脚本拆分和共享库打包，模板映射只维护 1 个 JS 运行时文件，单测直接 `require` 覆盖全部路径 |
| 复用 `.trellis/.runtime/herdr/<taskId>.json` 合同 | 让 `B = pi` 零改动直接复用 `.pi/extensions/trellis/herdr.ts` 的全部写锁与角色隔离，不维护两套并行任务状态 schema |
| 通过 `terminals/<HC_TERMINAL_ID>.json` 桥接原生 `conversationId` | 在不读取内部对话存储、不猜“最近会话”的前提下，同时解决 CLI 发起拿身份与 watcher 检测会话切换两个问题 |
| 短生命周期 detached watcher + 磁盘状态恢复 | Antigravity 无常驻扩展；watcher 只在有 `pendingRound` 时运行且自带超时退出，配合 `resume` 兜底，不引入常驻守护进程 |
| `hasHooks` 保持 `false` | 不扩大到改造 Antigravity 主会话全局上下文注入，避免破坏现有 Antigravity 模板与测试契约 |

**历史迁移**：N/A。现有 `.trellis/.runtime/herdr/antigravity/<sessionId>.json`（`role: "ask"`）和 `.trellis/.runtime/herdr/<taskId>.json`（Pi v1）均完全向后兼容，不迁移历史数据。

**回退方式**：停止发起新评审、允许已有 watcher 自然退出或按 `watcherPid` 终止；已落盘的 `plan-review/round-<n>.md`、`resolution-<n>.md` 与会话历史全部保留；单独回退模板代码不会破坏已有报告或误关用户 pane。
