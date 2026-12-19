// 四方言约束能力表、外键目标键发现与更新守门校验（跨 core edit.ts 与 Web constraint-editor.ts 唯一事实源）。
import {
  affectedFkRefTables,
  fkTargetKeyTables,
  hasOtherSupportingKeyForForeignKey,
  indexSupportsForeignKeyRef,
  keyColumnsSupportForeignKeyRef,
  uniqueSupportsForeignKeyRef,
} from './index-validation.ts';
import type { Dialect, FkAction, ForeignKey, Model, PrimaryKey, Unique } from './ir.ts';
import { all, childrenOf } from './model.ts';

export {
  hasOtherSupportingKeyForForeignKey,
  indexSupportsForeignKeyRef,
  keyColumnsSupportForeignKeyRef,
  uniqueSupportsForeignKeyRef,
};

export const ALL_FK_ACTIONS = [
  'noAction',
  'restrict',
  'cascade',
  'setNull',
  'setDefault',
] as const satisfies readonly FkAction[];

export const MSSQL_FK_ACTIONS = [
  'noAction',
  'cascade',
  'setNull',
  'setDefault',
] as const satisfies readonly FkAction[];

export const FK_MATCH_TYPES = ['simple', 'full'] as const;
export type FkMatchType = (typeof FK_MATCH_TYPES)[number];

/** 四方言约束能力速查（核心校验与 Web 属性面板共用） */
export const dialectConstraintCapabilities = (dialect: Dialect) => ({
  fkActions: (dialect === 'mssql' ? MSSQL_FK_ACTIONS : ALL_FK_ACTIONS) as readonly FkAction[],
  fkMatch: dialect === 'pg',
  fkDeferrable: dialect === 'pg' || dialect === 'sqlite',
  fkAllowDuplicateChildColumns: dialect === 'pg' || dialect === 'sqlite',
  uniqueNullsNotDistinct: dialect === 'pg',
  uniqueDeferrable: dialect === 'pg',
  uniqueClustered: dialect === 'mssql',
  pkClustered: dialect === 'mssql',
  checkNoInherit: dialect === 'pg',
  orderedFkRef: dialect === 'mysql' || dialect === 'mssql',
});

/** 检查外键动作（ON DELETE / ON UPDATE）在指定方言下是否合法（SQL Server 不支持 RESTRICT） */
export const isValidFkAction = (dialect: Dialect, action: FkAction): boolean =>
  !(dialect === 'mssql' && action === 'restrict');

/** 当前方言是否允许外键子表列列表包含重复列（PostgreSQL 与 SQLite 允许，MySQL 与 SQL Server 拒绝） */
export const allowsDuplicateFkChildColumns = (dialect: Dialect): boolean =>
  dialect === 'pg' || dialect === 'sqlite';

/** 检查数组是否包含重复元素 */
export const hasDuplicateIds = (ids: readonly string[]): boolean => new Set(ids).size !== ids.length;

const mysqlPrefixMatches = (keyCols: readonly string[], refColumns: readonly string[]): boolean => {
  if (keyCols.length < refColumns.length) return false;
  for (let i = 0; i < refColumns.length; i++) {
    if (keyCols[i] !== refColumns[i]) return false;
  }
  return true;
};

/**
 * 检查目标表（含 PG 分区祖先）是否存在满足当前方言规则的支撑键（主键 / 唯一约束 / 唯一索引；
 * MySQL 额外允许无前缀长度、非 FULLTEXT/SPATIAL 索引的有序前导列，与 mysql/plan.ts & mysql/clipboard.ts 保持一致），
 * 能够支撑指定 `refColumns` 的外键引用。
 */
export const tableSupportsForeignKeyRef = (
  m: Model,
  refTableId: string,
  refColumns: readonly string[],
): boolean => {
  if (refColumns.length === 0) return false;
  if (m.dialect === 'mysql') {
    if (
      childrenOf(m, refTableId, 'primaryKey').some((pk) => mysqlPrefixMatches(pk.columns, refColumns)) ||
      childrenOf(m, refTableId, 'unique').some((u) => mysqlPrefixMatches(u.columns, refColumns))
    ) {
      return true;
    }
    return childrenOf(m, refTableId, 'index').some((ix) => {
      if (ix.where !== null) return false;
      const idxType = (ix.ext?.mysql?.indexType ?? ix.method).toUpperCase();
      if (idxType === 'FULLTEXT' || idxType === 'SPATIAL') return false;
      if (ix.elements.length < refColumns.length) return false;
      const lengths = ix.ext?.mysql?.lengths;
      for (let i = 0; i < refColumns.length; i++) {
        const el = ix.elements[i]!;
        if (!el.column || el.expr !== null || el.column !== refColumns[i]) return false;
        if (lengths?.[i] != null) return false;
      }
      return true;
    });
  }
  for (const tid of fkTargetKeyTables(m, refTableId)) {
    if (
      childrenOf(m, tid, 'primaryKey').some((pk) =>
        keyColumnsSupportForeignKeyRef(m.dialect, pk.columns, refColumns),
      ) ||
      childrenOf(m, tid, 'unique').some((u) => uniqueSupportsForeignKeyRef(m.dialect, u, refColumns)) ||
      childrenOf(m, tid, 'index').some((ix) => indexSupportsForeignKeyRef(m, ix, refColumns))
    ) {
      return true;
    }
  }
  return false;
};

/** 目标表上可被外键引用的候选键（主键、非 DEFERRABLE 唯一约束、或满足方言外键条件的唯一索引） */
export interface TargetForeignKeyKey {
  id: string;
  kind: 'primaryKey' | 'unique' | 'index';
  name: string;
  columns: string[];
}

/**
 * 列出目标表上所有可被当前方言外键引用的候选键（顺序：PK → 唯一约束 → 唯一索引）。
 * 自动过滤 PG DEFERRABLE 唯一约束、部分索引、表达式索引、MySQL 前缀长度索引与 SQLite 排序规则不匹配索引。
 */
export const listTargetForeignKeyKeys = (m: Model, refTableId: string): TargetForeignKeyKey[] => {
  const out: TargetForeignKeyKey[] = [];
  const seenIds = new Set<string>();
  for (const tid of fkTargetKeyTables(m, refTableId)) {
    for (const pk of childrenOf(m, tid, 'primaryKey')) {
      if (seenIds.has(pk.id)) continue;
      seenIds.add(pk.id);
      out.push({ id: pk.id, kind: 'primaryKey', name: pk.name, columns: [...pk.columns] });
    }
    for (const u of childrenOf(m, tid, 'unique').sort((a, b) => a.name.localeCompare(b.name))) {
      if (seenIds.has(u.id)) continue;
      if (m.dialect === 'pg' && u.deferrable) continue;
      seenIds.add(u.id);
      out.push({ id: u.id, kind: 'unique', name: u.name, columns: [...u.columns] });
    }
    for (const ix of childrenOf(m, tid, 'index').sort((a, b) => a.name.localeCompare(b.name))) {
      if (seenIds.has(ix.id)) continue;
      if (!ix.unique || ix.where !== null || ix.elements.length === 0) continue;
      const cols: string[] = [];
      let pureCols = true;
      for (const el of ix.elements) {
        if (!el.column || el.expr !== null) {
          pureCols = false;
          break;
        }
        cols.push(el.column);
      }
      if (!pureCols || !indexSupportsForeignKeyRef(m, ix, cols)) continue;
      seenIds.add(ix.id);
      out.push({ id: ix.id, kind: 'index', name: ix.name, columns: cols });
    }
  }
  return out;
};

/** 查找把既有主键原地更新为 candidateColumns 后会被破坏且无其他唯一键兜底的第一个外键 */
export const findBlockingForeignKeyForPkUpdate = (
  m: Model,
  pk: PrimaryKey,
  candidateColumns: readonly string[],
): ForeignKey | undefined => {
  const affected = affectedFkRefTables(m, pk.parent);
  for (const fk of all(m, 'foreignKey')) {
    if (!affected.has(fk.refTable)) continue;
    if (!keyColumnsSupportForeignKeyRef(m.dialect, pk.columns, fk.refColumns)) continue;
    if (keyColumnsSupportForeignKeyRef(m.dialect, candidateColumns, fk.refColumns)) continue;
    if (!hasOtherSupportingKeyForForeignKey(m, fk.refTable, fk.refColumns, pk.id)) {
      return fk;
    }
  }
  return undefined;
};

/** 查找把既有唯一约束原地更新为 candidate 后会被破坏且无其他唯一键兜底的第一个外键 */
export const findBlockingForeignKeyForUniqueUpdate = (
  m: Model,
  u: Unique,
  candidate: Pick<Unique, 'columns' | 'deferrable'>,
): ForeignKey | undefined => {
  if (m.dialect === 'pg' && u.deferrable) return undefined;
  const affected = affectedFkRefTables(m, u.parent);
  for (const fk of all(m, 'foreignKey')) {
    if (!affected.has(fk.refTable)) continue;
    if (!uniqueSupportsForeignKeyRef(m.dialect, u, fk.refColumns)) continue;
    if (uniqueSupportsForeignKeyRef(m.dialect, candidate, fk.refColumns)) continue;
    if (!hasOtherSupportingKeyForForeignKey(m, fk.refTable, fk.refColumns, u.id)) {
      return fk;
    }
  }
  return undefined;
};
