# Dowel

## 文档地图

- `.agents/docs/`：AI 相关文档（调研、决策、设计、待解决问题等），不面向最终用户。
- [.agents/docs/DECISION-PRINCIPLES.md](.agents/docs/DECISION-PRINCIPLES.md)：项目级核心决策原则唯一事实源（`P01–P07`，遵循 `$grill-with-docs` 规范）；设计、拍板或向用户提问前必读。
- [.agents/docs/adr/README.md](.agents/docs/adr/README.md)：架构决策总览；动手前先在这里分清哪些 ADR 已生效、哪些仍是“已拍板待实现”（后者不代表当前代码行为），代码里的旧编号 `ADR 00XX` 也在这里查映射。
- [.agents/docs/02-consensus.md](.agents/docs/02-consensus.md)：项目定位、技术栈、路线图与当前 `main` 全局共识。
- [GLOSSARY.md](GLOSSARY.md)：面向用户与团队的产品术语表（只写已实现概念）。
- [DESIGN.md](DESIGN.md)：前端界面与交互设计规范。
- `docs/`：用户文档（安装、使用、配置等）。
- 路线图与待办看板：https://github.com/orgs/eimsound/projects/3
- 说明：[.agents/docs/05-implementation.md](.agents/docs/05-implementation.md) 仅作按时间记录的实现流水账，不作为现行规范源。

## 核心决策原则

本项目所有跨特性决策原则（当前 `P01–P07`）统一维护在 [.agents/docs/DECISION-PRINCIPLES.md](.agents/docs/DECISION-PRINCIPLES.md)（按 `$grill-with-docs` 格式管理，不在本文重复列举以避免漂移）。所有代理（包括日常开发/审查任务与 `$grill-with-docs` 访谈）在提出方案选项或向用户提问前，必须先阅读并严格遵守其中 `Status: validated` 的生效原则。

## 代理自治边界

开口向用户提问前，必须先过此过滤器，并对照 [.agents/docs/DECISION-PRINCIPLES.md](.agents/docs/DECISION-PRINCIPLES.md) 评估可逆性与原则对齐：命中 `validated` 原则且无冲突的局部可逆选择（Two-Way Door）直接自决；涉及不可逆的产品形态、公共契约或架构分叉（One-Way Door）提请用户拍板，并在方案中标明对应的 `[Pxx]` 对齐关系：

### 禁止询问用户（5 类，必须自决）

1. **既有共识、已生效 ADR 或 `validated` 决策原则已定死的底线**：直接遵守，零询问。
2. **明显的自相矛盾、漏采或 Bug**：直接按 Bug 修复。
3. **纯内部实现、数据结构、类型定义与重构细节**：按“最干净无债”自决并说明理由，用户随时可推翻。
4. **伪二选一**：一边明显符合原则，另一边只有“不改”或凑合。
5. **流程与文档琐事**：拆步、注释、是否新建 ADR 等，按 ADR 三门槛自判。

### 仅以下 3 类提请用户拍板

用白话 + 具体场景说明，每次只问真正有分叉的点，禁止夹带原则已锁定的问题（若与生效原则相关须标注 `[Pxx]`）：

1. **产品形态或交互入口取舍**：做不做、给不给面向用户的入口或限制。
2. **真实两难**：均符合既有公理且非 Bug 的权衡（安全 vs 便利、功能边界、用户心智）。
3. **跨模块、难逆转的重大架构路线分叉**。

## ADR 与文档防漂移治理

详细 ADR 状态总表与 `ADR 00XX` 映射以 [.agents/docs/adr/README.md](.agents/docs/adr/README.md) 为准：

- **文档不跑在代码前面**：`Pending Implementation` ADR 绝不代表当前 `main` 行为；[GLOSSARY.md](GLOSSARY.md)、`docs/`、`.agents/skills/pitfalls/` 与 [.agents/docs/02-consensus.md](.agents/docs/02-consensus.md) 只描述当前 `main` 已落地行为，须随实现 PR 一并更新并把对应 ADR 翻为 `Implemented`（或并入对应领域 ADR）。
- **只锁不变量、消除假一致**：ADR 只记原则、边界、取舍、被否决方案与重审触发条件，不记易变函数名、行号或审查过程；区分“用户拍板的产品边界与不变量”与“实现期不违背不变量即可优化的推荐工程方案”。
  - 涉及版本、验证、执行或协作的重大拍板前，须走一遍端到端闭环反例（`编辑 → 规范化 → 发布 → 升级/重检 → 执行 → 漂移 → 接手/回滚`）。
  - 关键不变量必须有自动化守门测试。
- **就地修订与三门槛**：修改决定时在原处改写或加删除线并注明来源，不在文末叠脚注；新决定同时满足三门槛（难逆转 + 无上下文看不懂 + 真实权衡）才入 ADR，且优先并入现有领域文件。
- **决策原则写入门禁（No Unapproved Writes）**：[.agents/docs/DECISION-PRINCIPLES.md](.agents/docs/DECISION-PRINCIPLES.md) 严禁未经批准擅自修改；任何新增、晋升（`hypothesis → validated`）、修订边界或退役条目，都必须在 `$grill-with-docs` 会话结束确认环节或经用户直接指令明确同意后才能落盘。
- **PR Review 门禁**：
  - 触及已有 ADR 领域的 PR，必须核对是否与 [.agents/docs/adr/README.md](.agents/docs/adr/README.md) 冲突；
  - 实现 `Pending` ADR 的 PR，必须同步翻状态并更新术语、用户与踩坑文档；
  - 推翻旧决定须就地修订旧文。
