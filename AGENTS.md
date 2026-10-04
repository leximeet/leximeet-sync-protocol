# 契约仓库约定

- 中文说明与注释；不读 docs/.chat，只在 main 工作，禁止 push / PR。
- 当前为 1.0.0-rc.4 合同基线；首次 1.0.0 发布 Browser、Desktop、LMCP，Core 随 Desktop；LMSP 提前设计、用于应用 2.0.0，不作为首次发布门槛。
- 冻结设计不等于消费端已实现或已联合验收。学习规则、API、Dictionary 和应用版本分别管理。
- 完整共享模型/学习规则以 Sync 仓为维护源；LMCP 仅保存 reading-domain 同哈希子集，不复制学习 profile；无运行时跨仓依赖。
- Schema、语义、样例、OpenAPI、方法表与文档一致；运行 npm run verify，不放宽断言修绿。
- 公开仓库只存结果型开发者规范；分析过程与备份留工作区 docs/opensource/maintenance。
- 更新 CHANGELOG、中文 git-commit-message.txt，明确暂存自己的路径并实际本地提交。
- 正式 1.0.0 前不兼容 0.x/rc 测试数据，不引入旧库转换、legacy 实体或兼容占位；隔离测试可重建。正式 1.0.0 后的资料必须由升级与首次云同步完整保留。

- 连接 Browser 封存独立资料、不导入不合并；自己的账号退出、云任务停止；连接期间只经 Desktop 查询与采集。
