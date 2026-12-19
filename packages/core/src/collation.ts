// 列级排序规则校验与规范化（跨四方言唯一事实源：edit.ts / dialect validateModel / Web Inspector 共用）。
import type { Dialect } from './ir.ts';
import { MYSQL_SAFE_IDENT_RE } from './mysql/naming.ts';
import { splitMysqlTypeModifiers } from './mysql/types.ts';
import { KEYWORDS as PG_KEYWORDS } from './pg/quote.ts';
import { normalizeType as pgNormalizeType } from './pg/types.ts';
import { sqliteNormalizeCollation } from './sqlite/types.ts';

const enc = new TextEncoder();
const hasControlChar = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
};
const MSSQL_COLLATION_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const PG_UNQUOTED_IDENT_START = /^[A-Za-z_\u0080-\uFFFF]$/;
const PG_UNQUOTED_IDENT_CONT = /^[A-Za-z0-9_$\u0080-\uFFFF]$/;

const PG_NON_COLLATABLE_TYPES: ReadonlySet<string> = new Set([
  'smallint',
  'int2',
  'integer',
  'int',
  'int4',
  'bigint',
  'int8',
  'smallserial',
  'serial2',
  'serial',
  'serial4',
  'bigserial',
  'serial8',
  'numeric',
  'decimal',
  'real',
  'float4',
  'float',
  'double precision',
  'float8',
  'boolean',
  'bool',
  'date',
  'time',
  'timetz',
  'time without time zone',
  'time with time zone',
  'timestamp',
  'timestamptz',
  'timestamp without time zone',
  'timestamp with time zone',
  'interval',
  'uuid',
  'bytea',
  'json',
  'jsonb',
  'jsonpath',
  'money',
  'inet',
  'cidr',
  'macaddr',
  'macaddr8',
  'bit',
  'varbit',
  'bit varying',
  'oid',
  'xid',
  'xid8',
  'cid',
  'tid',
  'regproc',
  'regprocedure',
  'regoper',
  'regoperator',
  'regclass',
  'regtype',
  'regrole',
  'regnamespace',
  'regconfig',
  'regdictionary',
  'regcollation',
  'xml',
  'point',
  'line',
  'lseg',
  'box',
  'path',
  'polygon',
  'circle',
  'tsvector',
  'tsquery',
  'pg_lsn',
  'pg_snapshot',
  'txid_snapshot',
  'int4range',
  'int8range',
  'numrange',
  'tsrange',
  'tstzrange',
  'daterange',
  'int4multirange',
  'int8multirange',
  'nummultirange',
  'tsmultirange',
  'tstzmultirange',
  'datemultirange',
]);

const PG_INTERVAL_FIELDS_RE = /^interval\s+(?:year|month|day|hour|minute|second)\b/;

const MYSQL_NON_COLLATABLE_TYPES: ReadonlySet<string> = new Set([
  'tinyint',
  'smallint',
  'mediumint',
  'int',
  'integer',
  'bigint',
  'int1',
  'int2',
  'int3',
  'int4',
  'int8',
  'bit',
  'bool',
  'boolean',
  'decimal',
  'dec',
  'numeric',
  'fixed',
  'float',
  'float4',
  'double',
  'double precision',
  'real',
  'float8',
  'date',
  'time',
  'datetime',
  'timestamp',
  'year',
  'binary',
  'varbinary',
  'tinyblob',
  'blob',
  'mediumblob',
  'longblob',
  'json',
  'vector',
  'geometry',
  'point',
  'linestring',
  'polygon',
  'multipoint',
  'multilinestring',
  'multipolygon',
  'geometrycollection',
  'geomcollection',
]);

const MSSQL_NON_COLLATABLE_TYPES: ReadonlySet<string> = new Set([
  'bit',
  'bool',
  'boolean',
  'tinyint',
  'smallint',
  'int2',
  'int',
  'int4',
  'integer',
  'bigint',
  'int8',
  'decimal',
  'dec',
  'numeric',
  'money',
  'smallmoney',
  'float',
  'double precision',
  'real',
  'date',
  'time',
  'datetime',
  'datetime2',
  'smalldatetime',
  'datetimeoffset',
  'binary',
  'binary varying',
  'varbinary',
  'image',
  'uniqueidentifier',
  'uuid',
  'rowversion',
  'timestamp',
  'xml',
  'json',
  'vector',
  'hierarchyid',
  'geometry',
  'geography',
  'sql_variant',
]);

/**
 * 判断指定方言与列类型是否允许设置列级排序规则（COLLATE）。
 * 采用保守黑名单（仅拒绝明确不可排序的内建类型及 PG 枚举列），确保自定义域、citext、文本数组及未知类型不被误杀：
 * - SQLite：任意列类型/亲和性均支持 COLLATE；
 * - PostgreSQL：拒绝枚举列（`typeRef !== null`）及数值/布尔/时间/UUID/二进制/JSON/网络/几何/范围等内建标量及其数组，放行 text/varchar/char/bpchar/name/citext/text[] 与自定义域；
 * - MySQL：拒绝数值/日期时间/二进制/BLOB/JSON/空间/VECTOR，放行 char/varchar/text/enum/set 与未知类型；
 * - MSSQL：拒绝数值/日期时间/二进制/uniqueidentifier/rowversion/xml/json/vector/空间等，放行 char/varchar/nchar/nvarchar/text/ntext/sysname 与未知类型。
 */
export const columnTypeSupportsCollation = (
  dialect: Dialect,
  type: string,
  typeRef?: string | null,
): boolean => {
  if (dialect === 'sqlite') return true;
  if (typeRef !== undefined && typeRef !== null) return false;
  const trimmed = type.trim();
  if (!trimmed) return true;

  if (dialect === 'pg') {
    let base = trimmed;
    for (;;) {
      const next = base
        .replace(/\[\s*\d*\s*\]$/, '')
        .replace(/\s+array(?:\s*\[\s*\d*\s*\])?$/i, '')
        .trim();
      if (next === base) break;
      base = next;
    }
    if (!base) return true;
    if (/^pg_catalog\./i.test(base)) {
      base = base.slice('pg_catalog.'.length).trim();
    }
    const norm = pgNormalizeType(base);
    const withoutMod = norm
      .replace(/\(\s*\d+(?:\s*,\s*\d+)*\s*\)/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (PG_NON_COLLATABLE_TYPES.has(withoutMod) || PG_INTERVAL_FIELDS_RE.test(withoutMod)) {
      return false;
    }
    return true;
  }

  if (dialect === 'mysql') {
    const base = splitMysqlTypeModifiers(trimmed)
      .baseType.replace(/\([\s\S]*\)$/, '')
      .trim()
      .toLowerCase();
    return !MYSQL_NON_COLLATABLE_TYPES.has(base);
  }

  const base = trimmed
    .replace(/\s+/g, ' ')
    .replace(/\s*\([\s\S]*\)$/, '')
    .trim()
    .replace(/^\[([^\]]+)\]$/, '$1')
    .toLowerCase();
  return !MSSQL_NON_COLLATABLE_TYPES.has(base);
};

interface PgCollationPart {
  end: number;
  raw: string;
  quoted: boolean;
  error: string | null;
}

const parsePgCollationPart = (s: string, start: number): PgCollationPart => {
  if (start >= s.length) {
    return { end: start, raw: '', quoted: false, error: 'PostgreSQL 排序规则格式不合法' };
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
        if (!raw) return { end: i + 1, raw, quoted: true, error: 'PostgreSQL 排序规则标识符不能为空' };
        if (enc.encode(raw).length > 63) {
          return {
            end: i + 1,
            raw,
            quoted: true,
            error: `PostgreSQL 排序规则标识符 ${raw} 超出 63 字节上限`,
          };
        }
        return { end: i + 1, raw, quoted: true, error: null };
      }
      raw += ch;
      i++;
    }
    return { end: i, raw, quoted: true, error: 'PostgreSQL 排序规则缺少闭合双引号' };
  }
  if (!PG_UNQUOTED_IDENT_START.test(s[start]!)) {
    return { end: start, raw: '', quoted: false, error: `PostgreSQL 排序规则 ${s} 格式不合法` };
  }
  let i = start + 1;
  while (i < s.length && PG_UNQUOTED_IDENT_CONT.test(s[i]!)) i++;
  const part = s.slice(start, i);
  if (enc.encode(part).length > 63) {
    return {
      end: i,
      raw: part,
      quoted: false,
      error: `PostgreSQL 排序规则标识符 ${part} 超出 63 字节上限`,
    };
  }
  return { end: i, raw: part, quoted: false, error: null };
};

/** 校验 PG 未加引号片段：无 schema 或 pg_catalog 下的内建大小写敏感名（C / POSIX）与 SQL 关键字（如 default）在 PG 中未加引号会触发查无此排序规则或语法错误 */
const checkPgUnquotedPart = (part: PgCollationPart, isBuiltinCollationName: boolean): string | null => {
  if (part.quoted) return null;
  const low = part.raw.toLowerCase();
  if (isBuiltinCollationName && (low === 'c' || low === 'posix')) {
    const canonical = low.toUpperCase();
    return `PostgreSQL 排序规则 ${part.raw} 必须使用双引号（如 pg_catalog."${canonical}" 或 "${canonical}"）`;
  }
  if (PG_KEYWORDS.has(low)) {
    return `PostgreSQL 排序规则标识符 ${part.raw} 为关键字，必须使用双引号（如 "${low}"）`;
  }
  return null;
};

/**
 * 校验并规范化列级排序规则（单源真相：核心写入层、模型校验与前端属性面板共用）。
 * - `null` 或纯空白统一规范化为 `null`；
 * - MySQL 仅允许 1–64 位 ASCII 字母/数字/下划线；
 * - MSSQL 仅允许 1–128 位字母/下划线开头的标识符（如 `Latin1_General_CS_AS`）；
 * - SQLite 限制 128 字符，内置 `BINARY`/`NOCASE`/`RTRIM` 规范化为大写；
 * - PostgreSQL 允许单段或两段限定标识符（如 `"C"`、`"POSIX"`、`pg_catalog."C"`、`pg_catalog."default"`、`"en_US.utf8"`、`pg_catalog.ucs_basic`），
 *   每段不超过 63 字节；未加引号的 `C` / `POSIX` 与 SQL 关键字（如 `default`）会被拒绝以防生成非法 DDL。
 */
export const validateCollation = (
  dialect: Dialect,
  collation: string | null,
): { value: string | null; error: string | null } => {
  if (collation === null) return { value: null, error: null };
  const trimmed = collation.trim();
  if (!trimmed) return { value: null, error: null };
  if (hasControlChar(trimmed)) {
    return { value: null, error: '排序规则不能包含控制字符' };
  }
  if (dialect === 'mysql') {
    if (!MYSQL_SAFE_IDENT_RE.test(trimmed)) {
      return {
        value: null,
        error: `MySQL 排序规则名 ${trimmed} 格式不合法（仅允许 1-64 位字母、数字与下划线）`,
      };
    }
    return { value: trimmed, error: null };
  }
  if (dialect === 'mssql') {
    if (!MSSQL_COLLATION_RE.test(trimmed)) {
      return {
        value: null,
        error: `SQL Server 排序规则名 ${trimmed} 格式不合法（仅允许 1-128 位字母、数字与下划线）`,
      };
    }
    return { value: trimmed, error: null };
  }
  if (dialect === 'sqlite') {
    if (Array.from(trimmed).length > 128) {
      return { value: null, error: `SQLite 排序规则名 ${trimmed} 超出长度上限（128 字符）` };
    }
    return { value: sqliteNormalizeCollation(trimmed), error: null };
  }
  // PostgreSQL: <ident> 或 <schema>.<ident>
  const first = parsePgCollationPart(trimmed, 0);
  if (first.error) return { value: null, error: first.error };
  if (first.end === trimmed.length) {
    const unquotedErr = checkPgUnquotedPart(first, true);
    if (unquotedErr) return { value: null, error: unquotedErr };
    return { value: trimmed, error: null };
  }
  if (trimmed[first.end] !== '.') {
    return { value: null, error: `PostgreSQL 排序规则 ${trimmed} 格式不合法` };
  }
  const firstErr = checkPgUnquotedPart(first, false);
  if (firstErr) return { value: null, error: firstErr };
  const second = parsePgCollationPart(trimmed, first.end + 1);
  if (second.error) return { value: null, error: second.error };
  if (second.end !== trimmed.length) {
    return { value: null, error: `PostgreSQL 排序规则 ${trimmed} 格式不合法` };
  }
  const isPgCatalog = first.raw.toLowerCase() === 'pg_catalog';
  const secondErr = checkPgUnquotedPart(second, isPgCatalog);
  if (secondErr) return { value: null, error: secondErr };
  return { value: trimmed, error: null };
};
