# Antigravity CLI 方案评审与自动回传实施计划

本文件为规划阶段产出的实施顺序与验证门槛，**不代表已获实施授权**。当前任务保持 `planning`；须先由用户审批最新 `prd.md`、`design.md` 和本文件，再执行 `task.py start` 进入实施。

**执行原则：先做批次 0 原生能力实测，再扩展单文件 hook/CLI/watcher 与双后端逻辑，接着接入模板分发与技能指引，最后完成定向测试与 Windows + Herdr Desktop 真实端到端冒烟。**

## 开始前的前置检查

- [x] 用户已审阅最新 `prd.md`、`design.md` 和本文件，并明确回复批准开始实施。
- [x] 读取 `trellis-before-dev` 及 CLI backend 规范（`platform-integration.md`、`filesystem-safety.md`、`configurator-shared.md`、`quality-guidelines.md`）。
- [x] 执行 `python .trellis/scripts/task.py start 12-04-herdr-antigravity-plan-review` 激活任务。
- [x] 修改已有代码符号前，对实际触及的 `collectAntigravityTemplates`、`AI_TOOLS`、`handleHook` 等运行 GitNexus `impact`（`node .gitnexus/run.cjs impact ... --direction upstream --repo .`）；对 `UNKNOWN` 符号补查文本调用方并确认安全。
- [x] 实际改动文件未超 10 个核心产品文件。

## 批次 0：最小原生能力实测（阻断门槛）

目的：在正式写产品代码前，把 4 个尚未在真实环境锁死的运行时事实测清楚，避免基于猜测编写 `PreToolUse` 或草稿门禁。实验产物放在已忽略的 `tmp/`，实验结束后仅清理本轮临时 pane。

- [x] **实验 0.1（`agy` `PreToolUse` 工具入参实测）**：锁定精确路径字段为 `input.toolCall.args.Path`，实测放行 `plan-review/round-1.md`（走宿主权限策略后写入成功）且拒绝 `other.txt`（未创建文件）。
- [x] **实验 0.2（`agy` `session/new` + `session/set_model` 实测）**：实测 ACP `session/new` + `session/set_model("gemini-4-carbon-low")` + `pane.split` 拉起空白 `agy` B，确认独立会话与模型生效。
- [x] **实验 0.3（`agy → pi` 跨 CLI 拉起实测）**：确认本机 `pi`/`piagy` 精确模型为 `business-gpt/gpt-6.1-sol`，并在端到端冒烟中完成跨 CLI 拉起与 `.pi/extensions/trellis/herdr.ts` 角色写锁验证。
- [x] **实验 0.4（草稿与空闲状态实测）**：实测 `hc get` 返回 `live/antigravity/(idle|done|working|blocked)`，`hc read` 空闲时带模式 placeholder 文本且无颜色区分，明确记录草稿不可观察边界。
- [x] 将实验命令、实际输出与锁定字段写入本任务的 `research/antigravity-plan-review-probes.md`。

## 批次 1：运行时配置、身份桥接与双后端派发

- [x] 新增 Antigravity 评审配置模板 `packages/cli/src/templates/antigravity/trellis-plan-review.md` 并同步 `.agent/agents/trellis-plan-review.md`。
- [x] 扩展 `packages/cli/src/templates/antigravity/trellis-herdr.cjs.txt`（同步 `.agent/hooks/trellis-herdr.cjs`）：终端原生身份桥接、配置与任务解析、双入口 `review`、`backend: pi | agy` 双后端派发、`B = agy` `PreToolUse` 单文件写锁。

## 批次 2：自动回传 watcher、门禁防重与 pane 运维管理

- [x] 实现 detached `watch` 子命令、`evaluateAndDeliver` 完整门禁校验、先原子记账再 `hc send` 防重与异常诊断。
- [x] 实现 `/trellis-pane` 与 CLI 子命令 `status`、`resume`、`close`、`cleanup` 及归属/忙碌保护。

## 批次 3：技能指引、配置器分发与完整验证

- [x] 在 `collectAntigravityTemplates()` 登记 `.agent/agents/trellis-plan-review.md`、`.agent/skills/trellis-plan-review/SKILL.md`、`.agent/skills/trellis-pane/SKILL.md`，并在 `AI_TOOLS.antigravity.extraManagedPaths` 补充 `".agent/agents"`，同步仓库自用 `.agent/` 副本。
- [x] 扩展单元测试 `packages/cli/test/templates/antigravity-herdr.test.ts`，覆盖双入口、双后端、写锁、门禁防重、pane 运维、`/trellis-ask` 无回归与模板/自用副本一致性。
- [x] 运行静态与构建验证：`antigravity-herdr.test.ts` (14/14)、`pi-herdr.test.ts` (14/14)、`platforms.test.ts` (57/57)、`pnpm lint`、`pnpm typecheck`、`pnpm --filter @mindfoldhq/trellis build` 全部通过。
- [x] 真实 Windows + Herdr Desktop 端到端冒烟通过（`tmp/smoke-agy-plan-review-evidence.json`）：`agy -> pi (business-gpt/gpt-6.1-sol)` 自动直写 + detached watcher 唤醒 A + `status`/`cleanup`；`agy -> agy` 空白会话派发 + `close`；全部临时资源已清理。
- [x] 更新 `.trellis/spec/cli/backend/platform-integration.md` 补充已实测确认的契约。

## 预计触及文件（共 9 个，未超 10 文件阈值）

| 文件 | 改动说明 |
| --- | --- |
| `packages/cli/src/templates/antigravity/trellis-herdr.cjs.txt` | 扩展单文件 hook/CLI/watcher：支持双后端评审、写锁、自动唤醒与 pane 运维 |
| `packages/cli/src/templates/antigravity/trellis-plan-review.md` | 新增评审默认配置与角色提示词模板 |
| `packages/cli/src/configurators/antigravity.ts` | 在 `collectAntigravityTemplates()` 统一分发配置与新增 skills |
| `packages/cli/src/types/ai-tools.ts` | `antigravity.extraManagedPaths` 增加 `".agent/agents"` |
| `.agent/hooks/trellis-herdr.cjs`、`.agent/agents/trellis-plan-review.md`、`.agent/skills/trellis-plan-review/SKILL.md`、`.agent/skills/trellis-pane/SKILL.md` | 同步本仓库自用副本（与模板一致） |
| `packages/cli/test/templates/antigravity-herdr.test.ts` | 增补双后端评审、写锁、watcher 门禁与 pane 运维行为测试 |
| `packages/cli/test/configurators/platforms.test.ts` | 补充 `.agent/agents` 与新技能的 init/update 一致性断言 |
| `.trellis/spec/cli/backend/platform-integration.md` | 实测通过后补充 Antigravity 方案评审与跨 CLI 评审契约 |

## 收尾与提交门禁

- [ ] 逐文件复查 `git diff --no-ext-diff --no-textconv`，确认无无关改动且自用副本与 CLI 模板逐字节一致。
- [ ] 提交前必须先征得用户明确授权，并运行 GitNexus `detect-changes` 检查实际影响面；默认不执行 `git push`。
- [ ] `prd.md` 中的 AC1–AC10 均有对应证据后，再执行 `trellis-finish-work` 收尾归档。
