// 约束与索引的显式命名、重置推导名、对象注释与原子表单提交流程纯逻辑（单源真相复用 @dowel/core 能力与命名空间判定）。
import {
  BATCH_MUTATOR,
  type Check,
  type Dialect,
  type ForeignKey,
  getDialect,
  type Index,
  type IndexElement,
  type KeyKind,
  type Model,
  type PrimaryKey,
  supportsKeyExplicitName,
  supportsObjectComment,
  type Unique,
} from '@dowel/core';
import type { Versions } from '@dowel/sync';

import type {
  buildUpdateCheckArgs,
  buildUpdateForeignKeyArgs,
  buildUpdateUniqueArgs,
} from './constraint-editor.ts';
import type { buildUpdateIndexArgs } from './index-editor.ts';
import type { Workspace } from './workspace.ts';

export type KeyMetaTarget = PrimaryKey | Unique | Check | ForeignKey | Index;

export interface KeyMetaDraft {
  name: string;
  resetToDerived: boolean;
  comment: string;
}

export interface AtomicOp {
  name: string;
  args: Record<string, unknown>;
}

export type KeyRenameError =
  | { code: 'unsupported' }
  | { code: 'empty' }
  | { code: 'too_long'; max: number; unit: 'bytes' | 'chars' }
  | { code: 'reserved_primary' }
  | { code: 'reserved_prefix'; prefix: string }
  | { code: 'invalid_ident' }
  | { code: 'duplicate_name'; name: string };

const utf8Encoder = new TextEncoder();

export const canEditKeyMeta = (dialect: Dialect, kind: KeyKind): boolean =>
  supportsKeyExplicitName(dialect, kind) || supportsObjectComment(dialect, kind);

export const emptyKeyMetaDraft = (): KeyMetaDraft => ({
  name: '',
  resetToDerived: false,
  comment: '',
});

export const draftFromKeyMeta = (item: KeyMetaTarget): KeyMetaDraft => ({
  name: item.name,
  resetToDerived: false,
  comment: item.comment ?? '',
});

/** 规范化对象注释输入：全空白视作清除（null），非空保留去首尾空白后的文本 */
export const normalizeCommentInput = (raw: string): string | null => {
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
};

/** 校验约束或索引的新显式名（与 core edit.ts renameKey 的命名空间与标识符规则严格一致） */
export const validateKeyRename = (
  model: Model,
  target: KeyMetaTarget,
  rawName: string,
): KeyRenameError | null => {
  if (!supportsKeyExplicitName(model.dialect, target.kind)) {
    return { code: 'unsupported' };
  }
  const trimmed = rawName.trim();
  if (!trimmed) {
    return { code: 'empty' };
  }

  const dialectSpec = getDialect(model.dialect);
  const identKind = target.kind === 'index' ? 'index' : 'constraint';
  const identErr = dialectSpec.validateIdent(trimmed, identKind);
  if (identErr) {
    const cap = dialectSpec.capabilities;
    const len =
      cap.maxIdentUnit === 'bytes' ? utf8Encoder.encode(trimmed).length : Array.from(trimmed).length;
    if (len > cap.maxIdentLength) {
      return { code: 'too_long', max: cap.maxIdentLength, unit: cap.maxIdentUnit };
    }
    const low = trimmed.toLowerCase();
    if (model.dialect === 'mysql' && low === 'primary') {
      return { code: 'reserved_primary' };
    }
    if (
      (model.dialect === 'sqlite' && (low.startsWith('sqlite_') || low.startsWith('dowel_'))) ||
      (model.dialect === 'mysql' && low.startsWith('dowel_'))
    ) {
      const prefix = low.startsWith('sqlite_') ? 'sqlite_' : 'dowel_';
      return { code: 'reserved_prefix', prefix };
    }
    return { code: 'invalid_ident' };
  }

  if (model.dialect === 'mysql' && trimmed.toLowerCase() === 'primary') {
    return { code: 'reserved_primary' };
  }

  const parentTable = model.objects[target.parent];
  const schemaId = parentTable?.kind === 'table' ? parentTable.parent : '';
  const checkRel =
    model.dialect === 'sqlite'
      ? target.kind === 'index'
      : target.kind !== 'check' && target.kind !== 'foreignKey';
  const checkCon = target.kind !== 'index';

  if (
    (checkRel && dialectSpec.isNameTaken(model, 'rel', schemaId, trimmed, target.id)) ||
    (checkCon && dialectSpec.isNameTaken(model, 'con', target.parent, trimmed, target.id))
  ) {
    return { code: 'duplicate_name', name: trimmed };
  }

  return null;
};

/** 校验编辑表单中的命名草稿（未改动名称或勾选恢复推导名时直接通过） */
export const validateKeyRenameDraft = (
  model: Model,
  target: KeyMetaTarget,
  draft: KeyMetaDraft,
): KeyRenameError | null => {
  if (!supportsKeyExplicitName(model.dialect, target.kind)) return null;
  if (draft.resetToDerived) return null;
  const trimmed = draft.name.trim();
  if (!trimmed) {
    return target.nameMode === 'explicit' ? null : { code: 'empty' };
  }
  if (trimmed === target.name) return null;
  return validateKeyRename(model, target, trimmed);
};

export type KeyMetaOpsResult = { ok: true; ops: AtomicOp[] } | { ok: false; error: KeyRenameError };

/** 按草稿增量构造元数据操作序列（先 resetKeyName / renameKey，再 setComment；未变更项不发射） */
export const buildKeyMetaOps = (
  model: Model,
  target: KeyMetaTarget,
  draft: KeyMetaDraft,
): KeyMetaOpsResult => {
  const err = validateKeyRenameDraft(model, target, draft);
  if (err) return { ok: false, error: err };

  const ops: AtomicOp[] = [];
  if (supportsKeyExplicitName(model.dialect, target.kind)) {
    const trimmed = draft.name.trim();
    if (draft.resetToDerived || (!trimmed && target.nameMode === 'explicit')) {
      if (target.nameMode === 'explicit') {
        ops.push({ name: 'resetKeyName', args: { id: target.id } });
      }
    } else if (trimmed && trimmed !== target.name) {
      ops.push({ name: 'renameKey', args: { id: target.id, name: trimmed } });
    }
  }

  if (supportsObjectComment(model.dialect, target.kind)) {
    const nextComment = normalizeCommentInput(draft.comment);
    if (nextComment !== (target.comment ?? null)) {
      ops.push({ name: 'setComment', args: { id: target.id, comment: nextComment } });
    }
  }

  return { ok: true, ops };
};

/** 新建约束/索引时若携带注释，组合为单批原子操作（1 条撤销记录） */
export const buildCreateWithCommentOps = (
  dialect: Dialect,
  kind: KeyKind,
  addOp: AtomicOp,
  id: string,
  rawComment: string,
): AtomicOp[] => {
  const ops: AtomicOp[] = [addOp];
  if (supportsObjectComment(dialect, kind)) {
    const comment = normalizeCommentInput(rawComment);
    if (comment !== null) {
      ops.push({ name: 'setComment', args: { id, comment } });
    }
  }
  return ops;
};

/** 编辑表单原子操作序列：先 update*（仅当定义变更），再 resetKeyName / renameKey，最后 setComment */
export const buildAtomicEditOps = (defOp: AtomicOp | null, metaOps: readonly AtomicOp[]): AtomicOp[] =>
  defOp ? [defOp, ...metaOps] : [...metaOps];

/** 0 项直接成功、1 项直发单操作、多项打包为单个 batch op（单次提交、单条撤销、复用同一 basis） */
export const dispatchAtomicOps = (ws: Workspace, ops: readonly AtomicOp[], basis?: Versions): boolean => {
  if (ops.length === 0) return true;
  if (ops.length === 1) return ws.act(ops[0]!.name, ops[0]!.args, basis);
  return ws.act(BATCH_MUTATOR, { ops }, basis);
};

const sameStrArr = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);

const sameValue = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameValue(v, b[i]))
    );
  }
  const ak = Object.keys(a as Record<string, unknown>);
  const bk = Object.keys(b as Record<string, unknown>);
  if (ak.length !== bk.length) return false;
  return ak.every(
    (k) =>
      Object.hasOwn(b as Record<string, unknown>, k) &&
      sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
  );
};

const normIndexElement = (e: Partial<IndexElement>) => ({
  column: e.column ?? null,
  expr: e.expr ?? null,
  desc: Boolean(e.desc),
  nullsFirst: e.nullsFirst ?? null,
  opclass: e.opclass ?? null,
  collation: e.collation ?? null,
});

export const isIndexDefUnchanged = (ix: Index, args: ReturnType<typeof buildUpdateIndexArgs>): boolean =>
  ix.unique === Boolean(args.unique) &&
  ix.method === (args.method ?? 'btree') &&
  ix.where === args.where &&
  Boolean(ix.nullsNotDistinct) === Boolean(args.nullsNotDistinct) &&
  sameStrArr(ix.include, args.include) &&
  ix.elements.length === args.elements.length &&
  ix.elements.every((el, i) => sameValue(normIndexElement(el), normIndexElement(args.elements[i]!))) &&
  sameValue(ix.ext ?? null, args.ext ?? null);

export const isUniqueDefUnchanged = (u: Unique, args: ReturnType<typeof buildUpdateUniqueArgs>): boolean =>
  sameStrArr(u.columns, args.columns) &&
  Boolean(u.nullsNotDistinct) === Boolean(args.nullsNotDistinct) &&
  Boolean(u.deferrable) === Boolean(args.deferrable) &&
  Boolean(u.initiallyDeferred) === Boolean(args.initiallyDeferred) &&
  sameValue(u.ext ?? null, args.ext ?? null);

export const isCheckDefUnchanged = (ck: Check, args: ReturnType<typeof buildUpdateCheckArgs>): boolean =>
  ck.expr === args.expr && Boolean(ck.noInherit) === Boolean(args.noInherit);

export const isForeignKeyDefUnchanged = (
  fk: ForeignKey,
  args: ReturnType<typeof buildUpdateForeignKeyArgs>,
): boolean =>
  sameStrArr(fk.columns, args.columns) &&
  fk.refTable === args.refTable &&
  sameStrArr(fk.refColumns, args.refColumns) &&
  fk.onDelete === args.onDelete &&
  fk.onUpdate === args.onUpdate &&
  (fk.match ?? 'simple') === args.match &&
  Boolean(fk.deferrable) === Boolean(args.deferrable) &&
  Boolean(fk.initiallyDeferred) === Boolean(args.initiallyDeferred);

export type KeyMetaTranslator = (key: string, params?: Record<string, string | number>) => string;

export const localizeKeyRenameError = (err: KeyRenameError, t: KeyMetaTranslator): string => {
  switch (err.code) {
    case 'unsupported':
      return t('insp.keyRenameErrUnsupported');
    case 'empty':
      return t('insp.keyRenameErrEmpty');
    case 'too_long':
      return t(err.unit === 'bytes' ? 'insp.keyRenameErrTooLongBytes' : 'insp.keyRenameErrTooLongChars', {
        max: err.max,
      });
    case 'reserved_primary':
      return t('insp.keyRenameErrPrimary');
    case 'reserved_prefix':
      return t('insp.keyRenameErrReservedPrefix', { prefix: err.prefix });
    case 'duplicate_name':
      return t('insp.keyRenameErrDuplicate', { name: err.name });
    case 'invalid_ident':
      return t('insp.constraintErrNameInvalid');
  }
};
