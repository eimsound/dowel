// 四方言约束编辑器纯逻辑（单源真相复用 @dowel/core 的约束与索引校验规则）。
import {
  type Check,
  type CheckSpec,
  type Dialect,
  dialectConstraintCapabilities,
  findBlockingForeignKeyForPkUpdate,
  findBlockingForeignKeyForUniqueUpdate,
  type FkAction,
  type FkMatchType,
  type ForeignKey,
  type ForeignKeySpec,
  getDialect,
  hasDuplicateIds,
  hasOtherMssqlClustered,
  isMssqlPkClustered,
  isValidFkAction,
  keyColumnsSupportForeignKeyRef,
  listTargetForeignKeyKeys,
  type Model,
  type PrimaryKey,
  type Table,
  tableSupportsForeignKeyRef,
  type TargetForeignKeyKey,
  type Unique,
  type UniqueSpec,
} from '@dowel/core';

export { type FkMatchType, listTargetForeignKeyKeys, type TargetForeignKeyKey };

export interface UniqueFormDraft {
  name: string;
  columns: string[];
  nullsNotDistinct: boolean;
  deferrable: boolean;
  initiallyDeferred: boolean;
  mssqlClustered: boolean;
}

export interface CheckFormDraft {
  name: string;
  expr: string;
  noInherit: boolean;
}

export interface FkPairDraft {
  key: string;
  column: string;
  refColumn: string;
}

export interface ForeignKeyFormDraft {
  name: string;
  refTable: string;
  targetKeyId: string;
  pairs: FkPairDraft[];
  onDelete: FkAction;
  onUpdate: FkAction;
  match: FkMatchType;
  deferrable: boolean;
  initiallyDeferred: boolean;
}

export type ConstraintValidationCode =
  | 'empty_columns'
  | 'duplicate_columns'
  | 'invalid_name'
  | 'duplicate_name'
  | 'empty_expr'
  | 'no_inherit_unsupported'
  | 'no_inherit_partitioned'
  | 'nulls_not_distinct_unsupported'
  | 'deferrable_unsupported'
  | 'initially_deferred_requires_deferrable'
  | 'clustered_conflict'
  | 'fk_missing_ref_table'
  | 'fk_no_target_key'
  | 'fk_empty_pairs'
  | 'fk_missing_column'
  | 'fk_missing_ref_column'
  | 'fk_duplicate_ref_columns'
  | 'fk_ref_not_supported'
  | 'fk_action_unsupported'
  | 'fk_match_unsupported'
  | 'fk_referenced';

export interface ConstraintValidationError {
  ok: false;
  code: ConstraintValidationCode;
  detail?: string;
  field?: string;
  pairIndex?: number;
}

export type UniqueValidationResult =
  | { ok: true; spec: UniqueSpec; explicitName: string | null }
  | ConstraintValidationError;

export type CheckValidationResult =
  | { ok: true; spec: CheckSpec; explicitName: string | null }
  | ConstraintValidationError;

export type ForeignKeyValidationResult =
  | { ok: true; spec: ForeignKeySpec; explicitName: string | null }
  | ConstraintValidationError;

let pairKeySeq = 1;
const nextPairKey = (): string => `fkpair_${pairKeySeq++}`;

export const emptyUniqueDraft = (): UniqueFormDraft => ({
  name: '',
  columns: [],
  nullsNotDistinct: false,
  deferrable: false,
  initiallyDeferred: false,
  mssqlClustered: false,
});

export const draftFromUnique = (u: Unique): UniqueFormDraft => ({
  name: u.name,
  columns: [...u.columns],
  nullsNotDistinct: Boolean(u.nullsNotDistinct),
  deferrable: Boolean(u.deferrable),
  initiallyDeferred: Boolean(u.initiallyDeferred),
  mssqlClustered: u.ext?.mssql?.clustered === true,
});

export const toggleUniqueColumn = (
  draft: UniqueFormDraft,
  colId: string,
  checked: boolean,
): UniqueFormDraft => {
  if (checked) {
    if (draft.columns.includes(colId)) return draft;
    return { ...draft, columns: [...draft.columns, colId] };
  }
  return { ...draft, columns: draft.columns.filter((c) => c !== colId) };
};

export const moveUniqueColumn = (draft: UniqueFormDraft, index: number, delta: -1 | 1): UniqueFormDraft => {
  const target = index + delta;
  if (index < 0 || target < 0 || index >= draft.columns.length || target >= draft.columns.length) {
    return draft;
  }
  const next = [...draft.columns];
  const [item] = next.splice(index, 1);
  next.splice(target, 0, item!);
  return { ...draft, columns: next };
};

export const emptyCheckDraft = (): CheckFormDraft => ({
  name: '',
  expr: '',
  noInherit: false,
});

export const draftFromCheck = (ck: Check): CheckFormDraft => ({
  name: ck.name,
  expr: ck.expr,
  noInherit: ck.noInherit,
});

export const emptyForeignKeyDraft = (): ForeignKeyFormDraft => ({
  name: '',
  refTable: '',
  targetKeyId: '',
  pairs: [],
  onDelete: 'noAction',
  onUpdate: 'noAction',
  match: 'simple',
  deferrable: false,
  initiallyDeferred: false,
});

const findMatchingTargetKey = (
  dialect: Dialect,
  keys: readonly TargetForeignKeyKey[],
  refColumns: readonly string[],
): TargetForeignKeyKey | undefined => {
  // 优先精确顺序匹配，再在无序方言下回退集合匹配
  const exact = keys.find(
    (k) => k.columns.length === refColumns.length && k.columns.every((c, i) => c === refColumns[i]),
  );
  if (exact) return exact;
  return keys.find((k) => keyColumnsSupportForeignKeyRef(dialect, k.columns, refColumns));
};

const normalizeFkActionForDraft = (dialect: Dialect, action: FkAction): FkAction =>
  dialect === 'mssql' && action === 'restrict' ? 'noAction' : action;

export const draftFromForeignKey = (
  model: Model,
  fk: ForeignKey,
  keyGen: () => string = nextPairKey,
): ForeignKeyFormDraft => {
  const keys = listTargetForeignKeyKeys(model, fk.refTable);
  const matched = findMatchingTargetKey(model.dialect, keys, fk.refColumns);
  const pairs: FkPairDraft[] = fk.columns.map((c, i) => ({
    key: keyGen(),
    column: c,
    refColumn: fk.refColumns[i] ?? '',
  }));
  return {
    name: fk.name,
    refTable: fk.refTable,
    targetKeyId: matched?.id ?? '',
    pairs,
    onDelete: normalizeFkActionForDraft(model.dialect, fk.onDelete),
    onUpdate: normalizeFkActionForDraft(model.dialect, fk.onUpdate),
    match: fk.match,
    deferrable: Boolean(fk.deferrable),
    initiallyDeferred: Boolean(fk.initiallyDeferred),
  };
};

export const selectForeignKeyRefTable = (
  model: Model,
  draft: ForeignKeyFormDraft,
  refTableId: string,
  keyGen: () => string = nextPairKey,
): ForeignKeyFormDraft => {
  if (!refTableId) {
    return { ...draft, refTable: '', targetKeyId: '', pairs: [] };
  }
  const keys = listTargetForeignKeyKeys(model, refTableId);
  const first = keys[0];
  if (!first) {
    return { ...draft, refTable: refTableId, targetKeyId: '', pairs: [] };
  }
  const pairs: FkPairDraft[] = first.columns.map((refCol, i) => ({
    key: draft.pairs[i]?.key ?? keyGen(),
    column: draft.pairs[i]?.column ?? '',
    refColumn: refCol,
  }));
  return {
    ...draft,
    refTable: refTableId,
    targetKeyId: first.id,
    pairs,
  };
};

export const selectForeignKeyTargetKey = (
  model: Model,
  draft: ForeignKeyFormDraft,
  targetKeyId: string,
  keyGen: () => string = nextPairKey,
): ForeignKeyFormDraft => {
  const keys = draft.refTable ? listTargetForeignKeyKeys(model, draft.refTable) : [];
  const chosen = keys.find((k) => k.id === targetKeyId);
  if (!chosen) {
    return { ...draft, targetKeyId: '' };
  }
  const pairs: FkPairDraft[] = chosen.columns.map((refCol, i) => ({
    key: draft.pairs[i]?.key ?? keyGen(),
    column: draft.pairs[i]?.column ?? '',
    refColumn: refCol,
  }));
  return {
    ...draft,
    targetKeyId: chosen.id,
    pairs,
  };
};

export const updateForeignKeyPair = (
  draft: ForeignKeyFormDraft,
  index: number,
  patch: Partial<Pick<FkPairDraft, 'column' | 'refColumn'>>,
): ForeignKeyFormDraft => ({
  ...draft,
  pairs: draft.pairs.map((p, i) => (i === index ? { ...p, ...patch } : p)),
});

export const moveForeignKeyPair = (
  draft: ForeignKeyFormDraft,
  index: number,
  delta: -1 | 1,
): ForeignKeyFormDraft => {
  const target = index + delta;
  if (index < 0 || target < 0 || index >= draft.pairs.length || target >= draft.pairs.length) {
    return draft;
  }
  const next = [...draft.pairs];
  const [item] = next.splice(index, 1);
  next.splice(target, 0, item!);
  return { ...draft, pairs: next };
};

export interface PkFormDraft {
  columns: string[];
  clustered: boolean;
}

export const emptyPkDraft = (): PkFormDraft => ({
  columns: [],
  clustered: false,
});

export const draftFromPk = (model: Model, pk: PrimaryKey): PkFormDraft => ({
  columns: [...pk.columns],
  clustered: isMssqlPkClustered(model, pk),
});

export const movePkDraftColumn = (draft: PkFormDraft, index: number, delta: -1 | 1): PkFormDraft => {
  const target = index + delta;
  if (index < 0 || target < 0 || index >= draft.columns.length || target >= draft.columns.length) {
    return draft;
  }
  const next = [...draft.columns];
  const [item] = next.splice(index, 1);
  next.splice(target, 0, item!);
  return { ...draft, columns: next };
};

export const validateAndBuildPkUpdateArgs = (
  model: Model,
  table: Table,
  pk: PrimaryKey,
  draft: PkFormDraft,
  hasOtherClustered: boolean,
): { ok: true; args: Record<string, unknown> | null } | ConstraintValidationError => {
  const caps = dialectConstraintCapabilities(model.dialect);
  const currentClustered = isMssqlPkClustered(model, pk);
  const colsChanged =
    draft.columns.length !== pk.columns.length || draft.columns.some((c, i) => c !== pk.columns[i]);
  const clusteredChanged = caps.pkClustered && draft.clustered !== currentClustered;
  if (!colsChanged && !clusteredChanged) {
    return { ok: true, args: null };
  }
  if (colsChanged) {
    const blockingFk = findBlockingForeignKeyForPkUpdate(model, pk, draft.columns);
    if (blockingFk) {
      return { ok: false, code: 'fk_referenced', detail: blockingFk.name };
    }
  }
  if (clusteredChanged && draft.clustered && hasOtherClustered) {
    return { ok: false, code: 'clustered_conflict' };
  }
  const args: Record<string, unknown> = {
    id: pk.id,
    table: table.id,
    columns: [...draft.columns],
  };
  if (clusteredChanged) {
    args.ext = { mssql: { clustered: draft.clustered } };
  }
  return { ok: true, args };
};

export const reorderPkColumns = (
  model: Model,
  pk: PrimaryKey,
  index: number,
  delta: -1 | 1,
): { ok: true; columns: string[] } | ConstraintValidationError => {
  const target = index + delta;
  if (index < 0 || target < 0 || index >= pk.columns.length || target >= pk.columns.length) {
    return { ok: true, columns: [...pk.columns] };
  }
  const next = [...pk.columns];
  const [item] = next.splice(index, 1);
  next.splice(target, 0, item!);
  const blockingFk = findBlockingForeignKeyForPkUpdate(model, pk, next);
  if (blockingFk) {
    return { ok: false, code: 'fk_referenced', detail: blockingFk.name };
  }
  return { ok: true, columns: next };
};

/** 判定给定约束名在当前表/方言下是否已被占用（用于新增时前置校验可选显式名） */
export const isConstraintNameTakenOnTable = (
  model: Model,
  table: Table,
  kind: 'unique' | 'check' | 'foreignKey',
  name: string,
  excludeId = '',
): boolean => {
  const d = getDialect(model.dialect);
  if (model.dialect === 'pg') {
    const rel = kind === 'unique';
    return (
      (rel && d.isNameTaken(model, 'rel', table.parent, name, excludeId)) ||
      d.isNameTaken(model, 'con', table.id, name, excludeId)
    );
  }
  if (model.dialect === 'mysql') {
    if (kind === 'unique' && name.toLowerCase() === 'primary') return true;
    return d.isNameTaken(model, 'con', table.id, name, excludeId);
  }
  return d.isNameTaken(model, 'con', table.id, name, excludeId);
};

const validateOptionalExplicitName = (
  model: Model,
  table: Table,
  kind: 'unique' | 'check' | 'foreignKey',
  rawName: string,
  mode: 'add' | 'edit',
): { ok: true; explicitName: string | null } | ConstraintValidationError => {
  if (mode !== 'add') return { ok: true, explicitName: null };
  const trimmed = rawName.trim();
  if (!trimmed) return { ok: true, explicitName: null };
  const identErr = getDialect(model.dialect).validateIdent(trimmed, 'constraint');
  if (identErr) return { ok: false, code: 'invalid_name', field: 'name' };
  if (isConstraintNameTakenOnTable(model, table, kind, trimmed)) {
    return { ok: false, code: 'duplicate_name', field: 'name', detail: trimmed };
  }
  return { ok: true, explicitName: trimmed };
};

export const validateAndBuildUniquePayload = (
  model: Model,
  table: Table,
  draft: UniqueFormDraft,
  opts: { mode: 'add' | 'edit'; editingId?: string; hasOtherClustered?: boolean },
): UniqueValidationResult => {
  const dialect = model.dialect;
  const caps = dialectConstraintCapabilities(dialect);
  if (draft.columns.length === 0) return { ok: false, code: 'empty_columns', field: 'columns' };
  if (hasDuplicateIds(draft.columns)) return { ok: false, code: 'duplicate_columns', field: 'columns' };

  const nameRes = validateOptionalExplicitName(model, table, 'unique', draft.name, opts.mode);
  if (!nameRes.ok) return nameRes;

  const nullsNotDistinct = caps.uniqueNullsNotDistinct ? draft.nullsNotDistinct : false;
  const deferrable = caps.uniqueDeferrable ? draft.deferrable : false;
  const initiallyDeferred = caps.uniqueDeferrable ? draft.initiallyDeferred : false;

  if (draft.nullsNotDistinct && !caps.uniqueNullsNotDistinct) {
    return { ok: false, code: 'nulls_not_distinct_unsupported' };
  }
  if ((draft.deferrable || draft.initiallyDeferred) && !caps.uniqueDeferrable) {
    return { ok: false, code: 'deferrable_unsupported' };
  }
  if (initiallyDeferred && !deferrable) {
    return { ok: false, code: 'initially_deferred_requires_deferrable' };
  }

  let ext: UniqueSpec['ext'] = opts.mode === 'edit' ? null : undefined;
  if (caps.uniqueClustered) {
    const conflict = opts.hasOtherClustered ?? hasOtherMssqlClustered(model, table.id, opts.editingId ?? '');
    if (draft.mssqlClustered && conflict) {
      return { ok: false, code: 'clustered_conflict', field: 'clustered' };
    }
    if (draft.mssqlClustered) ext = { mssql: { clustered: true } };
  }

  if (opts.mode === 'edit' && opts.editingId) {
    const existing = model.objects[opts.editingId];
    if (existing?.kind === 'unique') {
      const blockingFk = findBlockingForeignKeyForUniqueUpdate(model, existing, {
        columns: draft.columns,
        deferrable,
      });
      if (blockingFk) {
        return { ok: false, code: 'fk_referenced', detail: blockingFk.name };
      }
    }
  }

  return {
    ok: true,
    explicitName: nameRes.explicitName,
    spec: {
      columns: [...draft.columns],
      nullsNotDistinct,
      deferrable,
      initiallyDeferred,
      ...(ext !== undefined ? { ext } : {}),
    },
  };
};

export const buildAddUniqueArgs = (
  id: string,
  tableId: string,
  payload: Extract<UniqueValidationResult, { ok: true }>,
) => ({
  id,
  table: tableId,
  ...(payload.explicitName ? { name: payload.explicitName } : {}),
  columns: payload.spec.columns,
  ...(payload.spec.nullsNotDistinct ? { nullsNotDistinct: true } : {}),
  ...(payload.spec.deferrable ? { deferrable: true } : {}),
  ...(payload.spec.initiallyDeferred ? { initiallyDeferred: true } : {}),
  ...(payload.spec.ext ? { ext: payload.spec.ext } : {}),
});

export const buildUpdateUniqueArgs = (
  id: string,
  payload: Extract<UniqueValidationResult, { ok: true }>,
) => ({
  id,
  columns: payload.spec.columns,
  nullsNotDistinct: payload.spec.nullsNotDistinct ?? false,
  deferrable: payload.spec.deferrable ?? false,
  initiallyDeferred: payload.spec.initiallyDeferred ?? false,
  ext: payload.spec.ext ?? null,
});

export const validateAndBuildCheckPayload = (
  model: Model,
  table: Table,
  draft: CheckFormDraft,
  opts: { mode: 'add' | 'edit' },
): CheckValidationResult => {
  const caps = dialectConstraintCapabilities(model.dialect);
  const expr = draft.expr.trim();
  if (!expr) return { ok: false, code: 'empty_expr', field: 'expr' };

  const nameRes = validateOptionalExplicitName(model, table, 'check', draft.name, opts.mode);
  if (!nameRes.ok) return nameRes;

  if (draft.noInherit && !caps.checkNoInherit) {
    return { ok: false, code: 'no_inherit_unsupported', field: 'noInherit' };
  }
  if (draft.noInherit && table.partitionBy !== null) {
    return { ok: false, code: 'no_inherit_partitioned', field: 'noInherit' };
  }

  return {
    ok: true,
    explicitName: nameRes.explicitName,
    spec: {
      expr,
      noInherit: caps.checkNoInherit ? draft.noInherit : false,
    },
  };
};

export const buildAddCheckArgs = (
  id: string,
  tableId: string,
  payload: Extract<CheckValidationResult, { ok: true }>,
) => ({
  id,
  table: tableId,
  ...(payload.explicitName ? { name: payload.explicitName } : {}),
  expr: payload.spec.expr,
  ...(payload.spec.noInherit ? { noInherit: true } : {}),
});

export const buildUpdateCheckArgs = (id: string, payload: Extract<CheckValidationResult, { ok: true }>) => ({
  id,
  expr: payload.spec.expr,
  noInherit: payload.spec.noInherit ?? false,
});

export const validateAndBuildForeignKeyPayload = (
  model: Model,
  table: Table,
  draft: ForeignKeyFormDraft,
  opts: { mode: 'add' | 'edit' },
): ForeignKeyValidationResult => {
  const dialect = model.dialect;
  const caps = dialectConstraintCapabilities(dialect);

  const nameRes = validateOptionalExplicitName(model, table, 'foreignKey', draft.name, opts.mode);
  if (!nameRes.ok) return nameRes;

  if (!draft.refTable) return { ok: false, code: 'fk_missing_ref_table', field: 'refTable' };
  const targetKeys = listTargetForeignKeyKeys(model, draft.refTable);
  if (targetKeys.length === 0) return { ok: false, code: 'fk_no_target_key', field: 'refTable' };
  if (draft.pairs.length === 0) return { ok: false, code: 'fk_empty_pairs', field: 'pairs' };

  const columns: string[] = [];
  const refColumns: string[] = [];
  for (let i = 0; i < draft.pairs.length; i++) {
    const p = draft.pairs[i]!;
    if (!p.column) return { ok: false, code: 'fk_missing_column', pairIndex: i, field: 'column' };
    if (!p.refColumn) return { ok: false, code: 'fk_missing_ref_column', pairIndex: i, field: 'refColumn' };
    columns.push(p.column);
    refColumns.push(p.refColumn);
  }
  if (!caps.fkAllowDuplicateChildColumns && hasDuplicateIds(columns)) {
    return { ok: false, code: 'duplicate_columns', field: 'pairs' };
  }
  if (hasDuplicateIds(refColumns)) return { ok: false, code: 'fk_duplicate_ref_columns', field: 'pairs' };

  if (!isValidFkAction(dialect, draft.onDelete)) {
    return { ok: false, code: 'fk_action_unsupported', field: 'onDelete', detail: draft.onDelete };
  }
  if (!isValidFkAction(dialect, draft.onUpdate)) {
    return { ok: false, code: 'fk_action_unsupported', field: 'onUpdate', detail: draft.onUpdate };
  }
  if (draft.match !== 'simple' && !caps.fkMatch) {
    return { ok: false, code: 'fk_match_unsupported', field: 'match' };
  }
  if ((draft.deferrable || draft.initiallyDeferred) && !caps.fkDeferrable) {
    return { ok: false, code: 'deferrable_unsupported', field: 'deferrable' };
  }
  if (draft.initiallyDeferred && !draft.deferrable) {
    return { ok: false, code: 'initially_deferred_requires_deferrable', field: 'initiallyDeferred' };
  }
  if (!tableSupportsForeignKeyRef(model, draft.refTable, refColumns)) {
    return { ok: false, code: 'fk_ref_not_supported', field: 'pairs' };
  }

  return {
    ok: true,
    explicitName: nameRes.explicitName,
    spec: {
      columns,
      refTable: draft.refTable,
      refColumns,
      onDelete: draft.onDelete,
      onUpdate: draft.onUpdate,
      match: caps.fkMatch ? draft.match : 'simple',
      deferrable: caps.fkDeferrable ? draft.deferrable : false,
      initiallyDeferred: caps.fkDeferrable && draft.deferrable ? draft.initiallyDeferred : false,
    },
  };
};

export const buildAddForeignKeyArgs = (
  id: string,
  tableId: string,
  payload: Extract<ForeignKeyValidationResult, { ok: true }>,
) => ({
  id,
  table: tableId,
  ...(payload.explicitName ? { name: payload.explicitName } : {}),
  columns: payload.spec.columns,
  refTable: payload.spec.refTable,
  refColumns: payload.spec.refColumns,
  onDelete: payload.spec.onDelete,
  onUpdate: payload.spec.onUpdate,
  ...(payload.spec.match && payload.spec.match !== 'simple' ? { match: payload.spec.match } : {}),
  ...(payload.spec.deferrable ? { deferrable: true } : {}),
  ...(payload.spec.initiallyDeferred ? { initiallyDeferred: true } : {}),
});

export const buildUpdateForeignKeyArgs = (
  id: string,
  payload: Extract<ForeignKeyValidationResult, { ok: true }>,
) => ({
  id,
  columns: payload.spec.columns,
  refTable: payload.spec.refTable,
  refColumns: payload.spec.refColumns,
  onDelete: payload.spec.onDelete ?? 'noAction',
  onUpdate: payload.spec.onUpdate ?? 'noAction',
  match: payload.spec.match ?? 'simple',
  deferrable: payload.spec.deferrable ?? false,
  initiallyDeferred: payload.spec.initiallyDeferred ?? false,
});

/** 把约束校验错误码映射为当前界面语言的本地化文案（零中文核心错误透传） */
export const localizeConstraintValidationError = (
  err: ConstraintValidationError,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string => {
  switch (err.code) {
    case 'empty_columns':
      return t('insp.constraintErrEmptyCols');
    case 'duplicate_columns':
      return t('insp.constraintErrDupCols');
    case 'invalid_name':
      return t('insp.constraintErrNameInvalid');
    case 'duplicate_name':
      return t('insp.indexErrNameDuplicate', { name: err.detail ?? '' });
    case 'empty_expr':
      return t('insp.indexErrExprEmpty');
    case 'no_inherit_unsupported':
      return t('insp.constraintErrNoInheritUnsupported');
    case 'no_inherit_partitioned':
      return t('insp.constraintErrNoInheritPartitioned');
    case 'nulls_not_distinct_unsupported':
      return t('insp.constraintErrNndUnsupported');
    case 'deferrable_unsupported':
      return t('insp.constraintErrDeferrableUnsupported');
    case 'initially_deferred_requires_deferrable':
      return t('insp.constraintErrInitiallyDeferred');
    case 'clustered_conflict':
      return t('insp.mssqlClusteredConflict');
    case 'fk_missing_ref_table':
      return t('insp.fkErrRefTable');
    case 'fk_no_target_key':
      return t('insp.fkNoKey');
    case 'fk_empty_pairs':
      return t('insp.fkErrEmptyPairs');
    case 'fk_missing_column':
      return t('insp.fkErrMissingColumn');
    case 'fk_missing_ref_column':
      return t('insp.fkErrMissingRefColumn');
    case 'fk_duplicate_ref_columns':
      return t('insp.fkErrDupRefCols');
    case 'fk_ref_not_supported':
      return t('insp.fkErrRefNotSupported');
    case 'fk_action_unsupported':
      return t('insp.fkErrActionUnsupported', { action: err.detail ?? '' });
    case 'fk_match_unsupported':
      return t('insp.fkErrMatchUnsupported');
    case 'fk_referenced':
      return t('insp.constraintErrFkReferenced', { name: err.detail ?? '' });
  }
};

// ───── 列表摘要格式化 ─────

export const formatPkSummary = (model: Model, pk: PrimaryKey): { primary: string } => {
  const colName = (id: string) => model.objects[id]?.name ?? '?';
  const colList = pk.columns.map(colName).join(', ');
  const prefix =
    model.dialect === 'mssql' ? `${isMssqlPkClustered(model, pk) ? 'CLUSTERED' : 'NONCLUSTERED'} ` : '';
  return { primary: `${prefix}(${colList})` };
};

export const formatUniqueSummary = (model: Model, u: Unique): { primary: string; badges: string[] } => {
  const colName = (id: string) => model.objects[id]?.name ?? '?';
  const colList = u.columns.map(colName).join(', ');
  const cl = model.dialect === 'mssql' ? `${u.ext?.mssql?.clustered ? 'CLUSTERED' : 'NONCLUSTERED'} ` : '';
  const badges: string[] = [];
  if (model.dialect === 'pg' && u.nullsNotDistinct) badges.push('NULLS NOT DISTINCT');
  if (model.dialect === 'pg' && u.deferrable) {
    badges.push(u.initiallyDeferred ? 'DEFERRABLE INITIALLY DEFERRED' : 'DEFERRABLE');
  }
  return { primary: `UNIQUE ${cl}(${colList})`, badges };
};

export const formatCheckSummary = (model: Model, ck: Check): { badges: string[] } => {
  const badges: string[] = [];
  if (model.dialect === 'pg' && ck.noInherit) badges.push('NO INHERIT');
  return { badges };
};

const FK_ACTION_SQL: Record<FkAction, string> = {
  noAction: 'NO ACTION',
  restrict: 'RESTRICT',
  cascade: 'CASCADE',
  setNull: 'SET NULL',
  setDefault: 'SET DEFAULT',
};

export const formatForeignKeySummary = (
  model: Model,
  fk: ForeignKey,
): { primary: string; badges: string[] } => {
  const name = (id: string) => model.objects[id]?.name ?? '?';
  const cols = fk.columns.length === 1 ? name(fk.columns[0]!) : `(${fk.columns.map(name).join(', ')})`;
  const refCols =
    fk.refColumns.length === 1 ? name(fk.refColumns[0]!) : `(${fk.refColumns.map(name).join(', ')})`;
  const primary = `${cols} → ${name(fk.refTable)}.${refCols}`;
  const badges: string[] = [];
  if (fk.onDelete !== 'noAction') badges.push(`ON DELETE ${FK_ACTION_SQL[fk.onDelete]}`);
  if (fk.onUpdate !== 'noAction') badges.push(`ON UPDATE ${FK_ACTION_SQL[fk.onUpdate]}`);
  if (model.dialect === 'pg' && fk.match === 'full') badges.push('MATCH FULL');
  if ((model.dialect === 'pg' || model.dialect === 'sqlite') && fk.deferrable) {
    badges.push(fk.initiallyDeferred ? 'DEFERRABLE INITIALLY DEFERRED' : 'DEFERRABLE');
  }
  return { primary, badges };
};

export const formatTargetKeyLabel = (model: Model, key: TargetForeignKeyKey): string => {
  const name = (id: string) => model.objects[id]?.name ?? '?';
  const prefix = key.kind === 'primaryKey' ? 'PK' : key.kind === 'unique' ? 'UQ' : 'IDX';
  const cols = key.columns.map(name).join(', ');
  return `${prefix} ${key.name} (${cols})`;
};
