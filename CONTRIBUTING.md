# 维护规范

结果型架构、字段、样例和行为规则在本仓维护；过程讨论与测试备份不进入公开仓库。

变更方法、字段或行为时，同步更新 Schema、方法表/OpenAPI、样例、参考测试和文档。先明确版本范围，预发布可调整旧候选，正式发布后按兼容政策处理。

完整领域模型和学习规则由 LMSP 维护，LMCP 只复制生成的 reading-domain 快照。使用 LMSP 的 npm run shared:generate 导出；复制后核对同哈希，不能分别手改成两套语义。

运行 npm ci --ignore-scripts、npm run verify。LMCP 规范修改后先运行 npm run contract:generate 更新交付摘要。结构和参考模型检查通过不表示真实消费端已通过联调。

更新 CHANGELOG 和中文 git-commit-message.txt。本文不授权推送或发布；按维护者确认的发布流程执行。

## 双平台协作与交付

[GitHub](https://github.com/leximeet/leximeet-sync-protocol) 与 [Gitee](https://gitee.com/leximeet/leximeet-sync-protocol) 平级接受问题与合并请求。选一个平台提交即可；跨平台已有讨论时附原链接。贡献以 `main` 为目标，说明受影响的合同字段、行为和验证结果。

维护者整合两端贡献后，同步同一提交和合同物料，不用一端旧历史覆盖另一端新提交。消费端固定提交及合同版本并校验 `shared-manifest.json` 中的摘要，不能仅凭仓库地址或 `main` 判断版本一致。正式发布时，两端同名标签必须指向同一提交，发布附件也必须逐文件同哈希。

当前仍为 `1.0.0-rc.5` 提前设计及参考服务，没有正式云同步交付；不会随 Desktop、Browser 的应用 `1.0.0` 自动升级。GitHub Actions 只代表 GitHub 的验证记录；Gitee 的流水线与发布状态须独立核对，不把本地参考测试写成生产联合验收。
