// SQLite 类型亲和性、规范化、列类型校验与主键/唯一约束语义辅助。
// SQLite 非 STRICT 表按类型亲和性存储，STRICT 表仅允许 INT / INTEGER / REAL / TEXT / BLOB / ANY。
import type { Column, Table } from '../ir.ts';

export const SQLITE_STRICT_TYPES: ReadonlySet<string> = new Set([
  'INT',
  'INTEGER',
  'REAL',
  'TEXT',
  'BLOB',
  'ANY',
]);

/**
 * SQLite 列类型名中真正保留的关键字（共 66 个，经真实 SQLite 逐词跨位置与列约束实测得出）：
 * 这些词不能作为非引号类型词出现——要么不在 SQLite `%fallback ID` 中导致语法错误，
 * 要么作为列约束起始词（如 PRIMARY / NOT / NULL / UNIQUE / DEFAULT / CHECK / COLLATE /
 * CONSTRAINT / REFERENCES / DEFERRABLE / AS）改写列语义或导致读回失真。
 * 其余 80 个允许回退为普通标识符的关键字（如 WITH / WITHOUT / KEY / GENERATED / ROW /
 * TEMP / VIEW 等）可安全用于列类型名（如 TIMESTAMP WITH TIME ZONE、KEY）。
 */
export const SQLITE_TYPE_RESERVED_KEYWORDS: ReadonlySet<string> = new Set(
  'add all alter and as autoincrement between case check collate commit constraint create cross default deferrable delete distinct drop else escape except exists foreign from full group having in index indexed inner insert intersect into is isnull join left limit natural not nothing notnull null on or order outer primary references returning right select set table then to transaction union unique update using values when where'.split(
    ' ',
  ),
);

/** SQLite 合法的单个非引号类型词（与 sqliteTokenize 一致，禁止以数字开头） */
const SQLITE_TYPE_WORD_RE = /^[A-Za-z_\u0080-\uFFFD][A-Za-z0-9_$\u0080-\uFFFD]*$/;

/** SQLite 类型修饰参数里的有符号数字字面量（允许 +/- 后的单空格，线性时间无回溯） */
const SQLITE_SIGNED_NUMBER_RE =
  /^(?:[+-] ?)?(?:0[Xx][0-9A-Fa-f]+|\d+(?:\.\d*)?(?:[Ee][+-]?\d+)?|\.\d+(?:[Ee][+-]?\d+)?)$/;

const QUOTE_CHAR_RE = /["'`[\]]/;

const textEncoder = new TextEncoder();
const utf8ByteLen = (s: string): number => textEncoder.encode(s).length;

const isPlainTypeWords = (s: string): boolean => {
  if (!s) return false;
  for (const word of s.split(' ')) {
    if (!SQLITE_TYPE_WORD_RE.test(word)) return false;
  }
  return true;
};

const findSqliteTypeReservedKeyword = (s: string): string | null => {
  if (!s) return null;
  for (const word of s.split(' ')) {
    if (SQLITE_TYPE_RESERVED_KEYWORDS.has(word.toLowerCase())) return word;
  }
  return null;
};

/**
 * SQLite 解析无括号列类型时，对 UTF-8 字节长度 >= 16 且以 `ALWAYS`（不区分大小写）结尾的类型名
 * 会触发 `GENERATED ALWAYS` 截断逻辑（如 `MY_STATUS_ALWAYS` 读回为 `MY_STATUS_`，
 * `GENERATED ALWAYS` 读回为空串 `''`），造成必然读回不一致。
 */
const isSqliteAlwaysTruncatedType = (s: string): boolean =>
  s.length >= 6 && s.slice(-6).toUpperCase() === 'ALWAYS' && utf8ByteLen(s) >= 16;

/**
 * 若整段字符串是一个合法的单段引号标识符（"..."、'...'、`...`、[... ]），
 * 还原其去转义后的内容；含未闭合引号或引号外还有其他字符时返回 null。
 */
const unquoteSingleToken = (s: string): string | null => {
  if (s.length < 2) return null;
  const open = s[0]!;
  if (open === '[') {
    if (s[s.length - 1] !== ']') return null;
    return s.indexOf(']', 1) === s.length - 1 ? s.slice(1, -1) : null;
  }
  if (open !== '"' && open !== "'" && open !== '`') return null;
  const end = s.length - 1;
  if (s[end] !== open) return null;
  const parts: string[] = [];
  let i = 1;
  while (i < end) {
    const next = s.indexOf(open, i);
    if (next === -1 || next >= end) {
      parts.push(s.slice(i, end));
      break;
    }
    if (next + 1 < end && s[next + 1] === open) {
      parts.push(s.slice(i, next), open);
      i = next + 2;
    } else {
      return null;
    }
  }
  return parts.join('');
};

/**
 * 规范化 SQLite 列类型名（只做不改语义的写法统一，不做任何别名折叠）：
 * - 去首尾空白并把连续空白折叠为单空格，整体大写；
 * - 若整段是一个带引号的普通安全类型名（"MyType"、[weird]、`bt`、'Text'、"key"）且不含保留列类型关键字、
 *   不触发 >= 16 字节 `ALWAYS` 后缀截断，则去掉引号，与 PRAGMA table_xinfo 读回一致；
 * - 含保留列类型关键字（如 "primary key"、"unique"）、触发 `ALWAYS` 截断（如 "generated always"、"my_status_always"）、
 *   数字/符号/空引号/未闭合或外部带参数（如 "varchar"(10)、"a""b"）时保留引号，绝不去引号成会改语义或截断读回的写法；
 * - 空串或纯空白返回 ''（非 STRICT 表允许的无类型列）。
 */
export const sqliteNormalizeType = (input: string): string => {
  let s = input.trim().replace(/\s+/g, ' ');
  if (!s) return '';
  s = s.toUpperCase();
  const unquoted = unquoteSingleToken(s);
  if (unquoted !== null) {
    const inner = unquoted.trim().replace(/\s+/g, ' ');
    if (
      isPlainTypeWords(inner) &&
      findSqliteTypeReservedKeyword(inner) === null &&
      !isSqliteAlwaysTruncatedType(inner)
    ) {
      return inner;
    }
  }
  return s;
};

/**
 * 校验 SQLite 列类型是否合法且可无损读回（不含 STRICT 白名单校验，'' 视为合法无类型列）：
 * - 拒绝所有残留引号形态（空引号 ""/''/[]、带引号保留关键字如 "primary key"/"unique"、
 *   带引号触发 `ALWAYS` 截断的类型名、特殊引号形态如 "varchar"(10)/"a""b"/"123"/"a-b" 及未规范化的带引号名），
 *   因为 SQLite 读回会剥离/截断引号导致不一致；
 * - 拒绝真正保留的 SQLite 列类型关键字（`SQLITE_TYPE_RESERVED_KEYWORDS`）与非法语法，
 *   防止改写列约束语义或生成非法 DDL（允许 SQLite 回退为普通类型词的关键字，如 TIMESTAMP WITH TIME ZONE、KEY、GENERATED）；
 * - 拒绝无括号且 UTF-8 字节长度 >= 16 并以 `ALWAYS` 结尾的类型名（如 `MY_STATUS_ALWAYS`、`GENERATED ALWAYS`），
 *   防止触发 SQLite 的 `GENERATED ALWAYS` 截断导致读回不一致；
 * - 接受空串 ''、不带引号的普通类型名（含多词如 DOUBLE PRECISION / TIMESTAMP WITH TIME ZONE）及最多 2 个有符号数字长度参数（如 VARCHAR(255) / NUMERIC(10, 2)）。
 */
export const validateSqliteColumnType = (type: string, rawInput?: string): string | null => {
  const trimmed = type.trim();
  const s = trimmed.replace(/\s+/g, ' ');
  if (!s) return null;
  const display = rawInput ?? type;

  if (QUOTE_CHAR_RE.test(s)) {
    const unquoted = unquoteSingleToken(s);
    if (unquoted !== null) {
      const inner = unquoted.trim().replace(/\s+/g, ' ');
      if (!inner) {
        return `SQLite 列类型 ${display} 为空引号；如需声明无类型列请直接使用空字符串 ""`;
      }
      if (isPlainTypeWords(inner)) {
        const kw = findSqliteTypeReservedKeyword(inner);
        if (kw !== null) {
          return `SQLite 列类型 ${display} 包含保留关键字 ${kw.toUpperCase()}；SQLite 读回会剥离引号，不能使用带引号的保留关键字作为列类型`;
        }
        if (isSqliteAlwaysTruncatedType(inner)) {
          return `SQLite 列类型 ${display} 长度达到 16 字节且以 ALWAYS 结尾；SQLite 读回会剥离引号并在重放时按 GENERATED ALWAYS 规则截断类型名导致读回不一致，请改用其他类型名`;
        }
        return `SQLite 列类型 ${display} 不应保留引号，请使用规范写法 ${inner.toUpperCase()}`;
      }
      return `SQLite 列类型 ${display} 是特殊带引号类型名；SQLite 读回会剥离引号或改写内容导致读回不一致，请使用不带引号的标准类型名（如 INTEGER、TEXT、VARCHAR(255)）`;
    }
    return `SQLite 列类型 ${display} 包含引号且不是合法的单一普通类型名；SQLite 读回会截断或剥离引号部分导致读回不一致，请改用不带引号的标准写法（如 VARCHAR(10)）`;
  }

  const openIdx = s.indexOf('(');
  const closeIdx = s.indexOf(')');
  if (openIdx === -1 && closeIdx === -1) {
    if (!isPlainTypeWords(s)) {
      return `SQLite 列类型 ${display} 格式不合法（仅允许普通类型名及可选数字长度参数，如 INTEGER、DOUBLE PRECISION、VARCHAR(255)、NUMERIC(10, 2)）`;
    }
    const kw = findSqliteTypeReservedKeyword(s);
    if (kw !== null) {
      return `SQLite 列类型 ${display} 包含 SQLite 保留关键字 ${kw.toUpperCase()}，会改变列约束语义或导致 DDL 语法错误`;
    }
    if (isSqliteAlwaysTruncatedType(s) || isSqliteAlwaysTruncatedType(trimmed)) {
      return `SQLite 列类型 ${display} 无括号修饰、长度达到 16 字节且以 ALWAYS 结尾；SQLite 会按 GENERATED ALWAYS 规则截断类型名导致读回不一致，请改用其他类型名`;
    }
    return null;
  }

  if (openIdx <= 0 || closeIdx !== s.length - 1 || s.indexOf('(', openIdx + 1) !== -1) {
    return `SQLite 列类型 ${display} 格式不合法（仅允许普通类型名及最多 2 个数字长度参数，如 VARCHAR(255)、NUMERIC(10, 2)）`;
  }

  const base = s.slice(0, openIdx).trim();
  if (!isPlainTypeWords(base)) {
    return `SQLite 列类型 ${display} 格式不合法（仅允许普通类型名及最多 2 个数字长度参数，如 VARCHAR(255)、NUMERIC(10, 2)）`;
  }
  const kw = findSqliteTypeReservedKeyword(base);
  if (kw !== null) {
    return `SQLite 列类型 ${display} 包含 SQLite 保留关键字 ${kw.toUpperCase()}，会改变列约束语义或导致 DDL 语法错误`;
  }

  const inner = s.slice(openIdx + 1, closeIdx).trim();
  if (!inner) {
    return `SQLite 列类型 ${display} 的括号参数不能为空（如 VARCHAR(255)、NUMERIC(10, 2)）`;
  }
  const parts = inner.split(',').map((p) => p.trim());
  if (parts.length > 2 || parts.some((p) => !SQLITE_SIGNED_NUMBER_RE.test(p))) {
    return `SQLite 列类型 ${display} 的长度参数不合法（仅允许 1 至 2 个数字参数，如 VARCHAR(255)、NUMERIC(10, 2)）`;
  }
  return null;
};

/** 判断两列序列是否列与顺序完全一致 */
export const sameSqliteColumnOrder = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((id, i) => id === b[i]);

/**
 * 判断 SQLite 主键是否为 rowid 别名（仅非 WITHOUT ROWID 表的单列 INTEGER 主键）。
 * 除 rowid 别名主键外，SQLite 都会为主键创建内部索引（origin = 'pk'），
 * 并将列顺序完全相同的 UNIQUE 约束合并进该 pk 索引，导致快照读回丢失 UNIQUE 约束（Issue #177）。
 */
export const isSqliteRowidAliasPk = (
  table: Pick<Table, 'ext'>,
  pkColumns: readonly string[],
  colById: (id: string) => Pick<Column, 'type'> | undefined,
): boolean => {
  if (table.ext?.sqlite?.withoutRowid) return false;
  if (pkColumns.length !== 1) return false;
  const col = colById(pkColumns[0]!);
  return col?.type.trim().toUpperCase() === 'INTEGER';
};

/** 判断给定的 UNIQUE 列序列是否会被 SQLite 合并进主键索引（origin = 'pk'） */
export const isSqliteUniqueMergedIntoPk = (
  table: Pick<Table, 'ext'>,
  pkColumns: readonly string[],
  uniqueColumns: readonly string[],
  colById: (id: string) => Pick<Column, 'type'> | undefined,
): boolean =>
  pkColumns.length > 0 &&
  !isSqliteRowidAliasPk(table, pkColumns, colById) &&
  sameSqliteColumnOrder(uniqueColumns, pkColumns);

const BUILTIN_COLLATIONS: ReadonlySet<string> = new Set(['binary', 'nocase', 'rtrim']);

/**
 * 内置排序规则（BINARY / NOCASE / RTRIM）统一大写，与引擎读回的写法一致；自定义排序规则原样保留。
 * SQLite 的排序规则名不区分大小写，所以这只是换个写法，不改语义。
 */
export const sqliteNormalizeCollation = (collation: string | null): string | null =>
  collation && BUILTIN_COLLATIONS.has(collation.toLowerCase()) ? collation.toUpperCase() : collation;

/** 界面里推荐的 SQLite 常用类型 */
export const SQLITE_COMMON_TYPES: readonly string[] = ['INTEGER', 'TEXT', 'REAL', 'BLOB', 'NUMERIC', 'ANY'];

/** 给 MCP / AI 调用方的 SQLite 列类型写入规则说明（宏与原语 mutator 的参数描述共用） */
export const SQLITE_COLUMN_TYPE_NOTE =
  'SQLite: the declared type is kept as written (uppercased, whitespace collapsed; a fully quoted safe plain type name is unquoted). Aliases are not folded — INT / BIGINT / BOOLEAN / VARCHAR(n) / TIMESTAMP WITH TIME ZONE stay as given. Reserved SQLite type keywords (e.g. `"primary key"`, `UNIQUE`), special quoted forms (e.g. `"varchar"(10)`, `""`), and unparenthesized >=16-byte names ending with `ALWAYS` (e.g. `MY_STATUS_ALWAYS`, `GENERATED ALWAYS`) are rejected; use unquoted type names (e.g. `VARCHAR(10)`) or `type: ""` for untyped columns. Only a single-column INTEGER primary key is a rowid alias and only it may use ext.sqlite.autoincrement; INT / BIGINT primary keys are not rowid aliases. On non-STRICT tables `type: ""` declares an untyped column (BLOB affinity, not the same as ANY or TEXT); STRICT tables require INT, INTEGER, REAL, TEXT, BLOB or ANY.';
