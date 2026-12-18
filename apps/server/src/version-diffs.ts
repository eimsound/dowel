// 平台库 version_engine_diffs 读写与展示格式化（ADR 07 第 7 节：每版本每完整引擎版本号的增量读回差异）。
// 稀疏存储：差异为空（null 或无条目）时不写行并删除旧行；绝不改写不可变的 versions.model 或 verify_report。
import type { EngineVersionDiffSummary, StoredVerifyReport } from '@dowel/api';
import {
  deepEqual,
  inspectVersionEngineDiff,
  isVersionEngineDiffEmpty,
  type Model,
  type VersionEngineDiff,
} from '@dowel/core';
import type { Db } from '@dowel/engines';

import { inList } from './db.ts';
import { verifiedOnOf } from './envs.ts';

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
 * 惰性记录非本次主验证版本的引擎差异（父版本回滚采集 / 接入阶段既有平台版本采集）：
 * - 若 `(versionId, engineVersion)` 已有 diff 行：核对一致性，不一致记 `console.warn`，保留原记录不覆盖；
 * - 若无 diff 行但该版本已在 `engineVersion` 上通过验证：无行即代表**已验证零差异**，若新差异非空则记 `console.warn` 且绝不覆盖；
 * - 仅当尚未在 `engineVersion` 上验证且尚无 diff 行、且新差异非空时惰性插入，绝不修改 `versions.verify_report` / `verified_at`。
 */
const saveLazyVersionEngineDiff = async (
  tx: Db,
  o: {
    versionId: string;
    engineVersion: string;
    diff: VersionEngineDiff | null | undefined;
    recordedAt: string;
    verifiedOn: ReadonlySet<string>;
    warnMessage: string;
  },
): Promise<void> => {
  const normalized = o.diff && !isVersionEngineDiffEmpty(o.diff) ? o.diff : null;
  const [existing] = await tx.query<{ diff: VersionEngineDiff }>(
    'select diff from version_engine_diffs where version_id = $1 and engine_version = $2',
    [o.versionId, o.engineVersion],
  );
  if (existing) {
    const existingDiff = isVersionEngineDiffEmpty(existing.diff) ? null : existing.diff;
    if (!deepEqual(existingDiff, normalized)) {
      console.warn(o.warnMessage);
    }
    return;
  }
  if (o.verifiedOn.has(o.engineVersion)) {
    if (normalized) {
      console.warn(o.warnMessage);
    }
    return;
  }
  if (normalized) {
    await insertVersionEngineDiffIfAbsent(tx, o.versionId, o.engineVersion, normalized, o.recordedAt);
  }
};

/**
 * 双向采集（ADR 07 第 7 节）：
 * - `up` diff 写入 `(versionId, E)`（稀疏 upsert/删除）；
 * - 若有父版本 `parentId` 且本次验证了回滚（`checkDown`）：
 *   - 若 `(parentId, E)` 已有 diff 行，或 `parentId` 已在 `E` 上通过验证（无行即已验证零差异）→ 校验一致性，不一致时记 `console.warn`，绝不覆盖；
 *   - 仅当 `parentId` 尚未在 `E` 上通过验证且尚无 diff 行、且 `down` 非空 → 惰性插入（`on conflict do nothing`），绝不标记父版本已在 E 上通过验证。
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
  let parentVerifiedOn: ReadonlySet<string> = new Set();
  if (o.parentId && o.checkDown && o.diffsByEngine.size > 0) {
    const [parentRow] = await tx.query<{ verifyReport: StoredVerifyReport | null }>(
      'select verify_report as "verifyReport" from versions where id = $1',
      [o.parentId],
    );
    parentVerifiedOn = new Set(verifiedOnOf(parentRow?.verifyReport));
  }
  for (const [engineVersion, pair] of o.diffsByEngine) {
    await saveVersionEngineDiff(tx, o.versionId, engineVersion, pair.up, o.recordedAt);
    if (!o.parentId || !o.checkDown) continue;
    await saveLazyVersionEngineDiff(tx, {
      versionId: o.parentId,
      engineVersion,
      diff: pair.down,
      recordedAt: o.recordedAt,
      verifiedOn: parentVerifiedOn,
      warnMessage: `版本 ${o.versionId} 在 ${engineVersion} 上回滚得到的父版本 ${o.parentId} 读回差异与已记录状态不一致（保留原记录不覆盖）`,
    });
  }
};

/** 编辑冻结脚本清空验证记录时，一并清除该版本已记录的所有引擎差异行 */
export const deleteVersionEngineDiffs = async (tx: Db, versionId: string): Promise<void> => {
  await tx.query('delete from version_engine_diffs where version_id = $1', [versionId]);
};

/** 批量写入新恢复版本的引擎差异（接手 / 接入领先版本的新入库版本） */
export const saveCollectedVersionDiffs = async (
  tx: Db,
  diffsByVersion: Readonly<Record<string, Readonly<Record<string, VersionEngineDiff>>>>,
  recordedAt: string,
): Promise<void> => {
  for (const [versionId, byEngine] of Object.entries(diffsByVersion)) {
    for (const [engineVersion, diff] of Object.entries(byEngine)) {
      await saveVersionEngineDiff(tx, versionId, engineVersion, diff, recordedAt);
    }
  }
};

/**
 * 为平台中已存在的版本惰性补充收集到的引擎差异（如接入环境时目标库历史或回滚采集到的既有父版本差异）：
 * 遵守与双向采集相同的保护规则——绝不覆盖已有差异行、绝不覆写已验证的零差异、也绝不将既有版本标记为已在 `E` 上通过验证。
 */
export const saveExistingVersionCollectedDiffs = async (
  tx: Db,
  diffsByVersion: Readonly<Record<string, Readonly<Record<string, VersionEngineDiff | null>>>>,
  recordedAt: string,
): Promise<void> => {
  const versionIds = Object.keys(diffsByVersion);
  if (!versionIds.length) return;
  const rows = await tx.query<{ id: string; verifyReport: StoredVerifyReport | null }>(
    `select id, verify_report as "verifyReport" from versions where id in (${inList(versionIds)})`,
    versionIds,
  );
  const verifiedByVersion = new Map<string, Set<string>>();
  for (const r of rows) {
    verifiedByVersion.set(r.id, new Set(verifiedOnOf(r.verifyReport)));
  }
  for (const [versionId, byEngine] of Object.entries(diffsByVersion)) {
    const verifiedOn = verifiedByVersion.get(versionId);
    if (!verifiedOn) continue;
    for (const [engineVersion, diff] of Object.entries(byEngine)) {
      await saveLazyVersionEngineDiff(tx, {
        versionId,
        engineVersion,
        diff,
        recordedAt,
        verifiedOn,
        warnMessage: `接入环境时收集到的既有版本 ${versionId} 在 ${engineVersion} 上的读回差异与平台已记录状态不一致（保留原记录不覆盖）`,
      });
    }
  }
};
