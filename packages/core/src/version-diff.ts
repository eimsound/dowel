// 按数据库完整版本号记录的增量读回差异（ADR 07 第 7 节 / Issue #201）：
// 相对版本冻结的基准模型（v.model）按稳定对象 ID 记录全部发生变化的字段值及对象级增删，
// 不设“可差异字段白名单”；平台库 `version_engine_diffs` 与目标库 `dowel.versions.version_diff` 共用同一结构。
import { z } from 'zod';

import { type Model, Obj, type Obj as ObjType } from './ir.ts';
import { clonePlain, deepEqual } from './json.ts';

/** 单个既有对象的字段级增量差异（键为对象属性名，不含 `id`） */
export const VersionEngineObjectDiff = z.object({
  /** 实测读回值与基准模型不同的字段（键名排序，值非 undefined） */
  set: z.record(z.string(), z.unknown()).optional(),
  /** 基准模型中存在（非 undefined）但在实测读回中缺失（undefined）的字段名（排序） */
  unset: z.array(z.string()).optional(),
});
export type VersionEngineObjectDiff = z.infer<typeof VersionEngineObjectDiff>;

/**
 * 某数据库完整版本号相对基准模型的增量差异：
 * - `patch`：两边都存在且 `kind` 相同的对象，仅记录变化字段；
 * - `added`：仅实测读回中存在（或同 ID 但 `kind` 变化）的完整对象；
 * - `removed`：仅基准模型中存在、实测读回中不存在的对象 ID（排序）。
 * 零差异时以 `null` 表示，不存空对象。
 */
export const VersionEngineDiff = z.object({
  patch: z.record(z.string(), VersionEngineObjectDiff).optional(),
  added: z.record(z.string(), Obj).optional(),
  removed: z.array(z.string()).optional(),
});
export type VersionEngineDiff = z.infer<typeof VersionEngineDiff>;

/** 面向展示的一处数据库版本差异明细 */
export interface VersionEngineDiffEntry {
  objectId: string;
  object: string;
  property: string;
  baseValue: string | null;
  actualValue: string | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * 存量历史模型可能缺失后期新增的布尔默认字段（如 Unique.deferrable / initiallyDeferred）；
 * 统一按缺省 false 参与差异计算，避免存量模型与规范读回产生虚假 patch/unset。
 */
const normalizeLegacyDefaultField = (
  kind: ObjType['kind'],
  key: string,
  val: unknown,
): { normalized: boolean; value: unknown } => {
  if ((kind === 'unique' || kind === 'foreignKey') && (key === 'deferrable' || key === 'initiallyDeferred')) {
    return { normalized: true, value: Boolean(val) };
  }
  return { normalized: false, value: val };
};

/** 差异是否为空（null / undefined 或三个分桶都为空） */
export const isVersionEngineDiffEmpty = (diff: VersionEngineDiff | null | undefined): boolean => {
  if (!diff) return true;
  if (diff.patch && Object.keys(diff.patch).length > 0) return false;
  if (diff.added && Object.keys(diff.added).length > 0) return false;
  if (diff.removed && diff.removed.length > 0) return false;
  return true;
};

/**
 * 计算 `actual` 相对 `base` 的最小增量差异（纯函数、确定性排序、无字段白名单、严格可逆）：
 * - 零差异返回 `null`；
 * - 否则返回稀疏 `VersionEngineDiff`，满足 `deepEqual(effectiveModel(base, diff).objects, actual.objects)`。
 */
export const computeVersionEngineDiff = (base: Model, actual: Model): VersionEngineDiff | null => {
  const patch: Record<string, VersionEngineObjectDiff> = {};
  const added: Record<string, ObjType> = {};
  const removed: string[] = [];

  const allIds = [...new Set([...Object.keys(base.objects), ...Object.keys(actual.objects)])].sort();

  for (const id of allIds) {
    const hasBase = Object.hasOwn(base.objects, id);
    const hasActual = Object.hasOwn(actual.objects, id);
    if (!hasBase && hasActual) {
      added[id] = clonePlain(actual.objects[id]!);
      continue;
    }
    if (hasBase && !hasActual) {
      removed.push(id);
      continue;
    }
    const baseObj = base.objects[id]!;
    const actualObj = actual.objects[id]!;
    if (baseObj.kind !== actualObj.kind) {
      added[id] = clonePlain(actualObj);
      continue;
    }
    const baseRec = baseObj as unknown as Record<string, unknown>;
    const actualRec = actualObj as unknown as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(baseRec), ...Object.keys(actualRec)])].sort();
    const set: Record<string, unknown> = {};
    const unset: string[] = [];
    for (const key of keys) {
      if (key === 'id') continue;
      const rawBv = Object.hasOwn(baseRec, key) ? baseRec[key] : undefined;
      const rawAv = Object.hasOwn(actualRec, key) ? actualRec[key] : undefined;
      const normB = normalizeLegacyDefaultField(baseObj.kind, key, rawBv);
      const normA = normalizeLegacyDefaultField(actualObj.kind, key, rawAv);
      if (normB.normalized) {
        if (normB.value === normA.value) continue;
        set[key] = normA.value;
        continue;
      }
      if (rawBv === undefined && rawAv === undefined) continue;
      if (rawAv === undefined) {
        unset.push(key);
      } else if (!deepEqual(rawBv, rawAv)) {
        set[key] = clonePlain(rawAv);
      }
    }
    if (Object.keys(set).length > 0 || unset.length > 0) {
      const entry: VersionEngineObjectDiff = {};
      if (Object.keys(set).length > 0) entry.set = set;
      if (unset.length > 0) entry.unset = unset;
      patch[id] = entry;
    }
  }

  const out: VersionEngineDiff = {};
  if (Object.keys(patch).length > 0) out.patch = patch;
  if (Object.keys(added).length > 0) out.added = added;
  if (removed.length > 0) out.removed = removed;
  return isVersionEngineDiffEmpty(out) ? null : out;
};

/**
 * 纯函数 `effectiveModel(base, diff)`：把增量差异叠加到基准模型上，不修改入参。
 * 差异为空时直接返回 `base`；非空时返回叠加后的新 `Model`。
 */
export const effectiveModel = (base: Model, diff: VersionEngineDiff | null | undefined): Model => {
  if (isVersionEngineDiffEmpty(diff)) return base;
  const objects: Record<string, ObjType> = { ...base.objects };
  if (diff!.removed) {
    for (const id of diff!.removed) {
      delete objects[id];
    }
  }
  if (diff!.patch) {
    for (const [id, p] of Object.entries(diff!.patch)) {
      if (!Object.hasOwn(objects, id)) continue;
      const next = clonePlain(objects[id]!) as unknown as Record<string, unknown>;
      if (p.unset) {
        for (const key of p.unset) {
          if (key === 'id') continue;
          delete next[key];
        }
      }
      if (p.set) {
        for (const [key, val] of Object.entries(p.set)) {
          if (key === 'id') continue;
          next[key] = clonePlain(val);
        }
      }
      objects[id] = next as unknown as ObjType;
    }
  }
  if (diff!.added) {
    for (const [id, obj] of Object.entries(diff!.added)) {
      objects[id] = clonePlain(obj);
    }
  }
  return {
    format: base.format,
    dialect: base.dialect,
    objects,
  };
};

const formatDiffValue = (v: unknown): string | null =>
  v === undefined || v === null ? null : typeof v === 'string' ? v : JSON.stringify(v);

const resolveObjectName = (base: Model, added: Record<string, ObjType> | undefined, id: string): string => {
  const lookup = (oid: string): ObjType | undefined => {
    if (added && Object.hasOwn(added, oid)) return added[oid];
    if (Object.hasOwn(base.objects, oid)) return base.objects[oid];
    return undefined;
  };
  const parts: string[] = [];
  for (let o = lookup(id), i = 0; o && i < 5; i++) {
    parts.unshift(o.name);
    o = 'parent' in o ? lookup(o.parent) : undefined;
  }
  return parts.join('.') || id;
};

/**
 * 展开增量差异为面向界面透明展示的对象 / 属性级明细（附完整总数与可选条数上限）。
 * 不依赖外部状态，供服务端版本详情 / 迁移预览验证与前端共用。
 */
export const inspectVersionEngineDiff = (
  base: Model,
  diff: VersionEngineDiff | null | undefined,
  limit = 100,
): { total: number; items: VersionEngineDiffEntry[] } => {
  if (isVersionEngineDiffEmpty(diff)) return { total: 0, items: [] };
  const items: VersionEngineDiffEntry[] = [];
  let total = 0;
  const push = (entry: VersionEngineDiffEntry) => {
    total++;
    if (items.length < limit) items.push(entry);
  };

  if (diff!.patch) {
    for (const id of Object.keys(diff!.patch).sort()) {
      const p = diff!.patch[id]!;
      const baseObj = Object.hasOwn(base.objects, id) ? base.objects[id] : undefined;
      const baseRec = isRecord(baseObj) ? (baseObj as Record<string, unknown>) : undefined;
      const objName = resolveObjectName(base, diff!.added, id);
      const propKeys = [...new Set([...(p.set ? Object.keys(p.set) : []), ...(p.unset ?? [])])].sort();
      for (const prop of propKeys) {
        const isUnset = p.unset?.includes(prop) === true && !(p.set && Object.hasOwn(p.set, prop));
        const baseVal = baseRec && Object.hasOwn(baseRec, prop) ? baseRec[prop] : undefined;
        const actualVal = isUnset ? undefined : p.set?.[prop];
        push({
          objectId: id,
          object: objName,
          property: prop,
          baseValue: formatDiffValue(baseVal),
          actualValue: formatDiffValue(actualVal),
        });
      }
    }
  }

  if (diff!.added) {
    for (const id of Object.keys(diff!.added).sort()) {
      const addedObj = diff!.added[id]!;
      const baseObj = Object.hasOwn(base.objects, id) ? base.objects[id] : undefined;
      push({
        objectId: id,
        object: resolveObjectName(base, diff!.added, id),
        property: 'kind',
        baseValue: baseObj ? formatDiffValue(baseObj.kind) : null,
        actualValue: formatDiffValue(addedObj.kind),
      });
    }
  }

  if (diff!.removed) {
    for (const id of [...diff!.removed].sort()) {
      const baseObj = Object.hasOwn(base.objects, id) ? base.objects[id] : undefined;
      push({
        objectId: id,
        object: resolveObjectName(base, diff!.added, id),
        property: 'kind',
        baseValue: baseObj ? formatDiffValue(baseObj.kind) : null,
        actualValue: null,
      });
    }
  }

  return { total, items };
};
