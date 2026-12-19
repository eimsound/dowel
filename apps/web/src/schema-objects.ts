import {
  all,
  childrenOf,
  EARLY_OPAQUE,
  type Enum,
  type Model,
  type Opaque,
  partitionDescendants,
  partitionKeyColumns,
  type Schema,
  type Sequence,
  type Table,
} from '@dowel/core';

import { defaultSchemaOf } from './dialects.ts';

const PG_MAX_BYTES = 63;
const textEncoder = new TextEncoder();

export const COMMON_PG_EXTENSIONS: readonly string[] = [
  'pg_trgm',
  'pgcrypto',
  'uuid-ossp',
  'citext',
  'hstore',
  'btree_gin',
  'btree_gist',
  'unaccent',
  'ltree',
  'vector',
];

/** 排序后的 schema 列表：默认 schema 排第一，其余按字母序 */
export const availableSchemas = (model: Model): Schema[] => {
  const defName = defaultSchemaOf(model).toLowerCase();
  return [...all(model, 'schema')].sort((a, b) => {
    const aDef = a.name.toLowerCase() === defName;
    const bDef = b.name.toLowerCase() === defName;
    if (aDef !== bDef) return aDef ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
};

export const isMssqlDboSchema = (model: Pick<Model, 'dialect'>, schema: Pick<Schema, 'name'>): boolean =>
  model.dialect === 'mssql' && schema.name.toLowerCase() === 'dbo';

export const isLastSchema = (model: Model): boolean => all(model, 'schema').length <= 1;

export const canRenameSchema = (model: Model, schema: Schema): boolean => !isMssqlDboSchema(model, schema);

export type SchemaDeleteBlockReason = 'mssql_dbo' | 'last_schema' | 'enum_referenced_outside';

export const schemaDeleteBlockReason = (model: Model, schema: Schema): SchemaDeleteBlockReason | null => {
  if (isMssqlDboSchema(model, schema)) return 'mssql_dbo';
  if (isLastSchema(model)) return 'last_schema';
  const tablesInSchema = childrenOf(model, schema.id, 'table');
  const droppedTables = new Set<string>();
  for (const t of tablesInSchema) {
    droppedTables.add(t.id);
    for (const d of partitionDescendants(model, t.id)) droppedTables.add(d.id);
  }
  const enumsInSchema = new Set(childrenOf(model, schema.id, 'enum').map((e) => e.id));
  if (enumsInSchema.size > 0) {
    const usedOutside = all(model, 'column').some(
      (c) => c.typeRef !== null && enumsInSchema.has(c.typeRef) && !droppedTables.has(c.parent),
    );
    if (usedOutside) return 'enum_referenced_outside';
    const opaqueOutside = all(model, 'opaque').some(
      (o) =>
        o.parent !== schema.id && !droppedTables.has(o.parent) && o.deps.some((d) => enumsInSchema.has(d)),
    );
    if (opaqueOutside) return 'enum_referenced_outside';
  }
  return null;
};

export interface SchemaChildCounts {
  tables: number;
  sequences: number;
  enums: number;
  extensions: number;
  opaques: number;
  total: number;
}

export const schemaChildCounts = (model: Model, schemaId: string): SchemaChildCounts => {
  const tables = childrenOf(model, schemaId, 'table').length;
  const sequences = childrenOf(model, schemaId, 'sequence').length;
  const enums = childrenOf(model, schemaId, 'enum').length;
  const extensions = childrenOf(model, schemaId, 'extension').length;
  const opaques = childrenOf(model, schemaId, 'opaque').length;
  return {
    tables,
    sequences,
    enums,
    extensions,
    opaques,
    total: tables + sequences + enums + extensions + opaques,
  };
};

export interface EnumColumnRef {
  columnId: string;
  tableId: string;
  tableName: string;
  columnName: string;
}

export const enumReferencingColumns = (model: Model, enumId: string): EnumColumnRef[] => {
  const out: EnumColumnRef[] = [];
  for (const c of all(model, 'column')) {
    if (c.typeRef !== enumId) continue;
    const t = model.objects[c.parent];
    if (t?.kind !== 'table') continue;
    out.push({ columnId: c.id, tableId: t.id, tableName: t.name, columnName: c.name });
  }
  return out.sort(
    (a, b) => a.tableName.localeCompare(b.tableName) || a.columnName.localeCompare(b.columnName),
  );
};

export interface EnumOpaqueRef {
  opaqueId: string;
  objType: Opaque['objType'];
  name: string;
}

export const enumReferencingOpaques = (model: Model, enumId: string): EnumOpaqueRef[] => {
  const out: EnumOpaqueRef[] = [];
  for (const o of all(model, 'opaque')) {
    if (!o.deps.includes(enumId)) continue;
    out.push({ opaqueId: o.id, objType: o.objType, name: o.name });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name) || a.opaqueId.localeCompare(b.opaqueId));
};

export const canDeleteEnum = (model: Model, enumId: string): boolean =>
  enumReferencingColumns(model, enumId).length === 0 && enumReferencingOpaques(model, enumId).length === 0;

export type EnumLabelError = 'empty' | 'too_long' | 'duplicate';

export const validateEnumLabel = (
  label: string,
  existing: readonly string[],
  ignoreIndex?: number,
): EnumLabelError | null => {
  if (!label) return 'empty';
  if (textEncoder.encode(label).length > PG_MAX_BYTES) return 'too_long';
  for (let i = 0; i < existing.length; i++) {
    if (i !== ignoreIndex && existing[i] === label) return 'duplicate';
  }
  return null;
};

export type EnumInsertPosition =
  | { kind: 'end' }
  | { kind: 'before'; anchor: string }
  | { kind: 'after'; anchor: string };

/** 根据用户选择的插入位置计算 `addEnumValue` 的精确 index */
export const computeEnumInsertIndex = (values: readonly string[], position: EnumInsertPosition): number => {
  if (position.kind === 'end') return values.length;
  const idx = values.indexOf(position.anchor);
  if (idx < 0) return values.length;
  return position.kind === 'before' ? idx : idx + 1;
};

const isEarlyOpaqueInModel = (model: Model, o: Opaque, memo: Map<string, boolean>): boolean => {
  const hit = memo.get(o.id);
  if (hit !== undefined) return hit;
  memo.set(o.id, false);
  if (!EARLY_OPAQUE.has(o.objType)) return false;
  const dependsOnLate = o.deps.some((d) => {
    const x = model.objects[d];
    if (!x) return false;
    if (x.kind === 'table' || x.kind === 'column' || x.kind === 'sequence') return true;
    return x.kind === 'opaque' && !isEarlyOpaqueInModel(model, x, memo);
  });
  const early = !dependsOnLate;
  memo.set(o.id, early);
  return early;
};

export interface PublishedEnumChangeAnalysis {
  kind: 'none' | 'add_only' | 'rebuild' | 'blocked_partition_key' | 'blocked_early_opaque';
  blockingNames: string[];
}

/**
 * 相对当前活跃已发布链头版本模型，分析枚举值列表变更在迁移规划期的行为：
 * - `none`：未发布或值未变化；
 * - `add_only`：仅追加/插入新值（PG 原地 `ALTER TYPE ... ADD VALUE`）；
 * - `rebuild`：删值或重排值（触发临时类型重建与依赖列 `USING ::text::` 改写）；
 * - `blocked_partition_key`：需重建且有分区键列引用该枚举（PG 规划期拦截）；
 * - `blocked_early_opaque`：需重建且有域/复合类型/函数等早期不透明对象依赖该枚举（PG 规划期拦截）。
 */
export const analyzePublishedEnumValuesChange = (
  publishedHeadModel: Model | null | undefined,
  currentModel: Model,
  enumObj: Enum,
): PublishedEnumChangeAnalysis => {
  const pub = publishedHeadModel?.objects[enumObj.id];
  if (!pub || pub.kind !== 'enum') return { kind: 'none', blockingNames: [] };
  const oldVals = pub.values;
  const curVals = enumObj.values;
  if (oldVals.length === curVals.length && oldVals.every((v, i) => curVals[i] === v)) {
    return { kind: 'none', blockingNames: [] };
  }
  const kept = curVals.filter((v) => oldVals.includes(v));
  const isAddOnly = kept.length === oldVals.length && kept.every((v, i) => oldVals[i] === v);
  if (isAddOnly) return { kind: 'add_only', blockingNames: [] };

  // 触发 enumRebuild：检查分区键与早期不透明对象拦截（跳过尚未发布的新建分区表，与 pg/plan.ts 一致）
  const enumColIds = new Set<string>();
  for (const c of all(publishedHeadModel!, 'column')) {
    if (c.typeRef === enumObj.id) enumColIds.add(c.id);
  }
  const blockingTables: string[] = [];
  if (enumColIds.size > 0) {
    for (const t of all(currentModel, 'table')) {
      if (!t.partitionBy) continue;
      const pubT = publishedHeadModel!.objects[t.id];
      if (pubT?.kind !== 'table') continue;
      const refIds = new Set<string>([
        ...partitionKeyColumns(currentModel, t).all,
        ...(pubT.partitionBy ? partitionKeyColumns(publishedHeadModel!, pubT).all : []),
      ]);
      if ([...refIds].some((cid) => enumColIds.has(cid))) {
        blockingTables.push(t.name);
      }
    }
  }
  if (blockingTables.length > 0) {
    return { kind: 'blocked_partition_key', blockingNames: blockingTables.sort() };
  }

  const memo = new Map<string, boolean>();
  const blockingOpaques: string[] = [];
  for (const op of all(publishedHeadModel!, 'opaque')) {
    if (!isEarlyOpaqueInModel(publishedHeadModel!, op, memo)) continue;
    if (op.deps.includes(enumObj.id)) blockingOpaques.push(op.name);
  }
  if (blockingOpaques.length > 0) {
    return { kind: 'blocked_early_opaque', blockingNames: blockingOpaques.sort() };
  }

  return { kind: 'rebuild', blockingNames: [] };
};

export type ExtensionInputError = 'name_empty' | 'name_too_long' | 'name_duplicate';

export const validateExtensionInput = (model: Model, rawName: string): ExtensionInputError | null => {
  const name = rawName.trim();
  if (!name) return 'name_empty';
  if (textEncoder.encode(name).length > PG_MAX_BYTES) return 'name_too_long';
  if (all(model, 'extension').some((x) => x.name === name)) return 'name_duplicate';
  return null;
};

/** 序列是否允许单独跨 schema 移动（PG 归属序列随所属表同步迁移，不能单独移动） */
export const canMoveObjectToSchema = (model: Model, obj: Table | Sequence | Enum): boolean => {
  if (obj.kind === 'sequence' && model.dialect === 'pg' && obj.ownedBy !== null) return false;
  return true;
};
