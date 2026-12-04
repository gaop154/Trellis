# Antigravity 方案评审迁移批次 0 原生能力实测

2026-12-04 在本机真实 Windows 11 + Herdr Desktop + `agy 1.5.23` + `pi` / `piagy` 环境下执行批次 0 探针（脚本 `tmp/probe-batch0.cjs`，结果 `tmp/batch0-probe-result.json`）。

## 1. `agy` `PreToolUse` 精确入参结构与单文件白名单写入

在临时隔离目录 `tmp/probe-batch0-proj` 中通过原生 `agy acp --stdio`（`session/new` + `session/set_model("gemini-4-carbon-low")` + `session/prompt`）让模型依次调用 `write_file` 写 `plan-review/round-1.md`（放行）与 `other.txt`（拒绝）：

- **锁定 `PreToolUse` payload 结构**：
  ```json
  {
    "hookEventName": "PreToolUse",
    "conversationId": "88ffb282-99f9-4112-aecf-83c8f90729c0",
    "modelName": "gemini-4-carbon-low",
    "toolCall": {
      "name": "write_file",
      "id": "call_...",
      "args": {
        "Path": "C:/idealProject/github/Trellis/tmp/probe-batch0-proj/plan-review/round-1.md",
        "Content": "# OK",
        "Overwrite": true
      }
    }
  }
  ```
- **实测结果**：
  - `plan-review/round-1.md` 经 `PreToolUse` 返回 `{ "decision": "allow" }` 后，ACP 收到原生 `session/request_permission`（证明 `allow` 严格委托宿主权限策略，不绕过安全边界），允许后 `allowedFileExists: true`。
  - `other.txt` 经 `PreToolUse` 返回 `{ "decision": "deny", "reason": "PROBE_DENY_OTHER_PATH" }` 后直接被阻断，未触发权限弹窗，且 `deniedFileExists: false`。
- **`PreInvocation` 多步触发特征**：同轮内多步推理会连续触发 `PreInvocation`（`invocationNum: 0, 1, ...`）且 `lastUserInput` 保持同一条用户输入；拦截命令使用 `terminationBehavior: "terminate"` 可在首次即终止。

## 2. 本机 Pi 启动器与模型名称核实

执行 `pi --list-models` 与 `piagy --list-models` 核实：
- 本机同时存在 `pi`（`pi.ps1` / `pi.cmd`）与 `piagy`（`piagy.cmd`）。
- 目标模型的精确 `provider/model` 为 `business-gpt/gpt-6.1-sol`（`provider = business-gpt`，`model = gpt-6.1-sol`）。
- 注意：Windows Node 20+ 下 `execFileSync("pi.cmd")` 会触发 `EINVAL`，但由 Herdr Desktop（Rust 原生）执行 `herdr-app do pane.split` 传入 `argv: ["pi", ...]` 或 `["piagy", ...]` 不受 Node `.cmd` 限制。

## 3. Herdr 终端状态与草稿可观察性

实测 `hc get t2v`、`hc read t2v --lines 15` 与空闲态临时 `agy`（`t36`）的 `hc read t36 --lines 10`：
- `hc get` 稳定返回 `state: "live"`、`status: { app: "antigravity", state: "working" | "idle" | "done" | "blocked" | "error" }` 与递增 `turn`。
- **实测确认的草稿边界**：`agy` 空闲无输入时，提示符行 `>` 后显示灰色模式提示占位文本（`> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)`），而 `hc read` 为纯文本无颜色信息，无法可靠区分用户草稿与模式占位符；`hc get` 亦未暴露独立草稿字段。因此自动唤醒门禁以 `hc get`（`live` / `antigravity` / `idle|done`）、终端原生会话绑定、任务状态、报告稳定性与防重记账为准，不伪造草稿检测。

## 4. 真实 Herdr Desktop 端到端冒烟记录（2026-12-04）

脚本 `tmp/smoke-agy-plan-review.cjs`，完整证据 `tmp/smoke-agy-plan-review-evidence.json`（`passed: true`）：

1. **临时隔离 `agy` A 与终端会话绑定**：
   - 拉起临时 `agy` A（`p3744c232155bea5e9c7ce82b165d0b19` / `t36`，模型 `gemini-4-carbon-low`），完成首轮 `turn=1, state=done`。
   - 原生 hook 自动写入 `.trellis/.runtime/herdr/antigravity/terminals/t36.json`（`conversationId: 30a758be-8765-43d9-adce-3b2a0f6ada3f`）。
2. **跨 CLI 完整闭环 `agy (A) → pi (B, business-gpt/gpt-6.1-sol)`**：
   - 以 `HC_TERMINAL_ID=t36` 调用 `node .agent/hooks/trellis-herdr.cjs review --task _smoke-agy-review --backend pi --model business-gpt/gpt-6.1-sol --launcher piagy`；
   - 在 `t36` 右侧新建 Pi pane `p546fcd7ccb937a63ad668d2ab045f6b3` / `t37`（`sessionId: trellis-review-3612d3a292d5`），并启动 detached watcher（PID `6172`）；
   - Pi B 读取临时任务 `prd.md`，经 `.pi/extensions/trellis/herdr.ts` 受限直写 `.trellis/tasks/_smoke-agy-review/plan-review/round-1.md`（`Overall Verdict: PASS`、`Blocking Issues: NO`、`Issue ID: R1-1`）；
   - Pi B 完成后保持 `live / pi / done`（未自动关闭）；
   - detached watcher 自动核验全部门禁并原子记录 `lastDeliveredRound: 1`，经 `hc send` 唤醒 `t36`，`t36` 的 `turn` 从 `1` 自动推进到 `2`。
3. **Pane 运维 `status` 与 `cleanup`**：
   - `status _smoke-agy-review` 准确显示 `round=1/3, pending=none, delivered=1, report=ready, status=live/done`；
   - 标记任务完成后执行 `cleanup _smoke-agy-review`，精准关闭 Pi B（`t37`）、清理 runtime JSON，同时保持临时 A（`t36`）存活且保留 `round-1.md`。
4. **同平台空白会话 `agy (A) → agy (B)` 与 `close`**：
   - 执行 `review --backend agy --model gemini-4-carbon-low`，经 ACP `session/new` + `session/set_model` 拉起独立空白 `agy` B（`pc6e7bc5b30d42039a580a84feb69298e` / `t38`，`differentSessionFromA: true`，`live / antigravity`），随后经 `close` 精准关闭。
5. **收尾清理与未单独实测项**：
   - 冒烟结束已关闭所有临时 pane（`t36`、`t37`、`t38`）并删除 `_smoke-agy-review` 与临时 runtime 记录，未干扰用户主终端 `t2v`。
   - 本次真实冒烟未单独实测人工直接在交互界面键入 `/trellis-plan-review`（由 `antigravity-herdr.test.ts` 完整覆盖 `PreInvocation` 拦截）及多轮复核真实耗时流程（复核 pane 复用与 `maxRounds` 门禁由单元测试覆盖）。
