# Antigravity 原生能力迁移取证

用户计划从 Pi 切换到 Antigravity CLI，并要求此前的分屏问答与独立评审继续可用。**会话分支、恢复、模型选择与消息投递必须使用 Antigravity 原生接口或客户端公开操作；禁止直接改写会话存储、逆向调用私有接口或通过绕过客户端的模拟按键实现。** 本文记录能力实验和后续接入边界，不表示产品迁移已经实施。

## 已运行的版本与接口

本机 `agy --version` 为 `1.5.23`。`agy acp --stdio` 的原生 initialize 响应声明支持 `session/new`、`session/load`、`session/fork`、`session/close`；创建会话返回原生可用模型列表及当前模型，可通过 `session/set_model` 选择模型。模型实验使用原生列表中的 `gemini-4-carbon-low`。

只使用 ACP JSON-RPC、`agy` 原生启动参数以及 Herdr Desktop 的公开命令。实验代码在忽略的 `tmp/` 中，仅作为这些接口的调用端；没有注册自制会话协议、直接读取或写入 agy 内部对话文件，也没有更改全局配置、安装插件或自动批准工具权限。

## 原生 fork 和上下文隔离

2026-12-04 的实验顺序及结果：

1. 通过 `session/new` 创建父会话 `f3c5a493-cf1f-492c-bfba-7516b1eef90b`，用 `session/prompt` 提供三步测试流程，其中步骤二口令为 `海鸥-59263`。模型回复“已记住”，stopReason 为 `end_turn`。
2. 调用原生 `session/fork`，生成独立分支 `4538fb60-ed37-4e5d-ad13-8a30ed9143e6`。通过 `session/close` 释放会话，再在新的 ACP 进程中 `session/load` 分支。
3. 问分支“刚才流程第二步的口令是什么”，原生响应为 `海鸥-59263`。继续追问，并只在分支提供标记 `松鼠-80417`；分支回答步骤三为完成结算。
4. 在新的 ACP 进程中加载原父会话，询问此前是否出现过以“松鼠”开头的专属标记，原生响应为“未提供”。验证分支追问没有进入父会话。

这是短文本实际对话的运行验证。长会话 compact、图片、工具结果及当前活动会话分支位置的继承范围尚未验证，不能将本实验扩大为所有会话形态均已验收。

## 原生客户端恢复分支

使用 Herdr 客户端打开右侧临时 pane，原生启动参数为：

```text
agy --conversation 4538fb60-ed37-4e5d-ad13-8a30ed9143e6 --model gemini-4-carbon-low --mode plan --prompt-interactive <测试问题>
```

测试问题仅询问分支此前提供的专属标记，不再次提供该标记。客户端画面显示父会话及分支历史，正确回答 `松鼠-80417`。Herdr `hc get t26` 返回 `status.app=antigravity`、`status.state=done`、`turn=1`。这证明 ACP 创建的原生分支可被 agy 交互客户端直接恢复。

客户端能力使用 `herdr-app do terminal.open`、`pane.focus`、`hc get/read` 和实验后的 `pane.close`；没有向主工作会话投递测试问题。

## B 完成后通过公开客户端唤醒 A

另建两个临时 agy pane，验证最小回传：

- 实验 A 为 `t29`，首问只要求回复 `A-READY`。A 已结束首轮，`state=done, turn=1`。
- 随后启动实验 B `t2b`，只要求回复 `B-DONE`。B 结束时再读取 A，A 仍为 `done, turn=1`，没有为等待 B 持续运行模型。
- 使用 Herdr 公开命令 `hc send t29 <测试通知>`，不带 `--force` 或 `--wait`。客户端返回 `started=true, status=done, turn=1`。
- A 自动开始下一轮，回复 `REVIEW-RECEIVED`，最终 `state=done, turn=2`。

本实验使用客户端支持的消息提交命令，没有直接注入 Antigravity 内部事件或对话文件。首次尝试中实验 B 未在 18 秒内完成，未将其计为成功；调整实验等待和诊断后，以最小 B 响应重新验证通过。

这里只证明“B 完成事件 → 客户端投递 → 空闲 A 开新轮次”。实际报告目录观察、忙碌/审批/草稿保护、重投去重和会话切换尚未在 agy 迁移实现中完成。

## 正式接入必须保留的约束

- 问答：从用户当前 A 的准确会话身份执行原生 fork，再在右侧恢复新 ID；不能用 `--continue`、“最近一个会话”或时间排序猜测来源。
- 问答入口：优先原生本地命令或客户端操作，必须验证问题没有先进入 A 的模型轮次。不能仅把一个 skill 命名为 trellis-ask 就宣称实现了输入前拦截。
- 模型：使用 agy 原生模型 ID 和模型选择接口；不能直接沿用 Pi 的 `provider/model` 字符串解析。问答继承当前 A 模型或明确配置，评审使用明确指定的 B 模型。
- 评审：B 使用空白原生会话，直接写当前轮次 `plan-review/round-<n>.md`。使用 agy 原生权限或 hook 限制其他写入，不以提示词替代执行限制。
- `--mode plan` 的原生说明为“Plan carefully before executing a task”，不能据此宣称它构成与 Pi 工具白名单相同的只读边界。
- 回传：A 派发后结束模型轮次，独立检查逻辑仅在报告完整、B 完成、原 A 身份和任务仍匹配且客户端可接收时提交。使用公开客户端操作，不自动处理权限弹窗，不绕过草稿保护。
- B 完成后保留 pane；临时实验 pane 的显式清理不改变产品的保留约定。
- 当前 `collectAntigravityTemplates` 仅分发 `.agent/workflows/` 和 `.agent/skills/`，不代表 agy CLI 的身份获取、hook、分屏入口和回传已经接入。正式修改前需要确认 CLI 原生扩展的实际加载路径。

## 实验产物与后续验证

接口调用脚本：`tmp/check-agy-native-conversation.cjs`、`tmp/check-agy-native-pane.cjs`、`tmp/check-agy-native-wakeup.cjs`。简化证据存于 `tmp/agy-native-experiment.json`、`tmp/agy-native-wakeup-evidence.json`。临时 pane 已通过客户端显式关闭，ACP 会话已通过原生接口释放；保存的实验会话没有直接删除或改写。

下一阶段先确认当前交互会话身份和模型的原生获取方式、入口是否在模型之前执行，以及原生写入权限/hook 的范围，再落盘迁移设计与实施计划。此次没有修改 Pi 产品实现或 Antigravity 配置，也没有提交或推送。

## 问答入口的原生 hook 验证与待裁定边界

接入授权后，以临时项目实测 agy 1.5.23 的 `.agent/hooks.json`。顶层为命名 hook，`SessionStart`、`PreInvocation` 的处理器直接放 `type`、`command`、`timeout`；`PreToolUse` 使用 `matcher` 与嵌套 `hooks` 数组。原生 `agy plugin validate` 确认没有 `UserPromptSubmit` 事件，不能沿用 Claude/Pi 协议。

`PreInvocation` 的实测输入提供 `conversationId`、`rootConversationId`、`modelName`、`cwd`、`lastUserInput`、`invocationNum`。这些字段足以确定当前发起会话与模型，不必猜最近会话或读取内部会话文件。

官方 [Hooks 文档](https://antigravity.google/docs/hooks) 的停止示例为 `{"terminationBehavior":"terminate","injectSteps":[{"errorMessage":{"userMessage":"说明"}}]}`。实测返回该格式后，ACP prompt 没有 usage，未调用模型，仅返回停止提示；`decision: block` 和退出码 2 均不能替代此协议。

但在原生 `session/close` 后再 `session/load`，仍收到 `user_message_chunk: /trellis-ask` 及其参数。说明停止发生在输入写入历史之后，不能宣称它与 Pi 的输入前命令拦截具有同等隔离性。此前“原生 fork / 新 pane 恢复 / 回传已跑通”没有证明这条入口合同。

用户已选定并授权上述最小接法：仅支持无参 `/trellis-ask`，使用原生 hook 获取准确身份和模型，ACP fork，再按 `HC_TERMINAL_ID` 定向分屏。问题与追问全部在 B 输入，A 保留无问题内容的命令记录和宿主状态提示。Pi 的输入前拦截合同不变。

探针与证据：`tmp/probe-agy-hook-paths.cjs`、`tmp/agy-hook-termination-evidence.txt`、`tmp/agy-hooks-official.json`。均为原生接口实验；没有修改全局配置或直接读取/改写内部对话文件。

## 接入实现与实际冒烟结果

项目配置和 CLI 模板已接入原生 hook、无参技能及 B 的只读角色。首次客户端冒烟发现 hook 命令相对 `.agent` 目录运行，错误命令 `node .agent/hooks/trellis-herdr.cjs` 会重复拼接路径；已通过失败回归测试修复为 `node hooks/trellis-herdr.cjs`，并同步仓库自用配置。

- 原生 ACP 以准确父 ID 提交 `/trellis-ask`，mode 为 `plan`。停止结果仅有 `stopReason: end_turn`，没有 usage；没有 A 的模型回答。真实 B `t2y` 使用 `gemini-4-carbon-low`，正确答出父会话专属口令 `海鸥-59263`，一次追问答出 `完成结算`，turn 从 0→1→2。
- 切换到另一个项目页面 C 后再触发，新的 B `t32` 与临时 A `t30` 位于同一 tab／space，C 位于其他 tab 且保持焦点。恢复查看和实验清理只针对本轮创建的资源。
- 通过原生 `session/load` 重新读取父历史，未出现 B 的首问及追问。没有直接读取内部 transcript。
- 独立权限实验中，真实工具名为 `write_file` 的写请求被 `PreToolUse` 拒绝，文件未创建；`read_file` 正常读出文件内口令 `青石-6492`。CLI 实际工具名与 IDE 文档中的 `view_file` 等名称存在差异，已补先红后绿回归和允许项。未开放 shell／子代理来模拟缺失的本地搜索工具。
- 原生 `hc send` 会包装代理来源标记，因此不把它当作原始斜杠输入；入口通过原生 ACP 验证，后续普通问答使用公开 `hc send`。未采用按键模拟，未绕过权限确认。

详细证据：`tmp/agy-hook-qa-evidence.json`、`tmp/agy-hook-smoke-state.json`、`tmp/agy-parent-isolation-evidence.json`、`tmp/agy-native-permission-evidence.json`、`tmp/agy-native-read-evidence.json`。模板与自用副本、init/update 一致性、普通 A 的权限委托和 B 的递归／模型门禁由定向测试覆盖。人工直接键入斜杠命令、其他模型、图片及 compact 历史没有单独实测；不据此扩大验收范围。
