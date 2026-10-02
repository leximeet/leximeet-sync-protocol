# 维护规范

结果型架构、字段、样例和行为规则在本仓维护；过程讨论与测试备份不进入公开仓库。

变更方法、字段或行为时，同步更新 Schema、方法表/OpenAPI、样例、参考测试和文档。先明确版本范围，预发布可调整旧候选，正式发布后按兼容政策处理。

完整领域模型和学习规则由 LMSP 维护，LMCP 只复制生成的 reading-domain 快照。使用 LMSP 的 npm run shared:generate 导出；复制后核对同哈希，不能分别手改成两套语义。

运行 npm ci --ignore-scripts、npm run verify。LMCP 规范修改后先运行 npm run contract:generate 更新交付摘要。结构和参考模型检查通过不表示真实消费端已通过联调。

更新 CHANGELOG 和中文 git-commit-message.txt。本文不授权推送或发布；按维护者确认的发布流程执行。
