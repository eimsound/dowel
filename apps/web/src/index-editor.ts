// 四方言索引编辑器纯逻辑（单源真相复用 @dowel/core 的校验与能力规则）。
import {
  childrenOf,
  type Column,
  type Dialect,
  dialectIndexCapabilities,
  findBlockingForeignKeyForIndexUpdate,
  getDialect,
  hasOtherMssqlClustered,
  type Index,
  type IndexElement,
  type IndexExt,
  type IndexSpec,
  type Model,
  MYSQL_INDEX_TYPES,
  type MysqlIndexType,
  PG_INDEX_METHODS,
  pgMethodSupportsInclude,
  pgMethodSupportsOrder,
  pgMethodSupportsUnique,
  type Table,
  validateCollation,
  validatePgIndexMethod,
  validatePgOpclass,
} from '@dowel/core';

export { MYSQL_INDEX_TYPES, type MysqlIndexType, PG_INDEX_METHODS };

export type IndexNullsChoice = 'default' | 'first' | 'last';

export interface IndexElementDraft {
  key: string;
  kind: 'column' | 'expr';
  column: string;
  expr: string;
  desc: boolean;
  nulls: IndexNullsChoice;
  opclass: string;
  collation: string;
  prefixLength: string;
}

export interface IndexFormDraft {
  name: string;
  elements: IndexElementDraft[];
  unique: boolean;
  method: string;
  mysqlIndexType: MysqlIndexType;
  include: string[];
  where: string;
  nullsNotDistinct: boolean;
  mssqlClustered: boolean;
  mssqlFillFactor: string;
}

export interface IndexSummary {
  /** 主行摘要（兼容既有 E2E 选择器，如 `FULLTEXT (column_2)`、`CLUSTERED (column_2) · FILLFACTOR = 80`） */
  primary: string;
  /** 附加紧凑徽标（如 `NULLS NOT DISTINCT`） */
  badges: string[];
  /** `INCLUDE (...)` 行（无覆盖列时为 null） */
  includeText: string | null;
  /** `WHERE ...` 行（无过滤条件时为 null） */
  whereText: string | null;
}

let draftKeySeq = 1;
const nextElementKey = (): string => `el_${draftKeySeq++}`;

export const parsePositiveIntInput = (raw: string): number | null | 'invalid' => {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^\d+$/.test(trimmed)) return 'invalid';
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n <= 0) return 'invalid';
  return n;
};

export const parseFillFactorInput = (raw: string): number | null | 'invalid' => {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^\d+$/.test(trimmed)) return 'invalid';
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < 1 || n > 100) return 'invalid';
  return n;
};

export const resolveIndexMysqlType = (idx: Pick<Index, 'method' | 'ext'>): MysqlIndexType => {
  const extType = idx.ext?.mysql?.indexType;
  if (extType) return extType;
  const upper = idx.method.toUpperCase();
  if (upper === 'HASH' || upper === 'FULLTEXT' || upper === 'SPATIAL') return upper;
  return 'BTREE';
};

export const emptyIndexDraft = (_dialect: Dialect): IndexFormDraft => ({
  name: '',
  elements: [],
  unique: false,
  method: 'btree',
  mysqlIndexType: 'BTREE',
  include: [],
  where: '',
  nullsNotDistinct: false,
  mssqlClustered: false,
  mssqlFillFactor: '',
});

export const draftFromIndex = (dialect: Dialect, index: Index): IndexFormDraft => {
  const mysqlType = dialect === 'mysql' ? resolveIndexMysqlType(index) : 'BTREE';
  const lengths = dialect === 'mysql' ? index.ext?.mysql?.lengths : undefined;
  return {
    name: index.name,
    elements: index.elements.map((e, i) => ({
      key: nextElementKey(),
      kind: e.column ? 'column' : 'expr',
      column: e.column ?? '',
      expr: e.expr ?? '',
      desc: e.desc,
      nulls: e.nullsFirst === true ? 'first' : e.nullsFirst === false ? 'last' : 'default',
      opclass: e.opclass ?? '',
      collation: e.collation ?? '',
      prefixLength: lengths?.[i] != null ? String(lengths[i]) : '',
    })),
    unique: index.unique,
    method: index.method || 'btree',
    mysqlIndexType: mysqlType,
    include: [...index.include],
    where: index.where ?? '',
    nullsNotDistinct: index.nullsNotDistinct,
    mssqlClustered: index.ext?.mssql?.clustered === true,
    mssqlFillFactor: index.ext?.mssql?.fillFactor != null ? String(index.ext.mssql.fillFactor) : '',
  };
};

export const toggleColumnInDraft = (
  draft: IndexFormDraft,
  colId: string,
  checked: boolean,
  keyGen: () => string = nextElementKey,
  dialect?: Dialect,
): IndexFormDraft => {
  if (checked) {
    if (draft.elements.some((e) => e.kind === 'column' && e.column === colId)) return draft;
    return {
      ...draft,
      elements: [
        ...draft.elements,
        {
          key: keyGen(),
          kind: 'column',
          column: colId,
          expr: '',
          desc: false,
          nulls: 'default',
          opclass: '',
          collation: '',
          prefixLength: '',
        },
      ],
      include: dialect === 'mssql' ? draft.include.filter((id) => id !== colId) : draft.include,
    };
  }
  return {
    ...draft,
    elements: draft.elements.filter((e) => !(e.kind === 'column' && e.column === colId)),
  };
};

export const addExprElementToDraft = (
  draft: IndexFormDraft,
  keyGen: () => string = nextElementKey,
): IndexFormDraft => ({
  ...draft,
  elements: [
    ...draft.elements,
    {
      key: keyGen(),
      kind: 'expr',
      column: '',
      expr: '',
      desc: false,
      nulls: 'default',
      opclass: '',
      collation: '',
      prefixLength: '',
    },
  ],
});

export const moveElementInDraft = (draft: IndexFormDraft, index: number, delta: -1 | 1): IndexFormDraft => {
  const target = index + delta;
  if (index < 0 || target < 0 || index >= draft.elements.length || target >= draft.elements.length) {
    return draft;
  }
  const next = [...draft.elements];
  const [item] = next.splice(index, 1);
  next.splice(target, 0, item!);
  return { ...draft, elements: next };
};

export const removeElementFromDraft = (draft: IndexFormDraft, index: number): IndexFormDraft => ({
  ...draft,
  elements: draft.elements.filter((_, i) => i !== index),
});

export const updateElementInDraft = (
  draft: IndexFormDraft,
  index: number,
  patch: Partial<IndexElementDraft>,
): IndexFormDraft => ({
  ...draft,
  elements: draft.elements.map((e, i) => (i === index ? { ...e, ...patch } : e)),
});

export const toggleIncludeColumn = (draft: IndexFormDraft, colId: string): IndexFormDraft => {
  if (draft.include.includes(colId)) {
    return { ...draft, include: draft.include.filter((id) => id !== colId) };
  }
  return { ...draft, include: [...draft.include, colId] };
};

export const availableIncludeColumns = (
  cols: readonly Column[],
  draft: IndexFormDraft,
  dialect?: Dialect,
): Column[] => {
  if (dialect === 'pg') return [...cols];
  const keyCols = new Set(draft.elements.filter((e) => e.kind === 'column').map((e) => e.column));
  return cols.filter((c) => !keyCols.has(c.id));
};

export const pgMethodOptions = (currentMethod: string): string[] => {
  const norm = currentMethod.trim().toLowerCase() || 'btree';
  const base: string[] = [...PG_INDEX_METHODS];
  if (!base.includes(norm)) base.push(norm);
  return base;
};

/** 判定给定索引名在当前表/方言下是否已被占用（用于新增时前置校验可选显式名） */
export const isIndexNameTakenOnTable = (
  model: Model,
  table: Table,
  name: string,
  excludeId = '',
): boolean => {
  const dialect = model.dialect;
  if (dialect === 'pg' || dialect === 'sqlite') {
    return getDialect(dialect).isNameTaken(model, 'rel', table.parent, name, excludeId);
  }
  const low = name.toLowerCase();
  if (dialect === 'mysql') {
    if (low === 'primary') return true;
    return [
      ...childrenOf(model, table.id, 'index'),
      ...childrenOf(model, table.id, 'unique'),
      ...childrenOf(model, table.id, 'foreignKey'),
    ].some((o) => o.id !== excludeId && o.name.toLowerCase() === low);
  }
  return [
    ...childrenOf(model, table.id, 'index'),
    ...childrenOf(model, table.id, 'primaryKey'),
    ...childrenOf(model, table.id, 'unique'),
  ].some((o) => o.id !== excludeId && o.name.toLowerCase() === low);
};

export type IndexValidationCode =
  | 'empty_elements'
  | 'invalid_name'
  | 'duplicate_name'
  | 'invalid_method'
  | 'empty_expr'
  | 'empty_column'
  | 'invalid_opclass'
  | 'invalid_collation'
  | 'invalid_prefix_length'
  | 'expr_unsupported'
  | 'clustered_conflict'
  | 'invalid_fillfactor'
  | 'fk_referenced';

export type IndexValidationError = {
  ok: false;
  code: IndexValidationCode;
  message: string;
  detail?: string;
  elementIndex?: number;
  field?: string;
};

export type IndexValidationResult =
  | { ok: true; spec: IndexSpec; explicitName: string | null }
  | IndexValidationError;

/** 把校验错误码映射为当前界面语言的本地化文案（杜绝英文界面漏出中文核心错误） */
export const localizeIndexValidationError = (
  err: IndexValidationError,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string => {
  switch (err.code) {
    case 'empty_elements':
      return t('insp.indexErrEmpty');
    case 'invalid_name':
      return t('insp.indexErrNameInvalid');
    case 'duplicate_name':
      return t('insp.indexErrNameDuplicate', { name: err.detail ?? '' });
    case 'invalid_method':
      return t('insp.indexErrMethodInvalid');
    case 'empty_expr':
      return t('insp.indexErrExprEmpty');
    case 'empty_column':
      return t('insp.indexErrColumnEmpty');
    case 'invalid_opclass':
      return t('insp.indexErrOpclassInvalid');
    case 'invalid_collation':
      return t('insp.indexErrCollationInvalid');
    case 'invalid_prefix_length':
      return t('insp.indexErrPrefixLength');
    case 'expr_unsupported':
      return t('insp.indexErrExprUnsupported');
    case 'clustered_conflict':
      return t('insp.mssqlClusteredConflict');
    case 'invalid_fillfactor':
      return t('insp.mssqlFillFactorErr');
    case 'fk_referenced':
      return t('insp.indexErrFkReferenced', { name: err.detail ?? '' });
  }
};

/** 构造单步原子 addIndex mutator 参数（显式名随 addIndex 一步提交，仅产生 1 条撤销/历史记录） */
export const buildAddIndexArgs = (
  id: string,
  tableId: string,
  payload: Extract<IndexValidationResult, { ok: true }>,
) => ({
  id,
  table: tableId,
  ...(payload.explicitName ? { name: payload.explicitName } : {}),
  elements: payload.spec.elements,
  unique: payload.spec.unique,
  method: payload.spec.method,
  ...(payload.spec.include?.length ? { include: payload.spec.include } : {}),
  ...(payload.spec.where ? { where: payload.spec.where } : {}),
  ...(payload.spec.nullsNotDistinct ? { nullsNotDistinct: true } : {}),
  ...(payload.spec.ext ? { ext: payload.spec.ext } : {}),
});

/** 构造 updateIndex mutator 参数 */
export const buildUpdateIndexArgs = (id: string, payload: Extract<IndexValidationResult, { ok: true }>) => ({
  id,
  elements: payload.spec.elements,
  unique: payload.spec.unique,
  method: payload.spec.method,
  include: payload.spec.include ?? [],
  where: payload.spec.where ?? null,
  nullsNotDistinct: payload.spec.nullsNotDistinct ?? false,
  ext: payload.spec.ext ?? null,
});

export const validateAndBuildIndexPayload = (
  model: Model,
  table: Table,
  draft: IndexFormDraft,
  opts: {
    mode: 'add' | 'edit';
    editingId?: string;
    hasOtherClustered?: boolean;
  },
): IndexValidationResult => {
  const dialect = model.dialect;
  const caps = dialectIndexCapabilities(dialect);

  if (draft.elements.length === 0) {
    return { ok: false, code: 'empty_elements', message: '索引至少需要一个元素' };
  }

  let explicitName: string | null = null;
  if (opts.mode === 'add') {
    const trimmedName = draft.name.trim();
    if (trimmedName) {
      const identErr = getDialect(dialect).validateIdent(trimmedName, 'index');
      if (identErr) return { ok: false, code: 'invalid_name', field: 'name', message: identErr };
      if (isIndexNameTakenOnTable(model, table, trimmedName)) {
        return {
          ok: false,
          code: 'duplicate_name',
          field: 'name',
          detail: trimmedName,
          message: `名字 ${trimmedName} 已被占用`,
        };
      }
      explicitName = trimmedName;
    }
  }

  let method = 'btree';
  let unique = draft.unique;
  let nullsNotDistinct = false;
  let include: string[] = [];
  let where: string | null = null;
  let ext: IndexExt | null = null;
  const elements: Partial<IndexElement>[] = [];

  if (dialect === 'pg') {
    const methodRes = validatePgIndexMethod(draft.method);
    if (methodRes.error) {
      return { ok: false, code: 'invalid_method', field: 'method', message: methodRes.error };
    }
    method = methodRes.value;
    const ordered = pgMethodSupportsOrder(method);
    if (!pgMethodSupportsUnique(method)) unique = false;
    nullsNotDistinct = pgMethodSupportsUnique(method) ? draft.nullsNotDistinct : false;

    for (let i = 0; i < draft.elements.length; i++) {
      const el = draft.elements[i]!;
      if (el.kind === 'expr' && !el.expr.trim()) {
        return {
          ok: false,
          code: 'empty_expr',
          elementIndex: i,
          field: 'expr',
          message: '表达式不能为空',
        };
      }
      if (el.kind === 'column' && !el.column) {
        return {
          ok: false,
          code: 'empty_column',
          elementIndex: i,
          field: 'column',
          message: '请选择列',
        };
      }
      const opcRes = validatePgOpclass(el.opclass);
      if (opcRes.error) {
        return {
          ok: false,
          code: 'invalid_opclass',
          elementIndex: i,
          field: 'opclass',
          message: opcRes.error,
        };
      }
      const colRes = validateCollation('pg', el.collation);
      if (colRes.error) {
        return {
          ok: false,
          code: 'invalid_collation',
          elementIndex: i,
          field: 'collation',
          message: colRes.error,
        };
      }
      const desc = ordered ? el.desc : false;
      const nullsFirst = ordered ? (el.nulls === 'first' ? true : el.nulls === 'last' ? false : null) : null;
      elements.push({
        column: el.kind === 'column' ? el.column : null,
        expr: el.kind === 'expr' ? el.expr.trim() : null,
        desc,
        nullsFirst: nullsFirst === desc ? null : nullsFirst,
        opclass: opcRes.value,
        collation: colRes.value,
      });
    }

    if (pgMethodSupportsInclude(method)) {
      include = [...draft.include];
    }
    where = draft.where.trim() || null;
  } else if (dialect === 'mysql') {
    const idxType = draft.mysqlIndexType;
    const isSpecial = idxType === 'FULLTEXT' || idxType === 'SPATIAL';
    unique = isSpecial ? false : draft.unique;
    method = idxType.toLowerCase();
    const lengths: (number | null)[] = [];

    for (let i = 0; i < draft.elements.length; i++) {
      const el = draft.elements[i]!;
      if (el.kind === 'expr' && !el.expr.trim()) {
        return {
          ok: false,
          code: 'empty_expr',
          elementIndex: i,
          field: 'expr',
          message: '表达式不能为空',
        };
      }
      if (el.kind === 'column' && !el.column) {
        return {
          ok: false,
          code: 'empty_column',
          elementIndex: i,
          field: 'column',
          message: '请选择列',
        };
      }
      if (el.kind === 'column' && !isSpecial) {
        const parsedLen = parsePositiveIntInput(el.prefixLength);
        if (parsedLen === 'invalid') {
          return {
            ok: false,
            code: 'invalid_prefix_length',
            elementIndex: i,
            field: 'prefixLength',
            message: '前缀长度必须是正整数',
          };
        }
        lengths.push(parsedLen);
      } else {
        lengths.push(null);
      }
      elements.push({
        column: el.kind === 'column' ? el.column : null,
        expr: el.kind === 'expr' ? el.expr.trim() : null,
        desc: isSpecial ? false : el.desc,
      });
    }

    const mysqlExt: NonNullable<IndexExt['mysql']> = {};
    if (idxType !== 'BTREE') mysqlExt.indexType = idxType;
    if (lengths.some((l) => l !== null)) mysqlExt.lengths = lengths;
    ext = Object.keys(mysqlExt).length > 0 ? { mysql: mysqlExt } : null;
  } else if (dialect === 'sqlite') {
    for (let i = 0; i < draft.elements.length; i++) {
      const el = draft.elements[i]!;
      if (el.kind === 'expr' && !el.expr.trim()) {
        return {
          ok: false,
          code: 'empty_expr',
          elementIndex: i,
          field: 'expr',
          message: '表达式不能为空',
        };
      }
      if (el.kind === 'column' && !el.column) {
        return {
          ok: false,
          code: 'empty_column',
          elementIndex: i,
          field: 'column',
          message: '请选择列',
        };
      }
      const colRes = validateCollation('sqlite', el.collation);
      if (colRes.error) {
        return {
          ok: false,
          code: 'invalid_collation',
          elementIndex: i,
          field: 'collation',
          message: colRes.error,
        };
      }
      elements.push({
        column: el.kind === 'column' ? el.column : null,
        expr: el.kind === 'expr' ? el.expr.trim() : null,
        desc: el.desc,
        collation: colRes.value,
      });
    }
    where = draft.where.trim() || null;
  } else if (dialect === 'mssql') {
    for (let i = 0; i < draft.elements.length; i++) {
      const el = draft.elements[i]!;
      if (el.kind === 'expr' || !caps.expressions) {
        if (el.kind === 'expr') {
          return {
            ok: false,
            code: 'expr_unsupported',
            elementIndex: i,
            field: 'expr',
            message: 'SQL Server 不支持表达式索引元素',
          };
        }
      }
      if (!el.column) {
        return {
          ok: false,
          code: 'empty_column',
          elementIndex: i,
          field: 'column',
          message: '请选择列',
        };
      }
      elements.push({
        column: el.column,
        expr: null,
        desc: el.desc,
      });
    }
    const hasClusteredConflict =
      opts.hasOtherClustered ?? hasOtherMssqlClustered(model, table.id, opts.editingId ?? '');
    if (draft.mssqlClustered && hasClusteredConflict) {
      return {
        ok: false,
        code: 'clustered_conflict',
        field: 'clustered',
        message: '每张表最多只能有一个 CLUSTERED 主键、唯一约束或索引',
      };
    }
    const parsedFf = parseFillFactorInput(draft.mssqlFillFactor);
    if (parsedFf === 'invalid') {
      return {
        ok: false,
        code: 'invalid_fillfactor',
        field: 'fillFactor',
        message: 'FILLFACTOR 必须是 1–100 之间的整数',
      };
    }
    if (!draft.mssqlClustered) {
      const keyColSet = new Set(elements.flatMap((e) => (e.column ? [e.column] : [])));
      include = [...new Set(draft.include.filter((cid) => !keyColSet.has(cid)))];
      where = draft.where.trim() || null;
    }
    const mssqlExt: NonNullable<IndexExt['mssql']> = {};
    if (draft.mssqlClustered) mssqlExt.clustered = true;
    if (parsedFf !== null) mssqlExt.fillFactor = parsedFf;
    ext = Object.keys(mssqlExt).length > 0 ? { mssql: mssqlExt } : null;
  }

  if (opts.mode === 'edit' && opts.editingId) {
    const existing = model.objects[opts.editingId];
    if (existing?.kind === 'index') {
      const fullElements: IndexElement[] = elements.map((e) => ({
        column: e.column ?? null,
        expr: e.expr ?? null,
        desc: Boolean(e.desc),
        nullsFirst: e.nullsFirst ?? null,
        opclass: e.opclass ?? null,
        collation: e.collation ?? null,
      }));
      const blockingFk = findBlockingForeignKeyForIndexUpdate(model, existing, {
        unique,
        where,
        elements: fullElements,
        ext: ext ?? undefined,
      });
      if (blockingFk) {
        return {
          ok: false,
          code: 'fk_referenced',
          detail: blockingFk.name,
          message: `该唯一索引正被外键 ${blockingFk.name} 引用，请先修改或删除对应外键`,
        };
      }
    }
  }

  return {
    ok: true,
    explicitName,
    spec: {
      elements,
      unique,
      method,
      include,
      where,
      nullsNotDistinct,
      ...(ext ? { ext } : opts.mode === 'edit' ? { ext: null } : {}),
    },
  };
};

const formatIndexElement = (
  model: Model,
  idx: Index,
  e: IndexElement,
  pos: number,
  colName: (id: string) => string,
): string => {
  const dialect = model.dialect;
  let base = e.column ? colName(e.column) : `(${e.expr ?? ''})`;
  if (dialect === 'mysql') {
    const len = idx.ext?.mysql?.lengths?.[pos];
    if (e.column && len && len > 0) base += `(${len})`;
  }
  const parts = [base];
  if ((dialect === 'pg' || dialect === 'sqlite') && e.collation) {
    parts.push(`COLLATE ${e.collation}`);
  }
  if (dialect === 'pg' && e.opclass) {
    parts.push(e.opclass);
  }
  const mysqlType = dialect === 'mysql' ? resolveIndexMysqlType(idx) : 'BTREE';
  const showOrder =
    dialect === 'pg'
      ? pgMethodSupportsOrder(idx.method)
      : dialect === 'mysql'
        ? mysqlType !== 'FULLTEXT' && mysqlType !== 'SPATIAL'
        : true;
  if (showOrder && e.desc) parts.push('DESC');
  if (dialect === 'pg' && showOrder && e.nullsFirst !== null && e.nullsFirst !== e.desc) {
    parts.push(e.nullsFirst ? 'NULLS FIRST' : 'NULLS LAST');
  }
  return parts.join(' ');
};

export const formatIndexSummary = (model: Model, idx: Index): IndexSummary => {
  const colName = (id: string) => model.objects[id]?.name ?? '?';
  const elList = idx.elements.map((e, i) => formatIndexElement(model, idx, e, i, colName)).join(', ');
  const uq = idx.unique ? 'UNIQUE ' : '';
  let primary: string;

  if (model.dialect === 'mysql') {
    const mysqlType = resolveIndexMysqlType(idx);
    primary = `${uq}${mysqlType} (${elList})`;
  } else if (model.dialect === 'mssql') {
    const cl = idx.ext?.mssql?.clustered ? 'CLUSTERED' : 'NONCLUSTERED';
    const ff = idx.ext?.mssql?.fillFactor !== undefined ? ` · FILLFACTOR = ${idx.ext.mssql.fillFactor}` : '';
    primary = `${uq}${cl} (${elList})${ff}`;
  } else if (model.dialect === 'sqlite') {
    primary = `${uq}(${elList})`;
  } else {
    primary = `${uq}${idx.method} (${elList})`;
  }

  const badges: string[] = [];
  if (model.dialect === 'pg' && idx.nullsNotDistinct) badges.push('NULLS NOT DISTINCT');

  const includeText =
    idx.include.length > 0 ? `INCLUDE (${idx.include.map((id) => colName(id)).join(', ')})` : null;
  const whereText = idx.where ? `WHERE ${idx.where}` : null;

  return { primary, badges, includeText, whereText };
};
