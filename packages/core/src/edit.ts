// 编辑操作：在模型上做一次有语义的修改（直接修改传入的模型）。
// 这些操作就是同步层的 mutator（04-ir-design.md 第 2 节）：客户端乐观执行，服务器在最新状态上重新执行并校验。
import { generateKeyBetween } from 'fractional-indexing';

import { columnTypeSupportsCollation, validateCollation } from './collation.ts';
import {
  allowsDuplicateFkChildColumns,
  findBlockingForeignKeyForPkUpdate,
  findBlockingForeignKeyForUniqueUpdate,
  hasDuplicateIds,
  isValidFkAction,
  tableSupportsForeignKeyRef,
  uniqueSupportsForeignKeyRef,
} from './constraint-validation.ts';
import { type IdentKind, supportsKeyExplicitName } from './dialect.ts';
import { EditError } from './errors.ts';
import {
  checkColumnGeneratedTransitionError,
  checkGeneratedCheckError,
  checkGeneratedColumnExclusions,
  checkGeneratedForeignKeyError,
  checkGeneratedIndexError,
  checkGeneratedPrimaryKeyError,
  checkGeneratedUniqueError,
  findGeneratedRefErrors,
} from './generated.ts';
import { isReservedId, newId } from './ids.ts';
import {
  affectedFkRefTables,
  findBlockingForeignKeyForIndexUpdate,
  hasOtherMssqlClustered,
  hasOtherSupportingKeyForForeignKey,
  indexSupportsForeignKeyRef,
  keyColumnsSupportForeignKeyRef,
  pgMethodSupportsInclude,
  pgMethodSupportsOrder,
  pgMethodSupportsUnique,
  resolveMysqlIndexType,
  validateMssqlFillFactor,
  validatePgIndexMethod,
  validatePgOpclass,
} from './index-validation.ts';
import {
  type Check,
  type Column,
  type ColumnDefault,
  type ColumnExt,
  type Dialect,
  type Enum,
  type Extension,
  type ForeignKey,
  type Index,
  type IndexElement,
  type IndexExt,
  isValidIndexElement,
  type Model,
  type Obj,
  type PartitionSpec,
  type PrimaryKey,
  type PrimaryKeyExt,
  type Schema,
  type Sequence,
  type SequenceOptions,
  type Table,
  type TableExt,
  type Unique,
  type UniqueExt,
} from './ir.ts';
import { clonePlain, deepEqual } from './json.ts';
import {
  all,
  allChildrenOf,
  childrenOf,
  columnsOf,
  effectiveColumnsOf,
  find,
  get,
  getActiveModelIndex,
  partitionDescendants,
  partitionsOf,
  requiredUniquePartitionKeys,
  rootTableId,
} from './model.ts';
import { mssqlDerivedNames } from './mssql/naming.ts';
import { effectiveNotNull, setMssqlInferredNotNull, stripMssqlInferredNotNull } from './mssql/nullability.ts';
import { MYSQL_SAFE_IDENT_RE } from './mysql/naming.ts';
import { isMysqlUnsignedEligibleType } from './mysql/types.ts';
import {
  exprReferences,
  type QualifiedTypeRemap,
  remapOpaqueObjectEnumRefs,
  remapQualifiedInExpr,
  renameInExpr,
  renameQualifiedInExpr,
  type Token,
  tokenize,
} from './pg/expr.ts';
import {
  derivedUuid,
  parsePartitionBound,
  partitionKeyColumns,
  resolvePartitionBy,
  validatePartitionBound,
} from './pg/partition.ts';
import { isPgSerialArrayType, parsePgSerialType, PG_SERIAL_BASE, type PgSerialBase } from './pg/serial.ts';
import { getDialect } from './registry.ts';
import {
  isDescendingSequence,
  normalizeSequenceOptions,
  parseSequenceInt,
  SEQUENCE_TYPE_LIMITS,
  validateSequenceOptions,
} from './sequence.ts';
import {
  isSqliteUniqueMergedIntoPk,
  SQLITE_STRICT_TYPES,
  sqliteNormalizeType,
  validateSqliteColumnType,
} from './sqlite/types.ts';

export { EditError, exprReferences, renameInExpr, renameQualifiedInExpr, type Token, tokenize };

// ───── 表达式里的标识符 ─────

/**
 * 校验表达式里的列引用都是本表存在的列（关键字除外）。
 * 只能发现明显的错误（如列已被改名、删除）；完整的语义校验由影子库完成。
 */
export const checkExprColumns = (m: Model, table: string, expr: string) => {
  const d = getDialect(m.dialect);
  const caseInsensitive = m.dialect === 'sqlite' || m.dialect === 'mysql' || m.dialect === 'mssql';
  const names = new Set(
    effectiveColumnsOf(m, table).map((c) => (caseInsensitive ? c.name.toLowerCase() : c.name)),
  );
  const unknown = d
    .columnRefs(expr)
    .filter((t) => {
      const k = caseInsensitive ? t.text.toLowerCase() : t.text;
      return !names.has(k) && !(t.kind === 'ident' && d.keywords.has(t.text.toLowerCase()));
    })
    .map((t) => t.text);
  if (unknown.length) throw new EditError(`表达式引用了不存在的列：${[...new Set(unknown)].join('、')}`);
};

/** 对模型里所有表达式应用同一个改写 */
export const rewriteExprs = (m: Model, f: (expr: string) => string) => {
  for (const t of all(m, 'table')) {
    if (typeof t.partitionBy === 'string') normalizePartitionFamily(m, t.id);
  }
  for (const t of all(m, 'table')) {
    if (t.partitionBy && typeof t.partitionBy !== 'string') {
      for (const k of t.partitionBy.keys) if (k.expr) k.expr = f(k.expr);
    }
  }
  for (const o of all(m, 'check')) o.expr = f(o.expr);
  for (const o of all(m, 'index')) {
    for (const e of o.elements) if (e.expr) e.expr = f(e.expr);
    if (o.where) o.where = f(o.where);
  }
  for (const o of all(m, 'column')) {
    if (o.generated) o.generated.expr = f(o.generated.expr);
    if (o.default && 'expr' in o.default) o.default.expr = f(o.default.expr);
  }
};

/** 仅同步改写不透明对象中处于类型位置的限定枚举引用（供 renameEnum / renameSchema 跟随 OID 语义，不误改列引用、表别名或同名函数名） */
const rewriteOpaqueEnumRefs = (m: Model, types: QualifiedTypeRemap) => {
  if (types.size === 0) return;
  for (const o of all(m, 'opaque')) {
    const moved = remapOpaqueObjectEnumRefs(o, types);
    if (moved !== o) {
      o.ddl = moved.ddl;
      o.drop = moved.drop;
      o.name = moved.name;
    }
  }
};

// ───── 命名 ─────

const schemaOf = (m: Model, tableId: string) => get(m, tableId, 'table').parent;

const relTaken = (m: Model, schema: string, name: string, self: string) =>
  getDialect(m.dialect).isNameTaken(m, 'rel', schema, name, self);

const conTaken = (m: Model, table: string, name: string, self: string) =>
  getDialect(m.dialect).isNameTaken(m, 'con', table, name, self);

const typeTaken = (m: Model, schema: string, name: string, self: string) =>
  getDialect(m.dialect).isNameTaken(m, 'type', schema, name, self);

const assertIdent = (m: Model, name: string, kind: IdentKind) => {
  const err = getDialect(m.dialect).validateIdent(name, kind);
  if (err) throw new EditError(err);
};

const assertMysqlSafeOption = (val: string | null | undefined, label: string) => {
  if (val !== undefined && val !== null && !MYSQL_SAFE_IDENT_RE.test(val)) {
    throw new EditError(`MySQL ${label} ${val} 格式不合法（仅允许 1-64 位字母、数字与下划线）`);
  }
};

/** 清除列上的 SQLite AUTOINCREMENT 标记（表变为 WITHOUT ROWID、主键改为多列或换列、或列类型不再为 INTEGER 时调用） */
const clearSqliteAutoincrement = (c: Column) => {
  if (!c.ext?.sqlite?.autoincrement) return;
  const nextExt = { ...c.ext, sqlite: { ...c.ext.sqlite, autoincrement: undefined } };
  const cleaned = cleanExt(nextExt);
  if (cleaned) c.ext = cleaned as ColumnExt;
  else delete c.ext;
};

/** 重新计算一张表上所有推导名（改表名、改列名、改约束列之后调用） */
export const refreshDerivedNames = (m: Model, tableId: string) => {
  getDialect(m.dialect).refreshDerivedNames(m, tableId);
};

// ───── schema ─────

export const createSchema = (m: Model, name: string, id = newId()): string => {
  const cap = getDialect(m.dialect).capabilities;
  if (!cap.schemas && name !== cap.defaultSchema) {
    throw new EditError(`当前方言不支持多 schema（固定为 ${cap.defaultSchema}）`);
  }
  assertIdent(m, name, 'schema');
  const ci = m.dialect === 'sqlite' || m.dialect === 'mssql';
  if (all(m, 'schema').some((s) => (ci ? s.name.toLowerCase() === name.toLowerCase() : s.name === name)))
    throw new EditError(`schema ${name} 已存在`);
  const o: Schema = { id, kind: 'schema', name, comment: null };
  m.objects[o.id] = o;
  return o.id;
};

export const renameSchema = (m: Model, id: string, name: string) => {
  if (!getDialect(m.dialect).capabilities.schemas) {
    throw new EditError('当前方言不支持重命名 schema');
  }
  const s = get(m, id, 'schema');
  if (m.dialect === 'mssql' && s.name.toLowerCase() === 'dbo' && name.toLowerCase() !== 'dbo') {
    throw new EditError('SQL Server 内置 schema dbo 不能重命名');
  }
  assertIdent(m, name, 'schema');
  const ci = m.dialect === 'sqlite' || m.dialect === 'mssql';
  if (
    all(m, 'schema').some(
      (x) => (ci ? x.name.toLowerCase() === name.toLowerCase() : x.name === name) && x.id !== id,
    )
  )
    throw new EditError(`schema ${name} 已存在`);
  const old = s.name;
  s.name = name;
  const d = getDialect(m.dialect);
  rewriteExprs(m, (e) => d.renameQualifiedInExpr(e, old, null, { schema: name, name: null }));
  if (old !== name && d.capabilities.enums) {
    const enums = childrenOf(m, id, 'enum');
    if (enums.length > 0) {
      rewriteOpaqueEnumRefs(
        m,
        new Map([[old, new Map(enums.map((e) => [e.name, { schema: name, name: e.name }]))]]),
      );
    }
  }
};

export const dropSchema = (m: Model, id: string) => {
  if (!getDialect(m.dialect).capabilities.schemas) {
    throw new EditError('当前方言不支持删除默认 schema');
  }
  const sch = get(m, id, 'schema');
  if (m.dialect === 'mssql' && sch.name.toLowerCase() === 'dbo') {
    throw new EditError('SQL Server 内置 schema dbo 不能删除');
  }
  if (all(m, 'schema').length <= 1) {
    throw new EditError('至少需要保留一个 schema，不能删除最后一个 schema');
  }
  const tablesInSchema = childrenOf(m, id, 'table');
  const droppedTableIds = new Set<string>();
  for (const t of tablesInSchema) {
    droppedTableIds.add(t.id);
    for (const desc of partitionDescendants(m, t.id)) droppedTableIds.add(desc.id);
  }
  const enumsInSchema = new Set(childrenOf(m, id, 'enum').map((e) => e.id));
  if (enumsInSchema.size > 0) {
    const usedOutside = all(m, 'column').find(
      (c) => c.typeRef !== null && enumsInSchema.has(c.typeRef) && !droppedTableIds.has(c.parent),
    );
    if (usedOutside) {
      const eName = get(m, usedOutside.typeRef!, 'enum').name;
      throw new EditError(`schema ${sch.name} 中的枚举 ${eName} 仍被其他 schema 的列使用，无法删除`);
    }
    const opaqueOutside = all(m, 'opaque').find(
      (o) => o.parent !== id && !droppedTableIds.has(o.parent) && o.deps.some((d) => enumsInSchema.has(d)),
    );
    if (opaqueOutside) {
      const enumId = opaqueOutside.deps.find((d) => enumsInSchema.has(d))!;
      const eName = get(m, enumId, 'enum').name;
      throw new EditError(
        `schema ${sch.name} 中的枚举 ${eName} 仍被其他 schema 的对象 ${opaqueOutside.name} 依赖，无法删除`,
      );
    }
  }
  for (const t of tablesInSchema) {
    if (Object.hasOwn(m.objects, t.id)) dropTable(m, t.id);
  }
  for (const s of childrenOf(m, id, 'sequence')) {
    if (Object.hasOwn(m.objects, s.id)) dropSequence(m, s.id);
  }
  const extIds = childrenOf(m, id, 'extension').map((x) => x.id);
  for (const xId of extIds) {
    delete m.objects[xId];
  }
  const schemaOpaques = childrenOf(m, id, 'opaque').map((o) => o.id);
  dropDependentOpaques(m, new Set([id, ...schemaOpaques, ...extIds]));
  for (const e of childrenOf(m, id, 'enum')) {
    if (Object.hasOwn(m.objects, e.id)) dropEnum(m, e.id);
  }
  delete m.objects[id];
};

// ───── 扩展（PG） ─────

export const createExtension = (
  m: Model,
  schema: string,
  name: string,
  version: string | null = null,
  id = newId(),
): string => {
  if (m.dialect !== 'pg') throw new EditError('当前方言不支持扩展（Extension）');
  get(m, schema, 'schema');
  assertIdent(m, name, 'extension');
  if (isReservedId(id)) throw new EditError(`对象 ID ${id} 是保留名`);
  if (Object.hasOwn(m.objects, id)) throw new EditError(`对象 ID ${id} 已存在`);
  if (all(m, 'extension').some((x) => x.name === name)) throw new EditError(`扩展 ${name} 已存在`);
  let normalizedVersion: string | null = null;
  if (version !== null) {
    const trimmed = version.trim();
    if (!trimmed) throw new EditError('扩展版本不能为空字符串');
    normalizedVersion = trimmed;
  }
  const o: Extension = {
    id,
    kind: 'extension',
    name,
    parent: schema,
    version: normalizedVersion,
    comment: null,
  };
  m.objects[o.id] = o;
  return o.id;
};

export const dropExtension = (m: Model, id: string) => {
  if (m.dialect !== 'pg') throw new EditError('当前方言不支持扩展（Extension）');
  get(m, id, 'extension');
  delete m.objects[id];
  dropDependentOpaques(m, new Set([id]));
};

// ───── 枚举、序列 ─────

const PG_ENUM_LABEL_MAX_BYTES = 63;
const enumLabelEncoder = new TextEncoder();

const assertPgEnumLabel = (value: string) => {
  if (!value) throw new EditError('枚举值不能为空');
  if (enumLabelEncoder.encode(value).length > PG_ENUM_LABEL_MAX_BYTES) {
    throw new EditError(`枚举值 ${value} 超出 PostgreSQL 长度上限（${PG_ENUM_LABEL_MAX_BYTES} 字节）`);
  }
};

export const createEnum = (
  m: Model,
  schema: string,
  name: string,
  values: string[],
  id = newId(),
): string => {
  if (!getDialect(m.dialect).capabilities.enums) throw new EditError('当前方言不支持独立枚举类型');
  get(m, schema, 'schema');
  assertIdent(m, name, 'enum');
  if (typeTaken(m, schema, name, '')) throw new EditError(`类型名 ${name} 已被占用`);
  if (!values.length || new Set(values).size !== values.length) throw new EditError('枚举值不能为空或重复');
  for (const v of values) assertPgEnumLabel(v);
  const o: Enum = { id, kind: 'enum', parent: schema, name, values: [...values], comment: null };
  m.objects[o.id] = o;
  return o.id;
};

export const renameEnum = (m: Model, id: string, name: string) => {
  if (!getDialect(m.dialect).capabilities.enums) throw new EditError('当前方言不支持独立枚举类型');
  assertIdent(m, name, 'enum');
  const e = get(m, id, 'enum');
  if (typeTaken(m, e.parent, name, id)) throw new EditError(`类型名 ${name} 已被占用`);
  const schema = get(m, e.parent, 'schema').name;
  const old = e.name;
  e.name = name;
  const d = getDialect(m.dialect);
  rewriteExprs(m, (x) => d.renameQualifiedInExpr(x, schema, old, { schema, name }));
  if (old !== name) {
    rewriteOpaqueEnumRefs(m, new Map([[schema, new Map([[old, { schema, name }]])]]));
  }
};

/** 在第 index 个位置插入新值 */
export const addEnumValue = (m: Model, id: string, value: string, index?: number) => {
  if (!getDialect(m.dialect).capabilities.enums) throw new EditError('当前方言不支持独立枚举类型');
  assertPgEnumLabel(value);
  const e = get(m, id, 'enum');
  if (e.values.includes(value)) throw new EditError(`枚举值 ${value} 已存在`);
  e.values.splice(index ?? e.values.length, 0, value);
};

/** 替换枚举的完整值列表（支持重排、编辑、删除值；迁移规划期由 enumRebuild 安全重建类型） */
export const setEnumValues = (m: Model, id: string, values: string[]) => {
  if (!getDialect(m.dialect).capabilities.enums) throw new EditError('当前方言不支持独立枚举类型');
  const e = get(m, id, 'enum');
  if (!values.length) throw new EditError('枚举至少需要保留一个值');
  for (const v of values) assertPgEnumLabel(v);
  if (new Set(values).size !== values.length) throw new EditError('枚举值不能重复');
  e.values = [...values];
};

export const dropEnum = (m: Model, id: string) => {
  if (!getDialect(m.dialect).capabilities.enums) throw new EditError('当前方言不支持独立枚举类型');
  get(m, id, 'enum');
  if (all(m, 'column').some((c) => c.typeRef === id)) throw new EditError('枚举仍被列使用');
  if (all(m, 'opaque').some((o) => o.deps.includes(id))) throw new EditError('枚举仍被其他对象依赖');
  delete m.objects[id];
};

/** 将表、序列或（PG）枚举移动到目标 schema */
export const moveToSchema = (m: Model, id: string, schema: string) => {
  const d = getDialect(m.dialect);
  if (!d.capabilities.schemas) throw new EditError('当前方言不支持跨 schema 移动对象');
  const o = get(m, id);
  const allowed = o.kind === 'table' || o.kind === 'sequence' || (o.kind === 'enum' && d.capabilities.enums);
  if (!allowed) throw new EditError(`不支持将 ${o.kind} 移动到其他 schema`);
  const targetSchema = get(m, schema, 'schema');
  if (o.parent === schema) return;
  const oldSchemaName = get(m, o.parent, 'schema').name;

  if (o.kind === 'enum') {
    if (typeTaken(m, schema, o.name, o.id)) {
      throw new EditError(`目标 schema ${targetSchema.name} 中类型名 ${o.name} 已被占用`);
    }
    o.parent = schema;
    rewriteExprs(m, (e) =>
      d.renameQualifiedInExpr(e, oldSchemaName, o.name, { schema: targetSchema.name, name: o.name }),
    );
    rewriteOpaqueEnumRefs(
      m,
      new Map([[oldSchemaName, new Map([[o.name, { schema: targetSchema.name, name: o.name }]])]]),
    );
    return;
  }

  if (o.kind === 'sequence') {
    if (m.dialect === 'pg' && o.ownedBy !== null) {
      throw new EditError('序列归属于列，不能单独跨 schema 移动（随所属表移动或先解除序列归属）');
    }
    if (relTaken(m, schema, o.name, o.id)) {
      throw new EditError(`目标 schema ${targetSchema.name} 中名字 ${o.name} 已被占用`);
    }
    o.parent = schema;
    if (m.dialect === 'pg') {
      const relMap = new Map([
        [oldSchemaName, new Map([[o.name, { schema: targetSchema.name, name: o.name }]])],
      ]);
      rewriteExprs(m, (e) =>
        remapQualifiedInExpr(e, { schemas: new Map(), types: new Map(), relations: relMap }),
      );
    } else {
      rewriteExprs(m, (e) =>
        d.renameQualifiedInExpr(e, oldSchemaName, o.name, { schema: targetSchema.name, name: o.name }),
      );
    }
    return;
  }

  // table
  normalizePartitionFamily(m, o.id);
  if (m.dialect === 'pg') {
    if (relTaken(m, schema, o.name, o.id) || typeTaken(m, schema, o.name, o.id)) {
      throw new EditError(`目标 schema ${targetSchema.name} 中名字 ${o.name} 已被占用`);
    }
    for (const k of [
      ...childrenOf(m, o.id, 'index'),
      ...childrenOf(m, o.id, 'primaryKey'),
      ...childrenOf(m, o.id, 'unique'),
    ]) {
      if (relTaken(m, schema, k.name, k.id)) {
        throw new EditError(`目标 schema ${targetSchema.name} 中名字 ${k.name} 已被占用`);
      }
    }
    const cols = columnsOf(m, o.id);
    const colIds = new Set(cols.map((c) => c.id));
    for (const c of cols) {
      if (c.identity && relTaken(m, schema, c.identity.sequenceName, `${c.id}#seq`)) {
        throw new EditError(`目标 schema ${targetSchema.name} 中名字 ${c.identity.sequenceName} 已被占用`);
      }
    }
    const ownedSeqs = all(m, 'sequence').filter((s) => s.ownedBy !== null && colIds.has(s.ownedBy));
    for (const s of ownedSeqs) {
      if (relTaken(m, schema, s.name, s.id)) {
        throw new EditError(`目标 schema ${targetSchema.name} 中名字 ${s.name} 已被占用`);
      }
    }
    o.parent = schema;
    const relEntries = new Map<string, { schema: string; name: string }>([
      [o.name, { schema: targetSchema.name, name: o.name }],
    ]);
    for (const c of cols) {
      if (c.identity) {
        relEntries.set(c.identity.sequenceName, {
          schema: targetSchema.name,
          name: c.identity.sequenceName,
        });
      }
    }
    for (const s of ownedSeqs) {
      s.parent = schema;
      relEntries.set(s.name, { schema: targetSchema.name, name: s.name });
    }
    const relMap = new Map([[oldSchemaName, relEntries]]);
    rewriteExprs(m, (e) =>
      remapQualifiedInExpr(e, { schemas: new Map(), types: new Map(), relations: relMap }),
    );
    refreshDerivedNames(m, o.id);
    return;
  }

  // mssql table
  if (relTaken(m, schema, o.name, o.id)) {
    throw new EditError(`目标 schema ${targetSchema.name} 中名字 ${o.name} 已被占用`);
  }
  for (const k of [
    ...childrenOf(m, o.id, 'primaryKey'),
    ...childrenOf(m, o.id, 'unique'),
    ...childrenOf(m, o.id, 'foreignKey'),
    ...childrenOf(m, o.id, 'check'),
  ]) {
    if (relTaken(m, schema, k.name, k.id)) {
      throw new EditError(`目标 schema ${targetSchema.name} 中名字 ${k.name} 已被占用`);
    }
  }
  for (const c of columnsOf(m, o.id)) {
    if (!c.default) continue;
    const dfName = c.ext?.mssql?.defaultName ?? mssqlDerivedNames.default(o.name, c.name);
    if (relTaken(m, schema, dfName, `${c.id}#df`)) {
      throw new EditError(`目标 schema ${targetSchema.name} 中名字 ${dfName} 已被占用`);
    }
  }
  for (const op of childrenOf(m, o.id, 'opaque')) {
    if (relTaken(m, schema, op.name, op.id)) {
      throw new EditError(`目标 schema ${targetSchema.name} 中名字 ${op.name} 已被占用`);
    }
  }
  o.parent = schema;
  refreshDerivedNames(m, o.id);
};

const mergeSequenceOptions = (base: SequenceOptions, patch: Partial<SequenceOptions>): SequenceOptions => {
  const next: SequenceOptions = { ...base };
  if (patch.type !== undefined) next.type = patch.type;
  if (patch.increment !== undefined) next.increment = patch.increment;
  if (patch.min !== undefined) next.min = patch.min;
  if (patch.max !== undefined) next.max = patch.max;
  if (patch.start !== undefined) next.start = patch.start;
  if (patch.cache !== undefined) next.cache = patch.cache;
  if (patch.cycle !== undefined) next.cycle = patch.cycle;
  return next;
};

export const createSequence = (
  m: Model,
  schema: string,
  name: string,
  options: Partial<SequenceOptions> = {},
  id = newId(),
): string => {
  if (!getDialect(m.dialect).capabilities.sequences) throw new EditError('当前方言不支持独立序列');
  get(m, schema, 'schema');
  assertIdent(m, name, 'sequence');
  if (relTaken(m, schema, name, '')) throw new EditError(`名字 ${name} 已被占用`);
  const merged = mergeSequenceOptions(
    {
      type: 'bigint',
      increment: '1',
      min: null,
      max: null,
      start: null,
      cache: '1',
      cycle: false,
    },
    options,
  );
  const errs = validateSequenceOptions(m.dialect, merged);
  if (errs.length > 0) throw new EditError(errs[0]!.message);
  const o: Sequence = {
    id,
    kind: 'sequence',
    parent: schema,
    name,
    nameMode: 'explicit',
    ownedBy: null,
    options: normalizeSequenceOptions(merged),
    comment: null,
  };
  m.objects[o.id] = o;
  return o.id;
};

/** 更新独立序列参数（仅覆盖明确传入的字段，并按当前方言校验与规范化） */
export const updateSequence = (m: Model, id: string, options: Partial<SequenceOptions>) => {
  if (!getDialect(m.dialect).capabilities.sequences) throw new EditError('当前方言不支持独立序列');
  const s = get(m, id, 'sequence');
  const merged = mergeSequenceOptions(s.options, options);
  const errs = validateSequenceOptions(m.dialect, merged);
  if (errs.length > 0) throw new EditError(errs[0]!.message);
  s.options = normalizeSequenceOptions(merged);
};

export const renameSequence = (m: Model, id: string, name: string) => {
  if (!getDialect(m.dialect).capabilities.sequences) throw new EditError('当前方言不支持独立序列');
  assertIdent(m, name, 'sequence');
  const s = get(m, id, 'sequence');
  if (relTaken(m, s.parent, name, id)) throw new EditError(`名字 ${name} 已被占用`);
  const old = s.name;
  s.name = name;
  s.nameMode = 'explicit';
  if (old !== name && m.dialect === 'pg') {
    const schema = get(m, s.parent, 'schema').name;
    const relMap = new Map([[schema, new Map([[old, { schema, name }]])]]);
    rewriteExprs(m, (e) =>
      remapQualifiedInExpr(e, { schemas: new Map(), types: new Map(), relations: relMap }),
    );
  }
};

export const dropSequence = (m: Model, id: string) => {
  if (!getDialect(m.dialect).capabilities.sequences) throw new EditError('当前方言不支持独立序列');
  get(m, id, 'sequence');
  const affectedTables = new Set<string>();
  for (const c of all(m, 'column')) {
    if (c.default && 'nextval' in c.default && c.default.nextval === id) {
      c.default = null;
      affectedTables.add(c.parent);
    }
  }
  delete m.objects[id];
  dropDependentOpaques(m, new Set([id]));
  for (const tid of affectedTables) refreshDerivedNames(m, tid);
};

export const setSequenceOwnedBy = (m: Model, id: string, column: string | null) => {
  if (!getDialect(m.dialect).capabilities.sequences) throw new EditError('当前方言不支持独立序列');
  const s = get(m, id, 'sequence');
  if (column !== null) {
    if (m.dialect !== 'pg') throw new EditError('当前方言不支持序列归属列（OWNED BY）');
    const c = get(m, column, 'column');
    if (c.generated !== null) throw new EditError(`序列不能归属于生成列 ${c.name}`);
    const t = get(m, c.parent, 'table');
    if (t.parent !== s.parent) throw new EditError('序列与归属列必须在同一个 schema 中');
  }
  s.ownedBy = column;
};

// ───── 表 ─────

export const createTable = (
  m: Model,
  schema: string,
  name: string,
  id = newId(),
  partitionBy: PartitionSpec | null = null,
  ext?: TableExt,
): string => {
  get(m, schema, 'schema');
  assertIdent(m, name, 'table');
  if (isReservedId(id)) throw new EditError(`对象 ID ${id} 是保留名`);
  if (Object.hasOwn(m.objects, id)) throw new EditError(`对象 ID ${id} 已存在`);
  if (relTaken(m, schema, name, '') || typeTaken(m, schema, name, ''))
    throw new EditError(`名字 ${name} 已被占用`);
  if (m.dialect === 'mysql' && ext?.mysql) {
    assertMysqlSafeOption(ext.mysql.engine, '存储引擎名');
    assertMysqlSafeOption(ext.mysql.charset, '字符集名');
    assertMysqlSafeOption(ext.mysql.collation, '排序规则名');
  }
  const o: Table = {
    id,
    kind: 'table',
    parent: schema,
    name,
    partitionBy: null,
    partitionOf: null,
    comment: null,
    ...(ext !== undefined ? { ext } : {}),
  };
  m.objects[o.id] = o;
  if (partitionBy !== null) {
    try {
      setPartitionBy(m, o.id, partitionBy);
    } catch (e) {
      delete m.objects[o.id];
      throw e;
    }
  }
  return o.id;
};

/** 更新表的方言专属扩展选项（如 SQLite STRICT / WITHOUT ROWID、MySQL ENGINE / CHARSET） */
export const setTableExt = (m: Model, id: string, ext: TableExt | null) => {
  const t = get(m, id, 'table');
  if (m.dialect === 'sqlite' && ext?.sqlite) {
    if (ext.sqlite.withoutRowid) {
      const pks = childrenOf(m, id, 'primaryKey');
      if (pks.length === 0) throw new EditError('WITHOUT ROWID 表必须先定义主键');
      for (const c of columnsOf(m, id)) {
        if (c.ext?.sqlite?.autoincrement) {
          throw new EditError(`列 ${c.name} 启用了 AUTOINCREMENT，不能开启 WITHOUT ROWID`);
        }
      }
      const pk = pks[0]!;
      const mergedUq = childrenOf(m, id, 'unique').find((u) =>
        isSqliteUniqueMergedIntoPk({ ext }, pk.columns, u.columns, (cid) => {
          const obj = find(m, cid);
          return obj?.kind === 'column' ? obj : undefined;
        }),
      );
      if (mergedUq) {
        throw new EditError(
          `唯一约束 ${mergedUq.name} 与主键列顺序完全相同，开启 WITHOUT ROWID 后会被 SQLite 合并进主键索引，请先删除该唯一约束`,
        );
      }
    }
    if (ext.sqlite.strict) {
      for (const c of columnsOf(m, id)) {
        const normalized = c.type.trim().toUpperCase();
        if (!normalized) {
          throw new EditError(
            `列 ${c.name} 未声明类型，STRICT 表要求声明 INT/INTEGER/REAL/TEXT/BLOB/ANY 之一`,
          );
        }
        if (!SQLITE_STRICT_TYPES.has(normalized)) {
          throw new EditError(
            `列 ${c.name} 的类型 ${c.type} 不符合 STRICT 表要求（仅允许 INT/INTEGER/REAL/TEXT/BLOB/ANY）`,
          );
        }
      }
    }
  }
  if (m.dialect === 'mysql' && ext?.mysql) {
    assertMysqlSafeOption(ext.mysql.engine, '存储引擎名');
    assertMysqlSafeOption(ext.mysql.charset, '字符集名');
    assertMysqlSafeOption(ext.mysql.collation, '排序规则名');
  }
  const cleaned = cleanExt(ext);
  if (cleaned) t.ext = cleaned as TableExt;
  else delete t.ext;
};

/** 清理方言扩展：去掉值为 undefined 的键与空的方言子对象；整体为空时返回 undefined */
export const cleanExt = <T extends Record<string, unknown>>(ext: T | null | undefined): T | undefined => {
  if (!ext) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(ext)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const inner = Object.fromEntries(
        Object.entries(v as Record<string, unknown>).filter(([, iv]) => iv !== undefined),
      );
      if (Object.keys(inner).length > 0) out[k] = inner;
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return Object.keys(out).length > 0 ? (out as T) : undefined;
};

export const renameTable = (m: Model, id: string, name: string) => {
  const t = get(m, id, 'table');
  assertIdent(m, name, 'table');
  normalizePartitionFamily(m, id);
  if (relTaken(m, t.parent, name, id) || typeTaken(m, t.parent, name, id))
    throw new EditError(`名字 ${name} 已被占用`);
  const old = t.name;
  const oldIdentitySeqs =
    m.dialect === 'pg'
      ? columnsOf(m, id)
          .filter((c) => c.identity)
          .map((c) => [c.id, c.identity!.sequenceName] as const)
      : [];
  const oldOwnedSeqs =
    m.dialect === 'pg'
      ? all(m, 'sequence')
          .filter((s) => {
            if (s.ownedBy === null) return false;
            const owner = find(m, s.ownedBy);
            return owner?.kind === 'column' && owner.parent === id;
          })
          .map((s) => [s.id, s.name] as const)
      : [];
  t.name = name;
  refreshDerivedNames(m, id);
  if (m.dialect === 'pg') {
    const schema = get(m, t.parent, 'schema').name;
    const relEntries = new Map<string, { schema: string; name: string }>();
    if (old !== name) relEntries.set(old, { schema, name });
    for (const [cid, oldSeq] of oldIdentitySeqs) {
      const col = find(m, cid);
      if (col?.kind === 'column' && col.identity && col.identity.sequenceName !== oldSeq) {
        relEntries.set(oldSeq, { schema, name: col.identity.sequenceName });
      }
    }
    for (const [sid, oldSeq] of oldOwnedSeqs) {
      const seq = find(m, sid);
      if (seq?.kind === 'sequence' && seq.name !== oldSeq) {
        relEntries.set(oldSeq, { schema, name: seq.name });
      }
    }
    if (relEntries.size > 0) {
      const relMap = new Map([[schema, relEntries]]);
      rewriteExprs(m, (e) =>
        remapQualifiedInExpr(e, { schemas: new Map(), types: new Map(), relations: relMap }),
      );
    }
  }
};

/** 删除依赖这些对象的不透明对象（视图、触发器等），与 PG 的 CASCADE 一致 */
const dropDependentOpaques = (m: Model, ids: Set<string>) => {
  for (let changed = true; changed;) {
    changed = false;
    for (const o of all(m, 'opaque')) {
      if (o.deps.some((d) => ids.has(d)) || ids.has(o.parent)) {
        ids.add(o.id);
        delete m.objects[o.id];
        changed = true;
      }
    }
  }
};

export const dropTable = (m: Model, id: string, seen = new Set<string>()) => {
  if (seen.has(id)) return;
  seen.add(id);
  get(m, id, 'table');
  // 级联删除其下所有子分区（支持多级），带环保护，不留悬空 partitionOf
  for (const child of partitionsOf(m, id)) dropTable(m, child.id, seen);
  const colIds = childrenOf(m, id, 'column').map((c) => c.id);
  const colIdSet = new Set(colIds);
  const ownedSeqIds = all(m, 'sequence')
    .filter((s) => s.ownedBy !== null && colIdSet.has(s.ownedBy))
    .map((s) => s.id);
  dropDependentOpaques(m, new Set([id, ...colIds, ...ownedSeqIds]));
  for (const fk of all(m, 'foreignKey')) if (fk.refTable === id && fk.parent !== id) delete m.objects[fk.id];
  for (const c of childrenOf(m, id, 'column')) {
    for (const s of all(m, 'sequence')) if (s.ownedBy === c.id) delete m.objects[s.id];
    delete m.objects[c.id];
  }
  for (const o of allChildrenOf(m, id)) delete m.objects[o.id];
  delete m.objects[id];
};

// ───── 分区 ─────

const assertNotPartitionChild = (m: Model, tableId: string) => {
  const t = get(m, tableId, 'table');
  if (t.partitionOf !== null)
    throw new EditError(`分区子表 ${t.name} 继承父表的列定义，不能直接添加、修改或删除列`);
};

const assertNotPartitionKeyCol = (m: Model, colId: string, action: string) => {
  const c = get(m, colId, 'column');
  const tables = [get(m, c.parent, 'table'), ...partitionDescendants(m, c.parent)];
  for (const t of tables) {
    if (!t.partitionBy) continue;
    const refs = partitionKeyColumns(m, t);
    if (refs.all.includes(colId)) {
      throw new EditError(`列 ${c.name} 被分区表 ${t.name} 的分区键引用，不能${action}`);
    }
  }
};

const assertSpecKeysValid = (m: Model, tableId: string, spec: PartitionSpec) => {
  if (!spec.keys.length) throw new EditError('至少需要一个分区键');
  if (spec.strategy === 'list' && spec.keys.length !== 1) throw new EditError('LIST 分区只能有 1 个分区键');
  const root = rootTableId(m, tableId);
  for (const k of spec.keys) {
    if (!!k.column === !!k.expr) throw new EditError('分区键必须且只能指定列或表达式之一');
    if (k.column) {
      const col = get(m, k.column, 'column');
      if (col.parent !== root && col.parent !== tableId) throw new EditError('分区键列不属于这张表');
      if (col.generated) throw new EditError(`生成列 ${col.name} 不能作为分区键`);
    } else if (k.expr) {
      checkExprColumns(m, tableId, k.expr);
    }
  }
};

/**
 * 幂等升级存量旧格式分区表家族：
 * 1) 清理子分区上的冗余列对象，并把其本地约束/索引/外键/序列归属/不透明对象依赖映射到根父表列 ID；
 * 2) 将 `typeof partitionBy === 'string'` 经 `resolvePartitionBy` 升级为结构化 `PartitionSpec`。
 */
export const normalizePartitionFamily = (m: Model, tableId: string) => {
  const rootId = rootTableId(m, tableId);
  const root = find(m, rootId);
  if (root?.kind !== 'table') return;
  const descendants = partitionDescendants(m, rootId);
  const family = [root, ...descendants];
  const hasLegacyString = family.some((t) => typeof t.partitionBy === 'string');
  const hasChildCols = descendants.some((d) => childrenOf(m, d.id, 'column').length > 0);
  if (!hasLegacyString && !hasChildCols) return;

  if (hasChildCols) {
    const rootColByName = new Map(columnsOf(m, rootId).map((c) => [c.name, c.id]));
    for (const ch of descendants) {
      const redundant = columnsOf(m, ch.id);
      if (!redundant.length) continue;
      const colMap = new Map<string, string>();
      for (const cc of redundant) {
        const rcId = rootColByName.get(cc.name);
        if (rcId) colMap.set(cc.id, rcId);
      }
      if (colMap.size > 0) {
        remapColRefsOnTable(m, ch.id, colMap);
        for (const fk of all(m, 'foreignKey')) {
          if (fk.refTable === ch.id && fk.refColumns.some((c) => colMap.has(c))) {
            fk.refColumns = fk.refColumns.map((c) => colMap.get(c) ?? c);
          }
        }
        for (const s of all(m, 'sequence')) {
          if (s.ownedBy && colMap.has(s.ownedBy)) s.ownedBy = colMap.get(s.ownedBy)!;
        }
        for (const o of all(m, 'opaque')) {
          if (o.deps.some((d) => colMap.has(d))) {
            o.deps = [...new Set(o.deps.map((d) => colMap.get(d) ?? d))];
          }
        }
      }
      for (const cc of redundant) delete m.objects[cc.id];
    }
  }

  for (const t of family) {
    if (typeof t.partitionBy === 'string') {
      const spec = resolvePartitionBy(m, t);
      if (spec) t.partitionBy = clonePlain(spec);
    }
  }
};

/**
 * 返回归一化后的模型副本：对模型中所有分区根表幂等执行 `normalizePartitionFamily`，
 * 统一升级存量 `partitionBy: string` 并清理子分区冗余列；不修改入参对象，
 * 且对无法结构化解析的残留 `partitionBy: string` 保持原样不抛错。
 */
export const normalizeAllPartitionFamilies = (m: Model): Model => {
  let needsWork = false;
  for (const id in m.objects) {
    const o = m.objects[id]!;
    if (o.kind === 'table' && typeof o.partitionBy === 'string') {
      needsWork = true;
      break;
    }
    if (o.kind === 'column') {
      const p = find(m, o.parent);
      if (p?.kind === 'table' && p.partitionOf !== null) {
        needsWork = true;
        break;
      }
    }
  }
  if (!needsWork) return m;
  const out = clonePlain(m);
  const seen = new Set<string>();
  for (const t of all(out, 'table')) {
    if (t.partitionBy === null && t.partitionOf === null) continue;
    const rootId = rootTableId(out, t.id);
    if (seen.has(rootId)) continue;
    seen.add(rootId);
    normalizePartitionFamily(out, rootId);
  }
  return out;
};

const assertPartitionConstraintCompat = (
  req: { directCols: string[]; hasExprKey: boolean },
  kind: 'primaryKey' | 'unique' | 'index',
  cols: string[],
  elements?: IndexElement[],
) => {
  const { hasExprKey, directCols } = req;
  if (kind === 'primaryKey' || kind === 'unique') {
    const label = kind === 'primaryKey' ? '主键' : '唯一约束';
    if (hasExprKey) throw new EditError(`包含表达式分区键的分区表不能创建${label}`);
    if (directCols.some((c) => !cols.includes(c)))
      throw new EditError(`分区表的${label}必须包含全部分区键列`);
    return;
  }
  if (hasExprKey) throw new EditError('包含表达式分区键的分区表不支持唯一索引');
  const els = elements ?? [];
  if (directCols.some((c) => !els.some((e) => e.column === c)))
    throw new EditError('分区表的唯一索引必须包含全部分区键');
};

const nextDetId = (m: Model, seed: string): string => {
  for (let i = 0; ; i++) {
    const candidate = derivedUuid(i === 0 ? seed : `${seed}#${i}`);
    if (!Object.hasOwn(m.objects, candidate)) return candidate;
  }
};

export const setPartitionBy = (m: Model, tableId: string, spec: PartitionSpec | null) => {
  if (!getDialect(m.dialect).capabilities.partitioning) throw new EditError('当前方言不支持分区表');
  const t = get(m, tableId, 'table');
  normalizePartitionFamily(m, tableId);
  const children = partitionsOf(m, tableId);
  if (spec === null) {
    if (children.length > 0) throw new EditError('表下仍有子分区，请先删除或脱离全部子分区再取消分区');
    t.partitionBy = null;
    return;
  }
  assertSpecKeysValid(m, tableId, spec);
  for (const child of children) {
    const err = validatePartitionBound(spec.strategy, child.partitionOf!.bound, spec.keys.length);
    if (err) throw new EditError(`现有子分区 ${child.name} 与新分区策略不兼容：${err}`);
  }
  for (const anc of ancestorsOf(m, tableId)) {
    const req = requiredUniquePartitionKeys(m, anc.id, { tableId, spec });
    for (const pk of childrenOf(m, anc.id, 'primaryKey'))
      assertPartitionConstraintCompat(req, 'primaryKey', pk.columns);
    for (const u of childrenOf(m, anc.id, 'unique'))
      assertPartitionConstraintCompat(req, 'unique', u.columns);
    for (const x of childrenOf(m, anc.id, 'index'))
      if (x.unique) assertPartitionConstraintCompat(req, 'index', [], x.elements);
  }
  for (const ck of childrenOf(m, tableId, 'check'))
    if (ck.noInherit) throw new EditError(`检查约束 ${ck.name} 设为 NO INHERIT，分区父表不支持`);
  t.partitionBy = clonePlain(spec);
};

export const createPartition = (
  m: Model,
  parentId: string,
  name: string,
  bound: string,
  id = newId(),
  schemaId?: string,
): string => {
  if (!getDialect(m.dialect).capabilities.partitioning) throw new EditError('当前方言不支持分区表');
  const parent = get(m, parentId, 'table');
  normalizePartitionFamily(m, parentId);
  if (isReservedId(id)) throw new EditError(`对象 ID ${id} 是保留名`);
  if (Object.hasOwn(m.objects, id)) throw new EditError(`对象 ID ${id} 已存在`);
  if (!parent.partitionBy) throw new EditError(`表 ${parent.name} 不是分区父表`);
  const spec = resolvePartitionBy(m, parent);
  if (!spec) throw new EditError(`无法解析表 ${parent.name} 的分区定义`);
  const trimmed = bound.trim();
  const err = validatePartitionBound(spec.strategy, trimmed, spec.keys.length);
  if (err) throw new EditError(err);
  if (
    parsePartitionBound(trimmed)?.kind === 'default' &&
    partitionsOf(m, parentId).some((c) => parsePartitionBound(c.partitionOf!.bound)?.kind === 'default')
  ) {
    throw new EditError(`表 ${parent.name} 已有 DEFAULT 子分区`);
  }
  const schema = schemaId ?? parent.parent;
  get(m, schema, 'schema');
  assertIdent(m, name, 'table');
  if (relTaken(m, schema, name, '') || typeTaken(m, schema, name, ''))
    throw new EditError(`名字 ${name} 已被占用`);
  const o: Table = {
    id,
    kind: 'table',
    parent: schema,
    name,
    partitionBy: null,
    partitionOf: { parent: parentId, bound: trimmed },
    comment: null,
  };
  m.objects[o.id] = o;
  return o.id;
};

export const setPartitionBound = (m: Model, childId: string, bound: string) => {
  if (!getDialect(m.dialect).capabilities.partitioning) throw new EditError('当前方言不支持分区表');
  const child = get(m, childId, 'table');
  normalizePartitionFamily(m, childId);
  if (!child.partitionOf) throw new EditError(`表 ${child.name} 不是分区子表`);
  const parent = get(m, child.partitionOf.parent, 'table');
  const spec = resolvePartitionBy(m, parent);
  if (!spec) throw new EditError(`无法解析表 ${parent.name} 的分区定义`);
  const trimmed = bound.trim();
  const err = validatePartitionBound(spec.strategy, trimmed, spec.keys.length);
  if (err) throw new EditError(err);
  if (
    parsePartitionBound(trimmed)?.kind === 'default' &&
    partitionsOf(m, parent.id).some(
      (c) => c.id !== childId && parsePartitionBound(c.partitionOf!.bound)?.kind === 'default',
    )
  ) {
    throw new EditError(`表 ${parent.name} 已有 DEFAULT 子分区`);
  }
  child.partitionOf = { parent: child.partitionOf.parent, bound: trimmed };
};

const ancestorsOf = (m: Model, tableId: string): Table[] => {
  const out: Table[] = [];
  const seen = new Set<string>();
  let cur: string | null = tableId;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const t: Obj | undefined = find(m, cur);
    if (t?.kind !== 'table') break;
    out.push(t);
    cur = t.partitionOf?.parent ?? null;
  }
  return out;
};

const remapColRefsOnTable = (m: Model, tableId: string, colMap: Map<string, string>) => {
  const mapCol = (c: string) => colMap.get(c) ?? c;
  const targets = new Set([tableId, ...partitionDescendants(m, tableId).map((d) => d.id)]);
  for (const tid of targets) {
    const t = find(m, tid);
    if (t?.kind === 'table' && t.partitionBy && typeof t.partitionBy !== 'string') {
      for (const k of t.partitionBy.keys) if (k.column) k.column = mapCol(k.column);
    }
    for (const o of allChildrenOf(m, tid)) {
      if (o.kind === 'primaryKey' || o.kind === 'unique') o.columns = o.columns.map(mapCol);
      else if (o.kind === 'foreignKey') {
        o.columns = o.columns.map(mapCol);
        if (targets.has(o.refTable)) o.refColumns = o.refColumns.map(mapCol);
      } else if (o.kind === 'index') {
        for (const el of o.elements) if (el.column) el.column = mapCol(el.column);
        o.include = o.include.map(mapCol);
      }
    }
  }
};

export const attachPartition = (m: Model, parentId: string, childId: string, bound: string) => {
  if (!getDialect(m.dialect).capabilities.partitioning) throw new EditError('当前方言不支持分区表');
  const parent = get(m, parentId, 'table');
  const child = get(m, childId, 'table');
  normalizePartitionFamily(m, parentId);
  normalizePartitionFamily(m, childId);
  if (parentId === childId) throw new EditError('不能将表挂载为自身的子分区');
  if (!parent.partitionBy) throw new EditError(`表 ${parent.name} 不是分区父表`);
  if (child.partitionOf !== null) throw new EditError(`表 ${child.name} 已经是子分区`);
  const ancestors = ancestorsOf(m, parentId);
  if (ancestors.some((a) => a.id === childId)) throw new EditError('不能形成循环分区引用');

  const spec = resolvePartitionBy(m, parent);
  if (!spec) throw new EditError(`无法解析表 ${parent.name} 的分区定义`);
  const trimmed = bound.trim();
  const err = validatePartitionBound(spec.strategy, trimmed, spec.keys.length);
  if (err) throw new EditError(err);
  if (
    parsePartitionBound(trimmed)?.kind === 'default' &&
    partitionsOf(m, parentId).some((c) => parsePartitionBound(c.partitionOf!.bound)?.kind === 'default')
  ) {
    throw new EditError(`表 ${parent.name} 已有 DEFAULT 子分区`);
  }

  // 校验外部外键与序列归属
  if (all(m, 'foreignKey').some((fk) => fk.refTable === childId && fk.parent !== childId))
    throw new EditError(`表 ${child.name} 被其他表的外键引用，不能挂载为子分区`);
  const childCols = columnsOf(m, childId);
  const childColIds = new Set(childCols.map((c) => c.id));
  if (all(m, 'sequence').some((s) => s.ownedBy && childColIds.has(s.ownedBy)))
    throw new EditError(`表 ${child.name} 存在归属列的序列，请先解除序列归属后再挂载`);

  // 校验列与根父表一致
  const rootId = rootTableId(m, parentId);
  const rootCols = columnsOf(m, rootId);
  if (childCols.length !== rootCols.length)
    throw new EditError(
      `表 ${child.name} 的列数（${childCols.length}）与分区父表（${rootCols.length}）不一致`,
    );
  const colMap = new Map<string, string>();
  for (const rc of rootCols) {
    const cc = childCols.find((x) => x.name === rc.name);
    if (!cc) throw new EditError(`表 ${child.name} 缺少分区父表的列 ${rc.name}`);
    if (cc.identity)
      throw new EditError(`表 ${child.name} 的列 ${cc.name} 为 IDENTITY，不能直接挂载为子分区`);
    if (
      cc.type !== rc.type ||
      cc.typeRef !== rc.typeRef ||
      cc.collation !== rc.collation ||
      !deepEqual(cc.generated, rc.generated)
    ) {
      throw new EditError(`表 ${child.name} 的列 ${cc.name} 类型定义与分区父表不一致`);
    }
    if (cc.notNull !== rc.notNull) {
      throw new EditError(`表 ${child.name} 的列 ${cc.name} 非空属性与分区父表不一致`);
    }
    if (!deepEqual(cc.default, rc.default)) {
      throw new EditError(`表 ${child.name} 的列 ${cc.name} 默认值与分区父表不一致`);
    }
    colMap.set(cc.id, rc.id);
  }

  // 校验子表及其后代主键与父表/祖先主键不冲突
  const ancestorIds = new Set(ancestors.map((a) => a.id));
  const ancPks = all(m, 'primaryKey').filter((k) => ancestorIds.has(k.parent));
  const childPk = childrenOf(m, childId, 'primaryKey')[0];
  if (childPk && ancPks.length > 0) {
    const mapped = childPk.columns.map((c) => colMap.get(c) ?? c);
    if (!ancPks.some((pk) => deepEqual(pk.columns, mapped))) {
      throw new EditError(`表 ${child.name} 的主键与分区父表不一致`);
    }
  }
  if (ancPks.length > 0) {
    for (const desc of partitionDescendants(m, childId)) {
      if (childrenOf(m, desc.id, 'primaryKey').length > 0) {
        throw new EditError(`子表 ${desc.name} 已存在主键，与分区父表主键冲突`);
      }
    }
  }

  // 预计算将被父表吸收的重复约束/索引与跨层同名冲突校验（先于任何状态修改，保证失败时不留半残状态）
  const subtree = [child, ...partitionDescendants(m, childId)];
  const subtreeIds = new Set(subtree.map((s) => s.id));
  const mapCol = (c: string) => colMap.get(c) ?? c;

  const ancUniques = all(m, 'unique').filter((u) => ancestorIds.has(u.parent));
  const ancChecks = all(m, 'check').filter((k) => ancestorIds.has(k.parent));
  const ancFks = all(m, 'foreignKey').filter((f) => ancestorIds.has(f.parent));
  const ancIdxs = all(m, 'index').filter((x) => ancestorIds.has(x.parent));

  const ancPropagatedConNames = new Set<string>();
  for (const ak of ancChecks) ancPropagatedConNames.add(ak.name);
  for (const af of ancFks) ancPropagatedConNames.add(af.name);
  for (const rc of rootCols) {
    if (rc.notNull && rc.notNullName) ancPropagatedConNames.add(rc.notNullName);
  }

  const absorbedIds = new Set<string>();
  if (childPk && ancPks.length > 0) absorbedIds.add(childPk.id);
  for (const u of childrenOf(m, childId, 'unique')) {
    const mappedCols = u.columns.map(mapCol);
    if (
      ancUniques.some(
        (au) =>
          Boolean(au.nullsNotDistinct) === Boolean(u.nullsNotDistinct) && deepEqual(au.columns, mappedCols),
      )
    ) {
      absorbedIds.add(u.id);
    }
  }
  for (const sub of subtree) {
    for (const ck of childrenOf(m, sub.id, 'check')) {
      if (!ck.noInherit && ancChecks.some((ak) => ak.name === ck.name && ak.expr === ck.expr)) {
        absorbedIds.add(ck.id);
      }
    }
  }
  for (const fk of childrenOf(m, childId, 'foreignKey')) {
    const mappedCols = fk.columns.map(mapCol);
    const mappedRefCols = subtreeIds.has(fk.refTable) ? fk.refColumns.map(mapCol) : fk.refColumns;
    if (
      ancFks.some(
        (af) =>
          deepEqual(af.columns, mappedCols) &&
          af.refTable === fk.refTable &&
          deepEqual(af.refColumns, mappedRefCols) &&
          af.onDelete === fk.onDelete &&
          af.onUpdate === fk.onUpdate &&
          af.match === fk.match &&
          Boolean(af.deferrable) === Boolean(fk.deferrable) &&
          Boolean(af.initiallyDeferred) === Boolean(fk.initiallyDeferred),
      )
    ) {
      absorbedIds.add(fk.id);
    }
  }
  for (const idx of childrenOf(m, childId, 'index')) {
    const mappedEls = idx.elements.map((el) => ({ ...el, column: el.column ? mapCol(el.column) : null }));
    const mappedInc = idx.include.map(mapCol);
    if (
      ancIdxs.some(
        (ax) =>
          ax.unique === idx.unique &&
          ax.method === idx.method &&
          deepEqual(ax.elements, mappedEls) &&
          deepEqual(ax.include, mappedInc) &&
          ax.where === idx.where &&
          ax.nullsNotDistinct === idx.nullsNotDistinct,
      )
    ) {
      absorbedIds.add(idx.id);
    }
  }

  // 校验同名异义/NO INHERIT CHECK 约束及待挂载子树全部约束名不与祖先下传约束（CHECK / FK / 根列 NOT NULL）冲突
  for (const sub of subtree) {
    for (const ck of childrenOf(m, sub.id, 'check')) {
      if (absorbedIds.has(ck.id)) continue;
      if (ancChecks.some((ak) => ak.name === ck.name)) {
        throw new EditError(
          `表 ${sub.name} 的检查约束 ${ck.name} 与分区父表同名但表达式不同或设为 NO INHERIT，不能挂载`,
        );
      }
      if (ancPropagatedConNames.has(ck.name)) {
        throw new EditError(`表 ${sub.name} 的约束 ${ck.name} 与分区祖先表继承的约束同名冲突，不能挂载`);
      }
    }
    for (const k of [
      ...childrenOf(m, sub.id, 'primaryKey'),
      ...childrenOf(m, sub.id, 'unique'),
      ...childrenOf(m, sub.id, 'foreignKey'),
    ]) {
      if (absorbedIds.has(k.id)) continue;
      if (ancPropagatedConNames.has(k.name)) {
        throw new EditError(`表 ${sub.name} 的约束 ${k.name} 与分区祖先表继承的约束同名冲突，不能挂载`);
      }
    }
  }

  // 多级分区：若待挂载表自身也是分区表，祖先的全部唯一约束/主键/唯一索引必须兼容下级分区键
  if (child.partitionBy !== null) {
    const childReq = requiredUniquePartitionKeys(m, childId);
    const mappedChildCols = childReq.directCols.map((c) => colMap.get(c) ?? c);
    for (const anc of ancestors) {
      const ancReq = requiredUniquePartitionKeys(m, anc.id);
      const combined = {
        hasExprKey: ancReq.hasExprKey || childReq.hasExprKey,
        directCols: [...new Set([...ancReq.directCols, ...mappedChildCols])],
      };
      for (const pk of childrenOf(m, anc.id, 'primaryKey'))
        assertPartitionConstraintCompat(combined, 'primaryKey', pk.columns);
      for (const u of childrenOf(m, anc.id, 'unique'))
        assertPartitionConstraintCompat(combined, 'unique', u.columns);
      for (const x of childrenOf(m, anc.id, 'index'))
        if (x.unique) assertPartitionConstraintCompat(combined, 'index', [], x.elements);
    }
  }

  // 映射子表及其后代上的列引用
  remapColRefsOnTable(m, childId, colMap);
  for (const o of all(m, 'opaque')) {
    if (o.deps.some((d) => colMap.has(d))) {
      o.deps = [...new Set(o.deps.map((d) => colMap.get(d) ?? d))];
    }
  }

  // 移除将被父表吸收的重复约束/索引
  for (const id of absorbedIds) delete m.objects[id];

  // 删除子表自有列对象，改为继承父表列定义
  for (const cc of childCols) delete m.objects[cc.id];
  child.partitionOf = { parent: parentId, bound: trimmed };
};

export const detachPartition = (m: Model, childId: string) => {
  if (!getDialect(m.dialect).capabilities.partitioning) throw new EditError('当前方言不支持分区表');
  const child = get(m, childId, 'table');
  normalizePartitionFamily(m, childId);
  if (!child.partitionOf) throw new EditError(`表 ${child.name} 不是分区子表`);
  const parentId = child.partitionOf.parent;
  const ancestors = ancestorsOf(m, parentId);
  const rootId = rootTableId(m, childId);
  const rootCols = columnsOf(m, rootId);

  child.partitionOf = null;

  // 物化根父表的列到脱离后的独立表（使用确定性 ID 保证协作同步一致）
  const colMap = new Map<string, string>();
  for (const rc of rootCols) {
    const cid = nextDetId(m, `${childId}:col:${rc.id}`);
    colMap.set(rc.id, cid);
    const col: Column = {
      id: cid,
      kind: 'column',
      parent: childId,
      name: rc.name,
      pos: rc.pos,
      type: rc.type,
      typeRef: rc.typeRef,
      notNull: rc.notNull,
      notNullName: null,
      notNullNameMode: 'derived',
      default: rc.default ? clonePlain(rc.default) : null,
      identity: null, // PG 子分区不继承 attidentity
      generated: rc.generated ? clonePlain(rc.generated) : null,
      collation: rc.collation,
      comment: null,
    };
    m.objects[cid] = col;
  }

  // 先将子表已有本地约束/索引、后代分区键及直接依赖子分区的不透明对象（含 schema 级视图）列引用映射到新物化的列 ID
  remapColRefsOnTable(m, childId, colMap);
  const childTree = new Set([childId, ...partitionDescendants(m, childId).map((d) => d.id)]);
  // child.partitionOf 已置空，rootId 及其剩余后代覆盖全部祖先与兄弟分区表，防止共享视图丢失根列依赖
  const ancTree = new Set([rootId, ...partitionDescendants(m, rootId).map((d) => d.id)]);
  for (const o of all(m, 'opaque')) {
    const touchesChild = childTree.has(o.parent) || o.deps.some((d) => childTree.has(d));
    if (!touchesChild || !o.deps.some((d) => colMap.has(d))) continue;
    const touchesAnc = ancTree.has(o.parent) || o.deps.some((d) => ancTree.has(d));
    if (touchesAnc) {
      const extra = o.deps.filter((d) => colMap.has(d)).map((d) => colMap.get(d)!);
      o.deps = [...new Set([...o.deps, ...extra])];
    } else {
      o.deps = [...new Set(o.deps.map((d) => colMap.get(d) ?? d))];
    }
  }

  // 物化父表/祖先表上由 PG DETACH 自动转正为独立对象的约束与索引
  const mapCol = (c: string) => colMap.get(c) ?? c;
  for (const anc of ancestors) {
    for (const pk of childrenOf(m, anc.id, 'primaryKey')) {
      if (childrenOf(m, childId, 'primaryKey').length > 0) continue;
      const pid = nextDetId(m, `${childId}:con:${pk.id}`);
      m.objects[pid] = {
        id: pid,
        kind: 'primaryKey',
        parent: childId,
        name: '',
        nameMode: 'derived',
        columns: pk.columns.map(mapCol),
        comment: null,
      };
    }
    for (const u of childrenOf(m, anc.id, 'unique')) {
      const uid = nextDetId(m, `${childId}:con:${u.id}`);
      m.objects[uid] = {
        id: uid,
        kind: 'unique',
        parent: childId,
        name: '',
        nameMode: 'derived',
        columns: u.columns.map(mapCol),
        nullsNotDistinct: Boolean(u.nullsNotDistinct),
        deferrable: Boolean(u.deferrable),
        initiallyDeferred: Boolean(u.initiallyDeferred),
        comment: null,
      };
    }
    for (const ck of childrenOf(m, anc.id, 'check')) {
      if (childrenOf(m, childId, 'check').some((x) => x.name === ck.name)) continue;
      const cid = nextDetId(m, `${childId}:con:${ck.id}`);
      m.objects[cid] = {
        id: cid,
        kind: 'check',
        parent: childId,
        name: ck.name,
        nameMode: 'explicit',
        expr: ck.expr,
        noInherit: false,
        comment: null,
      };
    }
    for (const fk of childrenOf(m, anc.id, 'foreignKey')) {
      if (childrenOf(m, childId, 'foreignKey').some((x) => x.name === fk.name)) continue;
      const fid = nextDetId(m, `${childId}:con:${fk.id}`);
      m.objects[fid] = {
        id: fid,
        kind: 'foreignKey',
        parent: childId,
        name: fk.name,
        nameMode: 'explicit',
        columns: fk.columns.map(mapCol),
        refTable: fk.refTable,
        refColumns: [...fk.refColumns],
        onDelete: fk.onDelete,
        onUpdate: fk.onUpdate,
        match: fk.match,
        deferrable: Boolean(fk.deferrable),
        initiallyDeferred: Boolean(fk.initiallyDeferred),
        comment: null,
      };
    }
    for (const idx of childrenOf(m, anc.id, 'index')) {
      const iid = nextDetId(m, `${childId}:idx:${idx.id}`);
      m.objects[iid] = {
        id: iid,
        kind: 'index',
        parent: childId,
        name: '',
        nameMode: 'derived',
        unique: idx.unique,
        method: idx.method,
        elements: idx.elements.map((e) => ({ ...e, column: e.column ? mapCol(e.column) : null })),
        include: idx.include.map(mapCol),
        where: idx.where,
        nullsNotDistinct: idx.nullsNotDistinct,
        comment: null,
      };
    }
  }

  refreshDerivedNames(m, childId);
};

// ───── 列 ─────

export interface IdentityInput {
  always: boolean;
  options?: Partial<SequenceOptions>;
  sequenceName?: string | null;
  sequenceNameMode?: 'derived' | 'explicit';
}

export interface ColumnSpec {
  name: string;
  type: string;
  typeRef?: string | null;
  notNull?: boolean;
  default?: ColumnDefault | null;
  /** PG IDENTITY 配置（options 缺省项取默认值，type 缺省按列类型推导；支持可选显式 sequenceName） */
  identity?: IdentityInput | null;
  generated?: { expr: string; stored: boolean } | null;
  collation?: string | null;
  /** 放在这一列之前；不传则放在最后 */
  before?: string;
  /** 指定 ID（同步层要求客户端和服务器执行同一修改时生成相同的 ID） */
  id?: string;
  /** 方言专属列扩展 */
  ext?: ColumnExt;
}

/**
 * 普通列类型的规范写法（各方言 normalizeType，与界面输入类型时的规范化一致），让模型与引擎读回的写法可以直接比较（#132）。
 * SQLite 始终走 sqliteNormalizeType（纯空白同样归为 ''）；其他方言中枚举列（有 typeRef）与空类型原样保留。
 */
const canonicalColumnType = (m: Model, type: string, typeRef: string | null | undefined): string => {
  if (typeRef) return type;
  if (m.dialect === 'sqlite') return sqliteNormalizeType(type);
  return !type.trim() ? type : getDialect(m.dialect).normalizeType(type);
};

const parseCollationOrThrow = (dialect: Dialect, collation: string | null): string | null => {
  const { value, error } = validateCollation(dialect, collation);
  if (error) throw new EditError(error);
  return value;
};

const clampSeqOptionsForType = (
  opts: SequenceOptions,
  base: PgSerialBase,
): { min: string | null; max: string | null; start: string | null } => {
  const [typeMin, typeMax] = SEQUENCE_TYPE_LIMITS[base];
  const minVal = opts.min === null ? null : parseSequenceInt(opts.min);
  let nextMin = minVal !== null && minVal >= typeMin && minVal <= typeMax ? opts.min : null;
  const maxVal = opts.max === null ? null : parseSequenceInt(opts.max);
  let nextMax = maxVal !== null && maxVal >= typeMin && maxVal <= typeMax ? opts.max : null;

  const desc = isDescendingSequence(opts.increment);
  let effectiveMin = nextMin !== null ? parseSequenceInt(nextMin)! : desc ? typeMin : 1n;
  let effectiveMax = nextMax !== null ? parseSequenceInt(nextMax)! : desc ? -1n : typeMax;
  if (effectiveMin >= effectiveMax) {
    if (nextMin === null) nextMax = null;
    else if (nextMax === null) nextMin = null;
    else {
      nextMin = null;
      nextMax = null;
    }
    effectiveMin = nextMin !== null ? parseSequenceInt(nextMin)! : desc ? typeMin : 1n;
    effectiveMax = nextMax !== null ? parseSequenceInt(nextMax)! : desc ? -1n : typeMax;
  }

  const startVal = opts.start === null ? null : parseSequenceInt(opts.start);
  const nextStart =
    startVal !== null &&
    startVal >= typeMin &&
    startVal <= typeMax &&
    startVal >= effectiveMin &&
    startVal <= effectiveMax
      ? opts.start
      : null;

  return { min: nextMin, max: nextMax, start: nextStart };
};

const makeDerivedSerialSequence = (
  m: Model,
  schemaId: string,
  colId: string,
  base: PgSerialBase,
): Sequence => {
  let seqId = nextDetId(m, `${colId}:serial-seq`);
  if (seqId === colId) {
    for (let i = 1; ; i++) {
      const candidate = derivedUuid(`${colId}:serial-seq#${i}`);
      if (candidate !== colId && !Object.hasOwn(m.objects, candidate)) {
        seqId = candidate;
        break;
      }
    }
  }
  return {
    id: seqId,
    kind: 'sequence',
    parent: schemaId,
    name: '',
    nameMode: 'derived',
    ownedBy: colId,
    options: {
      type: base,
      increment: '1',
      min: null,
      max: null,
      start: null,
      cache: '1',
      cycle: false,
    },
    comment: null,
  };
};

export const addColumn = (m: Model, table: string, spec: ColumnSpec): string => {
  const t = get(m, table, 'table');
  const d = getDialect(m.dialect);
  const type = canonicalColumnType(m, spec.type, spec.typeRef);
  assertIdent(m, spec.name, 'column');
  normalizePartitionFamily(m, table);
  assertNotPartitionChild(m, table);
  if (spec.identity && m.dialect !== 'pg') {
    throw new EditError('当前方言不支持 PG IDENTITY');
  }
  if (spec.typeRef && !d.capabilities.enums) {
    throw new EditError('当前方言不支持独立枚举类型');
  }
  const cols = columnsOf(m, table);
  const dup =
    m.dialect === 'sqlite' || m.dialect === 'mysql' || m.dialect === 'mssql'
      ? cols.some((c) => c.name.toLowerCase() === spec.name.toLowerCase())
      : cols.some((c) => c.name === spec.name);
  if (dup) throw new EditError(`列 ${spec.name} 已存在`);
  const parsedCollation = parseCollationOrThrow(m.dialect, spec.collation ?? null);
  if (m.dialect === 'mysql') {
    assertMysqlSafeOption(spec.ext?.mysql?.charset, '字符集名');
  }
  if (m.dialect === 'sqlite') {
    const typeErr = validateSqliteColumnType(type, spec.type);
    if (typeErr) throw new EditError(typeErr);
    if (t.ext?.sqlite?.strict) {
      if (!type) {
        throw new EditError('STRICT 表的列必须声明类型（仅允许 INT/INTEGER/REAL/TEXT/BLOB/ANY）');
      }
      if (!SQLITE_STRICT_TYPES.has(type)) {
        throw new EditError(`STRICT 表不支持列类型 ${spec.type}（仅允许 INT/INTEGER/REAL/TEXT/BLOB/ANY）`);
      }
    }
  }
  const serialKind = m.dialect === 'pg' && !spec.typeRef ? parsePgSerialType(spec.type) : null;
  if (m.dialect === 'pg' && !spec.typeRef) {
    if (isPgSerialArrayType(spec.type)) throw new EditError('serial 不能用作数组类型');
    if (serialKind) {
      if (spec.identity) throw new EditError('IDENTITY 列不能同时是 serial');
      if (spec.generated) throw new EditError('生成列不能改成 serial');
      if (spec.default != null) throw new EditError('列已有默认值，不能改成 serial，请先清空默认值');
    }
  }
  let pos: string;
  if (spec.before) {
    const i = cols.findIndex((c) => c.id === spec.before);
    if (i < 0) throw new EditError(`列 ${spec.before} 不属于表 ${t.name}`);
    pos = generateKeyBetween(cols[i - 1]?.pos ?? null, cols[i]!.pos);
  } else pos = generateKeyBetween(cols.at(-1)?.pos ?? null, null);
  const colId = spec.id ?? newId();
  const serialSeq = serialKind
    ? makeDerivedSerialSequence(m, t.parent, colId, PG_SERIAL_BASE[serialKind])
    : null;
  // ext.mssql.inferredNotNull 是影子库规范化写回的派生字段（ADR 0019）：新列一律不带，由下一次规范化算出
  const rawExt = stripMssqlInferredNotNull(spec.ext);
  const normalizedRawExt =
    m.dialect === 'mysql' && rawExt?.mysql?.zerofill
      ? { ...rawExt, mysql: { ...rawExt.mysql, unsigned: true } }
      : rawExt;
  const cleanedExt = cleanExt(normalizedRawExt);
  const resolvedType = serialKind ? PG_SERIAL_BASE[serialKind] : type;
  const resolvedTypeRef = serialKind ? null : (spec.typeRef ?? null);
  const effectiveCollation = m.dialect === 'mssql' && spec.generated ? null : parsedCollation;
  if (effectiveCollation !== null && !columnTypeSupportsCollation(m.dialect, resolvedType, resolvedTypeRef)) {
    throw new EditError(
      resolvedTypeRef
        ? '枚举列不支持列级排序规则（COLLATE）'
        : `列类型 ${resolvedType} 不支持列级排序规则（COLLATE）`,
    );
  }
  let resolvedIdentity: Column['identity'] = null;
  if (spec.identity) {
    const colSeqType = identityType(resolvedType);
    if (spec.identity.options?.type !== undefined && spec.identity.options.type !== colSeqType) {
      throw new EditError(`IDENTITY 序列类型必须与列类型 ${colSeqType} 一致`);
    }
    const mergedOpts = mergeSequenceOptions(
      {
        type: colSeqType,
        increment: '1',
        min: null,
        max: null,
        start: null,
        cache: '1',
        cycle: false,
      },
      { ...spec.identity.options, type: colSeqType },
    );
    const seqErrs = validateSequenceOptions('pg', mergedOpts);
    if (seqErrs.length > 0) throw new EditError(seqErrs[0]!.message);
    let sequenceName = '';
    let sequenceNameMode: 'derived' | 'explicit' = 'derived';
    if (spec.identity.sequenceNameMode === 'derived' || spec.identity.sequenceName === null) {
      sequenceName = '';
      sequenceNameMode = 'derived';
    } else if (typeof spec.identity.sequenceName === 'string') {
      assertIdent(m, spec.identity.sequenceName, 'sequence');
      if (relTaken(m, t.parent, spec.identity.sequenceName, `${colId}#seq`)) {
        throw new EditError(`名字 ${spec.identity.sequenceName} 已被占用`);
      }
      sequenceName = spec.identity.sequenceName;
      sequenceNameMode = 'explicit';
    } else if (spec.identity.sequenceNameMode === 'explicit') {
      throw new EditError('显式指定 IDENTITY 序列名时必须提供 sequenceName');
    }
    resolvedIdentity = {
      always: spec.identity.always,
      sequenceName,
      sequenceNameMode,
      options: normalizeSequenceOptions(mergedOpts),
    };
  }
  const c: Column = {
    id: colId,
    kind: 'column',
    parent: table,
    name: spec.name,
    pos,
    type: resolvedType,
    typeRef: serialKind ? null : (spec.typeRef ?? null),
    notNull: !!(spec.notNull || spec.identity || serialKind),
    notNullName: null,
    notNullNameMode: 'derived',
    default: serialSeq
      ? { nextval: serialSeq.id }
      : spec.identity || spec.generated
        ? null
        : (spec.default ?? null),
    identity: resolvedIdentity,
    generated: spec.generated ?? null,
    collation: effectiveCollation,
    comment: null,
    ...(cleanedExt ? { ext: cleanedExt as ColumnExt } : {}),
  };
  if (c.generated) {
    const excl = checkGeneratedColumnExclusions(m.dialect, {
      ...c,
      default: spec.default ?? null,
    });
    if (excl) throw new EditError(excl);
    const nextCols = [...cols];
    if (spec.before) {
      const bi = nextCols.findIndex((x) => x.id === spec.before);
      nextCols.splice(bi >= 0 ? bi : nextCols.length, 0, c);
    } else {
      nextCols.push(c);
    }
    const refErrs = findGeneratedRefErrors(m.dialect, nextCols);
    if (refErrs.length > 0) throw new EditError(refErrs[0]!);
  }
  m.objects[c.id] = c;
  if (serialSeq) m.objects[serialSeq.id] = serialSeq;
  refreshDerivedNames(m, t.id);
  return c.id;
};

/** 更新列的方言专属扩展选项（如 SQLite AUTOINCREMENT、MySQL UNSIGNED/AUTO_INCREMENT） */
export const setColumnExt = (m: Model, id: string, ext: ColumnExt | null) => {
  const c = get(m, id, 'column');
  assertNotPartitionChild(m, c.parent);
  if (m.dialect === 'sqlite' && ext?.sqlite?.autoincrement) {
    if (c.generated !== null) {
      throw new EditError('生成列不能启用 AUTOINCREMENT');
    }
    const t = get(m, c.parent, 'table');
    if (t.ext?.sqlite?.withoutRowid) {
      throw new EditError('WITHOUT ROWID 表不能使用 AUTOINCREMENT');
    }
    if (c.type.trim().toUpperCase() !== 'INTEGER') {
      throw new EditError('AUTOINCREMENT 只能用于 INTEGER 类型列');
    }
    const pk = childrenOf(m, c.parent, 'primaryKey')[0];
    if (!pk || pk.columns.length !== 1 || pk.columns[0] !== c.id) {
      throw new EditError('AUTOINCREMENT 只能用于单列主键');
    }
  }
  if (m.dialect === 'mysql' && ext?.mysql) {
    assertMysqlSafeOption(ext.mysql.charset, '字符集名');
    if (c.generated !== null) {
      if (ext.mysql.autoIncrement) throw new EditError('生成列不能设为 AUTO_INCREMENT');
      if (ext.mysql.onUpdateCurrentTimestamp) {
        throw new EditError('生成列不能启用 ON UPDATE CURRENT_TIMESTAMP');
      }
    } else if (ext.mysql.autoIncrement) {
      const d = getDialect('mysql');
      const refGen = columnsOf(m, c.parent).find(
        (other) =>
          other.id !== c.id && other.generated !== null && d.exprReferences(other.generated.expr, c.name),
      );
      if (refGen) {
        throw new EditError(`生成列 ${refGen.name} 引用了列 ${c.name}，不能设为 AUTO_INCREMENT`);
      }
    }
  }
  if (m.dialect === 'mssql' && ext?.mssql && c.generated !== null) {
    if (ext.mssql.identity) throw new EditError('计算列不能设为 IDENTITY');
    if (ext.mssql.sparse) throw new EditError('计算列不能设为 SPARSE');
    if (ext.mssql.rowguidcol) throw new EditError('计算列不能设为 ROWGUIDCOL');
  }
  // ext.mssql.inferredNotNull 是派生字段（ADR 0019）：忽略调用方传入的值，整体替换 ext 时保留当前值
  const inferred = c.ext?.mssql?.inferredNotNull === true;
  const rawExt = stripMssqlInferredNotNull(ext ?? undefined);
  // MySQL 规则：ZEROFILL 自动隐含 UNSIGNED，写入时同步补齐避免读回漂移
  const normalizedExt =
    m.dialect === 'mysql' && rawExt?.mysql?.zerofill
      ? { ...rawExt, mysql: { ...rawExt.mysql, unsigned: true } }
      : rawExt;
  const cleaned = cleanExt(normalizedExt);
  if (cleaned) c.ext = cleaned as ColumnExt;
  else delete c.ext;
  if (inferred) setMssqlInferredNotNull(c, true);
  // MSSQL 带默认值的列：整体替换 ext 后重新推导默认约束名 DF_<table>_<col>（否则推导名会随 ext 一起丢失）
  if (m.dialect === 'mssql') refreshDerivedNames(m, c.parent);
};

const identityType = (type: string): SequenceOptions['type'] =>
  type === 'smallint' ? 'smallint' : type === 'integer' ? 'integer' : 'bigint';

export const renameColumn = (m: Model, id: string, name: string) => {
  const c = get(m, id, 'column');
  const d = getDialect(m.dialect);
  assertIdent(m, name, 'column');
  assertNotPartitionChild(m, c.parent);
  normalizePartitionFamily(m, c.parent);
  const dup =
    m.dialect === 'sqlite' || m.dialect === 'mysql' || m.dialect === 'mssql'
      ? columnsOf(m, c.parent).some((x) => x.id !== id && x.name.toLowerCase() === name.toLowerCase())
      : columnsOf(m, c.parent).some((x) => x.name === name && x.id !== id);
  if (dup) throw new EditError(`列 ${name} 已存在`);
  const old = c.name;
  c.name = name;
  // 同表及所有后代子分区表达式里对这一列的引用一起改写
  const affected = [c.parent, ...partitionDescendants(m, c.parent).map((d) => d.id)];
  for (const tid of affected) {
    const table = get(m, tid, 'table');
    if (table.partitionBy && typeof table.partitionBy !== 'string') {
      for (const k of table.partitionBy.keys) if (k.expr) k.expr = d.renameInExpr(k.expr, old, name);
    }
    for (const o of allChildrenOf(m, tid)) {
      if (o.kind === 'check') o.expr = d.renameInExpr(o.expr, old, name);
      if (o.kind === 'index') {
        for (const e of o.elements) if (e.expr) e.expr = d.renameInExpr(e.expr, old, name);
        if (o.where) o.where = d.renameInExpr(o.where, old, name);
      }
      if (o.kind === 'column') {
        if (o.generated) o.generated.expr = d.renameInExpr(o.generated.expr, old, name);
        if (o.default && 'expr' in o.default) o.default.expr = d.renameInExpr(o.default.expr, old, name);
      }
    }
  }
  for (const tid of affected) refreshDerivedNames(m, tid);
};

const dropColumnCascade = (m: Model, id: string, visited: Set<string>) => {
  if (visited.has(id) || !Object.hasOwn(m.objects, id)) return;
  visited.add(id);
  const c = get(m, id, 'column');
  const d = getDialect(m.dialect);
  const affected = [c.parent, ...partitionDescendants(m, c.parent).map((x) => x.id)];
  for (const o of all(m, 'primaryKey')) {
    if (o.columns.includes(id)) delete m.objects[o.id];
  }
  for (const o of all(m, 'unique')) {
    if (o.columns.includes(id)) delete m.objects[o.id];
  }
  for (const o of all(m, 'foreignKey')) {
    if (o.columns.includes(id) || o.refColumns.includes(id)) delete m.objects[o.id];
  }
  const droppedOwnedSeqIds: string[] = [];
  for (const s of all(m, 'sequence')) {
    if (s.ownedBy === id) {
      droppedOwnedSeqIds.push(s.id);
      delete m.objects[s.id];
    }
  }
  for (const tid of affected) {
    for (const o of allChildrenOf(m, tid)) {
      if (o.kind === 'check' && d.exprReferences(o.expr, c.name)) {
        delete m.objects[o.id];
      } else if (
        o.kind === 'index' &&
        (o.elements.some((e) => e.column === id || (e.expr && d.exprReferences(e.expr, c.name))) ||
          o.include.includes(id) ||
          (!!o.where && d.exprReferences(o.where, c.name)))
      ) {
        delete m.objects[o.id];
      } else if (
        o.kind === 'column' &&
        o.id !== id &&
        !visited.has(o.id) &&
        o.parent === c.parent &&
        !!o.generated &&
        d.exprReferences(o.generated.expr, c.name)
      ) {
        dropColumnCascade(m, o.id, visited);
      }
    }
  }
  dropDependentOpaques(m, new Set([id, ...droppedOwnedSeqIds]));
  delete m.objects[id];
};

/** 删列：依赖它的约束、索引、外键、生成列、属于它的序列一并删除 */
export const dropColumn = (m: Model, id: string) => {
  const c = get(m, id, 'column');
  const d = getDialect(m.dialect);
  assertNotPartitionChild(m, c.parent);
  normalizePartitionFamily(m, c.parent);
  assertNotPartitionKeyCol(m, id, '删除');
  if (m.dialect === 'sqlite' || m.dialect === 'mysql') {
    const tableCols = columnsOf(m, c.parent);
    const willDrop = new Set<string>([id]);
    for (let changed = true; changed;) {
      changed = false;
      for (const col of tableCols) {
        if (willDrop.has(col.id) || !col.generated) continue;
        const droppedNames = [...willDrop].map((cid) => get(m, cid, 'column').name);
        if (droppedNames.some((n) => d.exprReferences(col.generated!.expr, n))) {
          willDrop.add(col.id);
          changed = true;
        }
      }
    }
    if (tableCols.length - willDrop.size <= 0) {
      throw new EditError(
        `${m.dialect === 'mysql' ? 'MySQL' : 'SQLite'} 表至少需要保留一列，无法删除最后一列`,
      );
    }
    if (m.dialect === 'sqlite') {
      const remaining = tableCols.filter((col) => !willDrop.has(col.id));
      if (remaining.every((col) => col.generated !== null)) {
        throw new EditError('SQLite 表至少需要保留一个非生成列，无法删除最后一个普通列');
      }
    }
  }
  dropColumnCascade(m, id, new Set<string>());
};

export const setColumnType = (m: Model, id: string, rawType: string, typeRef: string | null = null) => {
  const c = get(m, id, 'column');
  const type = canonicalColumnType(m, rawType, typeRef);
  assertNotPartitionChild(m, c.parent);
  normalizePartitionFamily(m, c.parent);
  assertNotPartitionKeyCol(m, id, '修改类型');
  if (typeRef) {
    if (!getDialect(m.dialect).capabilities.enums) throw new EditError('当前方言不支持独立枚举类型');
    get(m, typeRef, 'enum');
  }
  if (m.dialect === 'pg' && !typeRef) {
    if (isPgSerialArrayType(rawType)) throw new EditError('serial 不能用作数组类型');
    const serialKind = parsePgSerialType(rawType);
    if (serialKind) {
      if (c.generated) throw new EditError('生成列不能改成 serial');
      if (c.identity) throw new EditError('IDENTITY 列不能改成 serial，请先取消自增（IDENTITY）');
      let seq: Sequence | null = null;
      if (c.default !== null) {
        if ('nextval' in c.default) {
          const existing = find(m, c.default.nextval);
          if (existing?.kind === 'sequence' && existing.ownedBy === c.id) seq = existing;
        }
        if (!seq) throw new EditError('列已有默认值，不能改成 serial，请先清空默认值');
      } else {
        const activeIdx = getActiveModelIndex(m);
        const owned = activeIdx
          ? activeIdx.sequencesOwnedBy(c.id)
          : all(m, 'sequence').filter((s) => s.ownedBy === c.id);
        if (owned.length > 0) {
          owned.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
          seq = owned[0]!;
        }
      }
      const base = PG_SERIAL_BASE[serialKind];
      if (seq) {
        const clamped = clampSeqOptionsForType(seq.options, base);
        const needsColUpdate =
          c.type !== base ||
          c.typeRef !== null ||
          c.collation !== null ||
          !c.notNull ||
          !c.default ||
          !('nextval' in c.default) ||
          c.default.nextval !== seq.id;
        const needsSeqUpdate =
          seq.options.type !== base ||
          seq.options.min !== clamped.min ||
          seq.options.max !== clamped.max ||
          seq.options.start !== clamped.start;
        if (!needsColUpdate && !needsSeqUpdate) return;
        c.type = base;
        c.typeRef = null;
        c.collation = null;
        c.default = { nextval: seq.id };
        if (!c.notNull) {
          c.notNull = true;
          c.notNullName = null;
          c.notNullNameMode = 'derived';
        }
        seq.options.type = base;
        seq.options.min = clamped.min;
        seq.options.max = clamped.max;
        seq.options.start = clamped.start;
        refreshDerivedNames(m, c.parent);
        return;
      }
      const t = get(m, c.parent, 'table');
      const newSeq = makeDerivedSerialSequence(m, t.parent, c.id, base);
      m.objects[newSeq.id] = newSeq;
      c.type = base;
      c.typeRef = null;
      c.collation = null;
      c.default = { nextval: newSeq.id };
      if (!c.notNull) {
        c.notNull = true;
        c.notNullName = null;
        c.notNullNameMode = 'derived';
      }
      refreshDerivedNames(m, c.parent);
      return;
    }
  }
  if (m.dialect === 'sqlite') {
    const typeErr = validateSqliteColumnType(type, rawType);
    if (typeErr) throw new EditError(typeErr);
    const t = get(m, c.parent, 'table');
    if (t.ext?.sqlite?.strict) {
      if (!type) {
        throw new EditError('STRICT 表的列必须声明类型（仅允许 INT/INTEGER/REAL/TEXT/BLOB/ANY）');
      }
      if (!SQLITE_STRICT_TYPES.has(type)) {
        throw new EditError(`STRICT 表不支持列类型 ${rawType}（仅允许 INT/INTEGER/REAL/TEXT/BLOB/ANY）`);
      }
    }
    const pk = childrenOf(m, c.parent, 'primaryKey')[0];
    if (pk && pk.columns.includes(c.id)) {
      const mergedUq = childrenOf(m, c.parent, 'unique').find((u) =>
        isSqliteUniqueMergedIntoPk(t, pk.columns, u.columns, (cid) => {
          if (cid === c.id) return { type };
          const obj = find(m, cid);
          return obj?.kind === 'column' ? obj : undefined;
        }),
      );
      if (mergedUq) {
        throw new EditError(
          `列 ${c.name} 是主键列且存在同列唯一约束 ${mergedUq.name}；将类型改为 ${type || '无类型'} 后主键不再是 rowid 别名，SQLite 会合并该唯一约束导致读回丢失，请先删除该唯一约束`,
        );
      }
    }
    if (c.ext?.sqlite?.autoincrement && type !== 'INTEGER') {
      clearSqliteAutoincrement(c);
    }
  }
  c.type = type;
  c.typeRef = typeRef;
  if (c.collation !== null && !columnTypeSupportsCollation(m.dialect, type, typeRef)) {
    c.collation = null;
  }
  if (
    m.dialect === 'mysql' &&
    (c.ext?.mysql?.unsigned || c.ext?.mysql?.zerofill) &&
    !isMysqlUnsignedEligibleType(type)
  ) {
    const nextMysql = { ...c.ext.mysql };
    delete nextMysql.unsigned;
    delete nextMysql.zerofill;
    const cleaned = cleanExt({ ...c.ext, mysql: nextMysql });
    if (cleaned) c.ext = cleaned as ColumnExt;
    else delete c.ext;
  }
  if (c.identity) {
    const nextIdType = identityType(type);
    const clamped = clampSeqOptionsForType(c.identity.options, nextIdType);
    c.identity.options.type = nextIdType;
    c.identity.options.min = clamped.min;
    c.identity.options.max = clamped.max;
    c.identity.options.start = clamped.start;
  }
};

export const setNotNull = (m: Model, id: string, notNull: boolean) => {
  const c = get(m, id, 'column');
  assertNotPartitionChild(m, c.parent);
  normalizePartitionFamily(m, c.parent);
  if (notNull && m.dialect === 'mssql' && c.generated && !c.generated.stored) {
    throw new EditError('SQL Server 非 PERSISTED 计算列不能声明 NOT NULL');
  }
  if (!notNull) {
    if (c.identity) throw new EditError('identity 列必须 NOT NULL');
    // SQL Server 持久化计算列去掉显式 NOT NULL 后若仍由引擎推断为非空，主键照样成立（ADR 0019）
    if (
      all(m, 'primaryKey').some((k) => k.columns.includes(id)) &&
      !effectiveNotNull(m.dialect, { ...c, notNull: false })
    )
      throw new EditError('主键列必须 NOT NULL');
  }
  c.notNull = notNull;
  c.notNullName = null;
  c.notNullNameMode = 'derived';
  refreshDerivedNames(m, c.parent);
};

export const setCollation = (m: Model, id: string, collation: string | null) => {
  const c = get(m, id, 'column');
  assertNotPartitionChild(m, c.parent);
  normalizePartitionFamily(m, c.parent);
  const next = parseCollationOrThrow(m.dialect, collation);
  if (m.dialect === 'mssql' && c.generated !== null && next !== null) {
    throw new EditError('SQL Server 计算列不支持列级排序规则（COLLATE）');
  }
  if (next !== null && !columnTypeSupportsCollation(m.dialect, c.type, c.typeRef)) {
    throw new EditError(
      c.typeRef ? '枚举列不支持列级排序规则（COLLATE）' : `列类型 ${c.type} 不支持列级排序规则（COLLATE）`,
    );
  }
  if (m.dialect === 'pg' && next !== c.collation) {
    assertNotPartitionKeyCol(m, id, '修改排序规则');
  }
  c.collation = next;
};

export const renameNotNull = (m: Model, id: string, name: string) => {
  if (m.dialect !== 'pg') throw new EditError('当前方言不支持命名 NOT NULL 约束');
  const c = get(m, id, 'column');
  assertNotPartitionChild(m, c.parent);
  normalizePartitionFamily(m, c.parent);
  if (!c.notNull) throw new EditError(`列 ${c.name} 未启用 NOT NULL 约束`);
  assertIdent(m, name, 'constraint');
  if (conTaken(m, c.parent, name, `${c.id}#nn`)) throw new EditError(`名字 ${name} 已被占用`);
  c.notNullName = name;
  c.notNullNameMode = 'explicit';
};

export const resetNotNullName = (m: Model, id: string) => {
  if (m.dialect !== 'pg') throw new EditError('当前方言不支持命名 NOT NULL 约束');
  const c = get(m, id, 'column');
  assertNotPartitionChild(m, c.parent);
  normalizePartitionFamily(m, c.parent);
  if (!c.notNull) throw new EditError(`列 ${c.name} 未启用 NOT NULL 约束`);
  c.notNullNameMode = 'derived';
  c.notNullName = null;
  refreshDerivedNames(m, c.parent);
};

export const setDefault = (m: Model, id: string, def: ColumnDefault | null) => {
  const c = get(m, id, 'column');
  assertNotPartitionChild(m, c.parent);
  normalizePartitionFamily(m, c.parent);
  if (def && (c.identity || c.generated)) throw new EditError('identity 列和生成列不能有默认值');
  if (def && 'nextval' in def) {
    if (!getDialect(m.dialect).capabilities.sequences) throw new EditError('当前方言不支持序列默认值');
    get(m, def.nextval, 'sequence');
  }
  c.default = def;
  refreshDerivedNames(m, c.parent);
};

export const setIdentity = (m: Model, id: string, identity: IdentityInput | null) => {
  if (identity && m.dialect !== 'pg') {
    throw new EditError('当前方言不支持 PG IDENTITY');
  }
  const c = get(m, id, 'column');
  assertNotPartitionChild(m, c.parent);
  normalizePartitionFamily(m, c.parent);
  if (!identity) {
    c.identity = null;
    return;
  }
  if (c.generated) throw new EditError('生成列不能是 identity');

  const colSeqType = identityType(c.type);
  if (identity.options?.type !== undefined && identity.options.type !== colSeqType) {
    throw new EditError(`IDENTITY 序列类型必须与列类型 ${colSeqType} 一致`);
  }
  const baseOptions: SequenceOptions = c.identity
    ? { ...c.identity.options, type: colSeqType }
    : {
        type: colSeqType,
        increment: '1',
        min: null,
        max: null,
        start: null,
        cache: '1',
        cycle: false,
      };
  const mergedOptions = identity.options
    ? mergeSequenceOptions(baseOptions, { ...identity.options, type: colSeqType })
    : baseOptions;
  const seqErrs = validateSequenceOptions('pg', mergedOptions);
  if (seqErrs.length > 0) throw new EditError(seqErrs[0]!.message);
  const normalizedOptions = normalizeSequenceOptions(mergedOptions);

  const wasIdentity = c.identity !== null;
  let nextSeqName: string;
  let nextSeqNameMode: 'derived' | 'explicit';
  let needRefresh = !wasIdentity;

  if (identity.sequenceNameMode === 'derived' || identity.sequenceName === null) {
    nextSeqName = '';
    nextSeqNameMode = 'derived';
    needRefresh = true;
  } else if (typeof identity.sequenceName === 'string') {
    assertIdent(m, identity.sequenceName, 'sequence');
    if (relTaken(m, schemaOf(m, c.parent), identity.sequenceName, `${c.id}#seq`)) {
      throw new EditError(`名字 ${identity.sequenceName} 已被占用`);
    }
    nextSeqName = identity.sequenceName;
    nextSeqNameMode = 'explicit';
  } else if (identity.sequenceNameMode === 'explicit') {
    if (!c.identity?.sequenceName) {
      throw new EditError('显式指定 IDENTITY 序列名时必须提供 sequenceName');
    }
    nextSeqName = c.identity.sequenceName;
    nextSeqNameMode = 'explicit';
  } else if (c.identity) {
    nextSeqName = c.identity.sequenceName;
    nextSeqNameMode = c.identity.sequenceNameMode;
  } else {
    nextSeqName = '';
    nextSeqNameMode = 'derived';
    needRefresh = true;
  }

  if (!wasIdentity) {
    c.default = null;
    if (!c.notNull) {
      c.notNull = true;
      c.notNullName = null;
      c.notNullNameMode = 'derived';
    }
    // Issue #169（P06）：serial / 归属列启用 IDENTITY 时自动解绑既有序列归属（绝不静默删序列）
    for (const s of all(m, 'sequence')) {
      if (s.ownedBy === id) s.ownedBy = null;
    }
  }
  c.identity = {
    always: identity.always,
    sequenceName: nextSeqName,
    sequenceNameMode: nextSeqNameMode,
    options: normalizedOptions,
  };
  if (needRefresh) refreshDerivedNames(m, c.parent);
};

export const setGenerated = (m: Model, id: string, generated: { expr: string; stored: boolean } | null) => {
  const c = get(m, id, 'column');
  assertNotPartitionChild(m, c.parent);
  normalizePartitionFamily(m, c.parent);
  const inPk = all(m, 'primaryKey').some((k) => k.columns.includes(id));
  if (generated === null) {
    if (m.dialect === 'mssql' && !c.notNull && inPk) {
      throw new EditError('主键列必须 NOT NULL，请先显式启用非空约束再取消计算列');
    }
    c.generated = null;
    if (m.dialect === 'mssql') setMssqlInferredNotNull(c, false);
    return;
  }
  const next = { expr: generated.expr, stored: generated.stored };
  const exclErr = checkGeneratedColumnExclusions(m.dialect, { ...c, generated: next });
  if (exclErr) throw new EditError(exclErr);
  if (m.dialect === 'pg') {
    assertNotPartitionKeyCol(m, id, '设为生成列');
  }
  checkExprColumns(m, c.parent, generated.expr);
  const transErr = checkColumnGeneratedTransitionError(m, c, next);
  if (transErr) throw new EditError(transErr);

  const changed = !deepEqual(c.generated, next);
  c.generated = next;
  // PG：serial/归属列转为生成列时自动解绑归属关系（保留序列，绝不静默删序列，遵循 P06）
  if (m.dialect === 'pg') {
    for (const s of all(m, 'sequence')) {
      if (s.ownedBy === id) s.ownedBy = null;
    }
  }
  if (m.dialect === 'mssql') {
    // SQL Server 计算列声明不支持列级 COLLATE（排序规则由表达式决定），转为计算列时清空避免读回漂移
    c.collation = null;
    if (!next.stored || (changed && !(inPk && !c.notNull))) {
      setMssqlInferredNotNull(c, false);
    }
  }
};

export const moveColumn = (m: Model, id: string, before: string | null) => {
  const c = get(m, id, 'column');
  assertNotPartitionChild(m, c.parent);
  normalizePartitionFamily(m, c.parent);
  if (before === id) return;
  const cols = columnsOf(m, c.parent).filter((x) => x.id !== id);
  let i = before ? cols.findIndex((x) => x.id === before) : -1;
  if (i < 0) i = cols.length;
  if (m.dialect === 'mysql') {
    const nextCols = [...cols];
    nextCols.splice(i, 0, c);
    const refErrs = findGeneratedRefErrors('mysql', nextCols);
    if (refErrs.length > 0) throw new EditError(refErrs[0]!);
  }
  c.pos = generateKeyBetween(cols[i - 1]?.pos ?? null, cols[i]?.pos ?? null);
};

// ───── 约束和索引 ─────

const keyBase = (table: string, id = newId()) => ({
  id,
  parent: table,
  name: '',
  nameMode: 'derived' as const,
  comment: null,
});
const checkCols = (m: Model, table: string, cols: string[]) => {
  if (!cols.length) throw new EditError('至少需要一列');
  const root = rootTableId(m, table);
  for (const c of cols) {
    const col = get(m, c, 'column');
    if (col.parent !== table && col.parent !== root) throw new EditError('列不属于这张表');
  }
};

export const addPrimaryKey = (
  m: Model,
  table: string,
  columns: string[],
  id = newId(),
  ext?: PrimaryKeyExt,
): string => {
  const t = get(m, table, 'table');
  normalizePartitionFamily(m, table);
  checkCols(m, table, columns);
  if (hasDuplicateIds(columns)) throw new EditError('主键列不能重复');
  if (m.dialect !== 'mssql' && hasAnyKey(ext?.mssql as Record<string, unknown> | undefined)) {
    throw new EditError('当前方言不支持 SQL Server 主键扩展选项');
  }
  if (m.dialect === 'mssql' && ext?.mssql?.clustered === true && hasOtherMssqlClustered(m, table, '')) {
    throw new EditError(`表 ${t.name} 已存在 CLUSTERED 主键、唯一约束或索引，每表最多允许 1 个`);
  }
  const genPkErr = checkGeneratedPrimaryKeyError(m, columns);
  if (genPkErr) throw new EditError(genPkErr);
  if (t.partitionBy !== null)
    assertPartitionConstraintCompat(requiredUniquePartitionKeys(m, table), 'primaryKey', columns);
  if (childrenOf(m, table, 'primaryKey').length) throw new EditError('表已有主键');
  for (const anc of ancestorsOf(m, table)) {
    if (anc.id !== table && childrenOf(m, anc.id, 'primaryKey').length) {
      throw new EditError(`分区父表 ${anc.name} 已有主键，子分区不能再添加主键`);
    }
  }
  for (const desc of partitionDescendants(m, table)) {
    if (childrenOf(m, desc.id, 'primaryKey').length) {
      throw new EditError(`子分区 ${desc.name} 已有主键，分区父表不能再添加主键`);
    }
  }
  if (m.dialect === 'sqlite') {
    const mergedUq = childrenOf(m, table, 'unique').find((u) =>
      isSqliteUniqueMergedIntoPk(t, columns, u.columns, (cid) => {
        const obj = find(m, cid);
        return obj?.kind === 'column' ? obj : undefined;
      }),
    );
    if (mergedUq) {
      throw new EditError(
        `表 ${t.name} 已存在与该主键列顺序完全相同的唯一约束 ${mergedUq.name}；SQLite 会将非 rowid 别名主键上的同列 UNIQUE 合并进主键索引，请先删除该唯一约束`,
      );
    }
  }
  for (const c of columns) {
    const col = get(m, c, 'column');
    if (!col.notNull) {
      col.notNull = true;
      col.notNullNameMode = 'derived';
    }
  }
  if (m.dialect === 'sqlite') {
    for (const col of columnsOf(m, table)) {
      if (
        col.ext?.sqlite?.autoincrement &&
        (columns.length !== 1 ||
          columns[0] !== col.id ||
          col.type.trim().toUpperCase() !== 'INTEGER' ||
          t.ext?.sqlite?.withoutRowid)
      ) {
        clearSqliteAutoincrement(col);
      }
    }
  }
  const cleanedExt = cleanExt(ext);
  const o: PrimaryKey = {
    ...keyBase(table, id),
    kind: 'primaryKey',
    columns: [...columns],
    ...(cleanedExt ? { ext: cleanedExt as PrimaryKeyExt } : {}),
  };
  m.objects[o.id] = o;
  refreshDerivedNames(m, table);
  if (t.partitionOf) refreshDerivedNames(m, rootTableId(m, table));
  return o.id;
};

/**
 * 原子替换或清空表的主键：
 * - `columns` 为空时等价于删除主键（保留 WITHOUT ROWID 保护）；
 * - `columns` 非空且表已有主键时原地更新主键列与扩展（保留既有 ID、显式名与注释，兼容 WITHOUT ROWID 表），
 *   并在破坏外键引用且无其他唯一键兜底时拒绝更新（P06）。
 */
export const setPrimaryKey = (
  m: Model,
  table: string,
  columns: string[],
  id = newId(),
  ext?: PrimaryKeyExt | null,
): string | null => {
  const existing = childrenOf(m, table, 'primaryKey')[0];
  if (columns.length === 0) {
    if (existing) dropKey(m, existing.id);
    return null;
  }
  if (!existing) return addPrimaryKey(m, table, columns, id, ext ?? undefined);

  const t = get(m, table, 'table');
  normalizePartitionFamily(m, table);
  checkCols(m, table, columns);
  if (hasDuplicateIds(columns)) throw new EditError('主键列不能重复');
  if (m.dialect !== 'mssql' && hasAnyKey(ext?.mssql as Record<string, unknown> | undefined)) {
    throw new EditError('当前方言不支持 SQL Server 主键扩展选项');
  }
  if (
    m.dialect === 'mssql' &&
    ext?.mssql?.clustered === true &&
    hasOtherMssqlClustered(m, table, existing.id)
  ) {
    throw new EditError(`表 ${t.name} 已存在 CLUSTERED 主键、唯一约束或索引，每表最多允许 1 个`);
  }
  const genPkErr = checkGeneratedPrimaryKeyError(m, columns);
  if (genPkErr) throw new EditError(genPkErr);
  if (t.partitionBy !== null)
    assertPartitionConstraintCompat(requiredUniquePartitionKeys(m, table), 'primaryKey', columns);
  if (m.dialect === 'sqlite') {
    const mergedUq = childrenOf(m, table, 'unique').find((u) =>
      isSqliteUniqueMergedIntoPk(t, columns, u.columns, (cid) => {
        const obj = find(m, cid);
        return obj?.kind === 'column' ? obj : undefined;
      }),
    );
    if (mergedUq) {
      throw new EditError(
        `表 ${t.name} 已存在与新主键列顺序完全相同的唯一约束 ${mergedUq.name}；SQLite 会将非 rowid 别名主键上的同列 UNIQUE 合并进主键索引，请先删除该唯一约束`,
      );
    }
  }
  const blockingFk = findBlockingForeignKeyForPkUpdate(m, existing, columns);
  if (blockingFk) {
    throw new EditError(`该主键正被外键 ${blockingFk.name} 引用，请先修改或删除对应外键`);
  }

  for (const c of columns) {
    const col = get(m, c, 'column');
    if (!col.notNull) {
      col.notNull = true;
      col.notNullNameMode = 'derived';
    }
  }
  if (m.dialect === 'sqlite') {
    for (const col of columnsOf(m, table)) {
      if (
        col.ext?.sqlite?.autoincrement &&
        (columns.length !== 1 ||
          columns[0] !== col.id ||
          col.type.trim().toUpperCase() !== 'INTEGER' ||
          t.ext?.sqlite?.withoutRowid)
      ) {
        clearSqliteAutoincrement(col);
      }
    }
  }
  existing.columns = [...columns];
  if (ext !== undefined) {
    const cleanedExt = cleanExt(ext ?? undefined);
    if (cleanedExt) existing.ext = cleanedExt as PrimaryKeyExt;
    else delete existing.ext;
  }
  refreshDerivedNames(m, table);
  if (t.partitionOf) refreshDerivedNames(m, rootTableId(m, table));
  return existing.id;
};

export interface UniqueSpec {
  columns: string[];
  nullsNotDistinct?: boolean;
  deferrable?: boolean;
  initiallyDeferred?: boolean;
  ext?: UniqueExt | null;
}

interface PreparedUniqueSpec {
  columns: string[];
  nullsNotDistinct: boolean;
  deferrable: boolean;
  initiallyDeferred: boolean;
  ext: UniqueExt | undefined;
}

const prepareUniqueSpec = (
  m: Model,
  table: string,
  spec: UniqueSpec,
  excludeId?: string,
): PreparedUniqueSpec => {
  const t = get(m, table, 'table');
  normalizePartitionFamily(m, table);
  checkCols(m, table, spec.columns);
  if (hasDuplicateIds(spec.columns)) throw new EditError('唯一约束列不能重复');

  const nullsNotDistinct = Boolean(spec.nullsNotDistinct);
  const deferrable = Boolean(spec.deferrable);
  const initiallyDeferred = Boolean(spec.initiallyDeferred);

  if (nullsNotDistinct && !getDialect(m.dialect).capabilities.nullsNotDistinct) {
    throw new EditError('当前方言不支持 NULLS NOT DISTINCT');
  }
  if ((deferrable || initiallyDeferred) && m.dialect !== 'pg') {
    throw new EditError('当前方言不支持 DEFERRABLE 唯一约束');
  }
  if (initiallyDeferred && !deferrable) {
    throw new EditError('INITIALLY DEFERRED 需要同时启用 DEFERRABLE');
  }
  if (m.dialect !== 'mssql' && hasAnyKey(spec.ext?.mssql as Record<string, unknown> | undefined)) {
    throw new EditError('当前方言不支持 SQL Server 唯一约束扩展选项');
  }

  let ext: UniqueExt | undefined;
  if (m.dialect === 'mssql') {
    const clustered = spec.ext?.mssql?.clustered === true;
    if (clustered && hasOtherMssqlClustered(m, table, excludeId ?? '')) {
      throw new EditError(`表 ${t.name} 已存在 CLUSTERED 主键、唯一约束或索引，每表最多允许 1 个`);
    }
    if (clustered) ext = { mssql: { clustered: true } };
  }

  const genUqErr = checkGeneratedUniqueError(m, spec.columns);
  if (genUqErr) throw new EditError(genUqErr);
  if (t.partitionBy !== null)
    assertPartitionConstraintCompat(requiredUniquePartitionKeys(m, table), 'unique', spec.columns);
  if (m.dialect === 'sqlite') {
    const pk = childrenOf(m, table, 'primaryKey')[0];
    if (
      pk &&
      isSqliteUniqueMergedIntoPk(t, pk.columns, spec.columns, (cid) => {
        const obj = find(m, cid);
        return obj?.kind === 'column' ? obj : undefined;
      })
    ) {
      throw new EditError(
        `表 ${t.name} 不能在与非 rowid 别名主键列顺序完全相同的列上添加 UNIQUE 约束（SQLite 会将其合并进主键索引导致读回丢失）`,
      );
    }
  }

  return {
    columns: [...spec.columns],
    nullsNotDistinct,
    deferrable,
    initiallyDeferred,
    ext,
  };
};

export const addUnique = (
  m: Model,
  table: string,
  columns: string[],
  nullsNotDistinct = false,
  id = newId(),
  ext?: UniqueExt,
  opts: { deferrable?: boolean; initiallyDeferred?: boolean; name?: string } = {},
): string => {
  const prepared = prepareUniqueSpec(m, table, {
    columns,
    nullsNotDistinct,
    deferrable: opts.deferrable,
    initiallyDeferred: opts.initiallyDeferred,
    ext,
  });
  const explicitName = opts.name !== undefined ? opts.name : null;
  if (explicitName !== null) assertIdent(m, explicitName, 'constraint');
  const o: Unique = {
    ...keyBase(table, id),
    kind: 'unique',
    columns: prepared.columns,
    nullsNotDistinct: prepared.nullsNotDistinct,
    deferrable: prepared.deferrable,
    initiallyDeferred: prepared.initiallyDeferred,
    ...(prepared.ext ? { ext: prepared.ext } : {}),
  };
  m.objects[o.id] = o;
  if (explicitName !== null) {
    try {
      renameKey(m, o.id, explicitName);
    } catch (err) {
      delete m.objects[o.id];
      throw err;
    }
  } else {
    refreshDerivedNames(m, table);
  }
  return o.id;
};

/** 原子原地更新唯一约束（列集合、NULLS NOT DISTINCT、PG DEFERRABLE 与 MSSQL CLUSTERED），保留显式名与注释 */
export const updateUnique = (m: Model, id: string, spec: UniqueSpec): void => {
  const u = get(m, id, 'unique');
  const prepared = prepareUniqueSpec(m, u.parent, spec, u.id);
  const blockingFk = findBlockingForeignKeyForUniqueUpdate(m, u, prepared);
  if (blockingFk) {
    throw new EditError(`该唯一约束正被外键 ${blockingFk.name} 引用，请先修改或删除对应外键`);
  }
  u.columns = prepared.columns;
  u.nullsNotDistinct = prepared.nullsNotDistinct;
  u.deferrable = prepared.deferrable;
  u.initiallyDeferred = prepared.initiallyDeferred;
  if (prepared.ext) u.ext = prepared.ext;
  else delete u.ext;
  if (u.nameMode === 'derived') refreshDerivedNames(m, u.parent);
};

export interface CheckSpec {
  expr: string;
  noInherit?: boolean;
}

const prepareCheckSpec = (m: Model, table: string, spec: CheckSpec): { expr: string; noInherit: boolean } => {
  const t = get(m, table, 'table');
  normalizePartitionFamily(m, table);
  if (!spec.expr.trim()) throw new EditError('CHECK 表达式不能为空');
  const noInherit = Boolean(spec.noInherit);
  if (noInherit && m.dialect !== 'pg') throw new EditError('当前方言不支持 CHECK NO INHERIT');
  if (noInherit && t.partitionBy !== null) throw new EditError('分区父表的 CHECK 约束不能设为 NO INHERIT');
  checkExprColumns(m, table, spec.expr);
  const genCkErr = checkGeneratedCheckError(m, table, spec.expr);
  if (genCkErr) throw new EditError(genCkErr);
  return { expr: spec.expr, noInherit };
};

export const addCheck = (
  m: Model,
  table: string,
  expr: string,
  id = newId(),
  noInherit = false,
  opts: { name?: string } = {},
): string => {
  const prepared = prepareCheckSpec(m, table, { expr, noInherit });
  const explicitName = opts.name !== undefined ? opts.name : null;
  if (explicitName !== null) assertIdent(m, explicitName, 'constraint');
  const o: Check = {
    ...keyBase(table, id),
    kind: 'check',
    expr: prepared.expr,
    noInherit: prepared.noInherit,
  };
  m.objects[o.id] = o;
  if (explicitName !== null) {
    try {
      renameKey(m, o.id, explicitName);
    } catch (err) {
      delete m.objects[o.id];
      throw err;
    }
  } else {
    refreshDerivedNames(m, table);
  }
  return o.id;
};

/** 原子原地更新 CHECK 约束（表达式与 PG NO INHERIT），保留显式名与注释 */
export const updateCheck = (m: Model, id: string, spec: CheckSpec): void => {
  const ck = get(m, id, 'check');
  const prepared = prepareCheckSpec(m, ck.parent, spec);
  ck.expr = prepared.expr;
  ck.noInherit = prepared.noInherit;
  if (ck.nameMode === 'derived') refreshDerivedNames(m, ck.parent);
};

export interface ForeignKeySpec {
  columns: string[];
  refTable: string;
  refColumns: string[];
  onDelete?: ForeignKey['onDelete'];
  onUpdate?: ForeignKey['onUpdate'];
  match?: ForeignKey['match'];
  deferrable?: boolean;
  initiallyDeferred?: boolean;
}

interface PreparedForeignKeySpec {
  columns: string[];
  refTable: string;
  refColumns: string[];
  onDelete: ForeignKey['onDelete'];
  onUpdate: ForeignKey['onUpdate'];
  match: ForeignKey['match'];
  deferrable: boolean;
  initiallyDeferred: boolean;
}

const prepareForeignKeySpec = (m: Model, table: string, spec: ForeignKeySpec): PreparedForeignKeySpec => {
  get(m, table, 'table');
  const refT = get(m, spec.refTable, 'table');
  normalizePartitionFamily(m, table);
  normalizePartitionFamily(m, spec.refTable);
  checkCols(m, table, spec.columns);
  checkCols(m, spec.refTable, spec.refColumns);
  if (spec.columns.length !== spec.refColumns.length) throw new EditError('两边列数必须相同');
  if (!allowsDuplicateFkChildColumns(m.dialect) && hasDuplicateIds(spec.columns)) {
    throw new EditError('外键列不能重复');
  }
  if (hasDuplicateIds(spec.refColumns)) throw new EditError('被引用列不能重复');

  const onDelete = spec.onDelete ?? 'noAction';
  const onUpdate = spec.onUpdate ?? 'noAction';
  const match = spec.match ?? 'simple';
  const deferrable = Boolean(spec.deferrable);
  const initiallyDeferred = Boolean(spec.initiallyDeferred);

  if (!isValidFkAction(m.dialect, onDelete)) {
    throw new EditError(`当前方言不支持 ON DELETE ${onDelete}`);
  }
  if (!isValidFkAction(m.dialect, onUpdate)) {
    throw new EditError(`当前方言不支持 ON UPDATE ${onUpdate}`);
  }
  if (match !== 'simple' && m.dialect !== 'pg') {
    throw new EditError('当前方言不支持 MATCH FULL');
  }
  if ((deferrable || initiallyDeferred) && m.dialect !== 'pg' && m.dialect !== 'sqlite') {
    throw new EditError('当前方言不支持 DEFERRABLE 外键约束');
  }
  if (initiallyDeferred && !deferrable) {
    throw new EditError('INITIALLY DEFERRED 需要同时启用 DEFERRABLE');
  }
  if (!tableSupportsForeignKeyRef(m, spec.refTable, spec.refColumns)) {
    throw new EditError(`目标表 ${refT.name} 上不存在匹配的主键、唯一约束或唯一索引来支撑该外键引用`);
  }
  const genFkErr = checkGeneratedForeignKeyError(m, table, spec.columns, spec.refColumns, onUpdate, onDelete);
  if (genFkErr) throw new EditError(genFkErr);

  return {
    columns: [...spec.columns],
    refTable: spec.refTable,
    refColumns: [...spec.refColumns],
    onDelete,
    onUpdate,
    match,
    deferrable,
    initiallyDeferred,
  };
};

export const addForeignKey = (
  m: Model,
  table: string,
  columns: string[],
  refTable: string,
  refColumns: string[],
  opts: Partial<Pick<ForeignKey, 'onDelete' | 'onUpdate' | 'match' | 'deferrable' | 'initiallyDeferred'>> & {
    name?: string;
  } = {},
  id = newId(),
): string => {
  const prepared = prepareForeignKeySpec(m, table, {
    columns,
    refTable,
    refColumns,
    onDelete: opts.onDelete,
    onUpdate: opts.onUpdate,
    match: opts.match,
    deferrable: opts.deferrable,
    initiallyDeferred: opts.initiallyDeferred,
  });
  const explicitName = opts.name !== undefined ? opts.name : null;
  if (explicitName !== null) assertIdent(m, explicitName, 'constraint');
  const o: ForeignKey = {
    ...keyBase(table, id),
    kind: 'foreignKey',
    columns: prepared.columns,
    refTable: prepared.refTable,
    refColumns: prepared.refColumns,
    onDelete: prepared.onDelete,
    onUpdate: prepared.onUpdate,
    match: prepared.match,
    deferrable: prepared.deferrable,
    initiallyDeferred: prepared.initiallyDeferred,
  };
  m.objects[o.id] = o;
  if (explicitName !== null) {
    try {
      renameKey(m, o.id, explicitName);
    } catch (err) {
      delete m.objects[o.id];
      throw err;
    }
  } else {
    refreshDerivedNames(m, table);
  }
  return o.id;
};

/** 原子原地更新外键（列对、目标表/列、动作、PG MATCH 与 PG/SQLite DEFERRABLE），保留显式名与注释 */
export const updateForeignKey = (m: Model, id: string, spec: ForeignKeySpec): void => {
  const fk = get(m, id, 'foreignKey');
  const prepared = prepareForeignKeySpec(m, fk.parent, spec);
  fk.columns = prepared.columns;
  fk.refTable = prepared.refTable;
  fk.refColumns = prepared.refColumns;
  fk.onDelete = prepared.onDelete;
  fk.onUpdate = prepared.onUpdate;
  fk.match = prepared.match;
  fk.deferrable = prepared.deferrable;
  fk.initiallyDeferred = prepared.initiallyDeferred;
  if (fk.nameMode === 'derived') refreshDerivedNames(m, fk.parent);
};

export interface IndexSpec {
  elements: Partial<IndexElement>[];
  unique?: boolean;
  method?: string;
  include?: string[];
  where?: string | null;
  nullsNotDistinct?: boolean;
  ext?: IndexExt | null;
}

interface PreparedIndexSpec {
  elements: IndexElement[];
  unique: boolean;
  method: string;
  include: string[];
  where: string | null;
  nullsNotDistinct: boolean;
  ext: IndexExt | undefined;
}

const hasAnyKey = (obj: Record<string, unknown> | undefined): boolean =>
  obj !== undefined && Object.values(obj).some((v) => v !== undefined);

/**
 * 校验并规范化索引规格（addIndex 与 updateIndex 共用的唯一事实源）：
 * 按当前方言严格校验元素、选项与互斥约束，并在保存前消除冗余/已失效的派生字段。
 */
const prepareIndexSpec = (
  m: Model,
  table: string,
  elements: Partial<IndexElement>[],
  opts: Omit<IndexSpec, 'elements'>,
  excludeIndexId?: string,
): PreparedIndexSpec => {
  if (elements.length === 0) throw new EditError('索引至少需要一个元素');
  if (!elements.every(isValidIndexElement)) throw new EditError('索引元素必须是列或非空表达式之一');
  const t = get(m, table, 'table');
  normalizePartitionFamily(m, table);

  const unique = Boolean(opts.unique);
  const include = [...(opts.include ?? [])];
  const where = opts.where != null && opts.where.trim() !== '' ? opts.where.trim() : null;
  const rawNnd = Boolean(opts.nullsNotDistinct);
  const rawExt = opts.ext ?? undefined;

  if (rawNnd && !getDialect(m.dialect).capabilities.nullsNotDistinct) {
    throw new EditError('当前方言不支持 NULLS NOT DISTINCT');
  }

  const fullElements: IndexElement[] = elements.map((e) => ({
    column: e.column ?? null,
    expr: e.expr != null && e.expr.trim() !== '' ? e.expr.trim() : null,
    desc: Boolean(e.desc),
    nullsFirst: e.nullsFirst ?? null,
    opclass: e.opclass != null && e.opclass.trim() !== '' ? e.opclass.trim() : null,
    collation: e.collation != null && e.collation.trim() !== '' ? e.collation.trim() : null,
  }));

  const elCols = fullElements.flatMap((e) => (e.column ? [e.column] : []));
  if (elCols.length) checkCols(m, table, elCols);
  if (include.length) {
    checkCols(m, table, include);
    if (m.dialect === 'mssql') {
      if (new Set(include).size !== include.length) throw new EditError('INCLUDE 列不能重复');
      const keyColSet = new Set(elCols);
      if (include.some((c) => keyColSet.has(c))) {
        throw new EditError('INCLUDE 列不能与索引键列重复');
      }
    }
  }
  for (const e of fullElements) if (e.expr) checkExprColumns(m, table, e.expr);
  if (where) checkExprColumns(m, table, where);

  let method = 'btree';
  let nullsNotDistinct = false;
  let ext: IndexExt | undefined;

  if (m.dialect === 'pg') {
    if (
      hasAnyKey(rawExt?.mysql as Record<string, unknown> | undefined) ||
      hasAnyKey(rawExt?.mssql as Record<string, unknown> | undefined)
    ) {
      throw new EditError('PostgreSQL 索引不支持其他方言扩展选项');
    }
    const methodRes = validatePgIndexMethod(opts.method);
    if (methodRes.error) throw new EditError(methodRes.error);
    method = methodRes.value;
    if (unique && !pgMethodSupportsUnique(method)) {
      throw new EditError(`PostgreSQL ${method} 索引不支持 UNIQUE`);
    }
    if (include.length > 0 && !pgMethodSupportsInclude(method)) {
      throw new EditError(`PostgreSQL ${method} 索引不支持 INCLUDE 覆盖列`);
    }
    nullsNotDistinct = rawNnd;
    const ordered = pgMethodSupportsOrder(method);
    for (const e of fullElements) {
      e.collation = parseCollationOrThrow('pg', e.collation);
      const opcRes = validatePgOpclass(e.opclass);
      if (opcRes.error) throw new EditError(opcRes.error);
      e.opclass = opcRes.value;
      if (!ordered) {
        e.desc = false;
        e.nullsFirst = null;
      } else if (e.nullsFirst !== null && e.nullsFirst === e.desc) {
        e.nullsFirst = null;
      }
    }
  } else if (m.dialect === 'mysql') {
    if (where !== null) throw new EditError('MySQL 不支持部分索引 WHERE 子句');
    if (include.length > 0) throw new EditError('MySQL 不支持 INCLUDE 覆盖列');
    if (hasAnyKey(rawExt?.mssql as Record<string, unknown> | undefined)) {
      throw new EditError('MySQL 索引不支持 SQL Server 扩展选项');
    }
    const typeRes = resolveMysqlIndexType(opts.method, rawExt?.mysql?.indexType);
    if (typeRes.error) throw new EditError(typeRes.error);
    const mysqlType = typeRes.value;
    if (unique && (mysqlType === 'FULLTEXT' || mysqlType === 'SPATIAL')) {
      throw new EditError(`MySQL ${mysqlType} 索引不支持 UNIQUE`);
    }
    for (const e of fullElements) {
      if (e.opclass !== null) throw new EditError('MySQL 索引不支持运算符类（opclass）');
      if (e.collation !== null) throw new EditError('MySQL 索引不支持元素级排序规则（collation）');
      if (e.nullsFirst !== null) throw new EditError('MySQL 索引不支持 NULLS FIRST / NULLS LAST');
      if (mysqlType === 'FULLTEXT' || mysqlType === 'SPATIAL') e.desc = false;
    }
    const rawLengths = rawExt?.mysql?.lengths;
    let normalizedLengths: (number | null)[] | undefined;
    if (rawLengths !== undefined) {
      for (const l of rawLengths) {
        if (l !== null && (!Number.isInteger(l) || l <= 0)) {
          throw new EditError('MySQL 索引前缀长度必须是正整数');
        }
      }
      const sliced = fullElements.map((e, i) => {
        const l = rawLengths[i] ?? null;
        if (l !== null) {
          if (!e.column) throw new EditError('MySQL 表达式索引元素不支持前缀长度');
          if (mysqlType === 'FULLTEXT' || mysqlType === 'SPATIAL') {
            throw new EditError(`MySQL ${mysqlType} 索引不支持前缀长度`);
          }
        }
        return l;
      });
      if (sliced.some((l) => l !== null)) normalizedLengths = sliced;
    }
    method = mysqlType.toLowerCase();
    const mysqlExt: NonNullable<IndexExt['mysql']> = {};
    if (mysqlType !== 'BTREE') mysqlExt.indexType = mysqlType;
    if (normalizedLengths) mysqlExt.lengths = normalizedLengths;
    ext = Object.keys(mysqlExt).length > 0 ? { mysql: mysqlExt } : undefined;
  } else if (m.dialect === 'sqlite') {
    const mTrim = opts.method?.trim().toLowerCase() ?? '';
    if (mTrim && mTrim !== 'btree') throw new EditError(`SQLite 不支持索引方法 ${opts.method}`);
    if (include.length > 0) throw new EditError('SQLite 不支持 INCLUDE 覆盖列');
    if (
      hasAnyKey(rawExt?.mysql as Record<string, unknown> | undefined) ||
      hasAnyKey(rawExt?.mssql as Record<string, unknown> | undefined)
    ) {
      throw new EditError('SQLite 索引不支持方言扩展选项');
    }
    for (const e of fullElements) {
      if (e.opclass !== null) throw new EditError('SQLite 索引不支持运算符类（opclass）');
      if (e.nullsFirst !== null) throw new EditError('SQLite 索引不支持 NULLS FIRST / NULLS LAST');
      e.collation = parseCollationOrThrow('sqlite', e.collation);
    }
  } else if (m.dialect === 'mssql') {
    const mTrim = opts.method?.trim().toLowerCase() ?? '';
    if (mTrim && mTrim !== 'btree') throw new EditError(`SQL Server 不支持索引方法 ${opts.method}`);
    if (hasAnyKey(rawExt?.mysql as Record<string, unknown> | undefined)) {
      throw new EditError('SQL Server 索引不支持 MySQL 扩展选项');
    }
    for (const e of fullElements) {
      if (e.expr !== null) {
        throw new EditError('SQL Server 不支持直接建表达式索引，请使用计算列建索引');
      }
      if (e.opclass !== null) throw new EditError('SQL Server 索引不支持运算符类（opclass）');
      if (e.collation !== null) throw new EditError('SQL Server 索引不支持元素级排序规则（collation）');
      if (e.nullsFirst !== null) throw new EditError('SQL Server 索引不支持 NULLS FIRST / NULLS LAST');
    }
    const clustered = rawExt?.mssql?.clustered === true;
    const ffRes = validateMssqlFillFactor(rawExt?.mssql?.fillFactor);
    if (ffRes.error) throw new EditError(ffRes.error);
    if (clustered) {
      if (include.length > 0) throw new EditError('SQL Server CLUSTERED 索引不支持 INCLUDE 覆盖列');
      if (where !== null) throw new EditError('SQL Server CLUSTERED 索引不支持 WHERE 过滤条件');
      if (hasOtherMssqlClustered(m, table, excludeIndexId ?? '')) {
        throw new EditError(`表 ${t.name} 已存在 CLUSTERED 主键、唯一约束或索引，每表最多允许 1 个`);
      }
    }
    const mssqlExt: NonNullable<IndexExt['mssql']> = {};
    if (clustered) mssqlExt.clustered = true;
    if (ffRes.value !== undefined) mssqlExt.fillFactor = ffRes.value;
    ext = Object.keys(mssqlExt).length > 0 ? { mssql: mssqlExt } : undefined;
  }

  const genIdxErr = checkGeneratedIndexError(m, table, fullElements, include, where);
  if (genIdxErr) throw new EditError(genIdxErr);
  if (unique && t.partitionBy !== null) {
    assertPartitionConstraintCompat(requiredUniquePartitionKeys(m, table), 'index', [], fullElements);
  }

  return {
    elements: fullElements,
    unique,
    method,
    include,
    where,
    nullsNotDistinct,
    ext,
  };
};

export const addIndex = (
  m: Model,
  table: string,
  elements: Partial<IndexElement>[],
  opts: Partial<Pick<Index, 'unique' | 'method' | 'include' | 'where' | 'nullsNotDistinct' | 'ext'>> & {
    name?: string;
  } = {},
  id = newId(),
): string => {
  const prepared = prepareIndexSpec(m, table, elements, opts);
  const explicitName = opts.name !== undefined ? opts.name : null;
  if (explicitName !== null) {
    assertIdent(m, explicitName, 'index');
  }
  const o: Index = {
    ...keyBase(table, id),
    kind: 'index',
    unique: prepared.unique,
    method: prepared.method,
    elements: prepared.elements,
    include: prepared.include,
    where: prepared.where,
    nullsNotDistinct: prepared.nullsNotDistinct,
    ...(prepared.ext ? { ext: prepared.ext } : {}),
  };
  m.objects[o.id] = o;
  if (explicitName !== null) {
    try {
      renameKey(m, o.id, explicitName);
    } catch (err) {
      delete m.objects[o.id];
      throw err;
    }
  } else {
    refreshDerivedNames(m, table);
  }
  return o.id;
};

/** 原子原地更新索引定义（元素、唯一性、方法、过滤条件、覆盖列、NULLS NOT DISTINCT 与方言扩展），保留显式名与注释 */
export const updateIndex = (m: Model, id: string, spec: IndexSpec): void => {
  const idx = get(m, id, 'index');
  const prepared = prepareIndexSpec(
    m,
    idx.parent,
    spec.elements,
    {
      unique: spec.unique,
      method: spec.method,
      include: spec.include,
      where: spec.where,
      nullsNotDistinct: spec.nullsNotDistinct,
      ext: spec.ext,
    },
    idx.id,
  );

  // 若旧索引支撑外键引用，且更新后不再满足当前方言的外键引用条件且表上无其他唯一键兜底，则拒绝以避免静默删外键或留悬空引用（P06）
  const blockingFk = findBlockingForeignKeyForIndexUpdate(m, idx, prepared);
  if (blockingFk) {
    throw new EditError(`该唯一索引正被外键 ${blockingFk.name} 引用，请先修改或删除对应外键`);
  }

  idx.unique = prepared.unique;
  idx.method = prepared.method;
  idx.elements = prepared.elements;
  idx.include = prepared.include;
  idx.where = prepared.where;
  idx.nullsNotDistinct = prepared.nullsNotDistinct;
  if (prepared.ext) idx.ext = prepared.ext;
  else delete idx.ext;

  if (idx.nameMode === 'derived') refreshDerivedNames(m, idx.parent);
};

/** 删约束或索引；删主键、唯一约束、唯一索引时，依赖它的外键（且无其他键支撑时）一并删除 */
export const dropKey = (m: Model, id: string) => {
  const o = get(m, id);
  if (!(
    o.kind === 'primaryKey' ||
    o.kind === 'unique' ||
    o.kind === 'foreignKey' ||
    o.kind === 'check' ||
    o.kind === 'index'
  ))
    throw new EditError('不是约束或索引');
  normalizePartitionFamily(m, o.parent);
  if (o.kind === 'primaryKey' && m.dialect === 'sqlite') {
    const t = get(m, o.parent, 'table');
    if (t.ext?.sqlite?.withoutRowid) {
      throw new EditError('WITHOUT ROWID 表不能删除主键，请先关闭 WITHOUT ROWID');
    }
    for (const cid of o.columns) {
      const col = find(m, cid);
      if (col?.kind === 'column' && col.ext?.sqlite?.autoincrement) clearSqliteAutoincrement(col);
    }
  }
  if (o.kind === 'primaryKey' || o.kind === 'unique' || o.kind === 'index') {
    const affected = affectedFkRefTables(m, o.parent);
    for (const fk of all(m, 'foreignKey')) {
      if (!affected.has(fk.refTable)) continue;
      const supported =
        o.kind === 'index'
          ? indexSupportsForeignKeyRef(m, o, fk.refColumns)
          : o.kind === 'unique'
            ? uniqueSupportsForeignKeyRef(m.dialect, o, fk.refColumns)
            : keyColumnsSupportForeignKeyRef(m.dialect, o.columns, fk.refColumns);
      if (supported && !hasOtherSupportingKeyForForeignKey(m, fk.refTable, fk.refColumns, o.id)) {
        delete m.objects[fk.id];
      }
    }
  }
  delete m.objects[id];
};

/** 给约束或索引起一个显式名字（之后不再跟着改名） */
export const renameKey = (m: Model, id: string, name: string) => {
  const o = get(m, id);
  if (!(
    o.kind === 'primaryKey' ||
    o.kind === 'unique' ||
    o.kind === 'foreignKey' ||
    o.kind === 'check' ||
    o.kind === 'index'
  ))
    throw new EditError('不是约束或索引');
  if (!supportsKeyExplicitName(m.dialect, o.kind)) {
    throw new EditError('MySQL 主键名固定为 PRIMARY，不支持自定义命名');
  }
  normalizePartitionFamily(m, o.parent);
  assertIdent(m, name, o.kind === 'index' ? 'index' : 'constraint');
  const rel = m.dialect === 'sqlite' ? o.kind === 'index' : o.kind !== 'check' && o.kind !== 'foreignKey';
  const con = o.kind !== 'index';
  if ((rel && relTaken(m, schemaOf(m, o.parent), name, id)) || (con && conTaken(m, o.parent, name, id)))
    throw new EditError(`名字 ${name} 已被占用`);
  o.name = name;
  o.nameMode = 'explicit';
};

/** 把名字恢复为自动推导 */
export const resetKeyName = (m: Model, id: string) => {
  const o = get(m, id);
  if (
    o.kind === 'primaryKey' ||
    o.kind === 'unique' ||
    o.kind === 'foreignKey' ||
    o.kind === 'check' ||
    o.kind === 'index'
  ) {
    if (!supportsKeyExplicitName(m.dialect, o.kind)) {
      throw new EditError('MySQL 主键名固定为 PRIMARY，不支持重置命名');
    }
    normalizePartitionFamily(m, o.parent);
    o.nameMode = 'derived';
    o.name = ''; // 清空当前名字，按推导规则重新取最小空位（稳定推导名只在输入变化或显式重置时重算）
    refreshDerivedNames(m, o.parent);
  }
};

export const setComment = (m: Model, id: string, comment: string | null) => {
  get(m, id).comment = comment;
};

export const findTable = (m: Model, schema: string, name: string): Table | undefined =>
  all(m, 'table').find((t) => t.name === name && find(m, t.parent)?.name === schema);
