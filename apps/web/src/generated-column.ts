import { all, type Column, columnGeneratedConstraintState, type Dialect, type Model } from '@dowel/core';

export interface GeneratedGuard {
  allowed: boolean;
  reasonKey: string | null;
}

const OK: GeneratedGuard = { allowed: true, reasonKey: null };
const block = (reasonKey: string): GeneratedGuard => ({ allowed: false, reasonKey });

/** 生成列存储模式中“持久化 / 存储”选项的展示词条键（MSSQL 为 PERSISTED，其余为 STORED） */
export const generatedStoredLabelKey = (
  dialect: Dialect,
): 'insp.generatedPersisted' | 'insp.generatedStored' =>
  dialect === 'mssql' ? 'insp.generatedPersisted' : 'insp.generatedStored';

/** 普通列能否转换为生成/计算列（与 @dowel/core setGenerated / generated.ts 规则一一对齐） */
export const canEnableGeneratedColumn = (
  model: Model,
  column: Column,
  isPartKey: boolean,
): GeneratedGuard => {
  if (column.default !== null) return block('insp.generatedBlockedDefault');
  if (column.identity !== null) return block('insp.generatedBlockedIdentity');
  if (model.dialect === 'pg' && isPartKey) return block('insp.generatedBlockedPartKey');
  if (model.dialect === 'sqlite') {
    if (column.ext?.sqlite?.autoincrement) return block('insp.generatedBlockedAutoincrement');
    if (all(model, 'primaryKey').some((pk) => pk.columns.includes(column.id))) {
      return block('insp.generatedBlockedSqlitePk');
    }
  }
  if (model.dialect === 'mysql') {
    if (column.ext?.mysql?.autoIncrement) return block('insp.generatedBlockedAutoincrement');
    if (column.ext?.mysql?.onUpdateCurrentTimestamp) return block('insp.generatedBlockedOnUpdate');
  }
  if (model.dialect === 'mssql') {
    if (column.ext?.mssql?.identity) return block('insp.generatedBlockedIdentity');
    if (column.ext?.mssql?.sparse) return block('insp.generatedBlockedSparse');
    if (column.ext?.mssql?.rowguidcol) return block('insp.generatedBlockedRowguidcol');
  }
  const state = columnGeneratedConstraintState(model, column);
  if (state.isSqliteLastNonGenerated) return block('insp.generatedBlockedSqliteOnlyGenerated');
  if (state.isReferencedByOtherGenerated) return block('insp.generatedBlockedReferencedByGenerated');
  if (state.hasIncompatibleChildFkAction) return block('insp.generatedBlockedFkAction');
  return OK;
};

/** 生成/计算列能否选用 VIRTUAL（非持久化）存储模式 */
export const canUseVirtualGenerated = (
  model: Model,
  column: Column,
  isPk: boolean,
  targetPgMajor: number | null,
): GeneratedGuard => {
  if (model.dialect === 'pg' && targetPgMajor !== null && targetPgMajor < 18) {
    return block('insp.generatedVirtualRequiresPg18');
  }
  if (model.dialect === 'mssql' && (column.notNull || isPk)) {
    return block('insp.generatedMssqlVirtualNotNull');
  }
  const state = columnGeneratedConstraintState(model, column);
  if (isPk || state.blockedForVirtual) {
    if (model.dialect === 'pg') return block('insp.generatedBlockedPgVirtualConstraint');
    if (model.dialect === 'mysql') return block('insp.generatedBlockedMysqlVirtualConstraint');
    if (model.dialect === 'mssql') return block('insp.generatedBlockedMssqlVirtualConstraint');
  }
  return OK;
};

/** 生成/计算列能否取消生成列属性并转回普通列 */
export const canClearGeneratedColumn = (model: Model, column: Column, isPk: boolean): GeneratedGuard => {
  if (model.dialect === 'mssql' && isPk && !column.notNull) {
    return block('insp.generatedClearPkNotNull');
  }
  return OK;
};
