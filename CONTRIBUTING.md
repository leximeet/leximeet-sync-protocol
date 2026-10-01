# 维护合同

先阅读 [兼容与迭代](docs/兼容与迭代.md)。修改必须同时更新机器 Schema、语义说明、正反样例和 CHANGELOG；新增能力需要真实消费端测试。共享模型先在 Sync 仓修改，再同步同哈希快照到本机仓。运行 `npm ci --ignore-scripts` 和 `npm run verify`。参考测试不代替真实集成验收，不能放宽 Schema 使旧无效数据悄悄合法。禁止在公开记录放私人语境、凭据、本地历史或部署内部信息。

本地提交前提供中文 git-commit-message.txt；提交显式路径，禁止提交 node_modules 或个人测试库。发布、推送、PR 均需仓库所有者明确授权。
