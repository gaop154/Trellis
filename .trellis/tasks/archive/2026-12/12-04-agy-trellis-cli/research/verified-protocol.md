# 本机 CLI 协议验证结果

2026-12-04；Antigravity CLI 1.5.23。实验代码在 `tmp/agy-protocol-check.cjs`、`tmp/agy-profile-check.cjs`；载荷与结果在 `tmp/agy-protocol-workspace/`。本文件记录实测，不代表整项迁移完成。

## 已通过

| 实验 | 结果与证据 |
| --- | --- |
| SessionStart 上下文注入 | 会话 4cedb514-0903-4802-ab5b-a4afb3f8f377 回答 AGY_HOOK_7D3A19，口令仅存在于实体 hook 脚本 |
| 默认确认与 hook 自动批准 | allow 模式的无害 echo 产生 1 次 ACP permission request；approve 模式同命令执行成功、0 次 request |
| 显式 Deny 优先级 | 独立配置中完整规则 command(echo AGY_SAFE_ECHO_19)，hook 返回 auto_approve；会话 6cae8d62-c3eb-408a-b8b4-c486b0df2601 仍因用户 Deny 被拒绝 |
| 显式 Ask 优先级 | 同一完整命令 Ask 规则，auto_approve 仍无法在 headless 免确认，产生 denied_actions；会话 f30b476d-0edd-4c28-879f-2e203f33b541 |
| hook 异常退出 | PreToolUse exit 3，命令未执行，原生报告 jsonhook 失败；会话 cbf1b61d-eb3a-4933-a197-f6adf110a3d4 |
| 配置隔离 | 使用子进程 HOME/USERPROFILE/XDG_CONFIG_HOME 指向当前用户系统临时目录，CLI 读取该目录的 settings；真实 transcriptPath 也位于隔离目录。真实用户 settings 仍只有 model/trustedWorkspaces 键。没有复制认证凭证 |
| agent 实体加载 | `.agents/agents/migration-probe.md`，使用 --agent migration-probe，返回仅 agent 文件内声明的 AGY_AGENT_39B1；会话 ce19e659-133e-41cb-a390-18faa037ec63 |
| 实际文件工具 | 写入临时 file-probe.txt 并读回 SAFE_TEST_2026；会话 379523fb-349e-4fff-b0fc-3193c01a0f3c |
| SQLite | Node 22.23.1 内置 SQLite：trigram FTS5 中文查询、2 字短词 instr 查询、DDL/数据事务回滚、online backup 与 integrity_check=ok 均通过 |
| 摘要模型 | POST http://localhost:8080/v1/messages，模型 glm-5.3-flash，HTTP 200，返回同模型与带 source 的 JSON 文本；没有工具权限。结果含 Markdown JSON 围栏，正式解析须处理该形式并验证字段 |

早期 `command(echo)` 前缀规则没有匹配此 Windows 实验命令；随后用完整命令 Allow 对照成功，完整 Deny/Ask 对照也成功。不能据早期结果推断 --settings 无效或显式权限失效。

## 确认的协议

- hooks 路径 `.agents/hooks.json`；命名组下 SessionStart/PreInvocation/Stop 为直接 handler 列表，PreToolUse/PostToolUse 为 matcher + hooks 列表。
- 实测共同字段：conversationId、rootConversationId、cwd、workspacePaths、transcriptPath、artifactDirectoryPath、modelName、lastUserInput、hookEventName。
- 实际记录文件为 `.system_generated/logs/transcript_full.jsonl`，不能硬编码文档的 transcript.jsonl。
- 记录形状含 step_index、source、type、status、created_at；正文记录 content 为字符串；模型记录另含 model、token 计数及 tool_calls。
- PreInvocation 带 invocationNum、initialNumSteps。Stop 带 fullyIdle、executionNum、continuationActive、terminationReason、error。
- PreToolUse 带 stepIdx、toolCall.id/name/args。PostToolUse 增加 result 与 error，当前样例没有 approvalResolution、userApproved 或其他明确批准来源字段。
- run_command 参数为 CommandLine、WaitMsBeforeAsync、toolSummary；本机默认 PowerShell，echo $BASH_VERSION 无输出，模型也报告 PowerShell。Bash 证明器不能直接应用于这类原生命令，需严格限定 Git Bash 包装或另建 PowerShell 证明。
- read_file 的参数为 Path；write_file 为 Path、Content、Overwrite。不能沿用旧文档的 view_file/write_to_file 名称。
- ACP permission request 具有 toolCall 和 options，选项为 allow_once/reject_once；回执发往 ACP 客户端，不在目前实测的本地 hook 载荷中。

## 尚未通过的门槛

1. 原 Pi 的跨项目会话授权缺少已验证的本地回执。用户已在结构化问答中明确选择“原生确认，先完成迁移”：新端不建立跨项目仓库授权缓存，外部写入交原生确认。此范围已同步父设计，阻塞解除。
2. `agy agent` 命令在此环境没有列出项目 agent，但 --agent 加载已验证；不能以空命令输出否定已加载，也不能据加载单一主 agent 推断子 agent 的全部 tools/模型语义通过。
3. 补充实测：非法 JSON 返回被原生阻断（02ace3dc-3ca7-472d-a65e-40de82939585）；1 秒 hook 超时被阻断（7f6472d3-41fb-466e-bde2-6aeea81912b9）；PreToolUse 未注册时仍由原生确认，headless 自动拒绝（5b917686-0092-4146-bf8f-c6a81c542b0d）。非法 JSON/超时合并调用到第三例时总时限到达，第三例已单独重跑通过。agent tools 白名单的具体迁移在资产子任务继续验证，不宣称本轮已验收全部 agent 能力。
4. 正式全局配置没有启用，旧历史没有导入，个人资产没有迁移，Trellis 产品源码没有修改。

跨项目权限选择已确认：沿用原生确认，不做仓库级会话缓存。可以继续后续独立记忆、Trellis 与资产迁移；本文件的实际协议作为实施基线。
