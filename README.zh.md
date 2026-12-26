# Dowel

[English](README.md) | 简体中文

> [!WARNING]
> **本项目目前处于弃用状态，不再主动维护。**
> 如果你对 Dowel 感兴趣（使用、fork 或有意接手维护），欢迎通过 [GitHub Issues](https://github.com/eimsound/dowel/issues) 联系我。

Dowel 是一个开源、可自托管、支持多人实时协作的数据库 schema 建模与迁移平台，目标库支持 PostgreSQL（15–19）、SQLite、MySQL（8.4 / 9.7）与 SQL Server（2019 / 2022 / 2025）。

## 核心能力

- **基于稳定对象 ID 生成迁移**：每个表、列、约束和索引都有独立 ID。改表名或列名会生成 `RENAME`（SQL Server 为 `sp_rename`），推导的约束名、索引名和表达式引用也会跟着更新。
- **影子库闭环验证与实测风险**：发布版本时会冻结 `up` 和 `down` 脚本，在影子库先跑升级核对是否与目标版本一致，再跑回滚核对是否回到起点；同时实测锁类型、整表重写、全表扫描和 MySQL DDL 算法（`INSTANT` / `INPLACE` / `COPY`）。
- **多方言与版本感知检查**：按项目全部环境的最低目标主版本做静态检查。多版本环境混部时，按完整数据库版本号分别验证、分别把关执行。
- **托管执行、漂移检测与可接手历史**：目标库里的 `dowel` schema（SQLite / MySQL 为 `dowel_` 前缀表）保存完整模型与冻结脚本。支持预演、非事务或隐式提交 DDL 断点续跑、漂移修复脚本和“标记为已执行”；即使平台库丢失，也能从目标库恢复整条版本链。
- **协作治理与自动化**：包含实例 → 组 → 项目 → 环境四层只收紧不放宽的执行策略、多环节审批、紧急执行、组级 Webhook（通用 JSON、钉钉、飞书、企业微信、Slack）、只读加向前执行的 CI HTTP API 与 [`actions/execute`](actions/execute/README.md)，以及供外部 AI 编程助手接入的无状态 MCP 服务（`POST /api/mcp`）。
- **单容器与无 Redis 高可用**：默认用内置 SQLite 作为平台库，单容器即可启动；把 `DOWEL_DB` 换成外部 PostgreSQL 即可启动多个无状态副本多活部署，不需要 Redis。

## 工作流

```mermaid
flowchart LR
  A["画布建模<br/>（稳定 ID + 实时协作）"] --> B["发布版本<br/>（冻结 up / down SQL）"]
  B --> C["影子库验证<br/>（一致性 + 锁与重写风险）"]
  C --> D["审批或 CI 令牌<br/>（四层策略把关）"]
  D --> E["执行与漂移检测<br/>（dowel 历史表 + 可接手）"]
```

## 支持的数据库

| 方言       | 版本                  | 影子库                                  | 历史表位置                 | 默认原子 DDL                     |
| ---------- | --------------------- | --------------------------------------- | -------------------------- | -------------------------------- |
| PostgreSQL | 15, 16, 17, 18, 19    | 独立连接串，或同实例 `{database}_dowel` | `dowel` schema（5 张表）   | 是（`CONCURRENTLY` 等除外）      |
| SQLite     | Node 26 `node:sqlite` | 内置进程内 `:memory:`                   | `dowel_` 前缀（5 张表）    | 是（外键 pragma、`VACUUM` 除外） |
| MySQL      | 8.4 (LTS), 9.7        | 独立连接串，或同实例 `{database}_dowel` | `dowel_` 前缀（5 张表）    | 否（DDL 隐式提交）               |
| SQL Server | 2019, 2022, 2025      | 独立连接串，或同实例 `{database}_dowel` | `[dowel]` schema（5 张表） | 是（`SET XACT_ABORT ON`）        |

方言侧还支持 PostgreSQL 分区表编辑（`RANGE`、`LIST`、`HASH`）、`serial` 简写展开与 SQLite 12 步表重建。完整能力矩阵和限制见[多方言与版本支持](docs/zh/dialects.md)。

## 快速开始

1. 修改 [docker-compose.yml](docker-compose.yml) 中的 `DOWEL_SECRET`，改成至少 16 个字符的随机字符串。它用于加密数据库连接串、OIDC 密钥和 Webhook 凭证，保存环境或密钥后不要再改。

2. 启动服务：

   ```sh
   docker compose up -d
   ```

3. 打开 <http://localhost:4600>，用 `admin` 登录（可通过 `DOWEL_ADMIN_USERNAME` 修改）。
   - 如果启动前没有预设密码，首次启动会在 `dowel-data` 数据卷下生成一次性密码文件 `initial-admin-password`（权限 `0600`，容器内路径 `/data/initial-admin-password`，具体路径见启动日志）。登录后会被要求改密，改完文件自动删除。
   - 也可以在启动前通过 `DOWEL_ADMIN_PASSWORD_FILE` 或 `DOWEL_ADMIN_PASSWORD` 预设初始密码（两项互斥）。

创建首个项目、验证迁移和执行到目标库的完整步骤见[上手指南](docs/zh/getting-started.md)。

## 范围与限制

- **无独立命令行工具**：CI 流水线直接调用 HTTP API，或使用仓库内置的 [`actions/execute`](actions/execute/README.md) 脚本与复合 Action。
- **无模型分支与语义合并**：用链尾版本作废和画布复制粘贴替代。
- **无浏览器离线 IndexedDB 模式**：建模需要连接运行中的服务端。
- **不内置 LLM**：外部编程助手（Claude Code、Cursor、VS Code）通过内置 [MCP 服务](docs/zh/mcp.md)接入；发布版本、执行迁移和恢复画布历史始终由人在界面或受控 CI 流程里触发。

## 文档

在线文档：[English](https://eimsound.github.io/dowel/) | [简体中文](https://eimsound.github.io/dowel/zh/)

| 文档                                                | 内容                                                     |
| --------------------------------------------------- | -------------------------------------------------------- |
| [文档首页](docs/zh/index.md)                        | 产品概览、核心工作流与角色入口                           |
| [上手指南](docs/zh/getting-started.md)              | 启动服务、四步向导、发布、验证与执行                     |
| [部署与配置](docs/zh/deployment.md)                 | Docker Compose、源码构建、环境变量、外部 PG HA、反向代理 |
| [账户、OIDC 与权限](docs/zh/accounts-and-access.md) | 用户、邀请、Google / GitLab / 通用 OIDC、组授权、审计    |
| [建模、版本与画布历史](docs/zh/modeling.md)         | 稳定 ID、导入、影子库边界、实时协作、分区表与风险分析    |
| [多方言与版本支持](docs/zh/dialects.md)             | 能力矩阵、版本静态检查与各方言限制                       |
| [接手现有项目与灾难恢复](docs/zh/takeover.md)       | 从目标库历史恢复版本链与多环境合并                       |
| [执行迁移、回滚与漂移](docs/zh/execution.md)        | 预演、认领、`dowel` 历史表、断点续跑与漂移修复           |
| [执行策略与执行者](docs/zh/execution-policy.md)     | 四层策略合并、特权操作、超时与执行者授权                 |
| [执行申请与审批](docs/zh/approvals.md)              | 多环节审批、四眼原则、绑定失效与紧急执行                 |
| [组级 Webhook](docs/zh/webhooks.md)                 | 报文格式、HMAC 签名、SSRF 限制与重试队列                 |
| [CI HTTP API](docs/zh/api.md)                       | 令牌权限边界、只读与执行端点、错误码表                   |
| [CI 流水线集成](docs/zh/ci-action.md)               | GitHub / Gitea / Forgejo / GHES Action 与 `run.sh` 用法  |
| [AI 编程助手（MCP）](docs/zh/mcp.md)                | 个人 MCP 令牌、权限边界、客户端配置与工具清单            |
| [术语表](docs/zh/glossary.md)                       | 核心概念与术语说明（与 [GLOSSARY.md](GLOSSARY.md) 对齐） |

## 本地开发

`.tool-versions` 固定运行时为 `node 26.13.0` 与 `pnpm 12.21.0`。

```sh
pnpm install      # 安装工作区依赖
pnpm dev          # 启动服务端（4600，经 @dowel/source 直读源码）与前端（5173）
pnpm check        # 运行 Oxlint、Oxfmt 检查、tsc --noEmit 与 Vitest
pnpm build        # 使用 tsdown 构建包与服务端，并用 Vite 构建前端
pnpm start        # 以生产产物启动服务端（http://localhost:4600）
pnpm e2e          # 运行 Playwright 端到端测试
pnpm docs:dev     # 本地预览英文文档（http://localhost:8000）
pnpm docs:dev:zh  # 本地预览中文文档（http://localhost:8000）
pnpm docs:build   # 严格构建中英双语文档到 docs/site/
```

本地文档命令需要安装 [`uv`](https://docs.astral.sh/uv/)（内部通过 `uvx zensical==0.1.3` 运行，不需要创建虚拟环境）。

### 目录结构

```text
apps/
  server/      HTTP API、WebSocket 协作、MCP 端点、调度与平台库
  web/         前端画布、版本视图、审批与管理界面
packages/
  api/         共享 API 契约与类型定义
  core/        schema 模型、稳定对象 ID、编辑、剪贴板与诊断
  engines/     PostgreSQL、SQLite、MySQL、SQL Server 规划器与内省器
  executor/    预演、认领、执行、断点续跑与漂移比对
  sync/        实时协作协议与房间状态
  verifier/    影子库闭环验证与风险实测
actions/
  execute/     无第三方依赖的 bash/curl 复合 Action 与独立 run.sh
docs/          中英双语文档源码
```

## 协议

[MIT](LICENSE)
