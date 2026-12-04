# Herdr 与 Pi 能力调研

本记录支持候选设计，不代表真实 pane 集成已经跑通。结论来自本仓库源码、安装版命令帮助及已读取的官方文档；本轮未创建、启动、控制或关闭实际 pane。

## 已证实的仓库入口

| 来源 | 已观察事实 | 对方案的影响 |
| --- | --- | --- |
| `packages/cli/src/configurators/pi.ts:29` 的 `collectPiTemplates` | Pi 命令写入 `.pi/prompts/`，中立技能写入 `.agents/skills/`，agent 写入 `.pi/agents/`；扩展和 settings 均进入同一个模板 Map | 新模块应登记在相同 Map，不能只编辑仓库 `.pi/` |
| `packages/cli/src/templates/pi/index.ts` | 已通过 `createTemplateReader` 暴露 `getExtensionTemplate()` 等读取入口 | 新增模板可沿用现有读取方式，无需引入分发服务 |
| `packages/cli/src/templates/pi/settings.json` | 项目加载 `./extensions/trellis/index.ts`，并设置 prompts 目录 | 在已有扩展入口注册一个同目录模块，可避免额外全局安装 |
| `packages/cli/src/templates/pi/extensions/trellis/index.ts.txt:1104` | `contextKey()` 优先读取当前 `sessionManager.getSessionId()`，生成 `pi_...` 身份；支持 transcript 回退 | 子进程必须使用新的 Pi session，不应沿用 A 的 `TRELLIS_CONTEXT_ID` |
| 同文件 `:2089`、`:2127` | 已有 session_start、session_shutdown、tool_call 和 before_agent_start；会注入任务/工作流上下文 | 新的只读评审/问答角色需要明确上下文边界，不能意外触发任务创建或实施引导 |
| `packages/cli/test/templates/pi.test.ts` | 已测试扩展注册、会话身份、上下文注入及工具行为 | 新行为应走实际 handler/event 测试，不只断言字符串出现 |
| `packages/cli/test/configurators/platforms.test.ts:1484` 起 | 已覆盖 Pi 扩展文件、settings 和自用配置行为；存在统一配置器文件集一致性测试 | 新模块须被 init 与 update 同时识别 |
| `.trellis/spec/cli/backend/filesystem-safety.md` | 状态必须同目录临时写再替换；原子替换不等于并发锁 | A/B 分离写入记录，报告与完成标记按顺序发布 |

未修改函数或类，本轮没有对产品符号执行修改。后续代码编辑前仍须按项目要求进行 GitNexus upstream impact；当前可用 MCP 列表没有 GitNexus，仓库也未发现 `.gitnexus/run.cjs` 入口，不能假定分析已完成。

## 本机命令观察

本轮执行过：

```bash
command -v python py python3 herdr pi smart-search node
python --version
herdr --version
herdr agent --help
herdr agent start --help
herdr agent prompt --help
herdr agent wait --help
herdr pane --help
herdr pane split --help
herdr pane close --help
herdr --skill
herdr integration --help
herdr integration pi --help
pi --help
```

- Herdr 为 `0.9.1-preview.2026-09-28-80c0c07250d2`；`agent start` 支持 `--kind pi`，原生 Pi 参数放在 `--` 后。
- `pane split` 支持方向、cwd、env、保留或切换焦点；`pane close` 需要明确 pane ID。
- `agent start` 在 agent 就绪后才返回；启动期间 blocked 会失败而保留诊断目标。
- `agent prompt --wait` 只跟踪生命周期状态，不跟踪特定轮次。目标本来就在 working 时，原轮次结束可能满足等待。
- `blocked` 表示识别到审批/提问，`unknown` 不是完成；已 blocked 的 agent prompt 会拒绝输入。投递超时不能证明输入未到达。
- Pi 支持 `--provider`、`--model`、`--session-id`、`--tools`、`--exclude-tools`、`--no-mcp`、`--no-skills` 和新会话启动。帮助明确 `--tools` 不会自动禁用所有 MCP 工具，故不能仅凭该参数声称子会话只读。
- 本机 `python --version` 为 `Python 3.12.10`；`python3` 解析到 WindowsApps 别名，调用 get_context 时出现 Permission denied。本轮没有据此改系统设置。
- `HERDR_ENV`、`HERDR_PANE_ID`、`HERDR_WORKSPACE_ID` 均为空。安装版官方 skill 要求 `HERDR_ENV=1` 才可控制 pane，因此本轮仅查看本地帮助，不探测聚焦 Herdr 会话。

`herdr integration pi --help` 展示集成安装/卸载/status 用法，没有证明集成已安装。本轮未执行安装、升级或修改全局配置。

## 已读取的 Pi 原生扩展合同

本机 Pi 启动器指向：

`C:/software/development/nodeManager/nvm4w/nodejs/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js`

读取的是同包的 `docs/extensions.md`，不是根据其他版本 API 猜测：

| 文档位置 | 合同 |
| --- | --- |
| `:312–318`、`:1114–1121` | extension command 在 input 事件和模型循环之前执行；命令 handler 可以直接处理开 pane，不产生主模型轮次 |
| `:336`、`:663–695` | `agent_end` 后可能继续 retry/compact/queued continuation；`agent_settled` 才是最终空闲边界 |
| `:1205` | `sessionManager` 提供 getSessionId、getEntries 等只读会话接口 |
| `:1255–1257` | `ctx.isIdle()` 在运行、重试、compact 重试及排队继续期间为 false |
| `:1619` 附近 | `sendMessage` 可投递带 details 的自定义消息，支持 triggerTurn 和 followUp；自定义消息会进入 LLM 上下文 |
| `:1651–1680` | `sendUserMessage` 会发起或排队模型轮次；流式执行中必须指定投递模式，不能据此绕过状态校验 |
| `:1682` 起 | `appendEntry` 持久化扩展数据且不参与 LLM 上下文，可用于接收阶段和状态卡 |
| `:2959` | 可读取编辑器草稿，避免自动继续时抢占用户输入 |

设计选择：人工问答走 registerCommand；状态走 appendEntry；只有已核对的自动评审结果才走 sendMessage。具体与本地 Herdr integration、权限扩展的组合行为仍须实验。

## 官方网页来源

使用 `smart-search-cli`，执行配置可用性检查后读取官方自动化页面：

```bash
smart-search doctor --format json
smart-search fetch https://herdr.dev/tui/docs/agent-automation/ --format content --timeout 30 --output tmp/herdr-agent-automation.txt
```

页面已实际读取，确认了 agent 启动的参数透传、终端 prompt 的写入语义、blocked 拒绝、生命周期等待不对应轮次、超时不能盲目重发等说明。对现有功能的判断优先采用安装版帮助。

参考链接：

- [Agent automation](https://herdr.dev/tui/docs/agent-automation/)：本轮已抓取并读取。
- [Agents](https://herdr.dev/tui/docs/agents/) 与 [CLI reference](https://herdr.dev/tui/docs/cli-reference/)：登记版保留的参考入口，本轮未额外逐页核验。
- 官方 Herdr skill：本轮通过安装版 `herdr --skill` 读取前 200 行，涵盖环境前置、pane/agent 区别、身份、启动及等待语义。

搜索诊断显示有可用页面抓取通道，本轮未使用诊断中失败的主搜索或余额不足通道反复重试，也未将诊断输出中的凭据或配置复制进任务产物。

## 尚待运行时取证

1. Herdr Pi integration 实际安装状态、原生生命周期和会话身份能否可靠上报。
2. 项目命令处理、模型选择、Windows 参数透传与空格/中文路径的真实表现。
3. registerCommand、appendEntry、sendMessage、agent_settled 与当前权限扩展组合后的实际行为。
4. A 忙碌、compact、审批、草稿、切换会话时，自动通知是否严格延后且不会重放。
5. 动态注册的扩展与 MCP 工具能否被角色工具集合可靠限制；若不能满足只读要求必须先修订方案。
6. pane 清理的归属校验、已移动/更换会话的保守处理，以及任务归档后的清理入口。

这些事项已分配给 implement.md 的批次 0 和真实冒烟门禁。未验证不能写成通过；本轮没有修改产品代码、启动任务或提交代码。

## 已完成实测取证（Herdr Desktop + Pi 端到端冒烟）

2026-12-03 在本机真实 Herdr Desktop + Pi 环境下完成以下运行验证：

1. **真实环境架构**：本机运行的是 **Herdr Desktop（`herdr-app` + `herdr-core` / `hc 0.1.23`）**，环境变量为 `HC_TERMINAL_ID` 与 `HC_TERMINAL_SOCKET`（非旧版 `HERDR_ENV=1`）。Pi 原生经 OSC 7501 向 `herdr-core` 上报 `status: { app: "pi", state: "idle" | "working" | "done" | "error" | "blocked" }` 与精确 `turn` 计数。
2. **自定义 Pi 启动器识别**：`hc get <HC_TERMINAL_ID>` 返回 `foreground.argv` 包含 `piagy.cmd`，`resolvePiLauncher` 支持 `TRELLIS_PI_BIN` 覆写、自动识别 `piagy` 及兜底 `pi`。
3. **端到端实测通过**：
   - `herdr-app do terminal.open` 启动 `piagy --provider magpie --model zhipu/glm-5.4 --session-id <fresh> --no-mcp --tools read,find,grep,ls,trellis_pane`；
   - Pi 成功加载 `.pi/extensions/trellis/index.ts` 与 `./herdr.ts`；
   - B 识别 `trellis-herdr-child` 角色，读取临时任务 `prd.md`，调用 `trellis_pane(action="complete_review")` 原子写出 `plan-review/round-1.md`；
   - 提交完成后 B pane 保持 `live / done`（不自动关闭）；
   - 测试结束后已清理临时冒烟任务与冒烟 pane。
4. **`/trellis-ask` 原生 `--fork` 实测通过**：
   - `herdr-app do terminal.open` 启动 `piagy --provider magpie --model zhipu/glm-5.4 --session-id <fresh> --fork <parent.jsonl> --no-mcp --tools read,find,grep,ls`；
   - 新 pane 启动即完整继承原会话对话历史，直接回答出仅存在于父会话上下文中的测试暗号 `蓝鲸-7749`（耗时 4.9s）；
   - 原会话 `.jsonl` 文件前后 SHA-256 完全一致（`PARENT_UNCHANGED: true`），证实零污染主会话；验证后已清理临时测试 pane 与临时 fork 会话文件。
5. **B 受限直写 `plan-review/round-<n>.md` + 本地权限扩展实测通过**：
   - 在已安装 `@gotgenes/pi-permission-system` 的真实环境中启动 `piagy --provider magpie --model zhipu/glm-5.4 --no-mcp --tools read,find,grep,ls,write`，让 B 直接调用原生 `write` 写入 `.trellis/tasks/_smoke-write-perm/plan-review/round-1.md`；
   - 实测**无权限确认弹窗**（6.9s 完成写入，`hc` 上报 `status: { app: "pi", state: "done" }, turn: 1`），随后完成受限路径拦截与端到端冒烟验证。
