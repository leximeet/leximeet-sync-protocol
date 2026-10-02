# 贡献与本地验证

先阅读 [版本与兼容](docs/兼容与迭代.md) 和 [实现与验收](docs/实现与验收.md)。业务合同优先于框架和内部数据库形状，公开文档使用中文，标识符使用稳定英文。

```sh
npm ci --ignore-scripts
npm run verify
```

需要 Node.js 22.12+。开发依赖只用于验证，不是消费端运行时依赖；未提供服务、SDK 或生产同步引擎。修改共享模型时同步本机仓快照并核对 shared-manifest.json；修改结果必须更新正反样例、参考行为、CHANGELOG。新增规则不可沿用原 profile 名称改变语义。

不要提交账号、token、个人学习记录、绝对私有路径、过程讨论、截图证据或恢复归档。真实联合测试使用独立资料与进程；通过本仓测试不能替代 Native Host、IndexedDB/SQLite/MySQL 事务和 UI 验收。
