# 执行计划

1. 读取源码规范、父合同和verified-protocol；创建隔离worktree，执行GitNexus impact；UNKNOWN文本补证，HIGH报告链路。
2. 明确实际文件清单；先写init/reinit/update、合并/冲突、原生hook和adapter定向回归并确认红灯。
3. 每批不超过10个实际代码/规范文件，实施模板map、平台注册和配置合并，再实施hook和Python adapter twins。
4. 定向回归绿灯后执行 pnpm typecheck / lint / build；适用的现有平台和回归测试同时运行。
5. 用当前构建CLI在临时仓库验证init/reinit/update，重跑字节稳定；保留用户JSON与旧.agent定制测试。
6. 逐文件git diff复核，记录实测结果与未完成门槛。不提交、不推送、不合并、不归档，不启用全局hooks。

构建入口：pnpm --dir C:/idealProject/github/Trellis-agy-migration build。
测试入口：pnpm --dir C:/idealProject/github/Trellis-agy-migration/packages/cli test <定向文件>。
