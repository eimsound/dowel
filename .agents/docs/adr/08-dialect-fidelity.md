# 方言保真：按引擎真实语义建模，不用规范化抹平语义差异

- **状态**：已生效（Implemented）
- **领域 / 范围**：各方言的引擎真实语义边界；目前覆盖 SQLite 列类型与主键/唯一约束语义（rowid 别名、STRICT、无类型列、列类型读回保真、非 rowid 别名主键与同列序 `UNIQUE` 合并）、SQL Server 持久化计算列的显式 / 推断非空，以及 PostgreSQL / SQL Server 序列（`sequence`）的选项变更、范围收紧与 SQL Server 序列数据类型变更规划拦截
- **合并自**：原 ADR 0018（2026-11-27，Issue #140、#141 方案 ③）、原 ADR 0019（2026-11-28，Issue #161，来源 PR #157）、原 ADR 10（2026-11-30，Issue #217、#173，PR #222、#223），以及 Issue #177、#179（SQLite 主键/唯一合并与列类型校验）与 Issue #224（SQL Server 序列数据类型变更收敛）
- **重审触发条件**：发现新的“写法不同但被当作相同”或“系统目录分不出两种声明”的方言语义；SQL Server 提供能区分显式与推断非空的系统目录信息；实际业务中频繁出现需要在目标库原地重置序列起点、跨起始值收紧范围或原地变更 SQL Server 序列数据类型的强诉求，或因其他高阶迁移场景决定统一引入“发布前编辑待冻结迁移脚本”能力

## 原则

按每种方言**真实的数据库语义**建模，不用规范化去抹平差异。规范化只允许改变不影响语义的写法（与 [07-normalization-and-verification.md](07-normalization-and-verification.md)“版本模型里只存数据库的写法”一致）。比较时不加任何容忍。

## 1. SQLite：列类型按声明原样保留与主键/唯一约束语义保真

**背景**：原先把 `int` / `bigint` / `bool` / `boolean` 等折叠成 `INTEGER`、`varchar` / `clob` 折成 `TEXT`、`double` / `float` 折成 `REAL`、`decimal` 折成 `NUMERIC`，空类型在不同位置分别是 `''`、`TEXT`、`ANY`。这些写法在 SQLite 里并不等价：

- **rowid 别名**：只有声明类型恰为 `INTEGER` 的单列主键才是 rowid 别名。`INT` / `BIGINT PRIMARY KEY` 不是：非 STRICT 表里能存 `NULL` 和非整数值，也不能加 `AUTOINCREMENT`。折叠后任何一次 12 步重建都会静默把主键变成 rowid 别名，存量有非整数值时拷贝数据直接 `datatype mismatch`（#140）。
- **亲和性**：`BOOLEAN` 是 NUMERIC 亲和性而不是 INTEGER；非 STRICT 表里不写类型的列是 BLOB 亲和性（值原样保存），`ANY` 是 NUMERIC 亲和性，`TEXT` 是 TEXT 亲和性——三者不是同一列。
- **三套口径**：模型、规范化、读回各给一种空类型，规划器必然要重建，执行读回必然 `readback_mismatch`（#141）。
- **列类型读回失真与语义改写**：SQLite 读回 `PRAGMA table_xinfo` 时会剥离外层引号、截断引号后附加参数（如 `"varchar"(10)` 读回 `varchar`）、还原转义引号（如 `"a""b"` 读回 `a"b`），且会对无括号且 UTF-8 字节长度 >= 16 并以 `ALWAYS` 结尾的类型名执行 `GENERATED ALWAYS` 截断（如 `MY_STATUS_ALWAYS` 读回 `MY_STATUS_`，`GENERATED ALWAYS` 读回空串）；若允许这类形态或真正保留的 SQLite 列类型关键字写入模型，必然导致 DDL 语法错误、列约束语义被改写或读回不一致（#179）。
- **非 rowid 别名主键与同列序 `UNIQUE` 合并**：SQLite 除常规表的单列 `INTEGER` rowid 别名主键外，都会为主键创建内部索引（`origin = 'pk'`），并把列及顺序完全相同的 `UNIQUE` 约束静默合并进主键索引而不生成独立 `origin = 'u'` 索引，导致快照读回丢失该 `UNIQUE` 约束（#177）。

**决定**：

1. **类型规范化只做不改语义的写法统一**：去首尾空白、压缩连续空白、整体大写；整段是一个带引号的普通安全类型名（不含保留列类型关键字且不触发 `ALWAYS` 截断）时去掉引号（与引擎读回一致）。不再有任何别名折叠（`bigint` 存为 `BIGINT`、`boolean` 存为 `BOOLEAN`、`varchar(255)` 存为 `VARCHAR(255)`）。函数幂等，模型写入与引擎读回走同一个函数。
2. **rowid 别名由声明类型决定**：`INTEGER` 单列主键是 rowid 别名并可用 `AUTOINCREMENT`；`INT` / `BIGINT` 等单列主键按原类型保留，建表与 12 步重建都输出原类型。IR 不另设 rowid 标记。`AUTOINCREMENT` 的写入校验与模型校验仍要求类型为 `INTEGER`。
3. **STRICT 白名单按真实规则**：`INT`、`INTEGER`、`REAL`、`TEXT`、`BLOB`、`ANY`（不区分大小写）；`BIGINT`、`BOOLEAN` 等别名不再因折叠被放行。
4. **非 STRICT 表保留无类型列**：`type: ''` 是合法的 SQLite 列定义，模型、规范化、快照读回、规划器与建表 / 重建 DDL（省略类型）统一为 `''`；所有写入入口都可以写入（宏需显式传空字符串，省略仍报缺少类型）。
5. **STRICT 表继续拒绝无类型列**：写入、模型校验、给含无类型列的表开启 STRICT，都报错并说明 STRICT 只接受上述六种类型。其他方言的空类型规则不变（PG 枚举列 `typeRef` + `''` 仍表示非数组枚举）。
6. **列类型保留关键字、`ALWAYS` 截断与特殊引号校验（Issue #179）**：
   - 仅拒绝在 SQLite 真实语法中会引发错误、改写列约束语义或导致读回失真的那部分真正保留关键字（66 个非回退 / 列约束起始关键字，例如 `PRIMARY`、`NOT`、`NULL`、`UNIQUE`、`DEFAULT`、`CHECK`、`COLLATE`、`CONSTRAINT`、`REFERENCES`、`DEFERRABLE`、`AS`、`SELECT` 等），**不**误杀 SQLite 允许回退为普通标识符的其余关键字——因此 `TIMESTAMP WITH TIME ZONE`、`TIMESTAMP WITHOUT TIME ZONE`、`TIME WITHOUT TIME ZONE`、`KEY`、`GENERATED`、`ROW`、`TEMP`、`VIEW` 等均正常接受并无损往返；
   - 拒绝无括号且 UTF-8 字节长度 >= 16 并以 `ALWAYS`（不区分大小写）结尾的类型名（如 `MY_STATUS_ALWAYS`、`GENERATED ALWAYS` 及多字节字符凑满 16 字节的同名形态），防止触发 SQLite 的 `GENERATED ALWAYS` 截断；带括号参数（如 `MY_STATUS_ALWAYS(10)`、`GENERATED ALWAYS(10)`）或 UTF-8 字节长度 <= 15（如 `ALWAYS`、`MY_STATU_ALWAYS`）不受截断影响，保持接受；
   - 拒绝所有残留引号形态（空引号 `""` / `''` / `[]` / ` ` ``、带引号的保留关键字或触发 `ALWAYS` 截断的类型名、特殊带引号形态如 `"varchar"(10)` / `"a""b"` / `"123"` / `"a-b"` 及未规范化的带引号名）与非法类型语法（仅接受空串 `''`，或普通多词类型名 + 可选的 1–2 个有符号数字长度参数）；
   - 所有写入入口、模型校验与 DDL 渲染统一强制上述不变量，并保留对照真实 `node:sqlite` 覆盖全部 SQLite 关键字的自动化守门测试。
7. **非 rowid 别名主键不得与同列顺序 `UNIQUE` 共存（Issue #177）**：
   - 除常规（非 `WITHOUT ROWID`）表的单列 `INTEGER` 主键（rowid 别名）外，任何主键（包括单列 `INT` / `BIGINT` / `TEXT` / 无类型主键、任意 `WITHOUT ROWID` 表主键，以及所有复合主键）均禁止与列及顺序完全相同的 `UNIQUE` 约束共存；
   - 常规表的单列 `INTEGER` rowid 别名主键与同列 `UNIQUE`、以及复合主键与列顺序不同的 `UNIQUE`（如 `PK(a, b)` 与 `UNIQUE(b, a)`，含 `WITHOUT ROWID` 表）不会被 SQLite 合并，继续放行；
   - 所有写入入口（增删改唯一约束、主键、`WITHOUT ROWID` 表选项、主键列类型以及建表宏）与模型校验统一强制该不变量，且变更失败时不得部分改写列可空性或 `AUTOINCREMENT` 等既有状态。

**边界**：本节规则仅作用于 SQLite，其他方言的类型规范化与约束规则不变。

## 2. SQL Server：持久化计算列的显式 NOT NULL 与引擎推断的非空分开存

**背景**：SQL Server 按表达式推断持久化计算列是否可空（`cp AS ([code]) PERSISTED` 在 `code` 非空时读回不可空）。原先模型只有一个 `notNull`，规范化把推断结果写回 `notNull`，规划器又把它渲染成 `PERSISTED NOT NULL`；被引用列改回可空后，迁移仍带着用户从没写过的 `NOT NULL`，目标库插不进 NULL 行。实测（SQL Server 2022）系统目录对“推断非空”与“显式 `PERSISTED NOT NULL`”完全一样，也没有对应的约束对象，分不出两者。

**决定**：

1. **两个字段**：`notNull` 只表示用户显式声明的 `PERSISTED NOT NULL`，生成 DDL 只看它；`ext.mssql.inferredNotNull` 表示引擎从表达式推断为非空，**只由影子库规范化写回**，从不渲染进 DDL，写入入口忽略调用方传入的值。普通列、非持久化计算列不用这个字段。
2. **有效可空性** = `notNull || inferredNotNull`。规划器按它比较（显式与推断互换、有效值不变时不生成迁移）；执行读回校验复用规划器，同样按它严格比较；主键校验也按有效可空性。
3. **推断值与影子库构建路径无关**：读回可空时推断必为 false；读回非空时，只有该列在本次构建中确定以非显式方式从零新建时才直接取读回值，其余情形（显式声明，或所在表已在基线中、增量迁移后物理列可能保留基线的显式 `NOT NULL`）在影子库同表临时加一个同表达式的**非持久化**计算列，读它的可空性再删掉（实测持久化与非持久化计算列的推断结果一致）。显式 `notNull` 永不被改写。
4. **导入与拉取（影子库探测拆分）**：系统目录分不出显式与推断，读结构时先一律记成推断，再拆分：
   - **主键成员**：一律记成显式非空，不探测（见第 7 条）。
   - **其余读回非空的持久化计算列**：在影子库里按模型建库（这些列与主键成员都按显式 `NOT NULL` 建，主键与引用它们的约束才建得出来），再用第 3 条的临时列探测表达式本身的推断——推断为可空记成显式，推断为非空记成推断。模型里没有这样的列时不连影子库。
   - **没有可用的影子库**（没配置、生产不允许同实例、连不上、建不出模型）：不拦下导入 / 拉取，这些列全部记成显式，并在结果里列出受影响的列；影子库可用后用户可自行取消勾选。
   - 覆盖范围：向导“从已有数据库”（冻结基线之前拆分，与基线验证共用同一个影子库）；“保留线上的修改”只拆分不能从工作副本沿用的列。漂移检查、标记核对、执行读回只比较不写模型，不需要拆分；接手、接入领先版本用版本模型；从 SQL 导入时影子库导入已经探测。
5. **待规范化判定**：列自己的推断值相对基线变了也算待规范化；列自己的显式 `notNull` 变了仍算（旧规则写回的存量基线没有推断值，借此补算）。稳态仍是 0 影子库 I/O（[07-normalization-and-verification.md](07-normalization-and-verification.md) 第 3 节）。
6. **界面**：“非空”复选框只绑显式 `notNull`；只由推断得出非空时不勾选，显示只读提示；列表按有效值显示，推断的另行区分。
7. **主键例外**：建主键（以及导入 / 拉取时的主键成员）视为对主键列显式声明非空。在只由推断得出非空的计算列上建主键，会把它设为显式 `notNull: true`；之后被引用列改成可空，主键列仍保持非空，不会因推断变化而失去主键的前提。导入的基线因此在影子库里总能建出来。

**影响**：

- 旧规则写回过 `notNull: true` 的列按显式处理，DDL 与以前相同；用户取消勾选后触发一次规范化补上推断值，有效值不变时不生成迁移。
- 从已有数据库导入 / 拉取会多一次影子库访问（只在有读回非空、非主键的持久化计算列时）；没有影子库时按显式记录，最坏情况只是多一个用户可以取消的 `NOT NULL`。
- `ext.mssql` 只被 SQL Server 方言读取；粘贴不跨方言，同方言粘贴的列不带推断值，由下一次规范化算出。

## 3. PostgreSQL / SQL Server：序列绝不静默 RESTART 或删建，越界收紧与 SQL Server 起点 / 类型变化规划期拦截

**背景**：实测 SQL Server 2022 与 PostgreSQL 引擎语义确认：

1. SQL Server 的 `ALTER SEQUENCE` 不支持 `START WITH` 子句（直接报错 `Msg 11710`），原地修改起始值只有 `ALTER SEQUENCE ... RESTART WITH <常量>`；该语句将运行态重置与目录元数据修改强绑定，既重置 `current_value` 又改写 `sys.sequences.start_value`（快照读回据此还原 `start`）。不带 `RESTART` 的 `ALTER SEQUENCE` 既不动 `current_value` 也不改 `start_value`。
2. SQL Server 的 `ALTER SEQUENCE` 同样不支持修改序列数据类型（`AS <type>`，直接报错 `Msg 11711`）。若在规划期静默退化为 `DROP SEQUENCE + CREATE SEQUENCE`，会直接重置线上运行态计数器 `current_value`、丢失外挂权限，并级联拆建引用该序列的列 `DEFAULT` 约束与依赖它的不透明对象。
3. 升序序列收紧 `MINVALUE` 大于库内 `start_value`（或降序 `MAXVALUE` 小于 `start_value`）时，即使 `current_value` 已落在新区间内，SQL Server 仍直接报错 `Msg 11703`，除非同句附带 `RESTART WITH`。
4. PostgreSQL 的 `ALTER SEQUENCE`（及 `IDENTITY` 列 `ALTER COLUMN ... SET`）支持只改目录 `seqstart` 不动当前值的 `START WITH`，但当新有效 `[min, max]` 区间排除旧有效起始值时，全新 / 空闲序列（包括影子库）仍会因旧 `last_value` 越界报错（Issue #173）。

遵循 `P01`（真实引擎实测与严格读回核对）、`P03` 与 `P06`（绝不静默发射改变目标库运行态计数器的 `RESTART` 或静默删建序列；优先保持硬边界）、`P07`（保持最小概念集合，不为极窄场景增设特化开关）。

**决定（用户拍板的产品边界与不变量）**：

1. **绝不静默生成 `RESTART`，绝不静默删建序列（`DROP SEQUENCE + CREATE SEQUENCE`）**：
   - 无论是 PostgreSQL 还是 SQL Server，规划器在修改既有序列（含 PG 归属序列与 `IDENTITY` 列）时永远不自动输出 `RESTART` 或 `RESTART WITH`，也永远不因选项或数据类型变化而静默改走 `DROP SEQUENCE + CREATE SEQUENCE`（用户主动删除旧序列并新建新序列——即不同对象 ID——代表显式意图，正常生成 `DROP` + `CREATE`）。
2. **SQL Server 序列数据类型与选项变更边界（Issue #217、#224，PR #222）**：
   - 当既有序列的数据类型（`smallint` / `integer` / `bigint`）发生变化时，规划器在规划期直接抛出 `PlanError` 拒绝（与 SQL Server `IDENTITY` 列不可原地修改保持一致，绝不静默退化为 `DROP SEQUENCE + CREATE SEQUENCE`），给出清晰操作指引：新建目标类型的序列并迁移引用，或在确认安全后手动删除并重建序列。该判定优先于下述起点与边界校验，`up` / `down` 对称拦截。
   - 在序列 `type` 未变化的前提下，当有效起始值（显式 `start`，或 `start` 为空时由递增方向与有效边界推导出的默认起点）前后一致且落在目标有效 `[min, max]` 区间内时，规划器输出不含 `RESTART` 的 `ALTER SEQUENCE`，安全更新 `INCREMENT BY`、`MINVALUE`、`MAXVALUE`、`CYCLE`、`CACHE` 等选项并通过严格读回核对。规划期仅校验有效起始值；若线上运行态 `current_value` 落在新收紧的 `[min, max]` 区间外，执行时数据库引擎仍显式报错失败（绝不静默重置）。
   - 在序列 `type` 未变化的前提下，当有效起始值发生变化（含显式修改 `start`，以及 `start` 为空时放宽边界或反转递增方向导致默认起点偏移）或目标区间排除原有效起始值时，规划器直接抛出 `PlanError` 拒绝，并给出清晰操作指引（例如：仅放宽边界不想改变起点时显式保留原 `start` 值；确需改变起始值或跨起始值收紧范围时手动新建或删除重建序列）。
3. **PostgreSQL 跨原起点收紧边界（Issue #173，PR #223）**：
   - 保持只输出 `START WITH`、绝不自动输出 `RESTART` 的语义。
   - 当目标有效 `[min, max]` 区间（含类型缩窄夹紧后的范围）排除原有效起始值时，规划器直接抛出 `PlanError` 并给出明确操作指引（前向收紧在全新空闲序列及影子库上必然因 `last_value` 越界失败；按 `P03`，规划器对回滚 `down` 规划对称执行同一保守静态边界检查，仅放宽范围时在新版本显式保留旧版本的有效起始值即可通过双向验证；确需跨起始值收紧时则删除重建序列 / 移除重建 `IDENTITY` / 确认数据安全后手工执行 `RESTART`），不再延迟到影子库验证阶段暴露底层引擎报错（同理，若原有效起始值通过规划校验但线上运行态 `last_value` 落在新区间外，执行时引擎仍显式报错而非静默重置）。
4. **不新增特化重置开关，不开放发布前手改脚本入口**：
   - 明确接受端到端漂移闭环后果（对应 [02-version-chain-and-recovery.md](02-version-chain-and-recovery.md) 第 3 节）：若执行者绕过 Dowel 在目标库手工改写序列导致起点、边界或数据类型落入规划期拦截区间（例如在 SQL Server 执行 `ALTER SEQUENCE ... RESTART WITH` 改写 `sys.sequences.start_value`、或将同名序列删建为不同数据类型，或在 PG 上使线上有效起始值落在版本模型收紧范围外），漂移修复路径与 `mark` 均会被挡住——`plan(线上结构, 当前版本模型)` 抛出 `PlanError`，执行器将其归为 `unresolvable`（`total: 1`，不隐藏差异），`mark` 因严格相等核对同样无法通过；在 SQL Server 上保留修改再发布也会被规划期 `PlanError` 拦截。此时操作者必须在 Dowel 之外手工调整目标库使其与模型一致，再重新执行漂移检查。
5. **自动化守门要求**：
   - 保持 SQL Server 与 PostgreSQL 的规划器单元测试（覆盖非 `start` 选项安全修改、显式保留原 `start` 放宽边界、修改 SQL Server 序列数据类型 / 修改 `start` / 跨起点收紧抛出 `PlanError` 及 `up`/`down` 对称性）、漂移比较路径遇到 `PlanError` 返回 `unresolvable` 的自动化守门测试、SQL Server 随机生成器不将序列类型修改视为合法原地变异的守门断言，以及真实 PostgreSQL 与 SQL Server 矩阵中的零 `RESTART`、保留运行态 `current_value` 与严格读回零差异实测。

## 被否决的方案

- **SQLite 继续折叠类型别名，比较时视为等价**：语义上不等价（rowid 别名、亲和性），折叠会在重建时静默改变主键语义。
- **SQL Server 只用一个字段，读回比较时把推断值当等价**：规划器仍会把写回的推断值渲染成 `NOT NULL`，问题原样存在；而且是比较时容忍。
- **规范化不写回推断值**：模型可空、读回非空，读回校验报不一致，推断非空的列永远执行不了。
- **导入时用 `sys.dm_exec_describe_first_result_set` 在目标库上只读推断表达式**：不需要影子库，但它推断的是查询结果集的可空性，不是计算列自己的推断路径，两者一致只是实测结论；不接受这种不一致的风险，任何路径（包括兜底）都不使用它。
- **导入时一律记成推断**：“显式声明在可空表达式上”的列（主键常见）会在下一次规范化时被写回为可空，迁移把它重建成可空，作主键时整个分支无法规范化。
- **没有影子库时拦下导入 / 拉取**：结果最准确，但生产环境若取消了同实例影子库且未配置独立影子库，会让“从生产库新建项目”不可用。
- **规划器在序列 `start` 变化、范围收紧越界或 SQL Server 序列数据类型变更时自动发射 `RESTART` / `RESTART WITH` 或静默 `DROP SEQUENCE + CREATE SEQUENCE`**：均会静默重置目标库运行态计数器（且回滚脚本会反向倒拨计数器），违反 `P06`；`DROP + CREATE` 还会额外丢失外挂权限并级联拆建引用该序列的列默认约束与依赖不透明对象（Issue #217、#173、#224）。
- **新增面向序列的显式“确认重置”开关**：虽符合 `P06` 显式确认条款，但为极窄场景引入特化产品概念与跨端透传状态（违背 `P07`），且无法复用于其他规划拦截场景。
- **将“编辑脚本”前移到发布前作为通用逃生通道**：工程改动面大、引入发布前脚本并发与校验复杂度；当前确认手工 `RESTART` 漂移阻塞可接受，按 `P03` 先保持简单硬边界，待重审触发条件出现后再评估。
- **SQL Server 快照与读回忽略 `sys.sequences.start_value`**：违反 `P01` 与严格读回核对（连新建序列 `START WITH` 写错都无法检出），且无法规避 SQL Server 引擎自身的 `Msg 11703`。
