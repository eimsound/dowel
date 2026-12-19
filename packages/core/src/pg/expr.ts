// PG 表达式词法分析与列/限定名引用改写。
import type { Token } from '../plan-types.ts';
import { ident, literal } from './quote.ts';
import { normalizeType } from './types.ts';

export type { Token };

const isIdent = (t: Token | undefined): t is Token => !!t && t.kind !== 'other';
const isPunct = (t: Token | undefined, ch: string): boolean => t?.kind === 'other' && t.text === ch;
// PG 4.1.3 合法运算符字符集合（单个运算符 token 由连续的此类字符构成）
const OP_CHAR_RE = /^[+\-*/<>=~!@#%^&|`?]$/;
const isOpChar = (t: Token | undefined): t is Token =>
  t?.kind === 'other' && t.text.length === 1 && OP_CHAR_RE.test(t.text);

/** 判断 token 是否为空白或 SQL 注释（`-- ...` 或嵌套 `/* ... *\/`） */
export const isTrivia = (t: Token): boolean =>
  t.kind === 'other' && (/^\s+$/.test(t.text) || t.text.startsWith('--') || t.text.startsWith('/*'));

/** 简单的 PG 表达式词法分析：识别字符串、美元引号字符串、注释（行注释与嵌套块注释）、带引号标识符、普通标识符，其余字符原样保留 */
export const tokenize = (s: string): Token[] => {
  const out: Token[] = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i]!;
    const start = i;
    if (ch === "'" || ((ch === 'E' || ch === 'e') && s[i + 1] === "'")) {
      if (ch !== "'") i++;
      i++;
      while (i < s.length) {
        if (s[i] === '\\' && ch !== "'") i = Math.min(s.length, i + 2);
        else if (s[i] === "'" && s[i + 1] === "'") i += 2;
        else if (s[i] === "'") {
          i++;
          break;
        } else i++;
      }
      out.push({ text: s.slice(start, i), kind: 'other', start, end: i });
    } else if (ch === '$' && /^\$([A-Za-z_]\w*)?\$/.test(s.slice(i))) {
      const tag = /^\$([A-Za-z_]\w*)?\$/.exec(s.slice(i))![0];
      const close = s.indexOf(tag, i + tag.length);
      i = close < 0 ? s.length : close + tag.length;
      out.push({ text: s.slice(start, i), kind: 'other', start, end: i });
    } else if (ch === '"') {
      i++;
      while (i < s.length) {
        if (s[i] === '"' && s[i + 1] === '"') i += 2;
        else if (s[i] === '"') {
          i++;
          break;
        } else i++;
      }
      const endInner = i > start + 1 && s[i - 1] === '"' ? i - 1 : i;
      out.push({ text: s.slice(start + 1, endInner).replaceAll('""', '"'), kind: 'qident', start, end: i });
    } else if (ch === '-' && s[i + 1] === '-') {
      i += 2;
      while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i++;
      out.push({ text: s.slice(start, i), kind: 'other', start, end: i });
    } else if (ch === '/' && s[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (i < s.length && depth > 0) {
        if (s[i] === '/' && s[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (s[i] === '*' && s[i + 1] === '/') {
          depth--;
          i += 2;
        } else i++;
      }
      out.push({ text: s.slice(start, i), kind: 'other', start, end: i });
    } else if (/[A-Za-z_\u0080-\uFFFD]/.test(ch)) {
      while (i < s.length && /[A-Za-z0-9_$\u0080-\uFFFD]/.test(s[i]!)) i++;
      out.push({ text: s.slice(start, i).toLowerCase(), kind: 'ident', start, end: i });
    } else {
      i++;
      out.push({ text: ch, kind: 'other', start, end: i });
    }
  }
  return out;
};

/** PG 中不能作为未加引号列名的严格保留关键字（pg_get_keywords() catcode IN ('R', 'T')） */
export const PG_EXPR_RESERVED_KEYWORDS: ReadonlySet<string> = new Set(
  (
    'all analyse analyze and any array as asc asymmetric both case cast check collate column constraint create current_catalog current_date current_role current_schema current_time current_timestamp current_user default deferrable desc distinct do else end except false fetch for foreign from grant group having in initially intersect into lateral leading limit localtime localtimestamp not null offset on only or order placing primary references returning select session_user some symmetric system_user table then to trailing true union unique user using variadic when where window with ' +
    'authorization binary collation concurrently cross freeze full ilike inner is isnull join left like natural notnull outer overlaps right similar tablesample verbose'
  ).split(' '),
);

const PG_JSON_ITEM_TYPES: ReadonlySet<string> = new Set(['value', 'array', 'object', 'scalar']);
const PG_UNICODE_NORMAL_FORMS: ReadonlySet<string> = new Set(['nfc', 'nfd', 'nfkc', 'nfkd']);

const isAfterIsOrIsNot = (sig: readonly Token[], i: number): boolean => {
  const p1 = sig[i - 1];
  if (p1?.kind === 'ident' && p1.text === 'is' && !isPunct(sig[i - 2], '.')) return true;
  const p2 = sig[i - 2];
  return (
    p1?.kind === 'ident' &&
    p1.text === 'not' &&
    p2?.kind === 'ident' &&
    p2.text === 'is' &&
    !isPunct(sig[i - 3], '.')
  );
};

const INTERVAL_FIELDS: ReadonlySet<string> = new Set(['year', 'month', 'day', 'hour', 'minute', 'second']);

const isPgExprEnd = (t: Token | undefined): boolean => {
  if (!t) return false;
  if (t.kind === 'qident') return true;
  if (t.kind === 'ident') {
    return (
      !PG_EXPR_RESERVED_KEYWORDS.has(t.text) ||
      t.text === 'true' ||
      t.text === 'false' ||
      t.text === 'null' ||
      t.text === 'end' ||
      t.text === 'current_date' ||
      t.text === 'current_time' ||
      t.text === 'current_timestamp' ||
      t.text === 'localtime' ||
      t.text === 'localtimestamp' ||
      t.text === 'user' ||
      t.text === 'current_user' ||
      t.text === 'session_user' ||
      t.text === 'current_role' ||
      t.text === 'current_catalog' ||
      t.text === 'current_schema'
    );
  }
  return (
    t.text === ')' ||
    t.text === ']' ||
    t.text.startsWith("'") ||
    t.text.startsWith("E'") ||
    t.text.startsWith("e'") ||
    t.text.startsWith('$') ||
    /^[0-9]$/.test(t.text)
  );
};

const skipBalancedPair = (sig: readonly Token[], openIdx: number, open: string, close: string): number => {
  if (!isPunct(sig[openIdx], open)) return openIdx;
  let depth = 0;
  for (let j = openIdx; j < sig.length; j++) {
    if (isPunct(sig[j], open)) depth++;
    else if (isPunct(sig[j], close)) {
      depth--;
      if (depth === 0) return j;
    }
  }
  return sig.length - 1;
};

/** 跳过从 start 开始的 PG 类型名（含限定名、SQL 标准多词类型、类型修饰符与数组后缀），返回末尾 token 下标；未匹配返回 start - 1 */
const skipPgTypeName = (sig: readonly Token[], start: number): number => {
  const first = sig[start];
  if (!isIdent(first)) return start - 1;
  let j = start;
  if (isPunct(sig[j + 1], '.') && isIdent(sig[j + 2])) {
    j += 2;
    while (isPunct(sig[j + 1], '.') && isIdent(sig[j + 2])) j += 2;
    if (isPunct(sig[j + 1], '(')) j = skipBalancedPair(sig, j + 1, '(', ')');
  } else if (first.kind === 'ident') {
    const w0 = first.text;
    const w1 = sig[j + 1]?.kind === 'ident' ? sig[j + 1]!.text : '';
    if (w0 === 'double' && w1 === 'precision') {
      j += 1;
    } else if (w0 === 'national' && (w1 === 'character' || w1 === 'char')) {
      j += 1;
      if (sig[j + 1]?.kind === 'ident' && sig[j + 1]!.text === 'varying') j += 1;
    } else if ((w0 === 'character' || w0 === 'char' || w0 === 'nchar' || w0 === 'bit') && w1 === 'varying') {
      j += 1;
    } else if (w0 === 'time' || w0 === 'timestamp') {
      if (isPunct(sig[j + 1], '(')) j = skipBalancedPair(sig, j + 1, '(', ')');
      if (
        sig[j + 1]?.kind === 'ident' &&
        (sig[j + 1]!.text === 'with' || sig[j + 1]!.text === 'without') &&
        sig[j + 2]?.kind === 'ident' &&
        sig[j + 2]!.text === 'time' &&
        sig[j + 3]?.kind === 'ident' &&
        sig[j + 3]!.text === 'zone'
      ) {
        j += 3;
      }
    } else if (w0 === 'interval') {
      if (sig[j + 1]?.kind === 'ident' && INTERVAL_FIELDS.has(sig[j + 1]!.text)) {
        j += 1;
        if (
          sig[j + 1]?.kind === 'ident' &&
          sig[j + 1]!.text === 'to' &&
          sig[j + 2]?.kind === 'ident' &&
          INTERVAL_FIELDS.has(sig[j + 2]!.text)
        ) {
          j += 2;
        }
      }
    }
    if (isPunct(sig[j + 1], '(')) j = skipBalancedPair(sig, j + 1, '(', ')');
  } else if (isPunct(sig[j + 1], '(')) {
    j = skipBalancedPair(sig, j + 1, '(', ')');
  }

  for (;;) {
    if (isPunct(sig[j + 1], '[')) {
      j = skipBalancedPair(sig, j + 1, '[', ']');
      continue;
    }
    if (sig[j + 1]?.kind === 'ident' && sig[j + 1]!.text === 'array') {
      j += 1;
      if (isPunct(sig[j + 1], '[')) j = skipBalancedPair(sig, j + 1, '[', ']');
      continue;
    }
    break;
  }
  return j;
};

const PG_SQL_JSON_FNS: ReadonlySet<string> = new Set([
  'json_value',
  'json_query',
  'json_exists',
  'json_serialize',
  'json_object',
  'json_array',
  'json',
]);

/**
 * 表达式里作为列引用出现的名字。跳过：注释、未加引号的严格保留关键字、函数名（后面跟括号）、
 * 限定名中前面的部分（`t.col` 的 `t`）、`COLLATE` 排序规则名、`EXTRACT(<field> FROM ...)`、
 * `AT TIME ZONE` / `AT LOCAL`、类型字面量（如 `INTERVAL '1 day'`）以及类型转换
 * （`::` 后的多词/限定/数组类型名与 `CAST(... AS <type>)`、`RETURNING <type>`）。
 */
export const columnRefs = (expr: string): Token[] => {
  const sig = tokenize(expr).filter((x) => !isTrivia(x));
  const out: Token[] = [];
  const castDepths: number[] = [];
  const jsonFnStack: { depth: number; fn: string; seenPassing: boolean; seenValue: boolean }[] = [];
  const skipIndices = new Set<number>();
  let parenDepth = 0;

  for (let i = 0; i < sig.length; i++) {
    if (skipIndices.has(i)) continue;
    const x = sig[i]!;
    if (isPunct(x, '(')) {
      parenDepth++;
      continue;
    }
    if (isPunct(x, ')')) {
      if (castDepths.at(-1) === parenDepth) castDepths.pop();
      if (jsonFnStack.at(-1)?.depth === parenDepth) jsonFnStack.pop();
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }
    if (isPunct(x, ':') && isPunct(sig[i + 1], ':') && x.end === sig[i + 1]!.start) {
      const endIdx = skipPgTypeName(sig, i + 2);
      i = endIdx >= i + 2 ? endIdx : i + 1;
      continue;
    }
    const curJsonEntry = jsonFnStack.at(-1)?.depth === parenDepth ? jsonFnStack.at(-1)! : null;
    if (curJsonEntry && curJsonEntry.fn === 'json_object') {
      if (isPunct(x, ',')) {
        curJsonEntry.seenValue = false;
        continue;
      }
      if (isPunct(x, ':')) {
        curJsonEntry.seenValue = true;
        continue;
      }
    }
    if (
      x.kind === 'ident' &&
      PG_SQL_JSON_FNS.has(x.text) &&
      !isPunct(sig[i - 1], '.') &&
      isPunct(sig[i + 1], '(')
    ) {
      jsonFnStack.push({ depth: parenDepth + 1, fn: x.text, seenPassing: false, seenValue: false });
      continue;
    }
    if (x.kind === 'ident' && x.text === 'returning' && !isPunct(sig[i - 1], '.')) {
      const endIdx = skipPgTypeName(sig, i + 1);
      if (endIdx >= i + 1) i = endIdx;
      continue;
    }
    if (curJsonEntry && x.kind === 'ident' && !isPunct(sig[i - 1], '.')) {
      // PASSING <expr> AS <varname>（仅存在于 json_value / json_query / json_exists，且每个调用只出现一次）
      if (
        x.text === 'passing' &&
        !curJsonEntry.seenPassing &&
        (curJsonEntry.fn === 'json_value' ||
          curJsonEntry.fn === 'json_query' ||
          curJsonEntry.fn === 'json_exists') &&
        !isPunct(sig[i - 1], '(') &&
        !isPunct(sig[i - 1], ',') &&
        !isPunct(sig[i - 1], ':')
      ) {
        curJsonEntry.seenPassing = true;
        continue;
      }
      if (x.text === 'as' && isIdent(sig[i + 1])) {
        i++;
        continue;
      }
      // WITH|WITHOUT [CONDITIONAL|UNCONDITIONAL] [ARRAY] WRAPPER / WITH|WITHOUT UNIQUE [KEYS]
      if (x.text === 'with' || x.text === 'without') {
        let j = i + 1;
        if (
          sig[j]?.kind === 'ident' &&
          (sig[j]!.text === 'conditional' || sig[j]!.text === 'unconditional')
        ) {
          j++;
        }
        if (sig[j]?.kind === 'ident' && sig[j]!.text === 'array') j++;
        if (sig[j]?.kind === 'ident' && sig[j]!.text === 'wrapper') {
          i = j;
          continue;
        }
        if (sig[i + 1]?.kind === 'ident' && sig[i + 1]!.text === 'unique') {
          i += sig[i + 2]?.kind === 'ident' && sig[i + 2]!.text === 'keys' ? 2 : 1;
          continue;
        }
      }
      // KEEP|OMIT QUOTES [ON SCALAR STRING]
      if (
        (x.text === 'keep' || x.text === 'omit') &&
        sig[i + 1]?.kind === 'ident' &&
        sig[i + 1]!.text === 'quotes'
      ) {
        i += 1;
        if (
          sig[i + 1]?.kind === 'ident' &&
          sig[i + 1]!.text === 'on' &&
          sig[i + 2]?.kind === 'ident' &&
          sig[i + 2]!.text === 'scalar' &&
          sig[i + 3]?.kind === 'ident' &&
          sig[i + 3]!.text === 'string'
        ) {
          i += 3;
        }
        continue;
      }
      // FORMAT JSON [ENCODING <enc>]
      if (x.text === 'format' && sig[i + 1]?.kind === 'ident' && sig[i + 1]!.text === 'json') {
        i += 1;
        if (sig[i + 1]?.kind === 'ident' && sig[i + 1]!.text === 'encoding' && isIdent(sig[i + 2])) {
          i += 2;
        }
        continue;
      }
      // EMPTY [ARRAY|OBJECT] ON ...
      if (x.text === 'empty') {
        if (
          sig[i + 1]?.kind === 'ident' &&
          (sig[i + 1]!.text === 'array' || sig[i + 1]!.text === 'object') &&
          sig[i + 2]?.kind === 'ident' &&
          sig[i + 2]!.text === 'on'
        ) {
          i += 1;
          continue;
        }
        if (
          (sig[i - 1]?.kind === 'ident' && sig[i - 1]!.text === 'on') ||
          (sig[i + 1]?.kind === 'ident' && sig[i + 1]!.text === 'on')
        ) {
          continue;
        }
      }
      // ABSENT ON NULL / ERROR ON ... / ON ERROR / UNKNOWN ON ERROR
      if (
        (x.text === 'absent' && sig[i + 1]?.kind === 'ident' && sig[i + 1]!.text === 'on') ||
        (x.text === 'unknown' && sig[i + 1]?.kind === 'ident' && sig[i + 1]!.text === 'on') ||
        (x.text === 'error' &&
          ((sig[i - 1]?.kind === 'ident' && sig[i - 1]!.text === 'on') ||
            (sig[i + 1]?.kind === 'ident' && sig[i + 1]!.text === 'on')))
      ) {
        continue;
      }
      // JSON_OBJECT(<k> VALUE <v>)：每个键值对只跳过一次 VALUE 分隔关键字，值部分的同名列 value 保留
      if (
        curJsonEntry.fn === 'json_object' &&
        x.text === 'value' &&
        !curJsonEntry.seenValue &&
        !isPunct(sig[i - 1], '(') &&
        !isPunct(sig[i - 1], ',') &&
        !isPunct(sig[i - 1], ':')
      ) {
        const nxt = sig[i + 1];
        const nxt2 = sig[i + 2];
        if (
          nxt &&
          !isPunct(nxt, ',') &&
          !isPunct(nxt, ')') &&
          !(nxt.kind === 'ident' && nxt.text === 'returning') &&
          !(
            nxt.kind === 'ident' &&
            (nxt.text === 'absent' || nxt.text === 'null') &&
            nxt2?.kind === 'ident' &&
            nxt2.text === 'on'
          ) &&
          !(
            nxt.kind === 'ident' &&
            (nxt.text === 'with' || nxt.text === 'without') &&
            nxt2?.kind === 'ident' &&
            nxt2.text === 'unique'
          )
        ) {
          curJsonEntry.seenValue = true;
          continue;
        }
      }
    }
    if (x.kind === 'ident' && x.text === 'cast' && !isPunct(sig[i - 1], '.') && isPunct(sig[i + 1], '(')) {
      castDepths.push(parenDepth + 1);
      continue;
    }
    if (castDepths.at(-1) === parenDepth && x.kind === 'ident' && x.text === 'as') {
      let depth = 0;
      while (i + 1 < sig.length) {
        const nxt = sig[i + 1]!;
        if (isPunct(nxt, '(')) depth++;
        else if (isPunct(nxt, ')')) {
          if (depth === 0) break;
          depth--;
        }
        i++;
      }
      continue;
    }
    if (x.kind === 'ident' && x.text === 'collate' && !isPunct(sig[i - 1], '.')) {
      if (isIdent(sig[i + 1])) {
        i += 1;
        if (isPunct(sig[i + 1], '.') && isIdent(sig[i + 2])) i += 2;
      }
      continue;
    }
    if (
      x.kind === 'ident' &&
      x.text === 'extract' &&
      !isPunct(sig[i - 1], '.') &&
      isPunct(sig[i + 1], '(') &&
      sig[i + 2]?.kind === 'ident' &&
      sig[i + 3]?.kind === 'ident' &&
      sig[i + 3]!.text === 'from'
    ) {
      skipIndices.add(i + 2);
      continue;
    }
    if (x.kind === 'ident' && x.text === 'at' && !isPunct(sig[i - 1], '.')) {
      if (
        sig[i + 1]?.kind === 'ident' &&
        sig[i + 1]!.text === 'time' &&
        sig[i + 2]?.kind === 'ident' &&
        sig[i + 2]!.text === 'zone'
      ) {
        i += 2;
        continue;
      }
      if (sig[i + 1]?.kind === 'ident' && sig[i + 1]!.text === 'local' && isPgExprEnd(sig[i - 1])) {
        i += 1;
        continue;
      }
    }
    if (x.kind === 'other') continue;
    if (x.kind === 'ident' && PG_EXPR_RESERVED_KEYWORDS.has(x.text)) continue;
    if (
      x.kind === 'ident' &&
      x.text === 'between' &&
      !isPunct(sig[i - 1], '.') &&
      (isPgExprEnd(sig[i - 1]) || (sig[i - 1]?.kind === 'ident' && sig[i - 1]!.text === 'not'))
    ) {
      continue;
    }
    if (x.kind === 'ident' && x.text === 'unknown' && isAfterIsOrIsNot(sig, i)) {
      continue;
    }
    // PG 谓词：IS [NOT] JSON [VALUE|ARRAY|OBJECT|SCALAR] [WITH|WITHOUT UNIQUE [KEYS]]
    if (x.kind === 'ident' && x.text === 'json' && isAfterIsOrIsNot(sig, i)) {
      if (sig[i + 1]?.kind === 'ident' && PG_JSON_ITEM_TYPES.has(sig[i + 1]!.text)) i++;
      if (
        sig[i + 1]?.kind === 'ident' &&
        (sig[i + 1]!.text === 'with' || sig[i + 1]!.text === 'without') &&
        sig[i + 2]?.kind === 'ident' &&
        sig[i + 2]!.text === 'unique'
      ) {
        i += 2;
        if (sig[i + 1]?.kind === 'ident' && sig[i + 1]!.text === 'keys') i++;
      }
      continue;
    }
    // PG 谓词：IS [NOT] DOCUMENT
    if (x.kind === 'ident' && x.text === 'document' && isAfterIsOrIsNot(sig, i)) {
      continue;
    }
    // PG 谓词：IS [NOT] [NFC|NFD|NFKC|NFKD] NORMALIZED
    if (x.kind === 'ident' && x.text === 'normalized' && isAfterIsOrIsNot(sig, i)) {
      continue;
    }
    if (
      x.kind === 'ident' &&
      PG_UNICODE_NORMAL_FORMS.has(x.text) &&
      isAfterIsOrIsNot(sig, i) &&
      sig[i + 1]?.kind === 'ident' &&
      sig[i + 1]!.text === 'normalized'
    ) {
      i += 1;
      continue;
    }
    // PG 类型字面量：`<type> '...'`（如 `DATE '2020-01-01'`、`TIMESTAMP WITH TIME ZONE '...'`、`INTERVAL '1' DAY`）
    if (x.kind === 'ident' && !isPunct(sig[i - 1], '.') && !isPunct(sig[i + 1], '(')) {
      const endIdx = skipPgTypeName(sig, i);
      const after = sig[endIdx + 1];
      if (endIdx >= i && after?.kind === 'other' && after.text.startsWith("'")) {
        i = endIdx + 1;
        if (x.text === 'interval') {
          if (sig[i + 1]?.kind === 'ident' && INTERVAL_FIELDS.has(sig[i + 1]!.text)) {
            i += 1;
            if (
              sig[i + 1]?.kind === 'ident' &&
              sig[i + 1]!.text === 'to' &&
              sig[i + 2]?.kind === 'ident' &&
              INTERVAL_FIELDS.has(sig[i + 2]!.text)
            ) {
              i += 2;
            }
          }
          if (isPunct(sig[i + 1], '(')) i = skipBalancedPair(sig, i + 1, '(', ')');
        }
        continue;
      }
    }
    if (isPunct(sig[i + 1], '(') || isPunct(sig[i + 1], '.')) continue;
    out.push(x);
  }
  return out;
};

export const exprReferences = (expr: string, name: string): boolean =>
  columnRefs(expr).some((x) => x.text === name);

interface IdentQualifiedRef {
  kind: 'ident';
  schema: Token;
  name: Token;
}

interface RegclassQualifiedRef {
  kind: 'regclass';
  token: Token;
  inner: string;
  innerSchema: Token;
  innerName: Token;
}

interface OperatorSchemaRef {
  kind: 'operatorSchema';
  schema: Token;
}

type FoundQualifiedRef = IdentQualifiedRef | RegclassQualifiedRef | OperatorSchemaRef;

const isClosedIdent = (s: string, t: Token | undefined): t is Token => {
  if (!isIdent(t)) return false;
  if (t.kind === 'ident') return true;
  return t.end - t.start >= 2 && s[t.end - 1] === '"';
};

/** 检查 sig[j...] 是否是 `regclass` 或 `pg_catalog.regclass`（后不跟 `.` 或 `[`），返回结束索引（含）或 -1 */
const matchRegclassTypeEnd = (sig: readonly Token[], j: number): number => {
  const t0 = sig[j];
  if (!isIdent(t0)) return -1;
  let end = -1;
  if (t0.text === 'regclass' && !isPunct(sig[j + 1], '.')) {
    end = j;
  } else if (
    t0.text === 'pg_catalog' &&
    isPunct(sig[j + 1], '.') &&
    isIdent(sig[j + 2]) &&
    sig[j + 2]!.text === 'regclass' &&
    !isPunct(sig[j + 3], '.')
  ) {
    end = j + 2;
  }
  if (end < 0 || isPunct(sig[end + 1], '[')) return -1;
  return end;
};

/** 判断 sig[k]（单引号字符串字面量）是否显式强转为 `regclass`（`'...'::[pg_catalog.]regclass` 或 `CAST('...' AS [pg_catalog.]regclass)`） */
const isRegclassCastAt = (sig: readonly Token[], k: number): boolean => {
  if (
    isPunct(sig[k + 1], ':') &&
    isPunct(sig[k + 2], ':') &&
    sig[k + 1]!.end === sig[k + 2]!.start &&
    matchRegclassTypeEnd(sig, k + 3) >= 0
  ) {
    return true;
  }
  if (
    sig[k - 2]?.kind === 'ident' &&
    sig[k - 2]!.text === 'cast' &&
    !isPunct(sig[k - 3], '.') &&
    isPunct(sig[k - 1], '(') &&
    sig[k + 1]?.kind === 'ident' &&
    sig[k + 1]!.text === 'as'
  ) {
    const end = matchRegclassTypeEnd(sig, k + 2);
    if (end >= 0 && isPunct(sig[end + 1], ')')) return true;
  }
  return false;
};

/** 解析单引号 `::regclass` 字面量内部的 `schema.name`（仅用于 schema 改名；`regclass` 引用关系而非枚举类型） */
const parseRegclassLiteral = (expr: string, token: Token): RegclassQualifiedRef | null => {
  if (
    token.kind !== 'other' ||
    token.text.length < 2 ||
    !token.text.startsWith("'") ||
    !token.text.endsWith("'")
  ) {
    return null;
  }
  let inner = '';
  let i = token.start + 1;
  const end = token.end - 1;
  while (i < end) {
    if (expr[i] === "'") {
      if (i + 1 >= end || expr[i + 1] !== "'") return null;
      inner += "'";
      i += 2;
    } else {
      inner += expr[i]!;
      i++;
    }
  }

  const innerSig = tokenize(inner).filter((t) => !isTrivia(t));
  if (innerSig.length !== 3) return null;
  const innerSchema = innerSig[0]!;
  const dot = innerSig[1]!;
  const innerName = innerSig[2]!;
  if (!isClosedIdent(inner, innerSchema) || !isPunct(dot, '.') || !isClosedIdent(inner, innerName)) {
    return null;
  }
  return {
    kind: 'regclass',
    token,
    inner,
    innerSchema,
    innerName,
  };
};

/** 匹配 `OPERATOR ( schema . <op> )`（允许各 token 间存在空白与注释；运算符字符须紧邻），返回 schema 引用与 `)` 索引 */
const matchOperatorSchemaAt = (
  expr: string,
  sig: readonly Token[],
  i: number,
): { ref: OperatorSchemaRef; endIndex: number } | null => {
  const kw = sig[i];
  if (kw?.kind !== 'ident' || kw.text !== 'operator' || isPunct(sig[i - 1], '.')) return null;
  if (!isPunct(sig[i + 1], '(')) return null;
  const schema = sig[i + 2];
  if (!isClosedIdent(expr, schema) || !isPunct(sig[i + 3], '.')) return null;
  let j = i + 4;
  if (!isOpChar(sig[j])) return null;
  while (isOpChar(sig[j + 1]) && sig[j]!.end === sig[j + 1]!.start) j++;
  if (!isPunct(sig[j + 1], ')')) return null;
  return { ref: { kind: 'operatorSchema', schema }, endIndex: j + 1 };
};

const findQualifiedRefs = (expr: string): FoundQualifiedRef[] => {
  const sig = tokenize(expr).filter((t) => !isTrivia(t));
  const out: FoundQualifiedRef[] = [];
  for (let i = 0; i < sig.length; i++) {
    const a = sig[i]!;
    if (a.kind === 'other') {
      if (a.text.startsWith("'") && isRegclassCastAt(sig, i)) {
        const ref = parseRegclassLiteral(expr, a);
        if (ref) out.push(ref);
      }
      continue;
    }
    const opMatch = matchOperatorSchemaAt(expr, sig, i);
    if (opMatch) {
      out.push(opMatch.ref);
      i = opMatch.endIndex;
      continue;
    }
    if (isPunct(sig[i - 1], '.')) continue; // 已是限定名的后半段（如 (rec).a.b 里的 a.b）
    const dot = sig[i + 1];
    const b = sig[i + 2];
    if (isPunct(dot, '.') && isIdent(b)) {
      out.push({ kind: 'ident', schema: a, name: b });
      i += 2;
    }
  }
  return out;
};

/** 表达式里出现的两段标识符限定名 `a.b`（`a`、`b` 是普通或带引号的标识符；不含 `::regclass` 与 `OPERATOR(schema.op)`），按出现顺序 */
export const qualifiedRefs = (expr: string): { schema: Token; name: Token }[] =>
  findQualifiedRefs(expr)
    .filter((ref): ref is IdentQualifiedRef => ref.kind === 'ident')
    .map(({ schema, name }) => ({ schema, name }));

/** 类型改名映射：(schema 旧名, 类型旧名) → 新的限定名 */
export type QualifiedTypeRemap = ReadonlyMap<string, ReadonlyMap<string, { schema: string; name: string }>>;

/** 同时改名用的映射：schema 旧名 → 新名；(schema 旧名, 类型旧名) → 新的限定名；(schema 旧名, 关系/序列旧名) → 新的限定名（仅作用于 ::regclass） */
export interface QualifiedRemap {
  schemas: ReadonlyMap<string, string>;
  types: QualifiedTypeRemap;
  relations?: QualifiedTypeRemap;
}

const exprMentionsAnyKey = (expr: string, keys: Iterable<string>): boolean => {
  const lower = expr.toLowerCase();
  for (const k of keys) {
    const l = k.toLowerCase();
    if (lower.includes(l)) return true;
    const dq = l.replaceAll('"', '""');
    if (dq !== l && lower.includes(dq)) return true;
    const sq = l.replaceAll("'", "''");
    if (sq !== l && lower.includes(sq)) return true;
    const both = dq.replaceAll("'", "''");
    if (both !== dq && both !== sq && lower.includes(both)) return true;
  }
  return false;
};

/**
 * 按映射**一趟**改写表达式里的限定名：每处引用只按旧名查一次表、直接换成新名，
 * 不会被后面的改名再改一次，所以两个名字对调、多个名字轮换都正确（相当于两阶段占位改名）。
 * `schema.类型` 命中类型映射时整体替换；否则只要 schema 改了名就替换 schema 部分
 * （其他对象如函数、`::regclass` 字面量、`OPERATOR(schema.op)` 仅跟着 schema 改名走，不应用类型映射）。
 */
export const remapQualifiedInExpr = (expr: string, remap: QualifiedRemap): string => {
  const hasRels = (remap.relations?.size ?? 0) > 0;
  if (remap.schemas.size === 0 && remap.types.size === 0 && !hasRels) return expr;
  // 快速路径：表达式里根本没出现任何旧 schema 名时不必分词
  if (
    !exprMentionsAnyKey(expr, [
      ...remap.schemas.keys(),
      ...remap.types.keys(),
      ...(remap.relations ? remap.relations.keys() : []),
    ])
  )
    return expr;

  let out = '';
  let last = 0;
  for (const ref of findQualifiedRefs(expr)) {
    if (ref.kind === 'ident') {
      const ty = remap.types.get(ref.schema.text)?.get(ref.name.text);
      if (ty) {
        out +=
          expr.slice(last, ref.schema.start) +
          ident(ty.schema) +
          expr.slice(ref.schema.end, ref.name.start) +
          ident(ty.name);
        last = ref.name.end;
        continue;
      }
      const sch = remap.schemas.get(ref.schema.text);
      if (sch === undefined) continue;
      out += expr.slice(last, ref.schema.start) + ident(sch);
      last = ref.schema.end;
    } else if (ref.kind === 'operatorSchema') {
      const sch = remap.schemas.get(ref.schema.text);
      if (sch === undefined) continue;
      out += expr.slice(last, ref.schema.start) + ident(sch);
      last = ref.schema.end;
    } else {
      // `::regclass` 引用关系（表/序列/索引），绝不是枚举类型：命中 relations 映射时整体替换，否则仅响应 schema 改名
      const rel = remap.relations?.get(ref.innerSchema.text)?.get(ref.innerName.text);
      if (rel) {
        const nextInner =
          ref.inner.slice(0, ref.innerSchema.start) +
          ident(rel.schema) +
          ref.inner.slice(ref.innerSchema.end, ref.innerName.start) +
          ident(rel.name) +
          ref.inner.slice(ref.innerName.end);
        out += expr.slice(last, ref.token.start) + literal(nextInner);
        last = ref.token.end;
        continue;
      }
      const sch = remap.schemas.get(ref.innerSchema.text);
      if (sch === undefined) continue;
      const nextInner =
        ref.inner.slice(0, ref.innerSchema.start) + ident(sch) + ref.inner.slice(ref.innerSchema.end);
      out += expr.slice(last, ref.token.start) + literal(nextInner);
      last = ref.token.end;
    }
  }
  return out + expr.slice(last);
};

/** 改写表达式里的限定名 `schema.name`（类型改名、schema 改名时用） */
export const renameQualifiedInExpr = (
  expr: string,
  schema: string,
  name: string | null,
  to: { schema: string; name: string | null },
): string => {
  if (name === null) {
    return remapQualifiedInExpr(expr, { schemas: new Map([[schema, to.schema]]), types: new Map() });
  }
  return remapQualifiedInExpr(expr, {
    schemas: new Map(),
    types: new Map([[schema, new Map([[name, { schema: to.schema, name: to.name! }]])]]),
  });
};

export const renameInExpr = (expr: string, from: string, to: string): string => {
  let out = expr;
  for (const x of columnRefs(expr).reverse())
    if (x.text === from) out = out.slice(0, x.start) + ident(to) + out.slice(x.end);
  return out;
};

/**
 * 将 PG 函数/过程/聚合的签名名拆成 `[对象名, "(参数列表)"]`（从末尾 `)` 反向匹配成对括号，正确跳过引号内字符）。
 */
export const splitRoutineName = (name: string): [string, string] | null => {
  if (!name.endsWith(')')) return null;
  let depth = 0;
  let quote: '"' | "'" | null = null;
  for (let i = name.length - 1; i >= 0; i--) {
    const ch = name[i]!;
    if (quote !== null) {
      if (ch === quote) {
        if (i > 0 && name[i - 1] === quote) {
          i--;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ')') {
      depth++;
    } else if (ch === '(') {
      depth--;
      if (depth === 0) return [name.slice(0, i), name.slice(i)];
    }
  }
  return null;
};

const ROUTINE_ARG_MODES = new Set(['in', 'out', 'inout', 'variadic']);

const startsMultiWordPgType = (ts: readonly Token[]): boolean => {
  if (ts[0]?.kind !== 'ident') return false;
  const t0 = ts[0].text;
  const t1 = ts[1]?.kind === 'ident' ? ts[1].text : '';
  const t2 = ts[2]?.kind === 'ident' ? ts[2].text : '';
  const t3 = ts[3]?.kind === 'ident' ? ts[3].text : '';
  if (t0 === 'double' && t1 === 'precision') return true;
  if ((t0 === 'character' || t0 === 'char' || t0 === 'nchar' || t0 === 'bit') && t1 === 'varying')
    return true;
  if (t0 === 'national' && (t1 === 'character' || t1 === 'char')) return true;
  if (
    (t0 === 'time' || t0 === 'timestamp') &&
    (t1 === 'with' || t1 === 'without') &&
    t2 === 'time' &&
    t3 === 'zone'
  )
    return true;
  if (t0 === 'interval' && INTERVAL_FIELDS.has(t1)) return true;
  if (t0 === 'setof') return true;
  return false;
};

const formatPgTypeTokens = (ts: readonly Token[]): string => {
  let out = '';
  for (let i = 0; i < ts.length; i++) {
    const cur = ts[i]!;
    const prev = ts[i - 1];
    const piece = cur.kind === 'qident' ? (cur.text === 'char' ? '"char"' : ident(cur.text)) : cur.text;
    if (prev) {
      const noSpaceBefore =
        cur.kind === 'other' &&
        (cur.text === '.' ||
          cur.text === '(' ||
          cur.text === ')' ||
          cur.text === '[' ||
          cur.text === ']' ||
          cur.text === ',');
      const noSpaceAfter =
        prev.kind === 'other' && (prev.text === '.' || prev.text === '(' || prev.text === '[');
      const adjacentOther =
        prev.kind === 'other' && cur.kind === 'other' && prev.text !== ')' && prev.text !== ',';
      if (!noSpaceBefore && !noSpaceAfter && !adjacentOther) out += ' ';
    }
    out += piece;
  }
  return out;
};

const normalizeRoutineArgType = (rawTokens: readonly Token[]): string => {
  // 折叠尾部 SQL 标准 `ARRAY` / `ARRAY[n]` 为 `[]`
  let ts = rawTokens;
  let arraySuffix = '';
  while (ts.length >= 2) {
    // 尾部 `ARRAY[digits]`
    if (ts.at(-1)?.kind === 'other' && ts.at(-1)!.text === ']') {
      let open = ts.length - 2;
      while (open >= 0 && !(ts[open]!.kind === 'other' && ts[open]!.text === '[')) open--;
      if (open > 0 && ts[open - 1]!.kind === 'ident' && ts[open - 1]!.text === 'array') {
        ts = ts.slice(0, open - 1);
        arraySuffix = '[]';
        continue;
      }
    }
    if (ts.at(-1)!.kind === 'ident' && ts.at(-1)!.text === 'array') {
      ts = ts.slice(0, -1);
      arraySuffix = '[]';
      continue;
    }
    break;
  }
  const formatted = formatPgTypeTokens(ts) + arraySuffix;
  let norm = normalizeType(formatted);
  // PG pg_proc.proargtypes 不保留纯数字类型修饰符（如 varchar(20) / numeric(10,2) / character(1) / bit(1) / timestamp(6)）
  // 跳过双引号标识符，避免误删如 "t(1)" / "s(1)"."t(2)" 中的括号数字
  norm = norm.replace(/"(?:""|[^"])*"|\(\d+(?:,\d+)*\)/g, (m) => (m.startsWith('"') ? m : ''));
  // PG 数组类型 OID 不区分维度（integer[][] 与 integer[] 为同一 OID）
  norm = norm.replace(/(?:\[\]){2,}$/, '[]');
  if (norm === 'bpchar' || norm === 'bpchar[]') norm = norm.replace('bpchar', 'character');
  if (norm.startsWith('national character varying'))
    norm = norm.replace('national character varying', 'character varying');
  else if (norm.startsWith('national char varying'))
    norm = norm.replace('national char varying', 'character varying');
  else if (norm.startsWith('national character')) norm = norm.replace('national character', 'character');
  else if (norm.startsWith('national char')) norm = norm.replace('national char', 'character');
  else if (norm.startsWith('nchar varying')) norm = norm.replace('nchar varying', 'character varying');
  else if (norm === 'nchar' || norm === 'nchar[]') norm = norm.replace('nchar', 'character');
  return norm;
};

/**
 * 计算 PG 函数 / 存储过程 / 聚合的规范类型身份签名（对应 pg_proc 唯一键 `(proname, proargtypes)`）：
 * 忽略参数名、参数默认值、OUT 参数及 IN / INOUT / VARIADIC 模式关键字，保留输入参数类型顺序。
 */
export const canonicalPgRoutineName = (name: string): string => {
  const split = splitRoutineName(name);
  if (!split) return name;
  const [prefix, argsWithParens] = split;
  const inner = argsWithParens.slice(1, -1).trim();
  if (!inner || inner === '*') return `${prefix}()`;
  const toks = tokenize(inner).filter((t) => !isTrivia(t));
  if (toks.length === 0) return `${prefix}()`;

  // 按顶层逗号切分参数
  const params: Token[][] = [];
  let cur: Token[] = [];
  let paren = 0;
  let bracket = 0;
  for (const t of toks) {
    if (t.kind === 'other' && t.text === '(') paren++;
    else if (t.kind === 'other' && t.text === ')') paren = Math.max(0, paren - 1);
    else if (t.kind === 'other' && t.text === '[') bracket++;
    else if (t.kind === 'other' && t.text === ']') bracket = Math.max(0, bracket - 1);
    else if (t.kind === 'other' && t.text === ',' && paren === 0 && bracket === 0) {
      params.push(cur);
      cur = [];
      continue;
    }
    cur.push(t);
  }
  if (cur.length > 0) params.push(cur);

  const argTypes: string[] = [];
  for (const rawParam of params) {
    // 截断 DEFAULT / = 默认值子句
    let end = rawParam.length;
    let p = 0;
    let b = 0;
    for (let i = 0; i < rawParam.length; i++) {
      const t = rawParam[i]!;
      if (t.kind === 'other' && t.text === '(') p++;
      else if (t.kind === 'other' && t.text === ')') p = Math.max(0, p - 1);
      else if (t.kind === 'other' && t.text === '[') b++;
      else if (t.kind === 'other' && t.text === ']') b = Math.max(0, b - 1);
      else if (
        p === 0 &&
        b === 0 &&
        ((t.kind === 'ident' && t.text === 'default') || (t.kind === 'other' && t.text === '='))
      ) {
        end = i;
        break;
      }
    }
    let ts = rawParam.slice(0, end);
    if (ts.length === 0) continue;

    let strippedName = false;
    // 1) 前置参数模式：IN / OUT / INOUT / IN OUT / VARIADIC
    if (ts[0]!.kind === 'ident' && ROUTINE_ARG_MODES.has(ts[0]!.text)) {
      if (ts[0]!.text === 'out') continue;
      if (ts[0]!.text === 'in' && ts[1]?.kind === 'ident' && ts[1].text === 'out') {
        ts = ts.slice(2);
      } else {
        ts = ts.slice(1);
      }
    } else if (
      ts.length >= 3 &&
      (ts[0]!.kind === 'ident' || ts[0]!.kind === 'qident') &&
      ts[1]!.kind === 'ident' &&
      ROUTINE_ARG_MODES.has(ts[1]!.text)
    ) {
      // 2) `argname argmode argtype` 写法
      if (ts[1]!.text === 'out') continue;
      if (ts[1]!.text === 'in' && ts[2]?.kind === 'ident' && ts[2].text === 'out') {
        ts = ts.slice(3);
      } else {
        ts = ts.slice(2);
      }
      strippedName = true;
    }

    if (ts.length === 0) continue;
    // 3) 剥离可选的单个参数名 token（不误伤限定类型 schema.type、带修饰符类型、数组与多词内置 SQL 类型）
    if (!strippedName && ts.length >= 2 && (ts[0]!.kind === 'ident' || ts[0]!.kind === 'qident')) {
      const next = ts[1]!;
      const isTypeContinuation =
        (next.kind === 'other' && (next.text === '.' || next.text === '(' || next.text === '[')) ||
        (next.kind === 'ident' && next.text === 'array') ||
        startsMultiWordPgType(ts);
      if (!isTypeContinuation) {
        ts = ts.slice(1);
      }
    }
    if (ts.length === 0) continue;
    argTypes.push(normalizeRoutineArgType(ts));
  }

  return `${prefix}(${argTypes.join(', ')})`;
};

const isKw = (t: Token | undefined, kw: string): boolean => t?.kind === 'ident' && t.text === kw;

/** 匹配处于类型位置的限定枚举类型名 `schema.type`（不前接 `.`，不后接 `.` 或 `(`） */
const matchQualifiedTypeAt = (sig: readonly Token[], i: number): { schema: Token; name: Token } | null => {
  const schema = sig[i];
  const dot = sig[i + 1];
  const name = sig[i + 2];
  if (!isIdent(schema) || !isPunct(dot, '.') || !isIdent(name)) return null;
  if (isPunct(sig[i - 1], '.') || isPunct(sig[i + 3], '.') || isPunct(sig[i + 3], '(')) return null;
  return { schema, name };
};

const findMatchingParen = (sig: readonly Token[], openIdx: number): number => {
  if (!isPunct(sig[openIdx], '(')) return -1;
  let depth = 0;
  for (let i = openIdx; i < sig.length; i++) {
    if (isPunct(sig[i], '(')) depth++;
    else if (isPunct(sig[i], ')')) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
};

const splitTopLevelComma = (sig: readonly Token[], start: number, end: number): Token[][] => {
  const items: Token[][] = [];
  let cur: Token[] = [];
  let paren = 0;
  let bracket = 0;
  for (let i = start; i < end; i++) {
    const t = sig[i]!;
    if (isPunct(t, '(')) paren++;
    else if (isPunct(t, ')')) paren = Math.max(0, paren - 1);
    else if (isPunct(t, '[')) bracket++;
    else if (isPunct(t, ']')) bracket = Math.max(0, bracket - 1);
    else if (isPunct(t, ',') && paren === 0 && bracket === 0) {
      if (cur.length > 0) items.push(cur);
      cur = [];
      continue;
    }
    cur.push(t);
  }
  if (cur.length > 0) items.push(cur);
  return items;
};

/** 跳过对象自身名 `name` 或 `schema.name`，返回其后的 token 索引；不是标识符则返回 -1 */
const skipObjectName = (sig: readonly Token[], i: number): number => {
  if (!isIdent(sig[i])) return -1;
  if (isPunct(sig[i + 1], '.') && isIdent(sig[i + 2])) return i + 3;
  return i + 1;
};

const collectRoutineParamTypeRefs = (
  sig: readonly Token[],
  openIdx: number,
  closeIdx: number,
  add: (ref: { schema: Token; name: Token }) => void,
) => {
  // 聚合函数支持 `agg(direct_args ORDER BY agg_args)`：先按顶层逗号拆分，再按顶层 `ORDER BY` 拆分
  const segments: Token[][] = [];
  for (const rawItem of splitTopLevelComma(sig, openIdx + 1, closeIdx)) {
    let segStart = 0;
    let paren = 0;
    let bracket = 0;
    for (let i = 0; i < rawItem.length; i++) {
      const t = rawItem[i]!;
      if (isPunct(t, '(')) paren++;
      else if (isPunct(t, ')')) paren = Math.max(0, paren - 1);
      else if (isPunct(t, '[')) bracket++;
      else if (isPunct(t, ']')) bracket = Math.max(0, bracket - 1);
      else if (paren === 0 && bracket === 0 && isKw(t, 'order') && isKw(rawItem[i + 1], 'by')) {
        if (i > segStart) segments.push(rawItem.slice(segStart, i));
        segStart = i + 2;
        i++;
      }
    }
    if (segStart < rawItem.length) segments.push(rawItem.slice(segStart));
  }

  for (const rawParam of segments) {
    // 截断 DEFAULT / = 默认值子句（默认值内部的 `::` / `CAST` 由通用表达式扫描处理）
    let end = rawParam.length;
    let p = 0;
    let b = 0;
    for (let i = 0; i < rawParam.length; i++) {
      const t = rawParam[i]!;
      if (isPunct(t, '(')) p++;
      else if (isPunct(t, ')')) p = Math.max(0, p - 1);
      else if (isPunct(t, '[')) b++;
      else if (isPunct(t, ']')) b = Math.max(0, b - 1);
      else if (p === 0 && b === 0 && (isKw(t, 'default') || isPunct(t, '='))) {
        end = i;
        break;
      }
    }
    let ts = rawParam.slice(0, end);
    if (ts.length === 0) continue;

    let strippedName = false;
    if (ts[0]!.kind === 'ident' && ROUTINE_ARG_MODES.has(ts[0]!.text)) {
      ts = ts[0]!.text === 'in' && isKw(ts[1], 'out') ? ts.slice(2) : ts.slice(1);
    } else if (
      ts.length >= 3 &&
      isIdent(ts[0]) &&
      ts[1]!.kind === 'ident' &&
      ROUTINE_ARG_MODES.has(ts[1]!.text)
    ) {
      ts = ts[1]!.text === 'in' && isKw(ts[2], 'out') ? ts.slice(3) : ts.slice(2);
      strippedName = true;
    }

    if (ts.length === 0) continue;
    if (!strippedName && ts.length >= 2 && isIdent(ts[0])) {
      const next = ts[1]!;
      const isTypeContinuation =
        (next.kind === 'other' && (next.text === '.' || next.text === '(' || next.text === '[')) ||
        isKw(next, 'array') ||
        startsMultiWordPgType(ts);
      if (!isTypeContinuation) ts = ts.slice(1);
    }
    if (isKw(ts[0], 'setof')) ts = ts.slice(1);
    const ref = matchQualifiedTypeAt(ts, 0);
    if (ref) add(ref);
  }
};

/** 收集 `CREATE TYPE ... AS (col type, ...)` 或 `RETURNS TABLE (col type, ...)` 字段列表中的限定类型引用 */
const collectTypedFieldListRefs = (
  sig: readonly Token[],
  openIdx: number,
  closeIdx: number,
  add: (ref: { schema: Token; name: Token }) => void,
) => {
  for (const field of splitTopLevelComma(sig, openIdx + 1, closeIdx)) {
    if (!isIdent(field[0])) continue;
    const ref = matchQualifiedTypeAt(field, 1);
    if (ref) add(ref);
  }
};

/**
 * 仅在真正的 PostgreSQL **类型位置**一趟改写不透明对象 SQL 中的限定枚举类型引用：
 * - 表达式级类型位置：`::schema.type` 与 `CAST(... AS schema.type)`（含数组后缀 `[]`）；
 * - 例程（`FUNCTION` / `PROCEDURE` / `AGGREGATE`）参数类型列表、`RETURNS [SETOF]`、`RETURNS TABLE(...)`、
 *   聚合 `STYPE`/`MSTYPE`/`BASETYPE`，以及 `DROP` / `COMMENT ON` 例程签名参数列表（绝不改写例程自身名与函数调用）；
 * - `CREATE DOMAIN <self> [AS] <base_type>` 的基类型（绝不改写域自身名）；
 * - `CREATE TYPE <self> AS (col <field_type>, ...)` 复合类型字段类型（与 `AS RANGE (SUBTYPE = ...)`；绝不改写类型自身名）。
 * 绝不改写列引用（如 `SELECT orders.status`）、表引用（`FROM orders.orders`）、函数调用（`public.mood(1)`）或对象自身名。
 */
export const remapOpaqueEnumTypeRefs = (
  sql: string,
  types: QualifiedTypeRemap,
  opts?: { routineArgsOnly?: boolean },
): string => {
  if (types.size === 0 || !exprMentionsAnyKey(sql, types.keys())) return sql;

  const sig = tokenize(sql).filter((t) => !isTrivia(t));
  if (sig.length === 0) return sql;

  const byStart = new Map<number, { schema: Token; name: Token }>();
  const add = (ref: { schema: Token; name: Token }) => {
    if (!byStart.has(ref.schema.start)) byStart.set(ref.schema.start, ref);
  };

  if (opts?.routineArgsOnly) {
    if (isPunct(sig[0], '(')) {
      const closeIdx = findMatchingParen(sig, 0);
      if (closeIdx > 0) collectRoutineParamTypeRefs(sig, 0, closeIdx, add);
    }
  } else if (isKw(sig[0], 'create')) {
    let j = 1;
    if (isKw(sig[j], 'or') && isKw(sig[j + 1], 'replace')) j += 2;
    if (isKw(sig[j], 'domain')) {
      const afterName = skipObjectName(sig, j + 1);
      if (afterName > 0) {
        const typeIdx = isKw(sig[afterName], 'as') ? afterName + 1 : afterName;
        const ref = matchQualifiedTypeAt(sig, typeIdx);
        if (ref) add(ref);
      }
    } else if (isKw(sig[j], 'type')) {
      const afterName = skipObjectName(sig, j + 1);
      if (afterName > 0 && isKw(sig[afterName], 'as')) {
        if (isPunct(sig[afterName + 1], '(')) {
          const closeIdx = findMatchingParen(sig, afterName + 1);
          if (closeIdx > 0) collectTypedFieldListRefs(sig, afterName + 1, closeIdx, add);
        } else if (isKw(sig[afterName + 1], 'range') && isPunct(sig[afterName + 2], '(')) {
          const closeIdx = findMatchingParen(sig, afterName + 2);
          if (closeIdx > 0) {
            for (const item of splitTopLevelComma(sig, afterName + 3, closeIdx)) {
              if (isKw(item[0], 'subtype') && isPunct(item[1], '=')) {
                const ref = matchQualifiedTypeAt(item, 2);
                if (ref) add(ref);
              }
            }
          }
        }
      }
    } else if (isKw(sig[j], 'function') || isKw(sig[j], 'procedure') || isKw(sig[j], 'aggregate')) {
      const kind = sig[j]!.text;
      const afterName = skipObjectName(sig, j + 1);
      if (afterName > 0 && isPunct(sig[afterName], '(')) {
        const closeIdx = findMatchingParen(sig, afterName);
        if (closeIdx > 0) {
          collectRoutineParamTypeRefs(sig, afterName, closeIdx, add);
          let k = closeIdx + 1;
          if (kind === 'function' && isKw(sig[k], 'returns')) {
            k++;
            if (isKw(sig[k], 'table') && isPunct(sig[k + 1], '(')) {
              const tblClose = findMatchingParen(sig, k + 1);
              if (tblClose > 0) collectTypedFieldListRefs(sig, k + 1, tblClose, add);
            } else {
              if (isKw(sig[k], 'setof')) k++;
              const ref = matchQualifiedTypeAt(sig, k);
              if (ref) add(ref);
            }
          } else if (kind === 'aggregate' && isPunct(sig[k], '(')) {
            const optClose = findMatchingParen(sig, k);
            if (optClose > 0) {
              for (const item of splitTopLevelComma(sig, k + 1, optClose)) {
                if (
                  (isKw(item[0], 'stype') || isKw(item[0], 'mstype') || isKw(item[0], 'basetype')) &&
                  isPunct(item[1], '=')
                ) {
                  const ref = matchQualifiedTypeAt(item, 2);
                  if (ref) add(ref);
                }
              }
            }
          }
        }
      }
    }
  } else if (isKw(sig[0], 'drop')) {
    let j = 1;
    if (isKw(sig[j], 'function') || isKw(sig[j], 'procedure') || isKw(sig[j], 'aggregate')) {
      j++;
      if (isKw(sig[j], 'if') && isKw(sig[j + 1], 'exists')) j += 2;
      const afterName = skipObjectName(sig, j);
      if (afterName > 0 && isPunct(sig[afterName], '(')) {
        const closeIdx = findMatchingParen(sig, afterName);
        if (closeIdx > 0) collectRoutineParamTypeRefs(sig, afterName, closeIdx, add);
      }
    }
  } else if (isKw(sig[0], 'comment') && isKw(sig[1], 'on')) {
    const j = 2;
    if (isKw(sig[j], 'function') || isKw(sig[j], 'procedure') || isKw(sig[j], 'aggregate')) {
      const afterName = skipObjectName(sig, j + 1);
      if (afterName > 0 && isPunct(sig[afterName], '(')) {
        const closeIdx = findMatchingParen(sig, afterName);
        if (closeIdx > 0) collectRoutineParamTypeRefs(sig, afterName, closeIdx, add);
      }
    }
  }

  // 通用表达式级类型位置：`::schema.type` 与 `CAST(... AS schema.type)`
  for (let i = 0; i < sig.length; i++) {
    if (isPunct(sig[i], ':') && isPunct(sig[i + 1], ':') && sig[i]!.end === sig[i + 1]!.start) {
      const ref = matchQualifiedTypeAt(sig, i + 2);
      if (ref) add(ref);
      i++;
      continue;
    }
    if (isKw(sig[i], 'cast') && !isPunct(sig[i - 1], '.') && isPunct(sig[i + 1], '(')) {
      let depth = 1;
      for (let m = i + 2; m < sig.length && depth > 0; m++) {
        if (isPunct(sig[m], '(')) depth++;
        else if (isPunct(sig[m], ')')) depth--;
        else if (depth === 1 && isKw(sig[m], 'as')) {
          const ref = matchQualifiedTypeAt(sig, m + 1);
          if (ref) add(ref);
          break;
        }
      }
    }
  }

  if (byStart.size === 0) return sql;
  const refs = [...byStart.values()].sort((a, b) => a.schema.start - b.schema.start);

  let out = '';
  let last = 0;
  let changed = false;
  for (const ref of refs) {
    const ty = types.get(ref.schema.text)?.get(ref.name.text);
    if (!ty) continue;
    changed = true;
    out +=
      sql.slice(last, ref.schema.start) +
      ident(ty.schema) +
      sql.slice(ref.schema.end, ref.name.start) +
      ident(ty.name);
    last = ref.name.end;
  }
  return changed ? out + sql.slice(last) : sql;
};

/** 同步改写不透明对象（ddl / drop / 例程签名参数列表）里处于类型位置的限定枚举引用（edit.ts 与 pg/plan.ts 共用） */
export const remapOpaqueObjectEnumRefs = <
  T extends { objType: string; name: string; ddl: string[]; drop: string },
>(
  o: T,
  types: QualifiedTypeRemap,
): T => {
  if (types.size === 0) return o;
  let ddlChanged = false;
  const ddl = o.ddl.map((s) => {
    const next = remapOpaqueEnumTypeRefs(s, types);
    if (next !== s) ddlChanged = true;
    return next;
  });
  const drop = remapOpaqueEnumTypeRefs(o.drop, types);
  let name = o.name;
  if (o.objType === 'function' || o.objType === 'procedure' || o.objType === 'aggregate') {
    const split = splitRoutineName(o.name);
    if (split) {
      const nextArgs = remapOpaqueEnumTypeRefs(split[1], types, { routineArgsOnly: true });
      if (nextArgs !== split[1]) name = split[0] + nextArgs;
    }
  }
  if (!ddlChanged && drop === o.drop && name === o.name) return o;
  return { ...o, name, ddl, drop };
};
