// 索引选项与元素校验/能力判定（跨四方言唯一事实源：core edit.ts、dialect validateModel 与 Web IndexSection 共用）。
import type { Dialect } from './ir.ts';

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
