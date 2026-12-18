// 四方言生成列 / 计算列的统一语义校验（由 edit.ts、validate() 与 Web Inspector 共享，确保零漂移）。
import type { Column, Dialect, ForeignKey, IndexElement, Model } from './ir.ts';
import {
  all,
  childrenOf,
  columnsOf,
  effectiveColumnsOf,
  find,
  partitionDescendants,
  rootTableId,
} from './model.ts';
import { getDialect } from './registry.ts';

const FK_ACTION_LABEL: Record<ForeignKey['onDelete'], string> = {
  noAction: 'NO ACTION',
  restrict: 'RESTRICT',
  cascade: 'CASCADE',
  setNull: 'SET NULL',
  setDefault: 'SET DEFAULT',
};

const isRestrictOrNoAction = (action: ForeignKey['onDelete']): boolean =>
  action === 'noAction' || action === 'restrict';

const isSafeGeneratedDeleteAction = (action: ForeignKey['onDelete']): boolean =>
  action === 'noAction' || action === 'restrict' || action === 'cascade';

/** 单列生成列/计算列互斥属性校验（不涉及跨列或约束关系） */
export const checkGeneratedColumnExclusions = (
  dialect: Dialect,
  col: Pick<Column, 'name' | 'notNull' | 'default' | 'identity' | 'generated' | 'ext'>,
): string | null => {
  const gen = col.generated;
  if (!gen) return null;
  if (!gen.expr.trim()) return '生成列表达式不能为空';
  if (col.default !== null) return '生成列不能有默认值，请先清空默认值';
  if (col.identity !== null) return 'IDENTITY 列不能设为生成列，请先取消自增（IDENTITY）';
  if (dialect === 'sqlite' && col.ext?.sqlite?.autoincrement) {
    return 'AUTOINCREMENT 列不能设为生成列，请先取消 AUTOINCREMENT';
  }
  if (dialect === 'mysql') {
    if (col.ext?.mysql?.autoIncrement) {
      return 'AUTO_INCREMENT 列不能设为生成列，请先取消 AUTO_INCREMENT';
    }
    if (col.ext?.mysql?.onUpdateCurrentTimestamp) {
      return '生成列不能启用 ON UPDATE CURRENT_TIMESTAMP，请先取消该选项';
    }
  }
  if (dialect === 'mssql') {
    if (col.ext?.mssql?.identity) {
      return 'IDENTITY 列不能设为计算列，请先取消 IDENTITY';
    }
    if (col.ext?.mssql?.sparse) {
      return 'SPARSE 列不能设为计算列，请先取消 SPARSE';
    }
    if (col.ext?.mssql?.rowguidcol) {
      return 'ROWGUIDCOL 列不能设为计算列，请先取消 ROWGUIDCOL';
    }
    if (!gen.stored && col.notNull) {
      return 'SQL Server 非 PERSISTED 计算列不能声明 NOT NULL，请先取消非空约束';
    }
  }
  return null;
};

/**
 * 校验一张表内所有生成列/计算列的引用关系：
 * - 四方言：禁止自引用、禁止任意长度循环引用（a -> b -> a 等）
 * - PostgreSQL：生成列不能引用其他生成列
 * - SQL Server：计算列不能引用其他计算列
 * - MySQL：生成列不能引用 AUTO_INCREMENT 列，且只能引用定义顺序在它之前的生成列
 */
export const findGeneratedRefErrors = (dialect: Dialect, cols: readonly Column[]): string[] => {
  const d = getDialect(dialect);
  const errs: string[] = [];
  const indexById = new Map<string, number>();
  for (let i = 0; i < cols.length; i++) indexById.set(cols[i]!.id, i);

  const genCols = cols.filter((c) => c.generated !== null);
  if (genCols.length === 0) return errs;

  const genDeps = new Map<string, Column[]>();

  for (const c of genCols) {
    const expr = c.generated!.expr;
    const cIdx = indexById.get(c.id) ?? 0;
    const deps: Column[] = [];
    if (d.exprReferences(expr, c.name)) {
      errs.push(`生成列 ${c.name} 的表达式不能引用自身`);
    }
    for (const other of cols) {
      if (other.id === c.id) continue;
      if (!d.exprReferences(expr, other.name)) continue;
      if (dialect === 'mysql' && other.ext?.mysql?.autoIncrement) {
        errs.push(`生成列 ${c.name} 不能引用 AUTO_INCREMENT 列 ${other.name}`);
      }
      if (other.generated !== null) {
        deps.push(other);
        if (dialect === 'pg') {
          errs.push(`PostgreSQL 生成列 ${c.name} 不能引用其他生成列 ${other.name}`);
        } else if (dialect === 'mssql') {
          errs.push(`SQL Server 计算列 ${c.name} 不能引用其他计算列 ${other.name}`);
        } else if (dialect === 'mysql') {
          const otherIdx = indexById.get(other.id) ?? 0;
          if (otherIdx > cIdx) {
            errs.push(
              `MySQL 生成列 ${c.name} 只能引用定义在它之前的生成列（不能引用后面的生成列 ${other.name}）`,
            );
          }
        }
      }
    }
    genDeps.set(c.id, deps);
  }

  // 三色 DFS 检测所有环路（四方言通用）
  const color = new Map<string, 0 | 1 | 2>();
  const stack: Column[] = [];
  const reportedCycles = new Set<string>();

  const dfs = (col: Column) => {
    color.set(col.id, 1);
    stack.push(col);
    for (const dep of genDeps.get(col.id) ?? []) {
      const st = color.get(dep.id) ?? 0;
      if (st === 1) {
        const start = stack.findIndex((x) => x.id === dep.id);
        const cycle = stack.slice(start);
        const canonical = [...cycle.map((x) => x.id)].sort().join(',');
        if (!reportedCycles.has(canonical)) {
          reportedCycles.add(canonical);
          const names = [...cycle.map((x) => x.name), dep.name];
          errs.push(`生成列存在循环引用：${names.join(' → ')}`);
        }
      } else if (st === 0) {
        dfs(dep);
      }
    }
    stack.pop();
    color.set(col.id, 2);
  };

  for (const c of genCols) {
    if ((color.get(c.id) ?? 0) === 0) dfs(c);
  }

  return errs;
};

/** MySQL：计算被任意 STORED 生成列（直接或间接）引用的基础列 ID 集合（带环保护） */
export const mysqlStoredGenBaseColumnIds = (cols: readonly Column[]): Set<string> => {
  const d = getDialect('mysql');
  const storedGens = cols.filter((c) => c.generated?.stored === true);
  if (storedGens.length === 0) return new Set();
  const baseIds = new Set<string>();
  const visited = new Set<string>();
  const queue: Column[] = [...storedGens];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (visited.has(cur.id)) continue;
    visited.add(cur.id);
    if (!cur.generated) continue;
    for (const other of cols) {
      if (other.id === cur.id) continue;
      if (!d.exprReferences(cur.generated.expr, other.name)) continue;
      // InnoDB：任何被 STORED 生成列直接或间接引用的列（无论普通列还是生成列）都不能作为带级联/置空动作的子表外键列
      baseIds.add(other.id);
      if (other.generated && !visited.has(other.id)) queue.push(other);
    }
  }
  return baseIds;
};

const resolveCol = (m: Model, colId: string, override?: Column): Column | undefined => {
  if (override && override.id === colId) return override;
  const o = find(m, colId);
  return o?.kind === 'column' ? o : undefined;
};

const tableColsWithOverride = (m: Model, tableId: string, override?: Column): Column[] => {
  const root = rootTableId(m, tableId);
  const cols = columnsOf(m, root);
  if (!override || override.parent !== root) return cols;
  return cols.map((c) => (c.id === override.id ? override : c));
};

/** 校验主键列是否违反当前方言的生成列规则 */
export const checkGeneratedPrimaryKeyError = (
  m: Model,
  columns: readonly string[],
  override?: Column,
): string | null => {
  for (const cid of columns) {
    const col = resolveCol(m, cid, override);
    if (!col?.generated) continue;
    if (m.dialect === 'sqlite') {
      return `SQLite 生成列 ${col.name} 不能作为主键列`;
    }
    if (m.dialect === 'pg' && !col.generated.stored) {
      return `PostgreSQL VIRTUAL 生成列 ${col.name} 不能作为主键列`;
    }
    if (m.dialect === 'mysql' && !col.generated.stored) {
      return `MySQL VIRTUAL 生成列 ${col.name} 不能作为主键列`;
    }
    if (m.dialect === 'mssql' && !col.generated.stored) {
      return `SQL Server 非 PERSISTED 计算列 ${col.name} 不能作为主键列`;
    }
  }
  return null;
};

/** 校验唯一约束列是否违反当前方言的生成列规则 */
export const checkGeneratedUniqueError = (
  m: Model,
  columns: readonly string[],
  override?: Column,
): string | null => {
  if (m.dialect !== 'pg') return null;
  for (const cid of columns) {
    const col = resolveCol(m, cid, override);
    if (col?.generated && !col.generated.stored) {
      return `PostgreSQL VIRTUAL 生成列 ${col.name} 不能用于唯一约束`;
    }
  }
  return null;
};

/** 校验索引（列、表达式、INCLUDE、WHERE）是否违反当前方言的生成列规则 */
export const checkGeneratedIndexError = (
  m: Model,
  tableId: string,
  elements: readonly IndexElement[],
  include: readonly string[],
  where: string | null,
  override?: Column,
): string | null => {
  if (m.dialect !== 'pg') return null;
  const d = getDialect('pg');
  const cols = tableColsWithOverride(m, tableId, override);
  const virtualCols = cols.filter((c) => c.generated !== null && !c.generated.stored);
  if (virtualCols.length === 0) return null;
  const virtualIds = new Map(virtualCols.map((c) => [c.id, c]));

  for (const e of elements) {
    if (e.column && virtualIds.has(e.column)) {
      return `PostgreSQL VIRTUAL 生成列 ${virtualIds.get(e.column)!.name} 不能用于索引`;
    }
    if (e.expr) {
      for (const vc of virtualCols) {
        if (d.exprReferences(e.expr, vc.name)) {
          return `PostgreSQL VIRTUAL 生成列 ${vc.name} 不能用于索引表达式`;
        }
      }
    }
  }
  for (const inc of include) {
    if (virtualIds.has(inc)) {
      return `PostgreSQL VIRTUAL 生成列 ${virtualIds.get(inc)!.name} 不能用于索引 INCLUDE 列`;
    }
  }
  if (where) {
    for (const vc of virtualCols) {
      if (d.exprReferences(where, vc.name)) {
        return `PostgreSQL VIRTUAL 生成列 ${vc.name} 不能用于部分索引 WHERE 条件`;
      }
    }
  }
  return null;
};

/** 校验 CHECK 约束表达式是否违反当前方言的生成列规则 */
export const checkGeneratedCheckError = (
  m: Model,
  tableId: string,
  expr: string,
  override?: Column,
): string | null => {
  if (m.dialect !== 'mssql') return null;
  const d = getDialect('mssql');
  const cols = tableColsWithOverride(m, tableId, override);
  for (const c of cols) {
    if (c.generated && !c.generated.stored && d.exprReferences(expr, c.name)) {
      return `SQL Server 非 PERSISTED 计算列 ${c.name} 不能用于 CHECK 约束`;
    }
  }
  return null;
};

/** 校验外键（子表列、引用列、ON UPDATE / ON DELETE 动作）是否违反当前方言的生成列规则 */
export const checkGeneratedForeignKeyError = (
  m: Model,
  tableId: string,
  columns: readonly string[],
  refColumns: readonly string[],
  onUpdate: ForeignKey['onUpdate'],
  onDelete: ForeignKey['onDelete'],
  override?: Column,
): string | null => {
  if (m.dialect === 'sqlite') return null;

  for (const cid of columns) {
    const col = resolveCol(m, cid, override);
    if (!col?.generated) continue;
    if (!col.generated.stored) {
      if (m.dialect === 'pg') return `PostgreSQL VIRTUAL 生成列 ${col.name} 不能用于外键`;
      if (m.dialect === 'mysql') return `MySQL VIRTUAL 生成列 ${col.name} 不能用于外键`;
      if (m.dialect === 'mssql') return `SQL Server 非 PERSISTED 计算列 ${col.name} 不能用于外键`;
    }
    if (!isRestrictOrNoAction(onUpdate)) {
      return `外键子表生成列 ${col.name} 不支持 ON UPDATE ${FK_ACTION_LABEL[onUpdate]}`;
    }
    if (!isSafeGeneratedDeleteAction(onDelete)) {
      return `外键子表生成列 ${col.name} 不支持 ON DELETE ${FK_ACTION_LABEL[onDelete]}`;
    }
  }

  for (const cid of refColumns) {
    const col = resolveCol(m, cid, override);
    if (!col?.generated || col.generated.stored) continue;
    if (m.dialect === 'pg') return `PostgreSQL 外键不能引用 VIRTUAL 生成列 ${col.name}`;
    if (m.dialect === 'mysql') return `MySQL 外键不能引用 VIRTUAL 生成列 ${col.name}`;
    if (m.dialect === 'mssql') return `SQL Server 外键不能引用非 PERSISTED 计算列 ${col.name}`;
  }

  if (m.dialect === 'mysql') {
    const cols = tableColsWithOverride(m, tableId, override);
    const storedBaseIds = mysqlStoredGenBaseColumnIds(cols);
    if (storedBaseIds.size > 0 && (!isRestrictOrNoAction(onUpdate) || !isRestrictOrNoAction(onDelete))) {
      for (const cid of columns) {
        if (storedBaseIds.has(cid)) {
          const col = resolveCol(m, cid, override);
          return `MySQL 被 STORED 生成列引用的基础列 ${col?.name ?? cid} 不能作为带级联或置空动作的外键列`;
        }
      }
    }
  }

  return null;
};

/** 检查已有列转为目标生成列定义（expr/stored）时是否违反引用或约束规则 */
export const checkColumnGeneratedTransitionError = (
  m: Model,
  col: Column,
  nextGenerated: { expr: string; stored: boolean },
): string | null => {
  const candidate: Column = { ...col, generated: nextGenerated };
  const excl = checkGeneratedColumnExclusions(m.dialect, candidate);
  if (excl) return excl;

  const cols = columnsOf(m, col.parent).map((x) => (x.id === col.id ? candidate : x));
  if (m.dialect === 'sqlite' && cols.every((x) => x.generated !== null)) {
    return 'SQLite 表至少需要保留一个非生成列';
  }

  const refErrs = findGeneratedRefErrors(m.dialect, cols);
  if (refErrs.length > 0) return refErrs[0]!;

  const familyTableIds = [col.parent, ...partitionDescendants(m, col.parent).map((d) => d.id)];
  for (const tid of familyTableIds) {
    for (const pk of childrenOf(m, tid, 'primaryKey')) {
      const err = checkGeneratedPrimaryKeyError(m, pk.columns, candidate);
      if (err) return err;
    }
    for (const u of childrenOf(m, tid, 'unique')) {
      const err = checkGeneratedUniqueError(m, u.columns, candidate);
      if (err) return err;
    }
    for (const ix of childrenOf(m, tid, 'index')) {
      const err = checkGeneratedIndexError(m, tid, ix.elements, ix.include, ix.where, candidate);
      if (err) return err;
    }
    for (const ck of childrenOf(m, tid, 'check')) {
      const err = checkGeneratedCheckError(m, tid, ck.expr, candidate);
      if (err) return err;
    }
  }

  for (const fk of all(m, 'foreignKey')) {
    const touches =
      fk.columns.includes(col.id) ||
      fk.refColumns.includes(col.id) ||
      (m.dialect === 'mysql' && fk.parent === col.parent && nextGenerated.stored);
    if (!touches) continue;
    const err = checkGeneratedForeignKeyError(
      m,
      fk.parent,
      fk.columns,
      fk.refColumns,
      fk.onUpdate,
      fk.onDelete,
      candidate,
    );
    if (err) return err;
  }

  return null;
};

/** 供 Web Inspector 查询的列级生成列约束状态（单一真源，避免前端重算规则漂移） */
export const columnGeneratedConstraintState = (
  m: Model,
  col: Column,
): {
  isReferencedByOtherGenerated: boolean;
  isSqliteLastNonGenerated: boolean;
  hasIncompatibleChildFkAction: boolean;
  blockedForVirtual: boolean;
} => {
  const d = getDialect(m.dialect);
  const cols = effectiveColumnsOf(m, col.parent);
  const isReferencedByOtherGenerated =
    (m.dialect === 'pg' || m.dialect === 'mssql') &&
    cols.some(
      (other) =>
        other.id !== col.id && other.generated !== null && d.exprReferences(other.generated.expr, col.name),
    );

  const isSqliteLastNonGenerated =
    m.dialect === 'sqlite' &&
    col.generated === null &&
    cols.length > 0 &&
    cols.every((x) => x.id === col.id || x.generated !== null);

  let hasIncompatibleChildFkAction = false;
  let blockedForVirtual = false;

  const familyTableIds = [col.parent, ...partitionDescendants(m, col.parent).map((x) => x.id)];
  for (const tid of familyTableIds) {
    for (const pk of childrenOf(m, tid, 'primaryKey')) {
      if (
        pk.columns.includes(col.id) &&
        (m.dialect === 'pg' || m.dialect === 'mysql' || m.dialect === 'mssql')
      ) {
        blockedForVirtual = true;
      }
    }
    if (m.dialect === 'pg') {
      for (const u of childrenOf(m, tid, 'unique')) {
        if (u.columns.includes(col.id)) blockedForVirtual = true;
      }
      for (const ix of childrenOf(m, tid, 'index')) {
        if (
          ix.elements.some(
            (e) => e.column === col.id || (e.expr !== null && d.exprReferences(e.expr, col.name)),
          ) ||
          ix.include.includes(col.id) ||
          (ix.where !== null && d.exprReferences(ix.where, col.name))
        ) {
          blockedForVirtual = true;
        }
      }
    }
    if (m.dialect === 'mssql') {
      for (const ck of childrenOf(m, tid, 'check')) {
        if (d.exprReferences(ck.expr, col.name)) blockedForVirtual = true;
      }
    }
  }

  if (m.dialect !== 'sqlite') {
    for (const fk of all(m, 'foreignKey')) {
      if (fk.columns.includes(col.id) || fk.refColumns.includes(col.id)) {
        blockedForVirtual = true;
      }
      if (
        fk.columns.includes(col.id) &&
        (!isRestrictOrNoAction(fk.onUpdate) || !isSafeGeneratedDeleteAction(fk.onDelete))
      ) {
        hasIncompatibleChildFkAction = true;
      }
    }
  }

  return {
    isReferencedByOtherGenerated,
    isSqliteLastNonGenerated,
    hasIncompatibleChildFkAction,
    blockedForVirtual,
  };
};

/** 供 validate(m) 统一调用的四方言生成列 / 计算列全量模型校验 */
export const validateModelGeneratedColumns = (m: Model): string[] => {
  const errs: string[] = [];

  for (const t of all(m, 'table')) {
    const cols = columnsOf(m, t.id);
    if (m.dialect === 'sqlite' && cols.length > 0 && cols.every((c) => c.generated !== null)) {
      errs.push(`表 ${t.name}：SQLite 表至少需要一个非生成列`);
    }
    for (const c of cols) {
      if (!c.generated) continue;
      // default / identity 互斥已在 model.ts 通用分支检查，这里校验其余空表达式与方言扩展互斥
      if (!c.generated.expr.trim()) errs.push(`列 ${c.name}：生成列表达式不能为空`);
      if (m.dialect === 'sqlite' && c.ext?.sqlite?.autoincrement) {
        errs.push(`表 ${t.name} 列 ${c.name}：生成列不能设为 AUTOINCREMENT`);
      }
      if (m.dialect === 'mysql') {
        if (c.ext?.mysql?.autoIncrement) {
          errs.push(`表 ${t.name} 列 ${c.name}：生成列不能设为 AUTO_INCREMENT`);
        }
        if (c.ext?.mysql?.onUpdateCurrentTimestamp) {
          errs.push(`表 ${t.name} 列 ${c.name}：生成列不能启用 ON UPDATE CURRENT_TIMESTAMP`);
        }
      }
      if (m.dialect === 'mssql') {
        if (c.ext?.mssql?.identity) errs.push(`列 ${c.name}：IDENTITY 列不能同时是计算列`);
        if (c.ext?.mssql?.sparse) errs.push(`列 ${c.name}：SPARSE 列不能同时是计算列`);
        if (c.ext?.mssql?.rowguidcol) errs.push(`列 ${c.name}：ROWGUIDCOL 列不能同时是计算列`);
        if (!c.generated.stored && c.notNull) {
          errs.push(`列 ${c.name}：SQL Server 非 PERSISTED 计算列不能声明 NOT NULL`);
        }
      }
    }
    for (const refErr of findGeneratedRefErrors(m.dialect, cols)) {
      errs.push(`表 ${t.name}：${refErr}`);
    }
  }

  for (const pk of all(m, 'primaryKey')) {
    const err = checkGeneratedPrimaryKeyError(m, pk.columns);
    if (err) errs.push(`主键 ${pk.name}：${err}`);
  }
  for (const u of all(m, 'unique')) {
    const err = checkGeneratedUniqueError(m, u.columns);
    if (err) errs.push(`唯一约束 ${u.name}：${err}`);
  }
  for (const ix of all(m, 'index')) {
    const err = checkGeneratedIndexError(m, ix.parent, ix.elements, ix.include, ix.where);
    if (err) errs.push(`索引 ${ix.name}：${err}`);
  }
  for (const ck of all(m, 'check')) {
    const err = checkGeneratedCheckError(m, ck.parent, ck.expr);
    if (err) errs.push(`检查约束 ${ck.name}：${err}`);
  }
  for (const fk of all(m, 'foreignKey')) {
    const err = checkGeneratedForeignKeyError(
      m,
      fk.parent,
      fk.columns,
      fk.refColumns,
      fk.onUpdate,
      fk.onDelete,
    );
    if (err) errs.push(`外键 ${fk.name}：${err}`);
  }

  if (m.dialect === 'pg') {
    for (const seq of all(m, 'sequence')) {
      if (!seq.ownedBy) continue;
      const col = find(m, seq.ownedBy);
      if (col?.kind === 'column' && col.generated !== null) {
        errs.push(`sequence ${seq.name}：序列不能归属于生成列 ${col.name}`);
      }
    }
  }

  return errs;
};
