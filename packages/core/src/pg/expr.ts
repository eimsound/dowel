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

/**
 * 表达式里作为列引用出现的名字。跳过：注释、函数名（后面跟括号）、类型名（`::` 之后的整个限定名，如 `::public."user"`）、
 * 限定名中前面的部分（`t.col` 的 `t`）。
 */
export const columnRefs = (expr: string): Token[] => {
  const sig = tokenize(expr).filter((x) => !isTrivia(x));
  const out: Token[] = [];
  for (let i = 0; i < sig.length; i++) {
    const x = sig[i]!;
    if (isPunct(x, ':') && isPunct(sig[i + 1], ':') && x.end === sig[i + 1]!.start) {
      // 跳过类型名：ident ( . ident )*
      i += 2;
      while (isPunct(sig[i + 1], '.') && isIdent(sig[i + 2])) i += 2;
      continue;
    }
    if (x.kind === 'other') continue;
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

/** 同时改名用的映射：schema 旧名 → 新名；(schema 旧名, 类型旧名) → 新的限定名 */
export interface QualifiedRemap {
  schemas: ReadonlyMap<string, string>;
  types: ReadonlyMap<string, ReadonlyMap<string, { schema: string; name: string }>>;
}

/**
 * 按映射**一趟**改写表达式里的限定名：每处引用只按旧名查一次表、直接换成新名，
 * 不会被后面的改名再改一次，所以两个名字对调、多个名字轮换都正确（相当于两阶段占位改名）。
 * `schema.类型` 命中类型映射时整体替换；否则只要 schema 改了名就替换 schema 部分
 * （其他对象如函数、`::regclass` 字面量、`OPERATOR(schema.op)` 仅跟着 schema 改名走，不应用类型映射）。
 */
export const remapQualifiedInExpr = (expr: string, remap: QualifiedRemap): string => {
  if (remap.schemas.size === 0 && remap.types.size === 0) return expr;
  const lower = expr.toLowerCase();
  // 快速路径：表达式里根本没出现任何旧 schema 名时不必分词
  const keys = [...remap.schemas.keys(), ...remap.types.keys()];
  const mentions = (k: string) => {
    const l = k.toLowerCase();
    if (lower.includes(l)) return true;
    const dq = l.replaceAll('"', '""');
    if (dq !== l && lower.includes(dq)) return true;
    const sq = l.replaceAll("'", "''");
    if (sq !== l && lower.includes(sq)) return true;
    const both = dq.replaceAll("'", "''");
    return both !== dq && both !== sq && lower.includes(both);
  };
  if (!keys.some(mentions)) return expr;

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
      // `::regclass` 引用关系（表/序列/索引），绝不是枚举类型：只响应 schema 改名，跳过 remap.types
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

const INTERVAL_FIELDS = new Set(['year', 'month', 'day', 'hour', 'minute', 'second']);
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
  norm = norm.replace(/\(\d+(?:,\d+)*\)/g, '');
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
