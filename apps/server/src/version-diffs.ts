// 平台库 version_engine_diffs 读写与展示格式化（ADR 09：每版本每完整引擎版本号的增量读回差异）。
// 稀疏存储：差异为空（null 或无条目）时不写行并删除旧行；绝不改写不可变的 versions.model 或 verify_report。
import type { EngineVersionDiffSummary } from '@dowel/api';
import {
  deepEqual,
  inspectVersionEngineDiff,
  isVersionEngineDiffEmpty,
  type Model,
  type VersionEngineDiff,
} from '@dowel/core';
import type { Db } from '@dowel/engines';

import { inList } from './db.ts';

/** 单个数据库完整版本在接口响应中最多返回的差异明细条数 */
export const MAX_ENGINE_DIFF_ITEMS = 100;

export interface VersionEngineDiffRow {
  versionId: string;
  engineVersion: string;
  diff: VersionEngineDiff;
  recordedAt: string;
}

export interface CapturedEngineDiffPair {
  up: VersionEngineDiff | null;
  down: VersionEngineDiff | null;
}

const isoStr = (v: unknown): string =>
  v instanceof Date ? v.toISOString() : typeof v === 'string' ? v : new Date(0).toISOString();

/** 读取单个版本在全部引擎版本上记录的差异行（按 engine_version 升序） */
export const loadVersionEngineDiffRows = async (
  db: Db,
  versionId: string,
): Promise<VersionEngineDiffRow[]> => {
  const rows = await db.query<{
    versionId: string;
    engineVersion: string;
    diff: VersionEngineDiff;
    recordedAt: unknown;
  }>(
    `select version_id as "versionId", engine_version as "engineVersion", diff, recorded_at as "recordedAt"
       from version_engine_diffs
      where version_id = $1
      order by engine_version asc`,
    [versionId],
  );
  return rows
    .filter((r) => !isVersionEngineDiffEmpty(r.diff))
    .map((r) => ({
      versionId: r.versionId,
      engineVersion: r.engineVersion,
      diff: r.diff,
      recordedAt: isoStr(r.recordedAt),
    }));
};

/** 批量读取一批版本的引擎差异映射：versionId → engineVersion → VersionEngineDiff */
export const loadVersionEngineDiffsMap = async (
  db: Db,
  versionIds: readonly string[],
): Promise<Map<string, Record<string, VersionEngineDiff>>> => {
  const map = new Map<string, Record<string, VersionEngineDiff>>();
  if (!versionIds.length) return map;
  const rows = await db.query<{
    versionId: string;
    engineVersion: string;
    diff: VersionEngineDiff;
  }>(
    `select version_id as "versionId", engine_version as "engineVersion", diff
       from version_engine_diffs
      where version_id in (${inList(versionIds)})`,
    [...versionIds],
  );
  for (const r of rows) {
    if (isVersionEngineDiffEmpty(r.diff)) continue;
    let bucket = map.get(r.versionId);
    if (!bucket) {
      bucket = {};
      map.set(r.versionId, bucket);
    }
    bucket[r.engineVersion] = r.diff;
  }
  return map;
};

/** 把增量 diff 格式化为前端可透明展示的差异摘要列表（按 engineVersion 排序，跳过空 diff） */
export const formatEngineDiffs = (
  base: Model,
  entries: readonly { engineVersion: string; diff: VersionEngineDiff | null; recordedAt?: string }[],
): EngineVersionDiffSummary[] => {
  const out: EngineVersionDiffSummary[] = [];
  for (const entry of entries) {
    if (!entry.diff || isVersionEngineDiffEmpty(entry.diff)) continue;
    const inspected = inspectVersionEngineDiff(base, entry.diff, MAX_ENGINE_DIFF_ITEMS);
    if (!inspected.total) continue;
    out.push({
      engineVersion: entry.engineVersion,
      total: inspected.total,
      items: inspected.items,
      ...(entry.recordedAt ? { recordedAt: entry.recordedAt } : {}),
    });
  }
  out.sort((a, b) => a.engineVersion.localeCompare(b.engineVersion));
  return out;
};

/** 稀疏写入单个 (versionId, engineVersion) 的增量差异：空差异删旧行，非空 upsert */
export const saveVersionEngineDiff = async (
  tx: Db,
  versionId: string,
  engineVersion: string,
  diff: VersionEngineDiff | null | undefined,
  recordedAt: string,
): Promise<void> => {
  if (!diff || isVersionEngineDiffEmpty(diff)) {
    await tx.query('delete from version_engine_diffs where version_id = $1 and engine_version = $2', [
      versionId,
      engineVersion,
    ]);
    return;
  }
  await tx.query(
    `insert into version_engine_diffs (version_id, engine_version, diff, recorded_at)
     values ($1, $2, $3::text::jsonb, $4)
     on conflict (version_id, engine_version) do update
       set diff = excluded.diff, recorded_at = excluded.recorded_at`,
    [versionId, engineVersion, JSON.stringify(diff), recordedAt],
  );
};

/** 仅在尚无记录时惰性写入（绝不覆盖已有记录，也不改动 versions 的验证状态） */
export const insertVersionEngineDiffIfAbsent = async (
  tx: Db,
  versionId: string,
  engineVersion: string,
  diff: VersionEngineDiff | null | undefined,
  recordedAt: string,
): Promise<void> => {
  if (!diff || isVersionEngineDiffEmpty(diff)) return;
  await tx.query(
    `insert into version_engine_diffs (version_id, engine_version, diff, recorded_at)
     values ($1, $2, $3::text::jsonb, $4)
     on conflict (version_id, engine_version) do nothing`,
    [versionId, engineVersion, JSON.stringify(diff), recordedAt],
  );
};

/**
 * 双向采集（ADR 09 决定 3）：
 * - `up` diff 写入 `(versionId, E)`（稀疏 upsert/删除）；
 * - 若有父版本 `parentId` 且本次验证了回滚（`checkDown`）：
 *   - 若 `(parentId, E)` 已有 diff 行 → 校验一致性，不一致时记 `console.warn`，绝不覆盖；
 *   - 若 `(parentId, E)` 尚无 diff 行且 `down` 非空 → 惰性插入（`on conflict do nothing`），绝不标记父版本已在 E 上通过验证。
 */
export const saveBidirectionalVersionDiffs = async (
  tx: Db,
  o: {
    versionId: string;
    parentId: string | null;
    checkDown: boolean;
    diffsByEngine: ReadonlyMap<string, CapturedEngineDiffPair>;
    recordedAt: string;
  },
): Promise<void> => {
  for (const [engineVersion, pair] of o.diffsByEngine) {
    await saveVersionEngineDiff(tx, o.versionId, engineVersion, pair.up, o.recordedAt);
    if (!o.parentId || !o.checkDown) continue;
    const normalizedDown = pair.down && !isVersionEngineDiffEmpty(pair.down) ? pair.down : null;
    const [existing] = await tx.query<{ diff: VersionEngineDiff }>(
      'select diff from version_engine_diffs where version_id = $1 and engine_version = $2',
      [o.parentId, engineVersion],
    );
    if (existing) {
      if (!deepEqual(existing.diff, normalizedDown)) {
        console.warn(
          `版本 ${o.versionId} 在 ${engineVersion} 上回滚得到的父版本 ${o.parentId} 读回差异与已记录差异不一致（保留原记录不覆盖）`,
        );
      }
      continue;
    }
    if (normalizedDown) {
      await insertVersionEngineDiffIfAbsent(tx, o.parentId, engineVersion, normalizedDown, o.recordedAt);
    }
  }
};

/** 编辑冻结脚本清空验证记录时，一并清除该版本已记录的所有引擎差异行 */
export const deleteVersionEngineDiffs = async (tx: Db, versionId: string): Promise<void> => {
  await tx.query('delete from version_engine_diffs where version_id = $1', [versionId]);
};

/** 批量写入收集到的多版本差异（接手 / 接入领先版本） */
export const saveCollectedVersionDiffs = async (
  tx: Db,
  diffsByVersion: Readonly<Record<string, Readonly<Record<string, VersionEngineDiff>>>>,
  recordedAt: string,
  options?: { onlyIfAbsent?: boolean },
): Promise<void> => {
  for (const [versionId, byEngine] of Object.entries(diffsByVersion)) {
    for (const [engineVersion, diff] of Object.entries(byEngine)) {
      if (options?.onlyIfAbsent) {
        await insertVersionEngineDiffIfAbsent(tx, versionId, engineVersion, diff, recordedAt);
      } else {
        await saveVersionEngineDiff(tx, versionId, engineVersion, diff, recordedAt);
      }
    }
  }
};
