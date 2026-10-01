# LexiMeet 云端 Sync API

供 Desktop 和独立运行的浏览器插件同步个人资料的 HTTPS API 合同。接口目标版本 **1.0.0**，当前发布状态 **1.0.0-rc.1 设计候选**。仓库名称保留 `leximeet-sync-protocol`；不提供通用同步引擎或要求消费端安装协议 SDK。

接口固定九个 HTTP 操作、八类共享实体和可恢复的 push/pull 语义。Dictionary 0.0.3 公共词卡由客户端资源提供，云端同步稳定身份、个人覆盖、唯一计划与原始事实。FSRS 卡片、统计和有效词库由事实派生。

```mermaid
flowchart TB
  D[Desktop 本地业务数据库] --> DO[Desktop outbox 与远端影子]
  B[独立插件本地数据库] --> BO[插件 outbox 与远端影子]
  DO --> API[HTTPS Sync API]
  BO --> API
  API --> Auth[账号与工作区权限验证]
  Auth --> Store[实体与不可变事实]
  Store --> Log[同事务变更日志和回执]
  Log --> DO
  Log --> BO
```

## 阅读顺序

| 文档 | 解决的问题 |
| --- | --- |
| [共享数据模型](docs/共享数据模型.md) | 单词身份、计划、事实、删除、算法边界 |
| [接口规范](docs/接口规范.md) | 九个端点、请求响应、参数、错误、预算 |
| [同步流程](docs/同步流程.md) | 首次快照、增量、冲突、ACK 丢失和全量恢复 |
| [兼容与迭代](docs/兼容与迭代.md) | 能力协商、旧版本保护和主版本迁移 |
| [实现与验收](docs/实现与验收.md) | 三端职责、测试和正式稳定门槛 |

机器入口：[OpenAPI 3.1.1](openapi.json)、[请求响应 Schema](schemas/sync-api.v1.schema.json)、[共享实体 Schema](schemas/domain.v1.schema.json)、[结构样例](fixtures/contracts.json)、[算法 profile](profiles/fsrs6-v1.json)。Schema 的 `$id` 是标识符，验证器在本地登记引用，不访问这些 URL。

## 本地验证

需要 Node.js 22.12 或更高版本：

```sh
npm ci --ignore-scripts
npm run verify
```

验证依赖只服务于本仓 CI，不是 Desktop、插件或云端运行时依赖。测试隔离于内存与本仓样例，不访问个人数据库或云账号。绿灯证明结构和参考语义可校验；提供端 HTTP 路由、事务、认证以及真实三端互通仍需单独实现和验收。

消费端固定合同版本，将 JSON Schema/OpenAPI 作为 DTO 和测试依据；按文档写本地存储、outbox 和云适配器。`private: true` 表示当前不发布 npm SDK。

## 参考与致谢

公共词条来自 [leximeet-dictionary](https://github.com/leximeet/leximeet-dictionary)。API 描述依据 [OpenAPI 3.1.1 官方规范](https://spec.openapis.org/oas/v3.1.1.html)，数据结构采用 [JSON Schema 2020-12](https://json-schema.org/draft/2020-12)、[Ajv](https://ajv.js.org/json-schema.html)。稳定摘要依据 [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785)。相关开源资源与实现的许可须由消费端遵守；本仓许可见 [LICENSE](LICENSE)。
