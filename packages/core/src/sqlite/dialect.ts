import { validateCollation } from '../collation.ts';
import {
  colNamesOf,
  type DialectNaming,
  exprRefNames,
  indexColsResolved,
  keySlot,
  nameKey,
  type NameSpec,
  registerDialectNaming,
  singleRefColumn,
  UNRESOLVED,
} from '../derived-names.ts';
// SQLite 方言规格实现（注册到 @dowel/core registry）。
import type { DialectCapabilities, DialectSpec, IdentKind } from '../dialect.ts';
import { emptyModel, type Model, type Obj } from '../ir.ts';
import {
  all,
  childrenOf,
  childrenOfKinds,
  columnsOf,
  getActiveModelIndex,
  indexElementNames,
  nsNameTaken,
  objectsOfKinds,
  OverlayModelIndex,
} from '../model.ts';
import { SQLITE_REL_NS, sqliteConNs } from '../naming-ns.ts';
import { plainRefresh } from '../naming-state.ts';
import { sqliteClipboard } from './clipboard.ts';
import { sqliteJoinNames, sqliteMakeObjectName } from './naming.ts';
import {
  SQLITE_INSTANCE_LEVEL_DESCRIPTION,
  sqliteFindInstanceLevelStatement,
  sqliteIsConcurrentDdlSql,
  sqliteIsNontransactionalSql,
} from './nontx.ts';
import { sqliteCreateAll, sqlitePlan } from './plan.ts';
import {
  SQLITE_KEYWORDS,
  sqliteColumnRefs,
  sqliteExprReferences,
  sqliteIdent,
  sqliteLiteral,
  sqliteQualified,
  sqliteRenameInExpr,
  sqliteRenameQualifiedInExpr,
  sqliteTokenize,
} from './quote.ts';
import {
  isSqliteUniqueMergedIntoPk,
  SQLITE_COMMON_TYPES,
  SQLITE_STRICT_TYPES,
  sqliteNormalizeType,
  validateSqliteColumnType,
} from './types.ts';
import { sqliteVersioning } from './versioning.ts';

const EMPTY_MAIN_ID = 'dowel:empty-database:main';
const MAX_IDENT_CHARS = 128;

export const SQLITE_CAPABILITIES: DialectCapabilities = {
  schemas: false,
  defaultSchema: 'main',
  maxIdentLength: MAX_IDENT_CHARS,
  maxIdentUnit: 'chars',
  enums: false,
  sequences: false,
  partitioning: false,
  transactionalDdl: true,
  requiresTableRebuild: true,
  supportsColumnOrder: true,
  requiresExternalShadow: false,
  historyStorage: 'prefix',
  nullsNotDistinct: false,
  comments: false,
};

const isSqliteRelTaken = (m: Model, name: string, selfId: string): boolean => {
  const low = name.toLowerCase();
  const fast = nsNameTaken(m, SQLITE_REL_NS, low, selfId);
  if (fast !== undefined) return fast;
  return objectsOfKinds(m, ['table', 'index', 'opaque']).some((o) => {
    if (o.id === selfId) return false;
    if (o.kind === 'table' || o.kind === 'index' || o.kind === 'opaque') {
      return o.name.toLowerCase() === low;
    }
    return false;
  });
};

const isSqliteConTaken = (m: Model, tableId: string, name: string, selfId: string): boolean => {
  const low = name.toLowerCase();
  const fast = nsNameTaken(m, sqliteConNs(tableId), low, selfId);
  if (fast !== undefined) return fast;
  return childrenOfKinds(m, tableId, ['primaryKey', 'unique', 'check', 'foreignKey']).some((o) => {
    if (o.id === selfId) return false;
    if (
      (o.kind === 'primaryKey' || o.kind === 'unique' || o.kind === 'check' || o.kind === 'foreignKey') &&
      o.parent === tableId
    ) {
      return o.name.toLowerCase() === low;
    }
    return false;
  });
};

const SQLITE_REL_ONLY = [SQLITE_REL_NS];

const sqliteSpec = (
  tableId: string,
  ns: string[],
  n1: string,
  n2: string | null,
  label: string,
): NameSpec => ({
  key: nameKey(tableId, label, n1, n2, ns),
  cand: (j) => sqliteMakeObjectName(n1, n2, j === 0 ? label : `${label}${j}`),
  norm: (n) => n.toLowerCase(),
  ns,
});

/** 约束避让表级约束名，索引避让全库关系名（与 isSqliteConTaken / isSqliteRelTaken 一致） */
const sqliteNaming: DialectNaming = {
  dialect: 'sqlite',
  checkRefs: (expr) => exprRefNames('sqlite', expr, sqliteColumnRefs),
  slotsOf: (m, view, o) => {
    if (
      !(
        o.kind === 'primaryKey' ||
        o.kind === 'unique' ||
        o.kind === 'foreignKey' ||
        o.kind === 'check' ||
        o.kind === 'index'
      ) ||
      o.nameMode !== 'derived'
    )
      return [];
    const t = Object.hasOwn(m.objects, o.parent) ? m.objects[o.parent] : undefined;
    if (t?.kind !== 'table') return [];
    const con = [sqliteConNs(o.parent)];
    switch (o.kind) {
      case 'primaryKey':
        return [keySlot(o, sqliteSpec(o.parent, con, t.name, null, 'pkey'))];
      case 'unique':
      case 'foreignKey': {
        const names = colNamesOf(m, o.columns);
        if (!names) return UNRESOLVED;
        const label = o.kind === 'unique' ? 'key' : 'fkey';
        return [keySlot(o, sqliteSpec(o.parent, con, t.name, sqliteJoinNames(names), label))];
      }
      case 'check': {
        const ref = singleRefColumn(m, view, o.parent, exprRefNames('sqlite', o.expr, sqliteColumnRefs));
        return [keySlot(o, sqliteSpec(o.parent, con, t.name, ref, 'check'))];
      }
      case 'index':
        if (!indexColsResolved(m, o)) return UNRESOLVED;
        return [
          keySlot(
            o,
            sqliteSpec(o.parent, SQLITE_REL_ONLY, t.name, sqliteJoinNames(indexElementNames(m, o)), 'idx'),
          ),
        ];
    }
  },
};
registerDialectNaming(sqliteNaming);

const refreshSqliteDerivedNames = (m: Model, tableId: string): void => {
  const idx = getActiveModelIndex(m);
  const tr = idx instanceof OverlayModelIndex ? idx.nameTracker() : undefined;
  if (tr) tr.refresh(m, tableId);
  else plainRefresh(m, sqliteNaming, tableId);
};

const validateSqliteModel = (m: Model): string[] => {
  const errs: string[] = [];
  const ns = new Map<string, string>();
  const claim = (space: string, name: string, o: Obj) => {
    const k = `${space}\u0000${name.toLowerCase()}`;
    const prev = ns.get(k);
    if (prev && prev !== o.id) errs.push(`名字冲突（SQLite 不区分大小写）：${name}（${space}）`);
    ns.set(k, o.id);
  };
  const checkLen = (o: Obj, label: string, val: string) => {
    if (Array.from(val).length > MAX_IDENT_CHARS) {
      errs.push(`${label} ${val}：超出 SQLite 标识符长度上限（${MAX_IDENT_CHARS} 字符）`);
    }
  };
  const checkReservedPrefix = (o: Obj, val: string) => {
    const low = val.toLowerCase();
    if (low.startsWith('sqlite_')) errs.push(`${o.kind} ${val}：SQLite 保留前缀 sqlite_ 不允许使用`);
    if (low.startsWith('dowel_')) errs.push(`${o.kind} ${val}：前缀 dowel_ 保留给 Dowel 迁移历史表`);
  };

  const schemas = all(m, 'schema');
  if (schemas.length > 1) errs.push(`SQLite 仅支持单一逻辑 schema（main），发现 ${schemas.length} 个 schema`);
  for (const s of schemas) {
    if (s.name !== 'main') errs.push(`SQLite schema 名必须为 main（当前为 ${s.name}）`);
  }

  for (const o of Object.values(m.objects)) {
    checkLen(o, o.kind, o.name);
    switch (o.kind) {
      case 'enum':
        errs.push(`enum ${o.name}：SQLite 不支持独立枚举类型`);
        break;
      case 'sequence':
        errs.push(`sequence ${o.name}：SQLite 不支持独立序列`);
        break;
      case 'extension':
        errs.push(`extension ${o.name}：SQLite 不支持扩展对象`);
        break;
      case 'table':
        checkReservedPrefix(o, o.name);
        if (o.partitionBy !== null || o.partitionOf !== null) {
          errs.push(`table ${o.name}：SQLite 不支持声明式分区表`);
        }
        claim('rel', o.name, o);
        break;
      case 'column':
        claim(`col:${o.parent}`, o.name, o);
        if (o.identity)
          errs.push(`列 ${o.name}：SQLite 不支持 PG IDENTITY，请使用 INTEGER PRIMARY KEY AUTOINCREMENT`);
        if (o.typeRef) errs.push(`列 ${o.name}：SQLite 不支持枚举类型引用`);
        if (o.default && 'nextval' in o.default) errs.push(`列 ${o.name}：SQLite 不支持序列默认值`);
        if (o.collation !== null) {
          const collErr = validateCollation('sqlite', o.collation).error;
          if (collErr) errs.push(`列 ${o.name}：${collErr}`);
        }
        break;
      case 'primaryKey':
      case 'unique':
      case 'foreignKey':
      case 'check':
        claim(`con:${o.parent}`, o.name, o);
        if (o.kind === 'unique') {
          if (o.nullsNotDistinct) {
            errs.push(`唯一约束 ${o.name}：SQLite 不支持 NULLS NOT DISTINCT`);
          }
          if (o.deferrable || o.initiallyDeferred) {
            errs.push(`唯一约束 ${o.name}：SQLite 不支持 DEFERRABLE 唯一约束`);
          }
        }
        if (o.kind === 'check' && o.noInherit) {
          errs.push(`检查约束 ${o.name}：SQLite 不支持 CHECK NO INHERIT`);
        }
        if (o.kind === 'foreignKey') {
          if (o.match === 'full') errs.push(`外键 ${o.name}：SQLite 不支持 MATCH FULL`);
          if (o.initiallyDeferred && !o.deferrable) {
            errs.push(`外键 ${o.name}：INITIALLY DEFERRED 需要同时启用 DEFERRABLE`);
          }
        }
        break;
      case 'index':
        checkReservedPrefix(o, o.name);
        claim('rel', o.name, o);
        if (o.include.length > 0) errs.push(`索引 ${o.name}：SQLite 不支持 INCLUDE 覆盖列`);
        if (o.nullsNotDistinct) errs.push(`索引 ${o.name}：SQLite 不支持 NULLS NOT DISTINCT`);
        break;
      case 'opaque':
        checkReservedPrefix(o, o.name);
        claim('rel', o.name, o);
        break;
    }
  }

  for (const t of all(m, 'table')) {
    const pks = childrenOf(m, t.id, 'primaryKey');
    const pk = pks[0] ?? null;
    const cols = columnsOf(m, t.id);
    const colMap = new Map(cols.map((c) => [c.id, c]));
    if (cols.length === 0) errs.push(`表 ${t.name}：SQLite 表至少需要一列`);
    if (t.ext?.sqlite?.withoutRowid && !pk) {
      errs.push(`表 ${t.name}：WITHOUT ROWID 表必须定义 PRIMARY KEY`);
    }
    if (pk) {
      for (const u of childrenOf(m, t.id, 'unique')) {
        if (isSqliteUniqueMergedIntoPk(t, pk.columns, u.columns, (cid) => colMap.get(cid))) {
          errs.push(
            `表 ${t.name} 唯一约束 ${u.name}：SQLite 会将与非 rowid 别名主键列顺序完全相同的 UNIQUE 约束合并进主键索引（origin = 'pk'），导致读回丢失，不能重复声明`,
          );
        }
      }
    }
    for (const c of cols) {
      const typeErr = validateSqliteColumnType(c.type);
      if (typeErr) {
        errs.push(`表 ${t.name} 列 ${c.name}：${typeErr}`);
      } else if (t.ext?.sqlite?.strict) {
        const normalized = c.type.trim().toUpperCase();
        if (!normalized) {
          errs.push(
            `表 ${t.name} 列 ${c.name}：STRICT 表的列必须声明类型（INT / INTEGER / REAL / TEXT / BLOB / ANY）`,
          );
        } else if (!SQLITE_STRICT_TYPES.has(normalized)) {
          errs.push(
            `表 ${t.name} 列 ${c.name}：STRICT 表仅支持 INT / INTEGER / REAL / TEXT / BLOB / ANY 类型（当前为 ${c.type}）`,
          );
        }
      }
      if (c.ext?.sqlite?.autoincrement) {
        if (t.ext?.sqlite?.withoutRowid) {
          errs.push(`表 ${t.name} 列 ${c.name}：WITHOUT ROWID 表不能使用 AUTOINCREMENT`);
        }
        if (c.type.trim().toUpperCase() !== 'INTEGER') {
          errs.push(`表 ${t.name} 列 ${c.name}：AUTOINCREMENT 只能用于 INTEGER 类型列`);
        }
        if (!pk || pk.columns.length !== 1 || pk.columns[0] !== c.id) {
          errs.push(`表 ${t.name} 列 ${c.name}：AUTOINCREMENT 只能用于单列 PRIMARY KEY`);
        }
      }
    }
  }
  return errs;
};

const validateSqliteIdent = (name: string, kind: IdentKind): string | null => {
  if (!name.trim()) return '标识符不能为空';
  if (Array.from(name).length > MAX_IDENT_CHARS) {
    return `标识符 ${name} 超出 SQLite 长度上限（${MAX_IDENT_CHARS} 字符）`;
  }
  if (kind === 'table' || kind === 'index') {
    const low = name.toLowerCase();
    if (low.startsWith('sqlite_')) return `名称 ${name} 不能使用 SQLite 保留前缀 sqlite_`;
    if (low.startsWith('dowel_')) return `名称 ${name} 不能使用 Dowel 迁移历史保留前缀 dowel_`;
  }
  return null;
};

const formatSqliteScript = (steps: readonly { sql: string }[]): string =>
  steps.map((s) => `${s.sql};`).join('\n\n');

export const sqliteDialect: DialectSpec = {
  id: 'sqlite',
  capabilities: SQLITE_CAPABILITIES,
  quoteIdent: sqliteIdent,
  quoteQualified: sqliteQualified,
  literal: sqliteLiteral,
  keywords: SQLITE_KEYWORDS,
  tokenize: sqliteTokenize,
  columnRefs: sqliteColumnRefs,
  exprReferences: sqliteExprReferences,
  renameInExpr: sqliteRenameInExpr,
  renameQualifiedInExpr: sqliteRenameQualifiedInExpr,
  normalizeType: sqliteNormalizeType,
  commonTypes: SQLITE_COMMON_TYPES,
  emptyBase: (like, _scope) => {
    const m = emptyModel('sqlite');
    const main = Object.values(like.objects).find((o) => o.kind === 'schema' && o.name === 'main');
    const id = main?.id ?? EMPTY_MAIN_ID;
    m.objects[id] = { id, kind: 'schema', name: 'main', comment: null };
    return m;
  },
  validateIdent: validateSqliteIdent,
  formatScript: formatSqliteScript,
  validateModel: validateSqliteModel,
  refreshDerivedNames: refreshSqliteDerivedNames,
  isNameTaken: (m, space, containerId, name, selfId) => {
    if (space === 'con') return isSqliteConTaken(m, containerId, name, selfId);
    return isSqliteRelTaken(m, name, selfId);
  },
  plan: (from, to) => sqlitePlan(from, to),
  createAll: (m) => sqliteCreateAll(m),
  isNontransactionalSql: sqliteIsNontransactionalSql,
  isConcurrentDdlSql: sqliteIsConcurrentDdlSql,
  findInstanceLevelStatement: sqliteFindInstanceLevelStatement,
  instanceLevelDescription: SQLITE_INSTANCE_LEVEL_DESCRIPTION,
  clipboard: sqliteClipboard,
  versioning: sqliteVersioning,
};
