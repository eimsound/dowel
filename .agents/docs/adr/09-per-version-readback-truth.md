# 多数据库版本的读回真相：按完整版本号记录增量读回差异

- **状态**：已作废（Superseded）
- **取代者**：[07-normalization-and-verification.md](07-normalization-and-verification.md) 第 1、6～8 节、[02-version-chain-and-recovery.md](02-version-chain-and-recovery.md) 第 2、5 节

Issue #201 已完整实现，本文确立的全部产品边界、不变量、存储策略与多版本接手验证规则已并入 [07-normalization-and-verification.md](07-normalization-and-verification.md)（第 1 节 SQL Server 选影分组、第 6～8 节外部影子库闭环门禁 / `version_engine_diffs` / 双向采集 / `effectiveModel` / 透明展示 / SQLite 严格读回）与 [02-version-chain-and-recovery.md](02-version-chain-and-recovery.md)（第 2 节目标库 `engine_version` & `version_diff` 列与多环境无冲突聚合、第 5 节接手与接入多完整版本验证）。请直接阅读上述两份领域 ADR。
