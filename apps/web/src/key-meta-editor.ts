// 约束与索引的显式命名、重置推导名与对象注释纯逻辑（单源真相复用 @dowel/core 能力与命名空间判定）。
import {
  type Check,
  type Dialect,
  type ForeignKey,
  getDialect,
  type Index,
  type KeyKind,
  type Model,
  type PrimaryKey,
  supportsKeyExplicitName,
  supportsObjectComment,
  type Unique,
} from '@dowel/core';

export type KeyMetaTarget = PrimaryKey | Unique | Check | ForeignKey | Index;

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
