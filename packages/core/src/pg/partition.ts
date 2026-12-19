import { exprRefNames } from '../derived-names.ts';
// PostgreSQL 分区边界解析/格式化/校验、存量 partitionBy 字符串解析与分区键列引用提取。
import type { Column, Model, PartitionKey, PartitionSpec, PartitionStrategy, Table } from '../ir.ts';
import { getActiveModelIndex } from '../model.ts';
import { columnRefs, renameInExpr } from './expr.ts';
import { ident } from './quote.ts';

export type PartitionBound =
  | { kind: 'default' }
  | { kind: 'range'; from: string[]; to: string[] }
  | { kind: 'list'; values: string[] }
  | { kind: 'hash'; modulus: number; remainder: number };

/** 在 PG SQL 片段中跳过从位置 i 开始的字面量/引号标识符/注释，返回跳过后的新下标；否则返回 -1 */
const skipPgAtom = (s: string, i: number): number => {
  const ch = s[i]!;
  if (ch === "'" || ((ch === 'E' || ch === 'e') && s[i + 1] === "'")) {
    const escaped = ch !== "'";
    let j = escaped ? i + 2 : i + 1;
    while (j < s.length) {
      if (escaped && s[j] === '\\') j += 2;
      else if (s[j] === "'" && s[j + 1] === "'") j += 2;
      else if (s[j] === "'") return j + 1;
      else j++;
    }
    return s.length;
  }
  if (ch === '"') {
    let j = i + 1;
    while (j < s.length) {
      if (s[j] === '"' && s[j + 1] === '"') j += 2;
      else if (s[j] === '"') return j + 1;
      else j++;
    }
    return s.length;
  }
  if (ch === '$') {
    const m = /^\$([A-Za-z_]\w*)?\$/.exec(s.slice(i));
    if (m) {
      const tag = m[0];
      const close = s.indexOf(tag, i + tag.length);
      return close < 0 ? s.length : close + tag.length;
    }
  }
  if (ch === '-' && s[i + 1] === '-') {
    const nl = s.indexOf('\n', i + 2);
    return nl < 0 ? s.length : nl + 1;
  }
  if (ch === '/' && s[i + 1] === '*') {
    let depth = 1;
    let j = i + 2;
    while (j < s.length && depth > 0) {
      if (s[j] === '/' && s[j + 1] === '*') {
        depth++;
        j += 2;
      } else if (s[j] === '*' && s[j + 1] === '/') {
        depth--;
        j += 2;
      } else j++;
    }
    return j;
  }
  return -1;
};

/** 从 s[openIdx] === '(' 出发，找到匹配的 ')' 下标；未闭合返回 -1 */
export const findMatchingParen = (s: string, openIdx: number): number => {
  if (s[openIdx] !== '(') return -1;
  let depth = 0;
  let i = openIdx;
  while (i < s.length) {
    const next = skipPgAtom(s, i);
    if (next >= 0) {
      i = next;
      continue;
    }
    const ch = s[i]!;
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
};

/** 按顶层逗号切分 PG SQL 列表（忽略字符串、引号、注释及括号/方括号内的逗号） */
export const splitTopLevel = (s: string): string[] => {
  if (!s.trim()) return [];
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < s.length) {
    const next = skipPgAtom(s, i);
    if (next >= 0) {
      i = next;
      continue;
    }
    const ch = s[i]!;
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      out.push(s.slice(start, i).trim());
      start = i + 1;
    }
    i++;
  }
  out.push(s.slice(start).trim());
  return out;
};

/** 解析 PG 分区边界子句：DEFAULT / RANGE / LIST / HASH */
export const parsePartitionBound = (bound: string): PartitionBound | null => {
  const s = bound.trim();
  if (!s) return null;
  if (/^DEFAULT$/i.test(s)) return { kind: 'default' };
  const head = /^FOR\s+VALUES\s+/i.exec(s);
  if (!head) return null;
  const rest = s.slice(head[0].length).trim();

  // LIST: FOR VALUES IN (...)
  const inMatch = /^IN\s*\(/i.exec(rest);
  if (inMatch) {
    const open = inMatch[0].length - 1;
    const close = findMatchingParen(rest, open);
    if (close < 0 || rest.slice(close + 1).trim() !== '') return null;
    const values = splitTopLevel(rest.slice(open + 1, close));
    if (!values.length || values.some((v) => !v)) return null;
    return { kind: 'list', values };
  }

  // RANGE: FOR VALUES FROM (...) TO (...)
  const fromMatch = /^FROM\s*\(/i.exec(rest);
  if (fromMatch) {
    const open1 = fromMatch[0].length - 1;
    const close1 = findMatchingParen(rest, open1);
    if (close1 < 0) return null;
    const afterFrom = rest.slice(close1 + 1);
    const toMatch = /^\s*TO\s*\(/i.exec(afterFrom);
    if (!toMatch) return null;
    const open2 = close1 + 1 + toMatch[0].length - 1;
    const close2 = findMatchingParen(rest, open2);
    if (close2 < 0 || rest.slice(close2 + 1).trim() !== '') return null;
    const from = splitTopLevel(rest.slice(open1 + 1, close1));
    const to = splitTopLevel(rest.slice(open2 + 1, close2));
    if (!from.length || !to.length || from.some((v) => !v) || to.some((v) => !v)) return null;
    return { kind: 'range', from, to };
  }

  // HASH: FOR VALUES WITH (modulus M, remainder R)
  const withMatch = /^WITH\s*\(/i.exec(rest);
  if (withMatch) {
    const open = withMatch[0].length - 1;
    const close = findMatchingParen(rest, open);
    if (close < 0 || rest.slice(close + 1).trim() !== '') return null;
    const items = splitTopLevel(rest.slice(open + 1, close));
    if (items.length !== 2) return null;
    let modulus: number | null = null;
    let remainder: number | null = null;
    for (const item of items) {
      const kv = /^(modulus|remainder)\s+(-?\d+)$/i.exec(item);
      if (!kv) return null;
      const val = Number(kv[2]);
      if (!Number.isSafeInteger(val)) return null;
      if (kv[1]!.toLowerCase() === 'modulus') {
        if (modulus !== null) return null;
        modulus = val;
      } else {
        if (remainder !== null) return null;
        remainder = val;
      }
    }
    if (modulus === null || remainder === null) return null;
    return { kind: 'hash', modulus, remainder };
  }

  return null;
};

/** 将结构化分区边界格式化为 PG SQL 边界子句 */
export const formatPartitionBound = (parsed: PartitionBound): string => {
  switch (parsed.kind) {
    case 'default':
      return 'DEFAULT';
    case 'range':
      return `FOR VALUES FROM (${parsed.from.map((v) => v.trim()).join(', ')}) TO (${parsed.to.map((v) => v.trim()).join(', ')})`;
    case 'list':
      return `FOR VALUES IN (${parsed.values.map((v) => v.trim()).join(', ')})`;
    case 'hash':
      return `FOR VALUES WITH (modulus ${parsed.modulus}, remainder ${parsed.remainder})`;
  }
};

export type PartitionBoundError =
  | { code: 'syntax' }
  | { code: 'hash_no_default' }
  | { code: 'strategy_mismatch'; actual: string; expected: string }
  | { code: 'range_count_mismatch' }
  | { code: 'range_key_count'; actual: number; expected: number }
  | { code: 'list_empty' }
  | { code: 'hash_modulus' }
  | { code: 'hash_remainder'; remainder: number; modulus: number };

/** 结构化校验分区边界，返回错误码及参数或 null（合法），便于前端按语言环境展示 */
export const validatePartitionBoundCode = (
  strategy: PartitionStrategy,
  bound: string,
  keyCount?: number,
): PartitionBoundError | null => {
  const parsed = parsePartitionBound(bound);
  if (!parsed) return { code: 'syntax' };
  if (parsed.kind === 'default') {
    if (strategy === 'hash') return { code: 'hash_no_default' };
    return null;
  }
  if (parsed.kind !== strategy) {
    return {
      code: 'strategy_mismatch',
      actual: parsed.kind.toUpperCase(),
      expected: strategy.toUpperCase(),
    };
  }
  if (parsed.kind === 'range') {
    if (parsed.from.length !== parsed.to.length) {
      return { code: 'range_count_mismatch' };
    }
    if (keyCount !== undefined && parsed.from.length !== keyCount) {
      return { code: 'range_key_count', actual: parsed.from.length, expected: keyCount };
    }
    return null;
  }
  if (parsed.kind === 'list') {
    if (!parsed.values.length) return { code: 'list_empty' };
    return null;
  }
  if (parsed.modulus < 1) return { code: 'hash_modulus' };
  if (parsed.remainder < 0 || parsed.remainder >= parsed.modulus) {
    return { code: 'hash_remainder', remainder: parsed.remainder, modulus: parsed.modulus };
  }
  return null;
};

/** 校验分区边界是否匹配给定策略与分区键数量；返回错误信息或 null（合法） */
export const validatePartitionBound = (
  strategy: PartitionStrategy,
  bound: string,
  keyCount?: number,
): string | null => {
  const err = validatePartitionBoundCode(strategy, bound, keyCount);
  if (!err) return null;
  switch (err.code) {
    case 'syntax':
      return '分区边界语法不合法';
    case 'hash_no_default':
      return 'HASH 分区不支持 DEFAULT 子分区';
    case 'strategy_mismatch':
      return `分区边界类型（${err.actual}）与父表分区策略（${err.expected}）不匹配`;
    case 'range_count_mismatch':
      return 'RANGE 分区边界的 FROM 与 TO 值数量必须一致';
    case 'range_key_count':
      return `RANGE 分区边界的值数量（${err.actual}）必须与分区键数量（${err.expected}）一致`;
    case 'list_empty':
      return 'LIST 分区边界至少需要一个值';
    case 'hash_modulus':
      return 'HASH 分区的 modulus 必须为正整数（>= 1）';
    case 'hash_remainder':
      return `HASH 分区的 remainder 必须满足 0 <= remainder < modulus（当前 ${err.remainder} / ${err.modulus}）`;
  }
};

/** 沿 partitionOf 链找根表（带环保护），供内部与 model.ts 共享 */
const findRootTableId = (m: Model, tableId: string): string => {
  const seen = new Set<string>();
  let cur = tableId;
  while (!seen.has(cur)) {
    seen.add(cur);
    const t = m.objects[cur];
    if (t?.kind !== 'table' || !t.partitionOf) return cur;
    if (!Object.hasOwn(m.objects, t.partitionOf.parent)) return cur;
    cur = t.partitionOf.parent;
  }
  return cur;
};

const sortByPos = (cols: Column[]): Column[] =>
  cols.sort((a, b) => (a.pos < b.pos ? -1 : a.pos > b.pos ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

const tableColumns = (m: Model, tableId: string): Column[] => {
  const root = findRootTableId(m, tableId);
  const idx = getActiveModelIndex(m);
  if (idx) {
    const rootCols = idx.columnsOf(root);
    if (root === tableId || rootCols.length > 0) return rootCols;
    return sortByPos([...rootCols, ...idx.childrenRef(tableId, 'column')]);
  }
  const rootCols = sortByPos(
    Object.values(m.objects).filter((o): o is Column => o.kind === 'column' && o.parent === root),
  );
  if (root === tableId || rootCols.length > 0) return rootCols;
  return sortByPos(
    Object.values(m.objects).filter(
      (o): o is Column => o.kind === 'column' && (o.parent === root || o.parent === tableId),
    ),
  );
};

/** 读取一个 PG 标识符（带引号或不带引号）及后续位置 */
const readIdent = (s: string, start: number): { name: string; raw: string; end: number } | null => {
  let i = start;
  while (i < s.length && /\s/.test(s[i]!)) i++;
  if (i >= s.length) return null;
  if (s[i] === '"') {
    let j = i + 1;
    while (j < s.length) {
      if (s[j] === '"' && s[j + 1] === '"') j += 2;
      else if (s[j] === '"') {
        j++;
        return { name: s.slice(i + 1, j - 1).replaceAll('""', '"'), raw: s.slice(i, j), end: j };
      } else j++;
    }
    return null;
  }
  const m = /^[A-Za-z_\u0080-\uFFFD][A-Za-z0-9_$\u0080-\uFFFD]*/.exec(s.slice(i));
  if (!m) return null;
  return { name: m[0].toLowerCase(), raw: m[0], end: i + m[0].length };
};

/** 读取可选的 schema 限定标识符（如 `pg_catalog."C"` 或 `text_pattern_ops`） */
const readQualifiedRaw = (s: string, start: number): { raw: string; end: number } | null => {
  const first = readIdent(s, start);
  if (!first) return null;
  let end = first.end;
  let raw = first.raw;
  let i = end;
  while (i < s.length && /\s/.test(s[i]!)) i++;
  if (s[i] === '.') {
    const second = readIdent(s, i + 1);
    if (!second) return null;
    raw = `${first.raw}.${second.raw}`;
    end = second.end;
  }
  return { raw, end };
};

/** 将存量 `pg_get_partkeydef` 字符串（如 `RANGE (payment_date)`）解析为结构化 PartitionSpec */
export const parsePartitionByString = (
  m: Model,
  table: Pick<Table, 'id'> & Partial<Pick<Table, 'partitionOf'>>,
  raw: string,
): PartitionSpec | null => {
  const s = raw.trim();
  const head = /^(RANGE|LIST|HASH)\s*\(/i.exec(s);
  if (!head) return null;
  const strategy = head[1]!.toLowerCase() as PartitionStrategy;
  const open = head[0].length - 1;
  const close = findMatchingParen(s, open);
  if (close < 0 || s.slice(close + 1).trim() !== '') return null;
  const parts = splitTopLevel(s.slice(open + 1, close));
  if (!parts.length) return null;

  const cols = tableColumns(m, table.id);
  const colByName = new Map(cols.map((c) => [c.name, c.id]));
  const keys: PartitionKey[] = [];

  for (const part of parts) {
    const p = part.trim();
    if (!p) return null;
    let column: string | null = null;
    let expr: string | null = null;
    let restStart = 0;

    if (p.startsWith('(')) {
      const endParen = findMatchingParen(p, 0);
      if (endParen < 0) return null;
      expr = p.slice(1, endParen).trim();
      if (!expr) return null;
      restStart = endParen + 1;
    } else {
      const idTok = readIdent(p, 0);
      const colId = idTok ? colByName.get(idTok.name) : undefined;
      if (idTok && colId) {
        // 确认后面只有空白、COLLATE 或单个 opclass，而不是复杂表达式（如 `a + b`）
        const tail = p.slice(idTok.end).trim();
        if (!tail || /^COLLATE\s+/i.test(tail) || /^[A-Za-z_"]/.test(tail)) {
          column = colId;
          restStart = idTok.end;
        }
      }
      if (column === null) {
        expr = p;
        restStart = p.length;
      }
    }

    let collation: string | null = null;
    let opclass: string | null = null;
    let cursor = restStart;
    const afterCollate = /^\s*COLLATE\s+/i.exec(p.slice(cursor));
    if (afterCollate) {
      cursor += afterCollate[0].length;
      const q = readQualifiedRaw(p, cursor);
      if (!q) return null;
      collation = q.raw;
      cursor = q.end;
    }
    const tail = p.slice(cursor).trim();
    if (tail) {
      const q = readQualifiedRaw(p, cursor);
      if (!q || p.slice(q.end).trim() !== '') {
        // 若不是干净的 opclass，说明前面其实是未加括号的复杂表达式
        if (column !== null) {
          column = null;
          expr = p;
          collation = null;
          opclass = null;
        } else {
          return null;
        }
      } else {
        opclass = q.raw;
      }
    }

    keys.push({ column, expr, opclass, collation });
  }

  return { strategy, keys };
};

/** 将表的 partitionBy 统一解析为 PartitionSpec（已是结构化则原样返回，存量字符串按列即时解析） */
export const resolvePartitionBy = (
  m: Model,
  table: Pick<Table, 'id' | 'partitionBy'> & Partial<Pick<Table, 'partitionOf'>>,
): PartitionSpec | null => {
  if (!table.partitionBy) return null;
  if (typeof table.partitionBy !== 'string') return table.partitionBy;
  return parsePartitionByString(m, table, table.partitionBy);
};

export interface PartitionKeyColumnRefs {
  /** 直接引用的列 ID（去重、保持声明顺序） */
  direct: string[];
  /** 表达式键中引用的列 ID（去重） */
  expr: string[];
  /** 直接引用与表达式引用的全部列 ID（去重） */
  all: string[];
  /** 是否包含表达式分区键 */
  hasExprKey: boolean;
}

/** 提取分区表分区键直接引用的列 ID 与表达式键引用的列 ID */
export const partitionKeyColumns = (
  m: Model,
  table: Pick<Table, 'id' | 'partitionBy'> & Partial<Pick<Table, 'partitionOf'>>,
): PartitionKeyColumnRefs => {
  const spec = resolvePartitionBy(m, table);
  if (!spec) return { direct: [], expr: [], all: [], hasExprKey: false };
  const cols = tableColumns(m, table.id);
  const direct: string[] = [];
  const expr: string[] = [];
  let hasExprKey = false;
  for (const k of spec.keys) {
    if (k.column) {
      if (!direct.includes(k.column)) direct.push(k.column);
    } else if (k.expr) {
      hasExprKey = true;
      // 表达式只分词一次，再与各列名求交
      const refs = exprRefNames('pg', k.expr, columnRefs);
      for (const c of cols) {
        if (refs.has(c.name) && !expr.includes(c.id)) expr.push(c.id);
      }
    }
  }
  const all = [...direct];
  for (const id of expr) if (!all.includes(id)) all.push(id);
  return { direct, expr, all, hasExprKey };
};

/** 从种子字符串派生确定性的 36 字符 UUID（供 detachPartition 等跨客户端/服务端同步操作生成一致 ID） */
export const derivedUuid = (seed: string): string => {
  const bytes = new TextEncoder().encode(seed);
  const hash32 = (init: number, salt: number) => {
    let h = init >>> 0;
    h = Math.imul(h ^ salt, 0x01000193) >>> 0;
    for (const b of bytes) {
      h ^= b;
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    h ^= h >>> 16;
    h = Math.imul(h, 0x85ebca6b) >>> 0;
    h ^= h >>> 13;
    h = Math.imul(h, 0xc2b2ae35) >>> 0;
    h ^= h >>> 16;
    return h >>> 0;
  };
  const w0 = hash32(0x811c9dc5, 0x11);
  const w1 = hash32(0x9e3779b9, 0x22);
  const w2 = hash32(0x85ebca6b, 0x33);
  const w3 = hash32(0xc2b2ae35, 0x44);
  const b = new Uint8Array(16);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, w0);
  dv.setUint32(4, w1);
  dv.setUint32(8, w2);
  dv.setUint32(12, w3);
  b[6] = (b[6]! & 0x0f) | 0x50;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

export type PublishedPartitionChange = 'key_or_strategy_changed' | 'partitioning_toggled';

/** 同时将表达式里多处列名改写为新名（通过占位符避免 a <-> b 互换串写） */
const migratePgExprColRenames = (expr: string, renames: readonly [string, string][]): string => {
  if (renames.length === 0) return expr;
  const placeholders = renames.map((_, i) => {
    let token = `__dowel_pk_ren_${i}__`;
    while (expr.includes(token)) token += '_';
    return token;
  });
  let out = expr;
  for (let i = 0; i < renames.length; i++) {
    out = renameInExpr(out, renames[i]![0], placeholders[i]!);
  }
  for (let i = 0; i < renames.length; i++) {
    out = renameInExpr(out, placeholders[i]!, renames[i]![1]);
  }
  return out;
};

const formatRawPartitionBy = (m: Model, table: Pick<Table, 'partitionBy'>): string => {
  const p = table.partitionBy;
  if (!p) return '';
  if (typeof p === 'string') return p;
  const keys = p.keys
    .map((k) => {
      let s: string;
      if (k.column) {
        const col = m.objects[k.column];
        s = col?.kind === 'column' ? ident(col.name) : k.column;
      } else {
        s = `(${k.expr ?? ''})`;
      }
      if (k.collation) s += ` COLLATE ${k.collation}`;
      if (k.opclass) s += ` ${k.opclass}`;
      return s;
    })
    .join(', ');
  return `${p.strategy.toUpperCase()} (${keys})`;
};

/**
 * 建立 from 根表列 ID 到 to 根表列 ID 的映射，由 `detectPublishedPartitionChange` 与 `pg/plan.ts`（`detaching`）共享：
 * - 同根表：保留仍在 to 中存活的列 ID；
 * - 跨根表（脱离/挂载/换绑）：分两趟匹配——
 *   第一趟先匹配确定性 ID（直接同 ID，或子分区脱离时 `detachPartition` 生成的 `derivedUuid(\`${toRoot}:col:${rc.id}\`)`），
 *   同时锁定双方列 ID，防止先遍历到的同名兜底把后遍历到的确定性列抢走（例如 detach + drop b + rename a -> b）；
 *   第二趟仅在剩余未匹配的 from 列与 to 列之间按同名兜底（两侧均按 `pos` 升序、`id` 升序排列）。
 */
export const mapPartitionColumnsAcrossRoots = (
  from: Model,
  to: Model,
  tableId: string,
): Map<string, string> => {
  const fromRoot = findRootTableId(from, tableId);
  const toRoot = findRootTableId(to, tableId);
  const fromCols = tableColumns(from, fromRoot);
  const toCols = tableColumns(to, toRoot);
  const map = new Map<string, string>();

  if (fromRoot === toRoot) {
    for (const fc of fromCols) {
      if (to.objects[fc.id]?.kind === 'column') map.set(fc.id, fc.id);
    }
    return map;
  }

  const toRootInFrom = from.objects[toRoot];
  const isDetachedToRoot = toRootInFrom?.kind === 'table' && toRootInFrom.partitionOf !== null;
  const toById = new Map(toCols.map((c) => [c.id, c]));
  const usedTo = new Set<string>();

  // 第一趟：优先完成所有确定性 UUID 匹配（同 ID 或 detachPartition 派生 ID）
  for (const fc of fromCols) {
    let matched = toById.get(fc.id);
    if (!matched && isDetachedToRoot) {
      matched = toById.get(derivedUuid(`${toRoot}:col:${fc.id}`));
    }
    if (matched && !usedTo.has(matched.id)) {
      usedTo.add(matched.id);
      map.set(fc.id, matched.id);
    }
  }

  // 第二趟：仅在剩余未匹配的列之间按同名兜底
  for (const fc of fromCols) {
    if (map.has(fc.id)) continue;
    const matched = toCols.find((x) => x.name === fc.name && !usedTo.has(x.id));
    if (matched) {
      usedTo.add(matched.id);
      map.set(fc.id, matched.id);
    }
  }
  return map;
};

/**
 * 相对已发布模型，判断 PG 表的分区策略或分区键是否发生了规划期会抛 PlanError 的变更：
 * - 非 PG 方言、或表在任一侧不存在时返回 null；
 * - 普通表与分区表互转返回 `'partitioning_toggled'`；
 * - 分区策略、分区键列/表达式、opclass 或 collation 变更（含删列重建同名列）返回 `'key_or_strategy_changed'`；
 * - 仅重命名分区键列（含子分区脱离前后重命名分区键列，列通过确定性 detached UUID 对齐）不误报。
 */
export const detectPublishedPartitionChange = (
  publishedModel: Model | null | undefined,
  currentModel: Model,
  tableId: string,
): PublishedPartitionChange | null => {
  if (currentModel.dialect !== 'pg' || !publishedModel || publishedModel.dialect !== 'pg') return null;
  const pubTable = publishedModel.objects[tableId];
  const curTable = currentModel.objects[tableId];
  if (pubTable?.kind !== 'table' || curTable?.kind !== 'table') return null;

  if (pubTable.partitionBy === null && curTable.partitionBy === null) return null;
  if ((pubTable.partitionBy === null) !== (curTable.partitionBy === null)) {
    return 'partitioning_toggled';
  }

  const colMap = mapPartitionColumnsAcrossRoots(publishedModel, currentModel, tableId);
  const renames: [string, string][] = [];
  for (const [fromColId, toColId] of colMap) {
    const fc = publishedModel.objects[fromColId];
    const tc = currentModel.objects[toColId];
    if (fc?.kind === 'column' && tc?.kind === 'column' && fc.name !== tc.name) {
      renames.push([fc.name, tc.name]);
    }
  }

  const pubSpec = resolvePartitionBy(publishedModel, pubTable);
  const curSpec = resolvePartitionBy(currentModel, curTable);
  if (!pubSpec || !curSpec) {
    const pubSql = formatRawPartitionBy(publishedModel, pubTable);
    const curSql = formatRawPartitionBy(currentModel, curTable);
    return migratePgExprColRenames(pubSql, renames) === curSql ? null : 'key_or_strategy_changed';
  }

  if (pubSpec.strategy !== curSpec.strategy || pubSpec.keys.length !== curSpec.keys.length) {
    return 'key_or_strategy_changed';
  }

  for (let i = 0; i < curSpec.keys.length; i++) {
    const pk = pubSpec.keys[i]!;
    const ck = curSpec.keys[i]!;
    if (pk.opclass !== ck.opclass || pk.collation !== ck.collation) return 'key_or_strategy_changed';
    if ((pk.column === null) !== (ck.column === null)) return 'key_or_strategy_changed';
    if ((pk.expr === null) !== (ck.expr === null)) return 'key_or_strategy_changed';
    if (pk.column !== null && ck.column !== null) {
      const mappedId = colMap.get(pk.column);
      if (!mappedId || mappedId !== ck.column) return 'key_or_strategy_changed';
    }
    if (pk.expr !== null && ck.expr !== null) {
      if (migratePgExprColRenames(pk.expr, renames) !== ck.expr) return 'key_or_strategy_changed';
    }
  }

  // 防绕过：核验分区键（含表达式分区键）引用的全部列 ID 在当前模型中映射一致（防止删列重建同名列）
  const pubKeyCols = partitionKeyColumns(publishedModel, pubTable).all;
  const curKeyCols = new Set(partitionKeyColumns(currentModel, curTable).all);
  const mappedPubCols = pubKeyCols.map((cid) => colMap.get(cid) ?? null);
  const mappedSet = new Set(mappedPubCols.filter((cid): cid is string => cid !== null));
  if (
    mappedPubCols.some((cid) => cid === null || !curKeyCols.has(cid)) ||
    mappedSet.size !== curKeyCols.size
  ) {
    return 'key_or_strategy_changed';
  }

  return null;
};
