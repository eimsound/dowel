# 序列起始值与范围收紧（PostgreSQL / SQL Server）：绝不静默 RESTART，越界与 SQL Server 起点变化规划期拦截

- **状态**：**已拍板待实现（Pending Implementation — Issue #217、#173，尚不代表当前 main 代码行为）**
- **领域 / 范围**：PostgreSQL 与 SQL Server 序列（`sequence`）**同类型 `ALTER SEQUENCE` 选项变更**的迁移规划边界、边界收紧越界拦截，以及与严格读回核对（[07-normalization-and-verification.md](07-normalization-and-verification.md) 第 7 节）的配合（不含 SQL Server 序列数据类型 `type` 变更）
- **合并自**：2026-11-30 拍板会话（Issue #217、#173）；实现合入后并入 [08-dialect-fidelity.md](08-dialect-fidelity.md)
- **重审触发条件**：实际业务中频繁出现需要在目标库原地重置序列起点或跨起始值收紧范围的强诉求；因其他高阶迁移场景（如 SQL Server 原地改 `IDENTITY`、加非空列前数据回填）决定统一引入“发布前编辑待冻结迁移脚本”能力；或 Issue #224 对 SQL Server 序列修改数据类型（`type`）静默重建路径完成 `P06` 拍板后需统一收敛规则

> **治理说明**：本文是已拍板、尚未实现的决定。在 `#217` / `#173` 实现 PR 合入之前，本文不代表当前 `main` 代码行为；`GLOSSARY.md`、`docs/`、`pitfalls/` 与 [02-consensus.md](../02-consensus.md) 只描述当前已落地行为，随实现 PR 一并更新并将本文并入 [08-dialect-fidelity.md](08-dialect-fidelity.md)。

## 背景

实测 SQL Server 2022 引擎语义确认：

1. `ALTER SEQUENCE` 不支持 `START WITH` 子句（直接报错 `Msg 11710`），原地修改起始值只有 `ALTER SEQUENCE ... RESTART WITH <常量>`。
2. `RESTART WITH <常量>` 将运行态重置与目录元数据修改强绑定：既立即重置目标库当前计数器 `current_value`，又同时改写 `sys.sequences.start_value`（Dowel 快照读回据此还原序列的 `start` 字段）。不带 `RESTART` 的 `ALTER SEQUENCE` 既不动 `current_value` 也不改 `start_value`。
3. 升序序列收紧 `MINVALUE` 大于库内 `start_value`（或降序 `MAXVALUE` 小于 `start_value`）时，即使 `current_value` 已落在新区间内，SQL Server 仍直接报错 `Msg 11703`，除非同句附带 `RESTART WITH`。
4. PostgreSQL 的 `ALTER SEQUENCE` 支持只改目录 `seqstart` 不动当前值的 `START WITH`，但当新 `[min, max]` 排除旧的有效起始值时，全新/空闲序列（包括影子库）仍会因旧 `last_value` 越界报错（Issue #173）。

## 原则

- 遵循 `P01`（真实引擎实测与严格读回核对，不因运行态耦合而在读回中忽略 `start_value` 或给影子库加特判）。
- 遵循 `P03` 与 `P06`（严禁静默发射改变目标库运行态计数器的 `RESTART` 或静默删除重建序列；优先保持硬边界）。
- 遵循 `P07`（保持最小概念集合，不为极窄场景增设特化开关）。

## 决定（用户拍板的产品边界与不变量）

1. **绝不静默生成 `RESTART`（适用于同类型 `ALTER SEQUENCE` 选项变更）**：
   - 无论是 PostgreSQL 还是 SQL Server，规划器在同类型 `ALTER SEQUENCE` 时永远不自动输出 `RESTART` 或 `RESTART WITH`；也不因起始值变化而静默改走 `DROP SEQUENCE + CREATE SEQUENCE`。
   - **明确不含 SQL Server 序列数据类型（`type`）变更**：因 SQL Server 不允许 `ALTER SEQUENCE` 修改数据类型（`Msg 11711`），现行实现中 `type` 变更仍沿用既有先删后建重建路径（`DROP SEQUENCE + CREATE SEQUENCE`），且其判定优先于本 ADR 的同类型 `ALTER SEQUENCE` 校验（不落入决定 2，即使 `start` 为空导致新类型默认边界与默认起点变化亦如此）。该路径同样会重置线上计数器并拆建引用默认约束，已另立 Issue #224 单独评估 `P06` 边界（画布侧受限属性约束见 #220）。
2. **SQL Server 同类型序列选项变更边界（Issue #217）**：
   - 在序列 `type` 未变化的前提下，当有效起始值（显式 `start`，或 `start` 为空时由递增方向与有效边界推导出的默认起点）前后一致，且落在目标有效 `[min, max]` 区间内时，规划器输出不含 `RESTART` 的 `ALTER SEQUENCE`，安全更新 `INCREMENT BY`、`MINVALUE`、`MAXVALUE`、`CYCLE`、`CACHE` 等选项并通过严格读回核对。规划期仅校验有效起始值；若线上运行态 `current_value` 落在新收紧的 `[min, max]` 区间外，执行时数据库引擎仍会显式报错失败（绝不静默重置）。
   - 在序列 `type` 未变化的前提下，当有效起始值发生变化（含显式修改 `start`、以及 `start` 为空时放宽边界或反转递增方向导致默认起点偏移）或目标区间排除原有效起始值时，规划器直接抛出 `PlanError` 拒绝，并给出清晰操作指引（例如：仅放宽边界不想改变起点时，请显式保留原 `start` 值；确需改变起始值或跨起始值收紧范围时，请手动新建或删除重建序列）。
3. **PostgreSQL 跨原起点收紧边界（Issue #173）**：
   - 保持现有只输出 `START WITH`、绝不自动输出 `RESTART` 的语义。
   - 当目标有效 `[min, max]` 区间排除原有效起始值（在全新空闲序列及影子库上必然因 `last_value` 越界失败）时，规划器直接抛出 `PlanError` 并给出明确操作指引，不再延迟到影子库验证阶段暴露底层引擎报错（同理，若原有效起始值通过规划校验但线上运行态 `last_value` 落在新区间外，执行时引擎仍会显式报错而非静默重置）。
4. **不新增特化重置开关，不开放发布前手改脚本入口**：
   - 明确接受端到端漂移闭环后果（对应 [02-version-chain-and-recovery.md](02-version-chain-and-recovery.md) 第 3 节）：若执行者绕过 Dowel 在 SQL Server 目标库手工执行 `ALTER SEQUENCE ... RESTART WITH` 改写了 `sys.sequences.start_value` 引发漂移，两个漂移出口与 `mark` 均会被挡住：
     - 出口 1（保留修改 → 导入工作副本 → 发布）：发布阶段规划迁移时因有效起始值变化被 `PlanError` 拦截；
     - 出口 2（放弃修改 → 漂移修复脚本）：修复脚本同样执行 `plan(线上结构, 当前版本模型)`，在决定 1 禁止生成 `RESTART WITH` 与决定 2 拦截起点变化的约束下同样抛出 `PlanError`（执行器将其归为 `unresolvable` / 需要手工处理，无法自动生成修复脚本）；
     - 标记为已执行（`mark`）：硬性要求目标库快照与目标版本模型严格相等，同样无法通过。
   - 此时操作者必须在 Dowel 之外直接连目标库手工还原（执行手工 `RESTART WITH <原 start_value>`——会再次重置计数器，或手工删除重建序列使结构与当前版本模型一致），随后重新执行漂移检查。
5. **自动化守门要求**：
   - 实现 PR 须补齐 SQL Server 与 PostgreSQL 的规划器单元测试（覆盖非 `start` 选项安全修改、显式固定原 `start` 放宽边界、修改 `start` / 跨起点收紧抛出 `PlanError` 及 `up`/`down` 对称性）、漂移修复路径（`plan(线上结构, 当前版本模型)`）在 `start_value` 漂移时遇到 `PlanError` 并返回 `unresolvable` 的自动化守门测试，并在真实 SQL Server 矩阵中实测验证非 `start` 变更零 `RESTART` 且不重置 `current_value`、严格读回零差异。

## 被否决的方案

- **规划器仅在 `start` 变化时自动发射 `RESTART WITH`（或自动 `DROP + CREATE`）**：均会静默重置目标库运行态计数器（且回滚脚本会反向倒拨计数器），违反 `P06`；`DROP + CREATE` 还会额外拆建引用该序列的列默认约束并丢失外挂权限。
- **新增面向序列的显式“确认重置”开关**：虽符合 `P06` 显式确认条款，但为极窄场景引入特化产品概念与跨端透传状态（违背 `P07`），且无法复用于其他规划拦截场景。
- **将“编辑脚本”前移到发布前作为通用逃生通道**：概念上可复用且能覆盖全部逃生场景，但工程改动面大、引入发布前脚本并发与校验复杂度；当前确认手工 `RESTART` 漂移阻塞可接受，按 `P03` 先保持简单硬边界，待重审触发条件出现后再评估。
- **SQL Server 快照与读回忽略 `sys.sequences.start_value`**：违反 `P01` 与严格读回核对（连新建序列 `START WITH` 写错都无法检出），且无法规避 SQL Server 引擎自身的 `Msg 11703`。
