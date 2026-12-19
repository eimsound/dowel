// 结构比较：把目标库读出来的快照和版本模型比（全面按 model.dialect 派发到 EngineAdapter）。
import {
  clonePlain,
  columnsOf,
  computeVersionEngineDiff,
  deepEqual,
  type Dialect,
  effectiveModel,
  engineFullVersion,
  getDialect,
  type Model,
  type Obj,
  type PlanOptions,
  plan,
  type VersionEngineDiff,
  verifiedForEngine,
} from '@dowel/core';
import {
  getEngine,
  ignoreDefaultPublicCommentSnap,
  reconcileIds,
  type Snapshot,
  type TargetSnapshot,
} from '@dowel/engines';

import type { ChainVersion, DiffItem } from './types.ts';

/** 差异列表最多保留多少项（完整数量另给 total） */
export const MAX_DIFF = 100;

export interface DiffResult {
  total: number;
  items: DiffItem[];
}

const SAME: DiffResult = { total: 0, items: [] };

/** 兼容直接传 PG Snapshot 或统一 TargetSnapshot */
const asTargetSnapshot = (snap: TargetSnapshot | Snapshot, dialect: Dialect): TargetSnapshot => {
  if ('dialect' in snap && 'payload' in snap) return snap;
  return {
    dialect,
    version: String(snap.version),
    versionNum: snap.version,
    payload: snap,
  };
};

/** 保留旧导出兼容既有 PG 单测 */
export const ignoreDefaultPublicComment = (snapshot: Snapshot, model: Model): Snapshot =>
  ignoreDefaultPublicCommentSnap(snapshot, model);

/**
 * 线上结构导入成模型，对象 ID 按名字沿用 `reference` 里的（reconcileIds），并做方言专属归一化。
 * 漂移检查、标记核对、拉取线上结构共用同一套规则。
 */
export const importLive = (snapshot: TargetSnapshot | Snapshot, reference: Model): Model => {
  const engine = getEngine(reference.dialect);
  const wrapped = asTargetSnapshot(snapshot, reference.dialect);
  const normalized = engine.normalizeLiveSnapshot(wrapped, reference);
  const imported = reconcileIds(reference, engine.importSnapshot(normalized));
  return engine.alignImportedLive ? engine.alignImportedLive(imported, reference, normalized) : imported;
};

/**
 * plan(from, to) 的差异（最多 MAX_DIFF 项，另给总数）；规划器报错时作为一项 `unresolvable`，不让调用方崩溃。
 */
export const planDiff = (from: Model, to: Model, opts?: PlanOptions): DiffResult => {
  try {
    const steps = plan(from, to, opts);
    if (!steps.length) return SAME;
    return {
      total: steps.length,
      items: steps.slice(0, MAX_DIFF).map((s) => ({ kind: s.kind, target: s.target, sql: s.sql })),
    };
  } catch (e) {
    return unresolvable(e);
  }
};

const unresolvable = (e: unknown): DiffResult => ({
  total: 1,
  items: [{ kind: 'unresolvable', target: '', sql: e instanceof Error ? e.message : String(e) }],
});

/** 读回比较的核心：线上结构导入成模型（importLive），再规划到版本模型（planDiff）。执行读回、漂移与闭环验证的读回核对共用 */
const compareLive = (
  snapshot: TargetSnapshot | Snapshot,
  model: Model,
): { diff: DiffResult; live: Model | null } => {
  try {
    const engine = getEngine(model.dialect);
    const wrapped = asTargetSnapshot(snapshot, model.dialect);
    const planOpts = engine.planOptionsForVersion?.(wrapped.versionNum);
    const live = importLive(wrapped, model);
    return { diff: planDiff(live, model, planOpts), live };
  } catch (e) {
    return { diff: unresolvable(e), live: null };
  }
};

/** 快照对应的数据库完整版本号（与验证记录、执行把关同一口径） */
export const snapshotEngineVersion = (snap: TargetSnapshot | Snapshot, dialect: Dialect): string | null => {
  const wrapped = asTargetSnapshot(snap, dialect);
  return engineFullVersion(dialect, { version: wrapped.version, versionNum: wrapped.versionNum });
};

/** 按目标库完整版本号叠加增量差异，得到该版本的有效模型（无差异记录时回退基准模型） */
export const versionModelForEngine = (
  v: Pick<ChainVersion, 'model' | 'engineDiffs'>,
  engineVersion: string | null | undefined,
): { model: Model; diff: VersionEngineDiff | null } => {
  const diff =
    engineVersion && v.engineDiffs && Object.hasOwn(v.engineDiffs, engineVersion)
      ? (v.engineDiffs[engineVersion] ?? null)
      : null;
  return { model: effectiveModel(v.model, diff), diff };
};

/**
 * 漂移 / 标记不一致时是否应提示“目标库可能刚升级过版本、请先在版本详情页重新验证”（ADR 07 第 7 节）：
 * 仅对需要外部影子库的方言、已知目标库完整版本号、该版本号下尚无差异记录且版本尚未在该完整版本号上验证通过时为 true。
 */
export const needsReverifyForEngine = (
  dialect: Dialect,
  v: Pick<ChainVersion, 'verifiedOn' | 'engineDiffs'>,
  engineVersion: string | null,
): engineVersion is string => {
  if (!getDialect(dialect).capabilities.requiresExternalShadow) return false;
  if (engineVersion === null) return false;
  if (v.engineDiffs && Object.hasOwn(v.engineDiffs, engineVersion)) return false;
  if (v.verifiedOn === undefined) return false;
  return !verifiedForEngine(dialect, v.verifiedOn, engineVersion);
};

export const REVERIFY_UPGRADE_HINT =
  '若目标库刚升级过数据库版本，请先在版本详情页对该版本重新验证以采集新版本的读回真相';

/** 线上结构 → 版本模型的差异；total = 0 表示相等 */
export const diffAgainst = (snapshot: TargetSnapshot | Snapshot, model: Model): DiffResult =>
  compareLive(snapshot, model).diff;

/**
 * 对齐仅属于画布/编辑态、不进入数据库结构比对的元数据（列顺序一致时的 `pos`、不透明对象的 `order`、
 * 推导名锁定标记 `*NameMode`），避免采集跨版本读回差异时混入与数据库无关的噪音字段。
 */
const alignLiveMetadata = (base: Model, live: Model): Model => {
  const out = clonePlain(live);
  for (const [id, liveObj] of Object.entries(out.objects)) {
    const baseObj = Object.hasOwn(base.objects, id) ? base.objects[id] : undefined;
    if (!baseObj || baseObj.kind !== liveObj.kind) continue;
    if ('nameMode' in baseObj && 'nameMode' in liveObj) {
      liveObj.nameMode = baseObj.nameMode;
    }
    if (baseObj.kind === 'opaque' && liveObj.kind === 'opaque') {
      liveObj.order = baseObj.order;
    }
    if (baseObj.kind === 'column' && liveObj.kind === 'column') {
      liveObj.notNullNameMode = baseObj.notNullNameMode;
      if (baseObj.identity && liveObj.identity) {
        liveObj.identity.sequenceNameMode = baseObj.identity.sequenceNameMode;
      }
      if (baseObj.ext?.mssql?.defaultNameMode !== undefined && liveObj.ext?.mssql) {
        liveObj.ext.mssql.defaultNameMode = baseObj.ext.mssql.defaultNameMode;
      }
    }
  }
  for (const [id, obj] of Object.entries(out.objects)) {
    if (obj.kind !== 'table' || !Object.hasOwn(base.objects, id) || base.objects[id]?.kind !== 'table') {
      continue;
    }
    const baseCols = columnsOf(base, id);
    const liveCols = columnsOf(out, id);
    if (baseCols.length === liveCols.length && baseCols.every((c, i) => c.id === liveCols[i]!.id)) {
      for (let i = 0; i < liveCols.length; i++) {
        liveCols[i]!.pos = baseCols[i]!.pos;
      }
    }
  }
  return out;
};

const buildCapturedDiff = (
  base: Model,
  live: Model,
  planOpts: PlanOptions | undefined,
): VersionEngineDiff | null => {
  const aligned = alignLiveMetadata(base, live);
  const diff = computeVersionEngineDiff(base, aligned);
  if (diff && planDiff(live, effectiveModel(base, diff), planOpts).total === 0) return diff;
  return computeVersionEngineDiff(base, live);
};

/**
 * 采集目标/影子库实测快照相对基准模型 `base` 的增量差异（ADR 07 第 7 节）：
 * - 若严格规划比对 `planDiff(live, base)` 本身已为 0（零结构差异），直接返回 `null`（零存储膨胀）；
 * - 否则剥离画布编辑元数据后计算增量差异，并保证 `planDiff(live, effectiveModel(base, diff))` 恒为 0。
 */
export const captureVersionEngineDiff = (
  snapshot: TargetSnapshot | Snapshot,
  base: Model,
): VersionEngineDiff | null => {
  const wrapped = asTargetSnapshot(snapshot, base.dialect);
  const planOpts = getEngine(base.dialect).planOptionsForVersion?.(wrapped.versionNum);
  const { diff, live } = compareLive(wrapped, base);
  if (!diff.total || !live) return null;
  return buildCapturedDiff(base, live, planOpts);
};

/** 读回核对里的一处写法差异：哪个对象的哪个属性，模型里存的值与数据库读回的值（非字符串按 JSON 显示；不存在为 null） */
export interface ReadbackDetail {
  object: string;
  property: string;
  modelValue: string | null;
  liveValue: string | null;
}

/** 读回核对的结果：和执行读回校验同一个比较（diffAgainst），差异时另给对象 / 属性级的明细（最多 MAX_DIFF 项） */
export interface ReadbackDiff extends DiffResult {
  details: ReadbackDetail[];
}

const objectName = (m: Model, id: string): string => {
  const parts: string[] = [];
  for (let o: Obj | undefined = m.objects[id], i = 0; o && i < 5; i++) {
    parts.unshift(o.name);
    o = 'parent' in o ? m.objects[o.parent] : undefined;
  }
  return parts.join('.') || id;
};

const shown = (v: unknown): string | null =>
  v === undefined || v === null ? null : typeof v === 'string' ? v : JSON.stringify(v);

/** 模型与读回模型（对象 ID 已按名字对齐）逐对象、逐属性的差异 */
const propertyDiffs = (model: Model, live: Model): ReadbackDetail[] => {
  const out: ReadbackDetail[] = [];
  const ids = [...new Set([...Object.keys(model.objects), ...Object.keys(live.objects)])];
  for (const id of ids) {
    if (out.length >= MAX_DIFF) break;
    const a = model.objects[id] as Record<string, unknown> | undefined;
    const b = live.objects[id] as Record<string, unknown> | undefined;
    if (!a || !b) {
      out.push({
        object: objectName(a ? model : live, id),
        property: 'kind',
        modelValue: shown(a?.kind),
        liveValue: shown(b?.kind),
      });
      continue;
    }
    for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])]) {
      if (key === 'id') continue;
      const isLegacyBool =
        (a.kind === 'unique' || a.kind === 'foreignKey') &&
        (key === 'deferrable' || key === 'initiallyDeferred');
      const av = isLegacyBool ? Boolean(a[key]) : a[key];
      const bv = isLegacyBool ? Boolean(b[key]) : b[key];
      if (deepEqual(av, bv)) continue;
      out.push({
        object: objectName(model, id),
        property: key,
        modelValue: shown(av),
        liveValue: shown(bv),
      });
      if (out.length >= MAX_DIFF) break;
    }
  }
  return out;
};

/**
 * 闭环验证的读回核对与增量差异采集（单趟 compareLive）：
 * - SQLite 保持严格零差异门禁（`readback.total > 0` 拒绝）；
 * - 外部影子库方言在闭环通过时将 `versionDiff` 如实记入 `version_engine_diffs`（无差异为 `null`）。
 */
export const readbackCheck = (
  snapshot: TargetSnapshot | Snapshot,
  model: Model,
): { readback: ReadbackDiff; versionDiff: VersionEngineDiff | null } => {
  const wrapped = asTargetSnapshot(snapshot, model.dialect);
  const planOpts = getEngine(model.dialect).planOptionsForVersion?.(wrapped.versionNum);
  const { diff, live } = compareLive(wrapped, model);
  if (!diff.total || !live) return { readback: { ...diff, details: [] }, versionDiff: null };
  return {
    readback: { ...diff, details: propertyDiffs(model, live) },
    versionDiff: buildCapturedDiff(model, live, planOpts),
  };
};

/**
 * 闭环验证的读回核对（ADR 0017 决定 2）：用执行读回校验的**同一个比较**（diffAgainst）判断读回的结构是否等于模型，
 * 不一致时附上对象 / 属性级明细（模型里的值 vs 数据库读回的值），便于用户把模型改成数据库的写法。不做任何容忍或自动修复。
 */
export const readbackDiff = (snapshot: TargetSnapshot | Snapshot, model: Model): ReadbackDiff =>
  readbackCheck(snapshot, model).readback;

export type FirstRunKind = 'baseline' | 'empty' | 'drift';

/** 第一次执行到某个库：判断它是基线、空库还是漂移（比较目标库完整版本的有效模型，ADR 07 第 7 节） */
export const classifyFirstRun = (
  snapshot: TargetSnapshot | Snapshot,
  first: ChainVersion,
  emptyModel: Model,
): {
  kind: FirstRunKind;
  diff: DiffResult;
  engineVersion: string | null;
  versionDiff: VersionEngineDiff | null;
} => {
  const engineVersion = snapshotEngineVersion(snapshot, first.model.dialect);
  const { model: expected, diff: versionDiff } = versionModelForEngine(first, engineVersion);
  const diff = diffAgainst(snapshot, expected);
  if (diff.total === 0) return { kind: 'baseline', diff, engineVersion, versionDiff };
  if (diffAgainst(snapshot, emptyModel).total === 0)
    return { kind: 'empty', diff, engineVersion, versionDiff };
  return { kind: 'drift', diff, engineVersion, versionDiff };
};

// ───── 修复脚本的风险提示 ─────

const DESTRUCTIVE_KINDS = new Set([
  'dropTable',
  'dropColumn',
  'dropSchema',
  'dropSequence',
  'dropEnum',
  'dropExtension',
  'dropOpaque',
  'dropIndex',
]);
const CONSTRAINT_KINDS = new Set(['dropForeignKey', 'dropPrimaryKey', 'dropUnique', 'dropCheck']);
const BENIGN_KINDS = new Set(['dropDefault', 'dropNotNull', 'dropIdentity']);
const CREATE_KINDS = new Set([
  'createTable',
  'createSchema',
  'createSequence',
  'createEnum',
  'createExtension',
  'createIndex',
  'createOpaque',
  'addColumn',
  'addPrimaryKey',
  'addUnique',
  'addCheck',
  'addForeignKey',
]);
const REWRITE_KINDS = new Set(['alterType', 'rebuildTable', 'setGeneratedExpression']);
const TEMP_NAME = /\b_dowel_tmp_\d+\b/;

const DESTRUCTIVE_SQL =
  /^\s*(?:DROP\s+(?:TABLE|SCHEMA|VIEW|MATERIALIZED\s+VIEW|SEQUENCE|TYPE|FUNCTION|PROCEDURE|AGGREGATE|DOMAIN|TRIGGER|POLICY|INDEX|EXTENSION)\b|ALTER\s+TABLE\b[^;]*?\bDROP\s+COLUMN\b)/i;
const CONSTRAINT_SQL = /^\s*ALTER\s+TABLE\b[^;]*?\bDROP\s+CONSTRAINT\b/i;
const REWRITE_SQL =
  /^\s*ALTER\s+TABLE\b[^;]*?\b(?:ALTER\s+COLUMN\b[^;]*?\b(?:TYPE|SET\s+EXPRESSION\s+AS)\b|(?:MODIFY|CHANGE)\s+COLUMN\b)/i;

export interface RepairRisks {
  drops: number;
  constraints: number;
  rewrites: number;
  rebuilds: number;
}

export const repairRisks = (items: DiffItem[]): RepairRisks => {
  const r: RepairRisks = { drops: 0, constraints: 0, rewrites: 0, rebuilds: 0 };
  const created = new Set(items.filter((s) => CREATE_KINDS.has(s.kind)).map((s) => s.target));
  for (const s of items) {
    if (s.kind === 'unresolvable' || BENIGN_KINDS.has(s.kind) || CREATE_KINDS.has(s.kind)) continue;
    const dropLike = DESTRUCTIVE_KINDS.has(s.kind) || CONSTRAINT_KINDS.has(s.kind);
    if (dropLike) {
      if (TEMP_NAME.test(s.sql)) continue;
      if (created.has(s.target)) r.rebuilds++;
      else if (CONSTRAINT_KINDS.has(s.kind)) r.constraints++;
      else r.drops++;
    } else if (REWRITE_KINDS.has(s.kind)) r.rewrites++;
    else if (DESTRUCTIVE_SQL.test(s.sql)) r.drops++;
    else if (CONSTRAINT_SQL.test(s.sql)) r.constraints++;
    else if (REWRITE_SQL.test(s.sql)) r.rewrites++;
  }
  return r;
};
