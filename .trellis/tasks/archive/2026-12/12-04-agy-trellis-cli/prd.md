# Trellis Antigravity CLI统一生成器

继承父任务 `../12-04-pi-to-antigravity-cli/{prd,design,implement}.md` 已批准合同，只实施生成器；独立记忆、权限、全局安装与业务仓库推广由其他子任务负责。

## Goal

保留 `trellis init --antigravity` / `trellis update`，生成实体 `.agents/skills`、`.agents/agents`、原生 hooks 和自有脚本，默认主会话 inline。

## Requirements

- 源码仅在 `C:/idealProject/github/Trellis-agy-migration`，从 Trellis HEAD d362371d 隔离创建，不复制原仓库未提交工作，不 commit/push/merge。
- 本机 1.5.23 已验证协议优先于旧规范：conversationId/rootConversationId/cwd/workspacePaths/transcriptPath；输出 injectSteps 中嵌套 systemMessage。
- 共享 skills 使用 neutral common 渲染；agent 使用真实 read_file/write_file/edit_file/run_command 和 model: inherit，implement/check 保留 pull fallback。
- 默认 inline；PreInvocation 按完整 transcript 稳定用户记录标识去重，相同文字的新轮次仍注入。
- hooks 只管理 Trellis 命名组，保留未知 JSON 内容；重复更新字节稳定；共享 skills 不触发平台识别。
- 旧 `.agent` 保留用户/未知内容，迁移前提供可审查冲突，不能静默双装。
- 遵守源码 GitNexus impact 和脚本 dogfood twins；必要变更超过10文件先报告清单，按不超过10文件的批次实施。

## Acceptance Criteria

- [ ] fresh init、默认reinit与update生成相同实体资产；repeat update无差异。
- [ ] Pi/Codex共用skills无非预期字节差异；单独共享目录不识别Antigravity。
- [ ] hook原生输入/输出、轮次去重、任务隔离和inline行为有运行回归。
- [ ] 用户hook、旧.agent定制和冲突均保留并可审查。
- [ ] 定向测试、类型/lint/build及构建CLI冒烟执行，逐文件复核diff。

不归档任务；最终真实宿主与跨项目推广交父任务验收。
