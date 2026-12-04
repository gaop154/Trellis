# 实施与验证计划

本文件只规定后续执行顺序，不代表已获实施授权。当前任务保持 `planning`；先评审 PRD、设计与本计划，再由后续明确授权进入执行。

**先验证安装版能力，再完成共用 pane 基础与独立问答，最后接入自动评审、恢复和清理。** 每个批次都以可观察行为验收，最终整体验证 R1–R12，不能只检查最后一批。

## 开始前的条件

- [ ] 用户已评审最新 `prd.md`、`design.md` 和本文件，明确授权实施；若文件实质变化则重新评审。
- [ ] 解决本机开发者尚未初始化的问题，使用用户提供或仓库已确认的身份，不猜测写入全局配置。
- [ ] 在真实 Herdr 中进行实验，确认 `HERDR_ENV=1` 与调用 pane 身份；当前会话不满足此条件，不能从外部控制 Herdr。
- [ ] 用可执行的 `python` 运行 Trellis 脚本。本机 `python3` 命中 WindowsApps 别名且被拒绝，`python --version` 已确认是 3.12.10。
- [ ] 读取 `trellis-before-dev`、CLI backend 索引、platform integration、filesystem safety、quality guidelines 及跨平台指南。若改动扩至 core，先加载 core 规范，不能临时越界。
- [ ] 确认 Pi 实际派发模式。inline 模式由主会话实施，不派 implement/check 子代理；只有切换为已批准的 sub-agent 模式才配置 manifests。
- [ ] 激活前执行规划门禁，再使用 `task.py start`。本轮不运行 start。
- [ ] 修改已有函数前，对实际涉及的 `collectPiTemplates`、Pi 模板读取入口及扩展注册函数逐个做 GitNexus upstream impact，报告直接调用方、流程与风险；工具不可用时先解决能力或明确阻塞，不用 grep 冒充 impact。

## 批次 0：最小能力实验

目的：尽早证明最关键的运行合同，避免先完成模板再发现通知或工具限制不可行。实验只在获授权环境创建明确归属的临时工作 pane，不改业务文件。

- [ ] 记录 Herdr、Pi 版本、`agent start/prompt`、`pane split/close` 帮助和 integration 状态。集成缺失时报告所需配置，安装与全局配置另行授权。
- [ ] 由原生命令打开新的 Pi pane，保留 cwd，传入完整 provider/model 与新的 session ID，核实实际 `ctx.model` 和 session ID；A 的模型、历史和身份不变。
- [ ] 演示原生命令 handler 在模型输入之前执行，A 不出现此次问答的模型请求或用户问题消息；新 pane 完成问题与一次追问。
- [ ] 验证 `appendEntry/getEntries` 在 compact、reload 后仍可恢复接收阶段，且 entry 不参与主模型上下文。
- [ ] 验证 `agent_settled` 与 `ctx.isIdle` 覆盖自动重试、compact 和队列；不能把 `agent_end` 当最终 idle。
- [ ] 在审批/提问弹窗、已有输入草稿、待处理用户消息、状态 unknown 时验证门禁，不向主终端投递文本或按键。
- [ ] 验证只读工具集合在全局扩展动态注册后仍成立，B 只能读取、搜索和提交指定报告；现有权限扩展不会被绕过。
- [ ] 用测试消息通过 Pi 原生 `sendMessage` 唤醒空闲 A，记录持久消息与状态，证明确实开始了新轮次。
- [ ] 将实验命令、实际结果、失败日志与限制写入任务 research。任一合同不成立则回到设计，先不继续产品接入。

## 批次 1：共用 pane 能力与独立问答

- [ ] 新增 Pi Herdr 模块并由现有扩展入口注册，提供原生命令、明确的角色校验与必要的受控工具动作。
- [ ] 实现环境检查、任务选择、模型选择、中文问题输入、真实路径校验、新会话身份和启动失败诊断。
- [ ] 建立 run request 和 pane 归属记录；依次 split、start、投递启动引用。初始投递失败不能盲目重复创建 pane。
- [ ] 实现 `/trellis-ask`：问题不经主模型，必要文件按引用提供，启动成功后切换到新 pane；只读追问，无自动回流、导出和修复。
- [ ] 支持查看和关闭本流程创建的指定工作 pane，保留正常 Pi 会话文件。
- [ ] 添加行为测试：未在 Herdr、取消选择、路径含空格、中文/引号/换行、模型不符、启动阻断、只读工具集、A 没有新模型轮次。

通过标准：AC1 的共用启动部分、AC8 的路径和参数部分、AC9、AC10 以及 AC11 的输入草稿部分可被实际观察。此时不宣称自动评审已完成。

## 批次 2：评审报告、工作流自动串联与回传

- [ ] 新增 `.pi/agents/trellis-plan-review.md` 与 `.pi/agents/trellis-ask.md`（复用 `parseAgentFM` 读取默认 `model`、`thinking`、只读 `tools` 及 `Recursion Guard`）。
- [ ] 新增可选工作流模板 `marketplace/workflows/herdr-pi-plan-review/workflow.md`（登记 `marketplace/index.json`），在 `[workflow-state:planning-inline]` 与 `[workflow-state:planning]` 中串联“写完规划初稿 → 调 `trellis_pane.review` → A 核实修订/阻断复核 → 最终人工 review”，并保持子会话自豁免。
- [ ] 实现主模型 `review` 动作与手动 `/trellis-plan-review` 补充入口，派发后立即返回轮次并结束当前轮次，同一任务串行占用评审槽。
- [ ] B 使用受限 `complete_review` 提交正文，宿主通过 `writeFileAtomic` 原子写入 `<任务>/plan-review/round-<n>.md`（无额外 `result.json`）。
- [ ] A 观察待回传轮次的 `round-<n>.md`，满足原生与 Herdr 空闲门禁后先写 `appendEntry` 去重记录，再发 `sendMessage(..., { triggerTurn: true })` 唤醒 A，由 `before_agent_start` 面包屑驱动核实、写 `resolution-<n>.md` 与修订规划。
- [ ] 实际完成至少一条意见的核实修订和一轮复核；阻断争议或达轮次上限交由用户，评审通过仍停在 `planning` 等待人工批准 `task.py start`。

通过标准：AC2、AC3、AC6；从 A 写完规划初稿开始无需人工搬运即可跑通评审与唤醒，且最终仍停在人工 review 门禁。

## 批次 3：异常恢复、清理和模板分发

- [ ] 覆盖 A 忙碌、compact、reload、审批、提问、草稿、队列、unknown、切换任务/会话、旧轮次到达等情况。
- [ ] 在“报告原子替换前、投递记录写入后但消息发出前、处置中断”注入中断，验证 status/resume 和消息去重。
- [ ] 对未绑定任务时显式选定的任务保留发起快照；回传不得为了建立任务指针而自动 task start。
- [ ] 实现 task 完成后的 cleanup：登记在受控工具使用指引/收尾说明中，归档后仍按稳定任务身份核对；清除当前指针不触发清理。
- [ ] 清理仅关闭拥有且空闲的 pane。已关闭视为成功；已换会话、已移动、忙碌或等待用户的 pane 保留并列清单。
- [ ] 在 `collectPiTemplates` 的统一 Map 中登记新增模块，覆盖 init/update 对称性；同步仓库 `.pi/` 副本，不改 dist 或用户全局目录。
- [ ] 增补 Pi 模板、扩展行为、配置器的定向测试，并完成全部验收场景。

## Antigravity CLI 接入批次（用户已授权）

- [x] 原生探针确认 `.agent/hooks.json`、会话／模型字段及 `terminationBehavior: terminate`；用户确认 A 可保留无参命令记录。
- [x] 实现单文件 Node hook：准确身份、无参校验、原生 ACP fork、来源 pane 定向分屏、模型继承、只读工具拦截和失败诊断。
- [x] 在 `collectAntigravityTemplates` 同一文件集分发 hook、配置和入口技能，登记新增管理路径，并同步仓库自用副本。
- [x] 定向验证普通问题不被拦截、带参／非 Herdr／来源缺失会停止、ACP 不提交 prompt、B 模型及只读权限、C 焦点避让和模板分发一致性。
- [x] 运行关联测试、lint、类型检查和构建：5 个关联测试文件共 129 项通过；三项检查均通过。Pi 模板测试清空宿主 `PI_SESSION_ID` 后执行。
- [x] 原生 Herdr A/B 实测：原生 ACP 输入命令后 A 无模型 usage；B 继承父会话口令并完成一次追问；真实 `read_file` 允许、`write_file` 被拒绝；B 完成问答保持打开。仅清理本轮临时实验资源。
- [x] 复核 diff，补充实际验证合同与未验证项，不把 Pi 已验收项直接当作 Antigravity 验收。人工直接键入命令、其他模型及图片／compact 历史未单独实测；详见 `research/antigravity-native-migration.md`。

## 预计触及文件

| 文件 | 预计改动 |
| --- | --- |
| `packages/cli/src/templates/pi/extensions/trellis/herdr.ts.txt` | 新模块，封装 Herdr pane 创建、`/trellis-ask`、评审唤醒与归属清理 |
| `packages/cli/src/templates/pi/agents/trellis-plan-review.md`、`trellis-ask.md` | 默认 B 模型、只读工具与角色自豁免模板（复用 `getAllAgents()` 自动收集） |
| `marketplace/workflows/herdr-pi-plan-review/workflow.md`、`marketplace/index.json` | 可选工作流变体，在 `[workflow-state:planning*]` 串联自动评审与最终人工 review |
| `packages/cli/src/templates/pi/extensions/trellis/index.ts.txt` | 注册 Herdr 模块、复用 `parseAgentFM`/`buildContext` 并隔离受管理子会话指针 |
| `packages/cli/src/templates/pi/index.ts` | 暴露新增模板读取入口 |
| `packages/cli/src/configurators/pi.ts` | 将模块加入统一模板 Map |
| `.pi/extensions/trellis/herdr.ts`、`.pi/extensions/trellis/index.ts`、`.pi/agents/trellis-*.md` | 同步本仓库实际使用副本 |
| `packages/cli/test/templates/pi.test.ts` | 保留现有扩展测试并验证入口兼容 |
| `packages/cli/test/templates/pi-herdr.test.ts` | 真实 handler/tool/event 路径的模拟依赖测试，包含中断和越权动作 |
| `packages/cli/test/configurators/platforms.test.ts` | init/update 文件集与内容一致性 |
| `.trellis/spec/cli/backend/platform-integration.md` | 验证后补充 Pi Herdr 会话与回传契约；本轮不提前写成既有能力 |

具体修改以 impact 及实验为准，不提前增加 core 服务、全局配置字段、工作流状态或通用脚本。以上仅为计划，不是本轮产品代码改动。批次需要扩大到一次超过 10 个文件或跨模块批量写入时，先说明实际清单并取得确认。

## 验证命令与运行记录

先运行新增功能的行为测试，再运行类型/lint/构建，最后最小真实冒烟。修复实现期间出现的 bug 时先补能失败的定向回归测试。

```bash
pnpm --filter @mindfoldhq/trellis test -- test/templates/pi-herdr.test.ts test/templates/pi.test.ts test/configurators/platforms.test.ts
pnpm lint
pnpm typecheck
pnpm --filter @mindfoldhq/trellis build
```

上述命令属于后续实施验证，本轮没有执行。构建产物位于已忽略的 dist，验证后不提交，不为本任务主动保留产物。

真实 Windows + Git Bash + Pi + Herdr + 当前权限扩展的冒烟记录至少包含：

1. A/B session ID、指定/实际模型、真实 pane ID、cwd，以及开 pane 前后 A 的会话记录和模型请求。
2. 人工问答的首问与追问，仅 B 有对应模型请求，A 没有自动回答、自动回流或方案变化。
3. 自动评审的 `round-<n>.md`、主会话唤醒消息、`resolution-<n>.md` 逐条处置与复核；A 派发后确实结束了原轮次。
4. 忙碌/compact/审批/草稿时没有误触发；重复结果和旧任务结果没有产生第二次处置。
5. 清理前后 pane 清单，A 和另一个任务的 pane 保持可用；关闭 pane 后问答会话和评审产物仍可读取。

测试替身只证明控制逻辑，无法证明 Herdr/Pi 集成在本机可用；无法实际验证的场景须注明阻塞原因，不能记为通过。

## 复核、回退与结束条件

- [ ] 最后一轮 `trellis-check` 覆盖全部实现、生成副本及模板分发，逐文件核对 diff 只有预期变更。
- [ ] 用失败注入验证：报告写入失败不留下半截 `round-<n>.md`；通知异常不丢报告；不确定处理状态不会自动重放修订。
- [ ] 评估 spec 更新，将实际确认的 API 边界及易错点落入项目规范；候选结论不能提前标记成事实。
- [ ] 用户明确要求提交后才提交；提交前必须运行 GitNexus `detect_changes` 并检查预期影响面，不自动 push。
- [ ] 回退先停止新派发与本模块轮询，保留任务报告和正常 Pi 会话；仅按真实归属清理工作 pane，不批量重置用户工作区或配置。
- [ ] AC1–AC11 均有证据，未完成项明确列出；完成后按项目流程收尾，不把规划文件存在当作实现完成。
