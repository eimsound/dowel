// 列级排序规则校验与规范化（跨四方言唯一事实源：edit.ts / dialect validateModel / Web Inspector 共用）。
import type { Dialect } from './ir.ts';
import { MYSQL_SAFE_IDENT_RE } from './mysql/naming.ts';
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

const parsePgCollationPart = (s: string, start: number): { end: number; error: string | null } => {
  if (start >= s.length) return { end: start, error: 'PostgreSQL 排序规则格式不合法' };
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
        if (!raw) return { end: i + 1, error: 'PostgreSQL 排序规则标识符不能为空' };
        if (enc.encode(raw).length > 63) {
          return { end: i + 1, error: `PostgreSQL 排序规则标识符 ${raw} 超出 63 字节上限` };
        }
        return { end: i + 1, error: null };
      }
      raw += ch;
      i++;
    }
    return { end: i, error: 'PostgreSQL 排序规则缺少闭合双引号' };
  }
  if (!PG_UNQUOTED_IDENT_START.test(s[start]!)) {
    return { end: start, error: `PostgreSQL 排序规则 ${s} 格式不合法` };
  }
  let i = start + 1;
  while (i < s.length && PG_UNQUOTED_IDENT_CONT.test(s[i]!)) i++;
  const part = s.slice(start, i);
  if (enc.encode(part).length > 63) {
    return { end: i, error: `PostgreSQL 排序规则标识符 ${part} 超出 63 字节上限` };
  }
  return { end: i, error: null };
};

/**
 * 校验并规范化列级排序规则（单源真相：核心写入层、模型校验与前端属性面板共用）。
 * - `null` 或纯空白统一规范化为 `null`；
 * - MySQL 仅允许 1–64 位 ASCII 字母/数字/下划线；
 * - MSSQL 仅允许 1–128 位字母/下划线开头的标识符（如 `Latin1_General_CS_AS`）；
 * - SQLite 限制 128 字符，内置 `BINARY`/`NOCASE`/`RTRIM` 规范化为大写；
 * - PostgreSQL 允许单段或两段限定标识符（如 `"C"`、`"POSIX"`、`pg_catalog."default"`、`"en_US.utf8"`），每段不超过 63 字节。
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
  if (first.end === trimmed.length) return { value: trimmed, error: null };
  if (trimmed[first.end] !== '.') {
    return { value: null, error: `PostgreSQL 排序规则 ${trimmed} 格式不合法` };
  }
  const second = parsePgCollationPart(trimmed, first.end + 1);
  if (second.error) return { value: null, error: second.error };
  if (second.end !== trimmed.length) {
    return { value: null, error: `PostgreSQL 排序规则 ${trimmed} 格式不合法` };
  }
  return { value: trimmed, error: null };
};
