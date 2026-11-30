# Decision Principles

项目级跨特性决策原则（从历次设计、评审与演进中提炼，供日常开发代理与 `$grill-with-docs` 共用；新增、晋升、修订与退役须经用户明确确认）。

## Active Principles

### P01: 真实引擎实测为唯一真相，零容忍概率不一致与启发式猜测

- **Status**: validated (evidence: 4)
- **Domain**: verification, dialect, architecture
- **When**: 设计或修改结构导入、表达式规范化、语义校验、迁移闭环验证、读回核对或风险分析逻辑时。
- **Rule**: 涉及数据库语义与正确性的判定必须交由真实目标引擎实例（或同版本影子库）实测并严格比对，零容忍概率不一致，拒绝以进程内替代/移植引擎或模拟器兜底、引入外部语法解析器、启发式猜测、词法/格式读回弱容忍或影子库特判后门替代真实引擎结果。
- **Trade-off**: 接受必须连接真实数据库实例、额外往返延迟与无可用影子库时直接报错的约束，换取跨方言与多版本零假一致及高置信度验证。
- **Unless**: 仅限两类窄边界：无独立服务端的嵌入式方言使用其运行时原生内置引擎（与目标库同一官方引擎实现的内存模式），以及仅做纯词法级语句切分与报错位置映射、绝不替代语义验证的扫描器；外置服务端方言永不放宽“真实数据库实例”边界。
- **Evidence**:
  - `2026-11-18`: 取消 PGlite 兜底并规定 PG/MySQL/MSSQL 影子库只能连接真实实例（无库即报错、测试改用 Testcontainers），仅无独立服务端的 SQLite 使用运行时内置 `node:sqlite` 内存库（[02-consensus.md](02-consensus.md) 4.4、5.1）。
  - `2026-11-22`: 四方言导入统一走真实影子库执行并读系统目录，放弃引入外部 SQL AST 解析器，仅保留自研词法语句切分器（[02-consensus.md](02-consensus.md) 4.6、5.4）。
  - `2026-11-27`: 移除 MySQL 读回比对中的表达式纯格式容忍，四方言统一严格零差异核对（PR #162，[ADR 07 第 7 节](adr/07-normalization-and-verification.md)）。
  - `2026-11-28`: 拒绝用 `sys.dm_exec_describe_first_result_set` 推测 SQL Server 计算列可空性，改用影子库临时列实测（PR #178，[ADR 08 第 2 节](adr/08-dialect-fidelity.md)）。

### P02: 公开发布前不背历史包袱，不考虑旧数据兼容

- **Status**: validated (evidence: 4)
- **Domain**: persistence, schema, protocol
- **When**: 演进平台存储结构、目标库迁移历史结构、内部同步协议、API 响应形态或验证/规范化语义时。
- **Rule**: 在项目首个公开版本发布前，直接按最干净的设计原地演进数据结构与协议，不编写存量升级路径、历史数据扫描自救、旧版协议兼容或为旧数据折中架构。
- **Trade-off**: 接受发版前开发与测试环境的本地数据需要重建或重检，换取零历史债与更简洁可靠的架构。
- **Unless**: 首个公开版本正式发布后，持久化历史格式的破坏性变更须递增格式版本号；事后无法补救的前向版本守卫（对未知新版本格式直接拒读）须自始保留。
- **Evidence**:
  - `2026-11-20`: 目标库历史表删除发版前的 `1 → 2` 升级路径，固定当前格式为 `format_version = 1` 并保留 `format_too_new` 前向拒绝检查（[02-consensus.md](02-consensus.md) 11.5、[05-implementation.md](05-implementation.md) P4c）。
  - `2026-11-24`: 链尾版本作废引入树状历史校验时不递增 `format_version`，直接沿用 `format_version = 1`（[ADR 02 第 4.3 节](adr/02-version-chain-and-recovery.md)）。
  - `2026-11-27`: MCP `batch` 响应直接收敛为单 `seq` 而不保留旧多 `seq` 兼容形态（PR #117，[ADR 06 第 9 节](adr/06-mcp-and-canvas-editing.md)）。
  - `2026-11-27`: 规范化与发布流水线不做存量数据扫描自救，接手与接入同步启用严格读回核对（[ADR 07 原则与影响](adr/07-normalization-and-verification.md)）。

### P03: 核心原则不开例外，宁可先收紧边界也不引入难收回的妥协

- **Status**: validated (evidence: 4)
- **Domain**: architecture, governance, boundaries
- **When**: 面对便利性诉求、外部限制或边缘场景，需要决定是否给既定核心不变式（如版本不可变、全链路验证门禁、单调权限/策略约束、安全边界）开特例或临时豁免时。
- **Rule**: 不为局部便利打破核心原则与不变式；在收紧与放宽之间优先先收紧边界，待真实重审触发条件出现后再按需评估放开，避免引入难以收回的妥协与长期债。
- **Trade-off**: 接受部分场景下需要用户补充配置或重新验证的摩擦，换取全链路语义一致、无特例漏洞与后续演进自由度。
- **Unless**: 仅当既有重审触发条件已实际发生，经端到端闭环反例核验并由用户明确拍板改变产品边界或不变量时，直接就地修订（refine）或退役（retire）对应原则本身；绝不在保留原则的同时在 ADR 中登记例外通道。
- **Evidence**:
  - `2026-11-21`: 接手与接入领先环境一律强制全链影子库闭环验证通过，拒绝“先恢复未验证版本、事后再补验证”的折中（[ADR 02 第 5 节](adr/02-version-chain-and-recovery.md)）。
  - `2026-11-23`: 托管库适配明确不做云厂商专有清空豁免，拒绝为兼容特定系统 schema 放宽非空库保护安全边界（[02-consensus.md](02-consensus.md) 4.4、[03-open-questions.md](03-open-questions.md) Q7）。
  - `2026-11-27`: 发布拒绝“无影子库先发未验证版本、事后再回填规范化”，坚持版本发布即不可变（Issue #132，[ADR 07 第 6 节](adr/07-normalization-and-verification.md)）。
  - `2026-11-27`: 执行与回滚统一按目标库完整版本号把关验证记录，紧急执行与 CI 令牌均不开绕过特例（[ADR 07 第 8 节](adr/07-normalization-and-verification.md)）。

### P04: 优先干净的数据结构与根治方案，拒绝打补丁凑合

- **Status**: validated (evidence: 4)
- **Domain**: architecture, data-model, engineering
- **When**: 在结构性根治方案（拆清正交字段、用数据结构天然守住不变量、收敛重复路径）与表面补丁（特判标记、比较层容错、写后重试修补）之间权衡设计时。
- **Rule**: 优先选用在数据结构与算法层面直接表达语义并根治问题的干净方案；明显更优且无硬伤的内部实现由代理直接设计落地，不把凑合打补丁的伪方案抛给用户选择。
- **Trade-off**: 接受短期内重构数据模型、拆清字段语义或收敛调用链的工程量，换取长期低复杂度、更少边界分支与零结构性债。
- **Unless**: 根治方案触及跨模块、难逆转的外部产品形态或协议分叉，此时须先提请用户拍板。
- **Evidence**:
  - `2026-11-20`: 审批流程采用“每层仅存本层追加环节、按层序拼接”的数据结构，从结构上天然保证下级无法放宽上级（[ADR 03 第 1.2 节](adr/03-execution-governance.md)）。
  - `2026-11-27`: 放弃在编辑期防抖规范化上叠补丁，根治改为编辑期零影子库 I/O 的按需 `flush` 与黄金基线（PR #118，[ADR 07 第 1、2 节](adr/07-normalization-and-verification.md)）。
  - `2026-11-28`: 将 SQL Server 持久化计算列的显式 `notNull` 与引擎推断非空 `inferredNotNull` 拆成两个正交字段根治回写污染（PR #178，[ADR 08 第 2 节](adr/08-dialect-fidelity.md)）。
  - `2026-11-28`: 多版本读回差异方案采用独立增量差异表 `version_engine_diffs` 而非回写已冻结父版本行（已拍板待实现 / Pending Implementation，Issue #201，[ADR 09](adr/09-per-version-readback-truth.md)）。

### P05: 逻辑自相矛盾与系统遗漏一律按 Bug 直接修复，不包装成产品选项

- **Status**: validated (evidence: 4)
- **Domain**: correctness, api, maintenance
- **When**: 发现同一能力在不同入口行为冲突、系统目录或依赖追踪漏采，或错误码与既定契约自相矛盾时。
- **Rule**: 凡属逻辑自相矛盾、跨入口口径不一致或状态/依赖遗漏的问题，一律按 Bug 直接修复并补齐自动化守门测试，绝不包装成“保持现状 vs 修复”的产品选项或配置开关。
- **Trade-off**: 接受直接修正既有偏差行为的短期改动成本，换取产品行为自洽、减少低价值提问打扰与消除隐性故障面。
- **Unless**: 差异源自明确拍板的产品边界、均符合既有原则的真实两难权衡，或刻意不做的能力范围。
- **Evidence**:
  - `2026-11-27`: 补齐待规范化判定中对多级分区根表列上下文、同名列重排与不透明对象传递依赖的漏采（PR #138，[ADR 07 第 3 节](adr/07-normalization-and-verification.md)）。
  - `2026-11-28`: 统一 SQLite 无类型列在模型、规范化与快照读回三处互相冲突的口径，并停止折叠不等价类型别名（PR #176，[ADR 08 第 1 节](adr/08-dialect-fidelity.md)）。
  - `2026-11-28`: 修复选影期间项目被删误报 `422` 而非 `404` 的接口契约冲突（PR #203，[ADR 07 第 10 节](adr/07-normalization-and-verification.md)）。
  - `2026-11-28`: 对齐迁移预览验证（Web 与 MCP）与发布验证的冻结脚本、完整版本号分组及 `no_matching_shadow` 返回契约（PR #209，[ADR 07 第 7 节](adr/07-normalization-and-verification.md)）。

### P06: 安全优先，绝不静默执行破坏性或改变线上运行态数据的操作

- **Status**: validated (evidence: 4)
- **Domain**: safety, execution, security
- **When**: 设计 DDL 迁移生成、自动执行通道、默认影子库策略、出站访问控制或覆盖式恢复等涉及线上运行态与数据安全的行为时。
- **Rule**: 严禁静默发射会重置线上运行态状态或导致数据丢失的语句，严禁自动触发破坏性回滚或隐式侵扰生产实例；高危操作默认禁用或拦截，必须保留给人工在清晰预览与门禁下显式触发。
- **Trade-off**: 接受生产环境配置与高危变更操作步骤增多、自动化便利性受限，换取线上业务数据安全与零静默事故。
- **Unless**: 破坏性或改变线上运行态的操作必须源自用户的显式意图（主动编写、显式操作或勾选放行），并在清晰差异预览下完成二次确认；执行审批与紧急执行门禁只能叠加在显式意图之上，绝不能替代显式意图或为隐式/静默生成的破坏性语句背书。
- **Evidence**:
  - `2026-11-18`: 生产环境默认禁用同实例影子库，需显式同意或改配独立验证实例（[02-consensus.md](02-consensus.md) 4.4、[03-open-questions.md](03-open-questions.md) Q7）。
  - `2026-11-20`: CI 令牌执行接口锁定仅允许向前升级（`direction: 'up'`），禁止流水线静默触发可能伴随 `DROP` 的回滚（[ADR 05 第 3 节](adr/05-ci-tokens-and-api.md)）。
  - `2026-11-24`: MCP 令牌划定硬安全边界，绝不连接目标库，也不开放发布、执行、回滚或覆盖式恢复画布历史等高危写操作（[ADR 06 第 4、12 节](adr/06-mcp-and-canvas-editing.md)）。
  - `2026-11-27`: 修复 PG 序列默认值迁移时只发射 `START WITH`，拒绝静默发射会重置线上序列计数器的 `RESTART`（PR #172，Issue #168）。

### P07: 最小概念、直白人话、按门槛克制写文档

- **Status**: validated (evidence: 3)
- **Domain**: ux, terminology, documentation
- **When**: 命名产品概念与界面文案、维护术语表与规范文档，或决定是否新建架构决策记录与拆分概念层级时。
- **Rule**: 保持最小概念集合，使用直白人话，拒绝生造怪词与未解释的内部缩写；内部实现概念不进入面向用户的术语表；规范文档坚持单一事实源并按三门槛（难逆转、无上下文看不懂、真实权衡）克制写入 ADR。
- **Trade-off**: 接受在命名推敲与文档归口上多花前期精力、不在多处重复铺陈背景，换取极低的用户心智负担与长期可控的文档防漂移成本。
- **Unless**: 数据库引擎自身的行业标准专有名词与关键字按原词保留，面向用户的领域术语统一维护在项目术语表中。
- **Evidence**:
  - `2026-11-19`: 实例内只保留单层“组”概念，否决“组织 + 团队”双层冗余抽象，并在 [GLOSSARY.md](../../GLOSSARY.md) 明确避用词列表（[ADR 01 第 1 节](adr/01-org-and-deployment.md)）。
  - `2026-11-29`: 将 20 份按时间追加的零散 ADR 合并重构为 9 份按领域归口的规范文档，确立三门槛准入、只锁不变量与就地修订治理（PR #214，[adr/README.md](adr/README.md)）。
  - `2026-11-30`: 将跨会话决策原则、自治边界与防漂移门禁固化为单一事实源，停止在多份文档里重复维护过时摘要（PR #215，[AGENTS.md](../../AGENTS.md)）。

## Superseded / Retired

（暂无）
