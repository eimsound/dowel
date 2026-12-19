import {
  all,
  type Column,
  columnTypeSupportsCollation,
  type Dialect,
  get,
  getDialect,
  LATEST_PG_MAJOR,
  type Model,
  type MysqlColumnExt,
  pgCapabilities,
  type SequenceOptionField,
  type SequenceOptions,
  splitMysqlTypeModifiers,
  validateCollation,
} from '@dowel/core';

import {
  formatSequenceOptionError,
  sequenceOptionPlaceholders,
  type SequenceTranslator,
  validateSequenceOptionField,
} from './sequence-inspector.ts';

export type ColumnDefaultMode = 'expr' | 'sequence';

export interface DefaultSequenceOption {
  id: string;
  schemaName: string;
  name: string;
  label: string;
}

/** 各方言排序规则输入框的简洁占位示例 */
export const collationPlaceholder = (dialect: Dialect): string => {
  switch (dialect) {
    case 'pg':
      return 'pg_catalog."C"';
    case 'mysql':
      return 'utf8mb4_unicode_ci';
    case 'mssql':
      return 'Latin1_General_CS_AS';
    case 'sqlite':
      return 'NOCASE';
  }
};

/** 校验列级排序规则（委托给 @dowel/core 唯一事实源） */
export const validateColumnCollation = (dialect: Dialect, raw: string): string | null =>
  validateCollation(dialect, raw).error;

/** 当前列是否展示 / 允许编辑排序规则 */
export const columnCollationState = (
  dialect: Dialect,
  column: Column,
  isPartKey: boolean,
): { visible: boolean; disabled: boolean } => {
  if (dialect === 'mssql' && column.generated !== null) {
    return { visible: false, disabled: true };
  }
  if (!columnTypeSupportsCollation(dialect, column.type, column.typeRef)) {
    return { visible: false, disabled: true };
  }
  if (dialect === 'pg' && isPartKey) {
    return { visible: true, disabled: true };
  }
  return { visible: true, disabled: false };
};

/** 列默认值当前处于表达式模式还是序列模式 */
export const columnDefaultMode = (column: Column): ColumnDefaultMode =>
  column.default && 'nextval' in column.default ? 'sequence' : 'expr';

/** 枚举模型中可用于列默认值 `{ nextval }` 的独立序列（schema 限定名排序） */
export const availableDefaultSequences = (model: Model): DefaultSequenceOption[] => {
  if (!getDialect(model.dialect).capabilities.sequences) return [];
  const out: DefaultSequenceOption[] = [];
  for (const seq of all(model, 'sequence')) {
    const schemaName = get(model, seq.parent, 'schema').name;
    out.push({
      id: seq.id,
      schemaName,
      name: seq.name,
      label: `${schemaName}.${seq.name}`,
    });
  }
  return out.sort((a, b) => a.schemaName.localeCompare(b.schemaName) || a.name.localeCompare(b.name));
};

/** 列默认值编辑是否因互斥属性而禁用 */
export const isColumnDefaultDisabled = (dialect: Dialect, column: Column): boolean =>
  column.generated !== null ||
  column.identity !== null ||
  !!column.ext?.mysql?.autoIncrement ||
  !!column.ext?.mssql?.identity ||
  (dialect === 'mssql' && !!column.ext?.mssql?.sparse);

/** PG IDENTITY 嵌入序列参数的默认占位值 */
export const pgIdentityOptionPlaceholders = (
  options: SequenceOptions,
): { min: string; max: string; start: string } => sequenceOptionPlaceholders('pg', options);

/** 校验 PG IDENTITY 嵌入序列单个文本字段 */
export const validatePgIdentityOptionField = (
  options: SequenceOptions,
  field: Exclude<SequenceOptionField, 'type'>,
  rawTrimmed: string,
  t: SequenceTranslator,
): string | null => {
  const { error, nextOptions } = validateSequenceOptionField('pg', options, field, rawTrimmed);
  return error ? formatSequenceOptionError(error, nextOptions, 'pg', t) : null;
};

/** 校验 PG IDENTITY 显式序列名（空串表示重置为推导名，直接通过） */
export const validatePgIdentitySequenceName = (
  model: Model,
  column: Column,
  rawTrimmed: string,
  t: SequenceTranslator,
): string | null => {
  if (!rawTrimmed) return null;
  const pg = getDialect('pg');
  const identErr = pg.validateIdent(rawTrimmed, 'sequence');
  if (identErr) return identErr;
  const schemaId = get(model, column.parent, 'table').parent;
  if (pg.isNameTaken(model, 'rel', schemaId, rawTrimmed, `${column.id}#seq`)) {
    return t('insp.nameTaken', { name: rawTrimmed });
  }
  return null;
};

/** PG 目标大版本是否支持命名 NOT NULL 约束（PG 18+） */
export const canEditPgNotNullName = (targetPgMajor: number | null): boolean =>
  pgCapabilities(targetPgMajor ?? LATEST_PG_MAJOR).namedNotNull;

/** 校验 PG 18+ NOT NULL 约束显式名（空串表示重置为推导名，直接通过） */
export const validatePgNotNullName = (
  model: Model,
  column: Column,
  rawTrimmed: string,
  t: SequenceTranslator,
): string | null => {
  if (!rawTrimmed) return null;
  const pg = getDialect('pg');
  const identErr = pg.validateIdent(rawTrimmed, 'constraint');
  if (identErr) return identErr;
  if (pg.isNameTaken(model, 'con', column.parent, rawTrimmed, `${column.id}#nn`)) {
    return t('insp.nameTaken', { name: rawTrimmed });
  }
  return null;
};

export interface MysqlNumericTogglePlan {
  /** 当列类型文本自带 unsigned/zerofill 后缀且需要剥离时给出新类型 */
  nextType: string | null;
  /** 合并到 ext.mysql 的增量补丁（同时清理已弃用的 enumValues/setValues） */
  extPatch: Partial<MysqlColumnExt>;
}

/**
 * 计算 MySQL 数值列切换 UNSIGNED / ZEROFILL 时的类型与扩展补丁：
 * - 开启 ZEROFILL 自动同步开启 UNSIGNED；
 * - 关闭 UNSIGNED 自动同步清除 ZEROFILL；
 * - 写入时顺带清理已弃用的 legacy 字段 enumValues / setValues。
 */
export const planMysqlNumericFlagToggle = (
  column: Column,
  flag: 'unsigned' | 'zerofill',
  enabled: boolean,
): MysqlNumericTogglePlan => {
  const split = splitMysqlTypeModifiers(column.type);
  const cleanLegacy: Partial<MysqlColumnExt> = {
    enumValues: undefined,
    setValues: undefined,
  };
  if (flag === 'zerofill') {
    if (enabled) {
      return {
        nextType: split.unsigned || split.zerofill ? split.baseType : null,
        extPatch: { ...cleanLegacy, unsigned: true, zerofill: true },
      };
    }
    return {
      nextType: split.zerofill ? split.baseType : null,
      extPatch: { ...cleanLegacy, unsigned: true, zerofill: undefined },
    };
  }
  if (enabled) {
    return {
      nextType: null,
      extPatch: { ...cleanLegacy, unsigned: true },
    };
  }
  return {
    nextType: split.unsigned || split.zerofill ? split.baseType : null,
    extPatch: { ...cleanLegacy, unsigned: undefined, zerofill: undefined },
  };
};
