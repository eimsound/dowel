// 索引选项、元素、外键引用支撑与聚集约束冲突的校验/能力判定（跨四方言唯一事实源：core edit.ts 与 Web index-editor.ts / IndexSection.tsx / Inspector.tsx 共用）。
import type { Dialect, ForeignKey, Index, Model, Unique } from './ir.ts';
import { all, childrenOf, partitionAncestors, partitionDescendants } from './model.ts';

export const PG_INDEX_METHODS = ['btree', 'hash', 'gin', 'gist', 'brin', 'spgist'] as const;
export type PgBuiltinIndexMethod = (typeof PG_INDEX_METHODS)[number];

export const MYSQL_INDEX_TYPES = ['BTREE', 'HASH', 'FULLTEXT', 'SPATIAL'] as const;
export type MysqlIndexType = (typeof MYSQL_INDEX_TYPES)[number];

const PG_UNORDERED_METHODS: ReadonlySet<string> = new Set(['hash', 'gin', 'gist', 'brin', 'spgist']);
const PG_NON_UNIQUE_METHODS: ReadonlySet<string> = new Set(['hash', 'gin', 'gist', 'brin', 'spgist']);
const PG_NO_INCLUDE_METHODS: ReadonlySet<string> = new Set(['hash', 'gin', 'brin']);
const MYSQL_INDEX_TYPE_SET: ReadonlySet<string> = new Set(MYSQL_INDEX_TYPES);

const enc = new TextEncoder();
const PG_UNQUOTED_IDENT_START = /^[A-Za-z_\u0080-\uFFFF]$/;
const PG_UNQUOTED_IDENT_CONT = /^[A-Za-z0-9_$\u0080-\uFFFF]$/;
const PG_METHOD_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_$]*$/;

const hasControlChar = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
};

/** PG 访问方法是否支持元素排序选项（DESC / NULLS FIRST / NULLS LAST）；未知自定义方法默认放行交由影子库校验 */
export const pgMethodSupportsOrder = (method: string): boolean =>
  !PG_UNORDERED_METHODS.has(method.trim().toLowerCase() || 'btree');

/** PG 访问方法是否支持 UNIQUE；未知自定义方法默认放行交由影子库校验 */
export const pgMethodSupportsUnique = (method: string): boolean =>
  !PG_NON_UNIQUE_METHODS.has(method.trim().toLowerCase() || 'btree');

/** PG 访问方法是否支持 INCLUDE 覆盖列；未知自定义方法默认放行交由影子库校验 */
export const pgMethodSupportsInclude = (method: string): boolean =>
  !PG_NO_INCLUDE_METHODS.has(method.trim().toLowerCase() || 'btree');

/** 校验并规范化 PostgreSQL 索引方法名（缺省或纯空白归一化为 'btree'） */
export const validatePgIndexMethod = (
  method: string | undefined,
): { value: string; error: string | null } => {
  if (method === undefined) return { value: 'btree', error: null };
  const trimmed = method.trim();
  if (!trimmed) return { value: 'btree', error: null };
  if (hasControlChar(trimmed) || !PG_METHOD_IDENT_RE.test(trimmed)) {
    return { value: trimmed, error: `PostgreSQL 索引方法名 ${trimmed} 格式不合法` };
  }
  if (enc.encode(trimmed).length > 63) {
    return { value: trimmed, error: `PostgreSQL 索引方法名 ${trimmed} 超出 63 字节上限` };
  }
  return { value: trimmed.toLowerCase(), error: null };
};

interface PgIdentPart {
  end: number;
  error: string | null;
}

const parsePgIdentPart = (s: string, start: number, label: string): PgIdentPart => {
  if (start >= s.length) {
    return { end: start, error: `${label}格式不合法` };
  }
  if (s[start] === '"') {
    let i = start + 1;
    let raw = '';
    while (i < s.length) {
      const ch = s[i]!;
      if (ch === '"') {
        if (s[i + 1] === '"') {
          raw += '"';
          i += 2;
          continue;
        }
        if (!raw) return { end: i + 1, error: `${label}标识符不能为空` };
        if (enc.encode(raw).length > 63) {
          return { end: i + 1, error: `${label}标识符 ${raw} 超出 63 字节上限` };
        }
        return { end: i + 1, error: null };
      }
      raw += ch;
      i++;
    }
    return { end: i, error: `${label}缺少闭合双引号` };
  }
  if (!PG_UNQUOTED_IDENT_START.test(s[start]!)) {
    return { end: start, error: `${label} ${s} 格式不合法` };
  }
  let i = start + 1;
  while (i < s.length && PG_UNQUOTED_IDENT_CONT.test(s[i]!)) i++;
  const part = s.slice(start, i);
  if (enc.encode(part).length > 63) {
    return { end: i, error: `${label}标识符 ${part} 超出 63 字节上限` };
  }
  return { end: i, error: null };
};

/** 校验并规范化 PostgreSQL 索引元素运算符类（单段或 schema.name 两段标识符；null / 纯空白归一化为 null） */
export const validatePgOpclass = (
  opclass: string | null | undefined,
): { value: string | null; error: string | null } => {
  if (opclass == null) return { value: null, error: null };
  const trimmed = opclass.trim();
  if (!trimmed) return { value: null, error: null };
  if (hasControlChar(trimmed)) {
    return { value: null, error: 'PostgreSQL 运算符类不能包含控制字符' };
  }
  const label = 'PostgreSQL 运算符类';
  const first = parsePgIdentPart(trimmed, 0, label);
  if (first.error) return { value: null, error: first.error };
  if (first.end === trimmed.length) return { value: trimmed, error: null };
  if (trimmed[first.end] !== '.') {
    return { value: null, error: `${label} ${trimmed} 格式不合法` };
  }
  const second = parsePgIdentPart(trimmed, first.end + 1, label);
  if (second.error) return { value: null, error: second.error };
  if (second.end !== trimmed.length) {
    return { value: null, error: `${label} ${trimmed} 格式不合法` };
  }
  return { value: trimmed, error: null };
};

/** 解析并校验 MySQL 索引类型（BTREE / HASH / FULLTEXT / SPATIAL） */
export const resolveMysqlIndexType = (
  method: string | undefined,
  extIndexType: MysqlIndexType | undefined,
): { value: MysqlIndexType; error: string | null } => {
  const mTrim = method?.trim() ?? '';
  const mUpper = mTrim ? mTrim.toUpperCase() : 'BTREE';
  if (!MYSQL_INDEX_TYPE_SET.has(mUpper)) {
    return { value: 'BTREE', error: `MySQL 不支持索引方法 ${method}` };
  }
  if (extIndexType !== undefined && !MYSQL_INDEX_TYPE_SET.has(extIndexType)) {
    return { value: 'BTREE', error: `MySQL 不支持索引类型 ${extIndexType}` };
  }
  if (extIndexType !== undefined && mUpper !== 'BTREE' && mUpper !== extIndexType) {
    return {
      value: extIndexType,
      error: `MySQL 索引方法（${method}）与索引类型（${extIndexType}）冲突`,
    };
  }
  return { value: (extIndexType ?? (mUpper as MysqlIndexType)) as MysqlIndexType, error: null };
};

/** 校验 SQL Server FILLFACTOR（1–100 整数） */
export const validateMssqlFillFactor = (
  raw: number | undefined,
): { value: number | undefined; error: string | null } => {
  if (raw === undefined) return { value: undefined, error: null };
  if (!Number.isInteger(raw) || raw < 1 || raw > 100) {
    return { value: undefined, error: 'FILLFACTOR 必须是 1–100 之间的整数' };
  }
  return { value: raw, error: null };
};

/** 方言索引能力速查（前端与校验共用） */
export const dialectIndexCapabilities = (dialect: Dialect) => ({
  expressions: dialect !== 'mssql',
  methods: dialect === 'pg',
  mysqlIndexType: dialect === 'mysql',
  prefixLengths: dialect === 'mysql',
  include: dialect === 'pg' || dialect === 'mssql',
  where: dialect === 'pg' || dialect === 'sqlite' || dialect === 'mssql',
  nullsNotDistinct: dialect === 'pg',
  nullsOrder: dialect === 'pg',
  opclass: dialect === 'pg',
  elementCollation: dialect === 'pg' || dialect === 'sqlite',
  clustered: dialect === 'mssql',
  fillFactor: dialect === 'mssql',
});

export type IndexFkCandidate = Pick<Index, 'unique' | 'where' | 'elements' | 'ext'>;

/** 检查主键或唯一约束的列集合是否按当前方言规则支撑外键引用（MySQL / SQL Server 要求严格顺序一致，PG / SQLite 允许无序集合相等） */
export const keyColumnsSupportForeignKeyRef = (
  dialect: Dialect,
  cols: readonly string[],
  refColumns: readonly string[],
): boolean => {
  if (cols.length !== refColumns.length) return false;
  if (dialect === 'mysql' || dialect === 'mssql') {
    return cols.every((c, i) => c === refColumns[i]);
  }
  const a = [...cols].sort();
  const b = [...refColumns].sort();
  return a.every((c, i) => c === b[i]);
};

/**
 * 检查索引是否满足当前方言作为外键被引用唯一键的全部条件：
 * - 非部分唯一纯列索引，且列数与 refColumns 相同；
 * - PostgreSQL：无序集合相等；
 * - SQLite：无序集合相等，且各元素有效排序规则与对应父列有效排序规则（缺省为 BINARY）一致（大小写不敏感）；
 * - MySQL：严格顺序一致，且不能包含任何非空前缀长度；
 * - SQL Server：严格顺序一致。
 */
export const indexSupportsForeignKeyRef = (
  m: Model,
  ix: IndexFkCandidate,
  refColumns: readonly string[],
): boolean => {
  if (!ix.unique || ix.where !== null) return false;
  if (ix.elements.length !== refColumns.length) return false;
  const cols: string[] = [];
  for (let i = 0; i < ix.elements.length; i++) {
    const el = ix.elements[i]!;
    if (!el.column || el.expr !== null) return false;
    cols.push(el.column);
  }
  if (!keyColumnsSupportForeignKeyRef(m.dialect, cols, refColumns)) return false;
  if (m.dialect === 'mysql') {
    const lengths = ix.ext?.mysql?.lengths;
    if (lengths) {
      for (let i = 0; i < ix.elements.length; i++) {
        if (lengths[i] != null) return false;
      }
    }
  } else if (m.dialect === 'sqlite') {
    for (const el of ix.elements) {
      const col = m.objects[el.column!];
      const colEff = (col?.kind === 'column' && col.collation ? col.collation : 'BINARY').toUpperCase();
      const elEff = (
        el.collation ??
        (col?.kind === 'column' ? col.collation : null) ??
        'BINARY'
      ).toUpperCase();
      if (elEff !== colEff) return false;
    }
  }
  return true;
};

/** 检查唯一约束是否按当前方言规则支撑外键引用（PG 实测禁止外键引用 DEFERRABLE 唯一约束，允许 NULLS NOT DISTINCT） */
export const uniqueSupportsForeignKeyRef = (
  dialect: Dialect,
  u: Pick<Unique, 'columns' | 'deferrable'>,
  refColumns: readonly string[],
): boolean => {
  if (dialect === 'pg' && u.deferrable) return false;
  return keyColumnsSupportForeignKeyRef(dialect, u.columns, refColumns);
};

/** 获取表（含 PG 分区祖先表）用于解析外键支撑键的表 ID 列表 */
export const fkTargetKeyTables = (m: Model, tableId: string): string[] =>
  m.dialect === 'pg' ? [tableId, ...partitionAncestors(m, tableId).map((a) => a.id)] : [tableId];

/** 获取受表上键变更/删除影响的被引用表 ID 集合（含 PG 后代子分区） */
export const affectedFkRefTables = (m: Model, tableId: string): Set<string> =>
  new Set(m.dialect === 'pg' ? [tableId, ...partitionDescendants(m, tableId).map((d) => d.id)] : [tableId]);

/** 检查表（含 PG 分区祖先）上排除 excludeId 后，是否仍有主键、唯一约束或唯一索引能支撑指定外键引用列 */
export const hasOtherSupportingKeyForForeignKey = (
  m: Model,
  tableId: string,
  refColumns: readonly string[],
  excludeId: string,
): boolean => {
  for (const tid of fkTargetKeyTables(m, tableId)) {
    if (
      childrenOf(m, tid, 'primaryKey').some(
        (pk) => pk.id !== excludeId && keyColumnsSupportForeignKeyRef(m.dialect, pk.columns, refColumns),
      ) ||
      childrenOf(m, tid, 'unique').some(
        (u) => u.id !== excludeId && uniqueSupportsForeignKeyRef(m.dialect, u, refColumns),
      ) ||
      childrenOf(m, tid, 'index').some(
        (other) => other.id !== excludeId && indexSupportsForeignKeyRef(m, other, refColumns),
      )
    ) {
      return true;
    }
  }
  return false;
};

/** 查找把既有索引原地更新为 candidate 后会被破坏且无其他唯一键兜底的第一个外键 */
export const findBlockingForeignKeyForIndexUpdate = (
  m: Model,
  idx: Index,
  candidate: IndexFkCandidate,
): ForeignKey | undefined => {
  if (!idx.unique || idx.where !== null || !idx.elements.every((e) => e.column && e.expr === null)) {
    return undefined;
  }
  const affected = affectedFkRefTables(m, idx.parent);
  for (const fk of all(m, 'foreignKey')) {
    if (!affected.has(fk.refTable)) continue;
    if (!indexSupportsForeignKeyRef(m, idx, fk.refColumns)) continue;
    if (indexSupportsForeignKeyRef(m, candidate, fk.refColumns)) continue;
    if (!hasOtherSupportingKeyForForeignKey(m, fk.refTable, fk.refColumns, idx.id)) {
      return fk;
    }
  }
  return undefined;
};

/** 检查 SQL Server 表上排除 excludeId 后是否已存在显式声明的 CLUSTERED 主键、唯一约束或索引 */
export const hasOtherMssqlClustered = (m: Model, tableId: string, excludeId = ''): boolean =>
  childrenOf(m, tableId, 'primaryKey').some(
    (pk) => pk.id !== excludeId && pk.ext?.mssql?.clustered === true,
  ) ||
  childrenOf(m, tableId, 'unique').some((u) => u.id !== excludeId && u.ext?.mssql?.clustered === true) ||
  childrenOf(m, tableId, 'index').some((ix) => ix.id !== excludeId && ix.ext?.mssql?.clustered === true);
