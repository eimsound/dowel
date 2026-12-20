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
  type Slot,
  UNRESOLVED,
} from '../derived-names.ts';
// MSSQL（SQL Server 2019 / 2022 / 2025）方言规格实现（注册到 @dowel/core registry）。
import type { DialectCapabilities, DialectSpec, IdentKind } from '../dialect.ts';
import { type Column, emptyModel, type Model } from '../ir.ts';
import {
  all,
  childrenOf,
  childrenOfKinds,
  columnsOf,
  get,
  getActiveModelIndex,
  indexElementNames,
  nsNameTaken,
  objectsOfKinds,
  OverlayModelIndex,
} from '../model.ts';
import { mssqlIdxNs, mssqlObjNs } from '../naming-ns.ts';
import { plainRefresh } from '../naming-state.ts';
import { validateSequenceOptions } from '../sequence.ts';
import { formatMssqlScript } from './batch.ts';
import { mssqlClipboard } from './clipboard.ts';
import { isReservedMssqlSchema, MAX_MSSQL_IDENT, mssqlJoinNames, mssqlMakeObjectName } from './naming.ts';
import {
  MSSQL_INSTANCE_LEVEL_DESCRIPTION,
  mssqlFindInstanceLevelStatement,
  mssqlIsConcurrentDdlSql,
  mssqlIsNontransactionalSql,
} from './nontx.ts';
import { isMssqlPkClustered, mssqlCreateAll, mssqlDefaultNameOf, mssqlPlan } from './plan.ts';
import {
  MSSQL_KEYWORDS,
  mssqlColumnRefs,
  mssqlExprReferences,
  mssqlIdent,
  mssqlLiteral,
  mssqlQualified,
  mssqlRenameInExpr,
  mssqlRenameQualifiedInExpr,
  mssqlTokenize,
} from './quote.ts';
import { isMssqlIdentityEligibleType, MSSQL_COMMON_TYPES, mssqlNormalizeType } from './types.ts';
import { mssqlVersioning } from './versioning.ts';

const EMPTY_DBO_ID = 'dowel:empty-database:dbo';

export const MSSQL_CAPABILITIES: DialectCapabilities = {
  schemas: true,
  defaultSchema: 'dbo',
  maxIdentLength: MAX_MSSQL_IDENT,
  maxIdentUnit: 'chars',
  enums: false,
  sequences: true,
  partitioning: false,
  transactionalDdl: true,
  requiresTableRebuild: false,
  supportsColumnOrder: false,
  requiresExternalShadow: true,
  historyStorage: 'schema',
  nullsNotDistinct: false,
  comments: true,
};

const schemaOfTable = (m: Model, tableId: string): string => get(m, tableId, 'table').parent;

/** 判断对象名在 schema 级 `sys.objects` 命名空间是否已被占用（大小写不敏感） */
const isMssqlObjTaken = (m: Model, schemaId: string, name: string, selfId: string): boolean => {
  const low = name.toLowerCase();
  // 命名空间按 opaque 的父对象 ID 登记（父对象不是表时）；容器不是现存 schema 时与扫描判定可能不同，退回扫描
  if (m.objects[schemaId]?.kind === 'schema') {
    const fast = nsNameTaken(m, mssqlObjNs(schemaId), low, selfId);
    if (fast !== undefined) return fast;
  }
  return objectsOfKinds(m, [
    'table',
    'sequence',
    'primaryKey',
    'unique',
    'foreignKey',
    'check',
    'column',
    'opaque',
  ]).some((o) => {
    if (o.id === selfId) return false;
    if ((o.kind === 'table' || o.kind === 'sequence') && o.parent === schemaId) {
      return o.name.toLowerCase() === low;
    }
    if (
      (o.kind === 'primaryKey' || o.kind === 'unique' || o.kind === 'foreignKey' || o.kind === 'check') &&
      schemaOfTable(m, o.parent) === schemaId
    ) {
      return o.name.toLowerCase() === low;
    }
    if (
      o.kind === 'column' &&
      o.default &&
      selfId !== `${o.id}#df` &&
      schemaOfTable(m, o.parent) === schemaId
    ) {
      const df = mssqlDefaultNameOf(o, get(m, o.parent, 'table').name);
      return df.toLowerCase() === low;
    }
    if (o.kind === 'opaque') {
      const parentObj = m.objects[o.parent];
      const sch =
        parentObj?.kind === 'schema' ? parentObj.id : parentObj?.kind === 'table' ? parentObj.parent : null;
      if (sch === schemaId) return o.name.toLowerCase() === low;
    }
    return false;
  });
};

/** 判断索引/约束名在表级 `sys.indexes` 命名空间是否已被占用（大小写不敏感） */
const isMssqlIdxTaken = (m: Model, tableId: string, name: string, selfId: string): boolean => {
  const low = name.toLowerCase();
  const fast = nsNameTaken(m, mssqlIdxNs(tableId), low, selfId);
  if (fast !== undefined) return fast;
  return childrenOfKinds(m, tableId, ['index', 'primaryKey', 'unique']).some((o) => {
    if (o.id === selfId) return false;
    if ((o.kind === 'index' || o.kind === 'primaryKey' || o.kind === 'unique') && o.parent === tableId) {
      return o.name.toLowerCase() === low;
    }
    return false;
  });
};

const mssqlSpec = (
  tableId: string,
  ns: string[],
  prefix: string,
  n1: string,
  n2: string | null,
): NameSpec => ({
  key: nameKey(tableId, prefix, n1, n2, ns),
  cand: (j) => mssqlMakeObjectName(prefix, n1, n2, j === 0 ? null : String(j)),
  norm: (n) => n.toLowerCase(),
  ns,
});

/** 列上的带名 DEFAULT 约束推导名（DF_<table>_<col>）：有默认值且推导时为槽位，没有默认值时清理遗留的推导名 */
const mssqlColumnSlots = (m: Model, c: Column): Slot[] => {
  const ms = c.ext?.mssql;
  if (!c.default) {
    if (ms?.defaultNameMode !== 'derived' || ms.defaultName === undefined) return [];
    return [
      {
        self: `${c.id}#df`,
        spec: null,
        cur: ms.defaultName,
        write: () => {
          const mm = c.ext?.mssql;
          if (!mm) return;
          delete mm.defaultName;
          delete mm.defaultNameMode;
          if (Object.keys(mm).length === 0) {
            delete c.ext!.mssql;
            if (Object.keys(c.ext!).length === 0) delete c.ext;
          }
        },
      },
    ];
  }
  if ((ms?.defaultNameMode ?? 'derived') !== 'derived') return [];
  const t = Object.hasOwn(m.objects, c.parent) ? m.objects[c.parent] : undefined;
  if (t?.kind !== 'table') return [];
  const setName = (n: string) => {
    c.ext = { ...c.ext, mssql: { ...c.ext?.mssql, defaultName: n, defaultNameMode: 'derived' } };
  };
  const cur = ms?.defaultName;
  return [
    {
      self: `${c.id}#df`,
      spec: mssqlSpec(c.parent, [mssqlObjNs(t.parent)], 'DF', t.name, c.name),
      cur,
      write: (n) => setName(n ?? ''),
      // 尚未写进 ext 的名字只按 DF_<table>_<col> 隐式占用命名空间（与 nameEntriesOf 一致），按新对象取名
      ...(cur === undefined
        ? { implicit: true }
        : ms?.defaultNameMode === undefined
          ? { fix: () => setName(cur) }
          : {}),
    },
  ];
};

/** 约束避让 schema 级 sys.objects（PK / UQ 还要避让表级 sys.indexes），索引只避让 sys.indexes */
const mssqlNaming: DialectNaming = {
  dialect: 'mssql',
  checkRefs: (expr) => exprRefNames('mssql', expr, mssqlColumnRefs),
  slotsOf: (m, view, o) => {
    if (o.kind === 'column') return mssqlColumnSlots(m, o);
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
    const obj = [mssqlObjNs(t.parent)];
    const idx = [mssqlIdxNs(o.parent)];
    switch (o.kind) {
      case 'primaryKey':
        return [keySlot(o, mssqlSpec(o.parent, [...obj, ...idx], 'PK', t.name, null))];
      case 'unique':
      case 'foreignKey': {
        const names = colNamesOf(m, o.columns);
        if (!names) return UNRESOLVED;
        return [
          keySlot(
            o,
            o.kind === 'unique'
              ? mssqlSpec(o.parent, [...obj, ...idx], 'UQ', t.name, mssqlJoinNames(names))
              : mssqlSpec(o.parent, obj, 'FK', t.name, mssqlJoinNames(names)),
          ),
        ];
      }
      case 'check': {
        const ref = singleRefColumn(m, view, o.parent, exprRefNames('mssql', o.expr, mssqlColumnRefs));
        return [keySlot(o, mssqlSpec(o.parent, obj, 'CK', t.name, ref))];
      }
      case 'index':
        if (!indexColsResolved(m, o)) return UNRESOLVED;
        return [keySlot(o, mssqlSpec(o.parent, idx, 'IX', t.name, mssqlJoinNames(indexElementNames(m, o))))];
    }
  },
};
registerDialectNaming(mssqlNaming);

/** 推导名：带名 DEFAULT 约束 DF_<table>_<col>、PK、UQ、FK、CK、IX（稳定推导名，见 derived-names.ts） */
const refreshMssqlDerivedNames = (m: Model, tableId: string): void => {
  const idx = getActiveModelIndex(m);
  const tr = idx instanceof OverlayModelIndex ? idx.nameTracker() : undefined;
  if (tr) tr.refresh(m, tableId);
  else plainRefresh(m, mssqlNaming, tableId);
};

const validateMssqlIdent = (name: string, kind: IdentKind): string | null => {
  if (!name.trim()) return '标识符不能为空';
  if (Array.from(name).length > MAX_MSSQL_IDENT) {
    return `标识符 ${name} 超出 SQL Server 长度上限（${MAX_MSSQL_IDENT} 字符）`;
  }
  if (kind === 'schema' && isReservedMssqlSchema(name)) {
    return `schema 名称 ${name} 为 SQL Server / Dowel 保留 schema，不能使用`;
  }
  return null;
};

const validateMssqlModel = (m: Model): string[] => {
  const errs: string[] = [];
  const ns = new Map<string, string>();
  const claim = (space: string, name: string, id: string) => {
    const k = `${space}\u0000${name.toLowerCase()}`;
    const prev = ns.get(k);
    if (prev && prev !== id) errs.push(`名字冲突（SQL Server 默认不区分大小写）：${name}（${space}）`);
    ns.set(k, id);
  };
  const checkLen = (label: string, val: string) => {
    if (Array.from(val).length > MAX_MSSQL_IDENT) {
      errs.push(`${label} ${val}：超出 SQL Server 标识符长度上限（${MAX_MSSQL_IDENT} 字符）`);
    }
  };

  for (const o of Object.values(m.objects)) {
    if (o.kind !== 'opaque') checkLen(o.kind, o.name);
    switch (o.kind) {
      case 'schema':
        if (isReservedMssqlSchema(o.name)) {
          errs.push(`schema ${o.name}：为 SQL Server / Dowel 保留 schema，不能使用`);
        }
        claim('schema', o.name, o.id);
        break;
      case 'enum':
        errs.push(`enum ${o.name}：SQL Server 不支持独立枚举类型`);
        break;
      case 'extension':
        errs.push(`extension ${o.name}：SQL Server 不支持扩展对象`);
        break;
      case 'sequence':
        claim(`obj:${o.parent}`, o.name, o.id);
        if (o.ownedBy !== null) {
          errs.push(`sequence ${o.name}：SQL Server 不支持序列归属列（OWNED BY）`);
        }
        for (const err of validateSequenceOptions('mssql', o.options)) {
          errs.push(`sequence ${o.name}：${err.message}`);
        }
        break;
      case 'table':
        if (o.partitionBy !== null || o.partitionOf !== null) {
          errs.push(`table ${o.name}：SQL Server 暂不支持声明式分区表`);
        }
        claim(`obj:${o.parent}`, o.name, o.id);
        break;
      case 'column': {
        claim(`col:${o.parent}`, o.name, o.id);
        if (o.identity) {
          errs.push(
            `列 ${o.name}：SQL Server 请使用 ext.mssql.identity（IDENTITY(seed, increment)）而非 PG IDENTITY`,
          );
        }
        if (o.typeRef) errs.push(`列 ${o.name}：SQL Server 不支持枚举类型引用`);
        if (o.collation !== null) {
          const collErr = validateCollation('mssql', o.collation).error;
          if (collErr) errs.push(`列 ${o.name}：${collErr}`);
        }
        const mssqlExt = o.ext?.mssql;
        if (mssqlExt?.identity) {
          if (!isMssqlIdentityEligibleType(o.type)) {
            errs.push(
              `列 ${o.name}：IDENTITY 仅支持 tinyint / smallint / int / bigint / decimal(p,0) / numeric(p,0)（当前为 ${o.type}）`,
            );
          }
          if (!o.notNull) errs.push(`列 ${o.name}：IDENTITY 列必须为 NOT NULL`);
          if (o.default) errs.push(`列 ${o.name}：IDENTITY 列不能同时设置 DEFAULT 约束`);
        }
        if (o.default) {
          const parentTbl = m.objects[o.parent];
          if (parentTbl?.kind === 'table') {
            const dfName = mssqlDefaultNameOf(o, parentTbl.name);
            checkLen('defaultConstraint', dfName);
            claim(`obj:${parentTbl.parent}`, dfName, `${o.id}#df`);
          }
        }
        break;
      }
      case 'primaryKey':
      case 'unique': {
        const t = m.objects[o.parent];
        if (t?.kind === 'table') {
          claim(`obj:${t.parent}`, o.name, o.id);
          claim(`idx:${t.id}`, o.name, o.id);
        }
        if (o.kind === 'unique' && o.nullsNotDistinct) {
          errs.push(`唯一约束 ${o.name}：SQL Server 不支持 NULLS NOT DISTINCT`);
        }
        if (o.kind === 'unique' && (o.deferrable || o.initiallyDeferred)) {
          errs.push(`唯一约束 ${o.name}：SQL Server 不支持 DEFERRABLE 唯一约束`);
        }
        break;
      }
      case 'foreignKey': {
        const t = m.objects[o.parent];
        if (t?.kind === 'table') claim(`obj:${t.parent}`, o.name, o.id);
        // 存量 SQL Server 模型可能含 restrict（mssql/plan.ts 映射到 NO ACTION），验证期放行以保持向后兼容；
        // 新建/编辑仍由 edit.ts 拒绝 restrict。
        if (o.deferrable || o.initiallyDeferred) {
          errs.push(`外键 ${o.name}：SQL Server 不支持 DEFERRABLE 外键约束`);
        }
        if (o.match === 'full') errs.push(`外键 ${o.name}：SQL Server 不支持 MATCH FULL`);
        break;
      }
      case 'check': {
        const t = m.objects[o.parent];
        if (t?.kind === 'table') claim(`obj:${t.parent}`, o.name, o.id);
        if (o.noInherit) errs.push(`检查约束 ${o.name}：SQL Server 不支持 CHECK NO INHERIT`);
        break;
      }
      case 'index': {
        claim(`idx:${o.parent}`, o.name, o.id);
        if (o.nullsNotDistinct) errs.push(`索引 ${o.name}：SQL Server 不支持 NULLS NOT DISTINCT`);
        if (o.elements.some((e) => e.expr !== null)) {
          errs.push(`索引 ${o.name}：SQL Server 不支持直接建表达式索引，请使用计算列建索引`);
        }
        break;
      }
      case 'opaque': {
        const p = m.objects[o.parent];
        const sch = p?.kind === 'schema' ? p.id : p?.kind === 'table' ? p.parent : null;
        if (sch) claim(`obj:${sch}`, o.name, o.id);
        break;
      }
    }
  }

  for (const t of all(m, 'table')) {
    const cols = columnsOf(m, t.id);
    if (cols.length === 0) errs.push(`表 ${t.name}：SQL Server 表至少需要一列`);
    const idCols = cols.filter((c) => Boolean(c.ext?.mssql?.identity));
    if (idCols.length > 1) {
      errs.push(`表 ${t.name}：SQL Server 每表最多只能有一个 IDENTITY 列（发现 ${idCols.length} 个）`);
    }
    let clustered = 0;
    for (const pk of childrenOf(m, t.id, 'primaryKey')) {
      if (isMssqlPkClustered(m, pk)) clustered++;
    }
    for (const u of childrenOf(m, t.id, 'unique')) {
      if (u.ext?.mssql?.clustered) clustered++;
    }
    for (const ix of childrenOf(m, t.id, 'index')) {
      if (ix.ext?.mssql?.clustered) clustered++;
    }
    if (clustered > 1) {
      errs.push(`表 ${t.name}：每表最多只能有 1 个 CLUSTERED 约束或索引（当前有 ${clustered} 个）`);
    }
  }

  return errs;
};

export const mssqlDialect: DialectSpec = {
  id: 'mssql',
  capabilities: MSSQL_CAPABILITIES,
  quoteIdent: mssqlIdent,
  quoteQualified: mssqlQualified,
  literal: mssqlLiteral,
  keywords: MSSQL_KEYWORDS,
  tokenize: mssqlTokenize,
  columnRefs: mssqlColumnRefs,
  exprReferences: mssqlExprReferences,
  renameInExpr: mssqlRenameInExpr,
  renameQualifiedInExpr: mssqlRenameQualifiedInExpr,
  normalizeType: mssqlNormalizeType,
  commonTypes: MSSQL_COMMON_TYPES,
  emptyBase: (like, scope) => {
    const m = emptyModel('mssql');
    if (scope?.length && !scope.some((s) => s.toLowerCase() === 'dbo')) return m;
    const dbo = Object.values(like.objects).find(
      (o) => o.kind === 'schema' && o.name.toLowerCase() === 'dbo',
    );
    const id = dbo?.id ?? EMPTY_DBO_ID;
    m.objects[id] = { id, kind: 'schema', name: dbo?.name ?? 'dbo', comment: null };
    return m;
  },
  validateIdent: validateMssqlIdent,
  formatScript: formatMssqlScript,
  validateModel: validateMssqlModel,
  refreshDerivedNames: refreshMssqlDerivedNames,
  isNameTaken: (m, space, containerId, name, selfId) => {
    const self = selfId ? m.objects[selfId] : undefined;
    if (space === 'con') {
      const tbl = m.objects[containerId];
      if (tbl?.kind === 'table') {
        if (self?.kind === 'check' || self?.kind === 'foreignKey') {
          return isMssqlObjTaken(m, tbl.parent, name, selfId);
        }
        return isMssqlObjTaken(m, tbl.parent, name, selfId) || isMssqlIdxTaken(m, tbl.id, name, selfId);
      }
      return false;
    }
    if (self?.kind === 'index') {
      return isMssqlIdxTaken(m, self.parent, name, selfId);
    }
    return isMssqlObjTaken(m, containerId, name, selfId);
  },
  plan: (from, to, opts) => mssqlPlan(from, to, opts),
  createAll: (m, opts) => mssqlCreateAll(m, opts),
  isNontransactionalSql: mssqlIsNontransactionalSql,
  isConcurrentDdlSql: mssqlIsConcurrentDdlSql,
  findInstanceLevelStatement: mssqlFindInstanceLevelStatement,
  instanceLevelDescription: MSSQL_INSTANCE_LEVEL_DESCRIPTION,
  clipboard: mssqlClipboard,
  versioning: mssqlVersioning,
};
