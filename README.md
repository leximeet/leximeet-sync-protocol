# LexiMeet 云端 Sync API（LMSP）

[GitHub](https://github.com/leximeet/leximeet-sync-protocol) · [Gitee](https://gitee.com/leximeet/leximeet-sync-protocol) · [参与维护](CONTRIBUTING.md)

GitHub 与 Gitee 是平级的源码、文档和贡献入口。合同版本、Schema 和参考实现保持一致；仓库托管不代表已部署云服务。

**目标 API 1.0.0，当前 1.0.0-rc.5 合同基线。** 提前稳定应用 2.0.0 的跨设备同步设计；不作为 Browser、Desktop、LMCP 首次 1.0.0 发布门槛。正式版本须等待真实云端与两个独立客户端验收。

独立插件拥有自己的工作区；连接插件封存独立资料，不导入、不合并，退出自己的账号并停止云同步，使用 Desktop 唯一活动业务真源。宿主反向能力可选。LMCP 负责本机融合，LMSP 负责独立设备同步。保留业务合同，消费端只需 DTO/适配器，不依赖协议运行时、另一端源码或消息中间件。

<!-- leximeet-diagram: figure-b335630551-01 -->
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/rendered/figure-b335630551-01.dark.svg">
  <img src="docs/diagrams/rendered/figure-b335630551-01.light.svg" alt="本节流程与关系图，明暗主题自适应">
</picture>

<details>
<summary>查看和编辑 Mermaid 源码</summary>

[图源文件](docs/diagrams/figure-b335630551-01.mmd)

```mermaid
flowchart LR
  B[独立 Browser] -.->|"应用 2.0.0 HTTPS Sync"| C[Cloud]
  D[Desktop 与 Core] -.->|"应用 2.0.0 HTTPS Sync"| C
  P[连接 Browser] <-->|首次 1.0.0 双向 LMCP| D
```

</details>
<!-- /leximeet-diagram -->

正式 1.0.0 尚未发布：预发布实现可直接覆盖，隔离测试资料可重建，不要求旧库迁移。正式 1.0.0 发布后开始保护用户资料和已发布合同；应用 2.0.0 首次云同步须保留正式 1.0.0 的学习记录。

## 阅读顺序

先读[设计导读](docs/设计导读.md)，用两台独立设备的例子理解事件、分数、FSRS、冲突和资源缺失；再按以下顺序进入完整合同。

1. [运行形态与同步边界](docs/运行形态与同步边界.md)
2. [版本范围与迭代](docs/兼容与迭代.md)
3. [共享数据模型](docs/共享数据模型.md)
4. [同步流程](docs/同步流程.md)
5. [学习事件与合并](docs/学习事件与合并.md)
6. [接口规范](docs/接口规范.md)
7. [实现与验收](docs/实现与验收.md)

图解阅读：[设计导读](docs/设计导读.md) · [规范图解手册](docs/图解手册.md)。

机器合同：[OpenAPI](openapi.json)、[同步 Schema](schemas/sync-api.v1.schema.json)、[共享模型](schemas/domain.v1.schema.json)、[结构样例](fixtures/contracts.json)、[版本元数据](contract.json)。

实施入口：[首期实施方案](docs/首期实施方案.md) · [本机联调服务](docs/本机联调服务.md) · [容量规划](docs/容量规划.md)。

## 本地验证

```sh
npm ci --ignore-scripts
npm run verify
```

需要 Node.js 22.13+。验证包括合同、参考学习行为及使用临时数据库的本机 HTTP/SQLite 集成；不操作个人资料，不代表真实客户端与生产 Java/MySQL 联合验收。全部本地验证与联调服务统一要求 Node.js 22.13+。`private:true`：不发布 npm SDK，Ajv 仅为开发验证依赖。

## 参考与致谢

公共结构来自 leximeet-dictionary（[GitHub](https://github.com/leximeet/leximeet-dictionary) · [Gitee](https://gitee.com/leximeet/leximeet-dictionary)），学习业务与向量来源于 Desktop Core（[GitHub](https://github.com/leximeet/leximeet-desktop-core) · [Gitee](https://gitee.com/leximeet/leximeet-desktop-core)）。感谢 [Chrome Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)、[JSON Schema](https://json-schema.org/draft/2020-12)、[OpenAPI](https://spec.openapis.org/oas/v3.1.1.html)、[Ajv](https://ajv.js.org/) 及 [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785)。词遇自有代码与文档采用 [AGPL-3.0-only](LICENSE)，详见[许可边界](docs/许可证.md)。

统一文档源：[GitHub](https://github.com/leximeet/leximeet.github.io/tree/main/docs) · [Gitee](https://gitee.com/leximeet/leximeet.github.io/tree/main/docs) · [许可范围](docs/许可证.md)
