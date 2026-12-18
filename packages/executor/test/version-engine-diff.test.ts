import {
  addCheck,
  addColumn,
  computeVersionEngineDiff,
  createSchema,
  createTable,
  effectiveModel,
  emptyModel,
  type Model,
  plan,
  type VersionEngineDiff,
} from '@dowel/core';
import { getEngine, type HistoryVersionRow, openSqliteDb, stepsChecksum } from '@dowel/engines';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { PG_URL, useTestDb } from '../../../test/pg.ts';
import {
  type ChainVersion,
  checkDrift,
  execute,
  ExecutorError,
  importLive,
  markApplied,
  mergeHistories,
  REVERIFY_UPGRADE_HINT,
  readState,
  type TargetState,
  versionModelForEngine,
} from '../src/index.ts';

const basePgModel = (checkExpr = 'qty > 0'): Model => {
  const m = emptyModel('pg');
  createSchema(m, 'public', 's-pub');
  const t = createTable(m, 's-pub', 'items', 't-items');
  addColumn(m, t, { name: 'id', type: 'integer', notNull: true, id: 'c-id' });
  addColumn(m, t, { name: 'qty', type: 'integer', id: 'c-qty' });
  addCheck(m, t, checkExpr, 'k-qty');
  return m;
};

const makeHistoryRow = (
  versionId: string,
  number: number,
  model: Model,
  extra?: Partial<HistoryVersionRow>,
): HistoryVersionRow => {
  const upSteps = [{ sql: 'SELECT 1', transactional: true }];
  const downSteps = [{ sql: 'SELECT 1', transactional: true }];
  return {
    projectId: 'proj-1',
    versionId,
    number,
    parentId: null,
    name: `v${number}`,
    model,
    upSteps,
    downSteps,
    checksum: stepsChecksum(upSteps, downSteps),
    fingerprint: 'fp-1',
    publishedAt: '2026-01-01T00:00:00.000Z',
    publishedBy: null,
    scope: null,
    engineVersion: null,
    versionDiff: null,
    ...extra,
  };
};

const makeState = (versions: HistoryVersionRow[]): TargetState => ({
  historyExists: true,
  project: {
    projectId: 'proj-1',
    name: 'demo',
    instanceId: 'inst-1',
    claimedAt: '2026-01-01T00:00:00.000Z',
    claimedBy: null,
    previousInstanceId: null,
  },
  versions,
  runs: [],
  claims: [],
  current: versions.at(-1)?.versionId ?? null,
  unfinished: null,
  readbackFailure: null,
});

describe('多环境接手合并与 version_diff 聚合（ADR 02 第 2 节 / ADR 07 第 7 节）', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('多环境基准 model 严格一致但各自 engine_version / version_diff 不同时无冲突合并并聚合全部差异', () => {
    const base = basePgModel('qty > 0');
    const diff18: VersionEngineDiff = { patch: { 'k-qty': { set: { expr: '(qty > 0)' } } } };
    const diff17: VersionEngineDiff = { patch: { 'k-qty': { set: { expr: '((qty > 0))' } } } };

    const src15 = makeState([makeHistoryRow('v1', 1, base, { engineVersion: '15.8', versionDiff: null })]);
    const src17 = makeState([makeHistoryRow('v1', 1, base, { engineVersion: '17.2', versionDiff: diff17 })]);
    const src18 = makeState([makeHistoryRow('v1', 1, base, { engineVersion: '18.0', versionDiff: diff18 })]);

    const merged = mergeHistories([
      { name: 'env-15', state: src15 },
      { name: 'env-17', state: src17 },
      { name: 'env-18', state: src18 },
    ]);

    expect(merged.versions).toHaveLength(1);
    expect(merged.versions[0]!.model).toEqual(base);
    expect(merged.engineDiffs).toEqual({
      v1: {
        '17.2': diff17,
        '18.0': diff18,
      },
    });
  });

  test('多环境基准 model 被篡改时仍然按 history_conflict 拒绝（防篡改语义不变）', () => {
    const base = basePgModel('qty > 0');
    const tampered = basePgModel('qty >= 0');
    const srcA = makeState([makeHistoryRow('v1', 1, base, { engineVersion: '15.8', versionDiff: null })]);
    const srcB = makeState([makeHistoryRow('v1', 1, tampered, { engineVersion: '18.0', versionDiff: null })]);

    expect(() =>
      mergeHistories([
        { name: 'env-a', state: srcA },
        { name: 'env-b', state: srcB },
      ]),
    ).toThrowError(ExecutorError);
  });

  test('两环境在同一 (versionId, engineVersion) 上报告冲突的 version_diff 时记警告并丢弃该条历史差异', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const base = basePgModel('qty > 0');
    const diffA: VersionEngineDiff = { patch: { 'k-qty': { set: { expr: '(qty > 0)' } } } };
    const diffB: VersionEngineDiff = { patch: { 'k-qty': { set: { expr: '((qty > 0))' } } } };
    const diff17: VersionEngineDiff = { patch: { 'k-qty': { set: { expr: '(qty > 0)::bool' } } } };

    // 1. 两个非空 diff 冲突
    const merged1 = mergeHistories([
      {
        name: 'env-a',
        state: makeState([makeHistoryRow('v1', 1, base, { engineVersion: '18.0', versionDiff: diffA })]),
      },
      {
        name: 'env-b',
        state: makeState([makeHistoryRow('v1', 1, base, { engineVersion: '18.0', versionDiff: diffB })]),
      },
      {
        name: 'env-c',
        state: makeState([makeHistoryRow('v1', 1, base, { engineVersion: '17.2', versionDiff: diff17 })]),
      },
    ]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('冲突的读回差异'));
    expect(merged1.engineDiffs).toEqual({ v1: { '17.2': diff17 } });

    // 2. 非空 diff 与零差异 (null) 冲突，同样丢弃
    warnSpy.mockClear();
    const merged2 = mergeHistories([
      {
        name: 'env-a',
        state: makeState([makeHistoryRow('v1', 1, base, { engineVersion: '18.0', versionDiff: diffA })]),
      },
      {
        name: 'env-b',
        state: makeState([makeHistoryRow('v1', 1, base, { engineVersion: '18.0', versionDiff: null })]),
      },
    ]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('冲突的读回差异'));
    expect(merged2.engineDiffs).toEqual({});
  });

  test('versionModelForEngine 命中引擎差异时返回 effectiveModel，未命中时回退基准模型', () => {
    const base = basePgModel('qty > 0');
    const diff18: VersionEngineDiff = { patch: { 'k-qty': { set: { expr: '(qty > 0)' } } } };
    const v: Pick<ChainVersion, 'model' | 'engineDiffs'> = {
      model: base,
      engineDiffs: { '18.0': diff18 },
    };

    expect(versionModelForEngine(v, '18.0')).toEqual({
      model: effectiveModel(base, diff18),
      diff: diff18,
    });
    expect(versionModelForEngine(v, '15.8')).toEqual({ model: base, diff: null });
    expect(versionModelForEngine(v, null)).toEqual({ model: base, diff: null });
  });
});

describe.skipIf(!PG_URL)(
  'PG：execute / drift / mark 使用 effectiveModel 与原地升级回退提示（ADR 07 第 7 节 / ADR 02 第 2 节）',
  () => {
    const conn = useTestDb('exec_vdiff');

    test('有 engineDiffs 时执行零读回错误、历史表存基准 model + engine_version + version_diff、漂移与标记均零误报；原地升级未验证版本回退基准模型并附引导提示', async () => {
      const db = conn();
      const engine = getEngine('pg');
      const from = emptyModel('pg');
      createSchema(from, 'public', 's-pub');
      // 基准模型使用未加括号的 CHECK 写法，PG 实际读回会加括号
      const baseTo = basePgModel('qty>0');
      const up = plan(from, baseTo).map((s) => ({ sql: s.sql, transactional: s.transactional !== false }));
      const down = plan(baseTo, from).map((s) => ({ sql: s.sql, transactional: s.transactional !== false }));

      // 先在真实 PG 测出该版本的 engineVersion 与实际读回差异
      for (const s of up) await db.exec(s.sql);
      const actualSnap = await engine.readSnapshot(db, ['public']);
      const engineVersion = `${Math.floor(actualSnap.versionNum! / 10000)}.${actualSnap.versionNum! % 100}`;
      const liveModel = importLive(actualSnap, baseTo);
      const diff = computeVersionEngineDiff(baseTo, liveModel);
      expect(diff).not.toBeNull();
      // 清理回空库（含默认 public schema）
      await engine.resetShadow(db);
      await db.exec('CREATE SCHEMA IF NOT EXISTS public');

      const v1: ChainVersion = {
        id: 'v1',
        number: 1,
        parentId: null,
        name: 'init',
        model: baseTo,
        upSteps: up,
        downSteps: down,
        checksum: stepsChecksum(up, down),
        verified: true,
        verifiedOn: [engineVersion],
        engineDiffs: { [engineVersion]: diff! },
        publishedAt: '2026-01-01T00:00:00.000Z',
        publishedBy: null,
        scope: ['public'],
      };

      // 1. 执行：读回按 effectiveModel 零差异通过，且 dowel.versions 存基准 model + engine_version + version_diff
      const execRes = await execute({
        db,
        dialect: 'pg',
        projectId: 'p-vdiff',
        projectName: 'vdiff',
        instanceId: 'inst-1',
        chain: [v1],
        to: 'v1',
        executedBy: 'u1',
      });
      expect(execRes.current).toBe('v1');

      const state = await readState(db, 'p-vdiff', 'pg');
      expect(state.versions).toHaveLength(1);
      expect(state.versions[0]!.model).toEqual(baseTo);
      expect(state.versions[0]!.engineVersion).toBe(engineVersion);
      expect(state.versions[0]!.versionDiff).toEqual(diff);

      // 2. 漂移检测：按 effectiveModel 比对零漂移
      const driftOk = await checkDrift({ db, dialect: 'pg', projectId: 'p-vdiff', chain: [v1] });
      expect(driftOk.status).toBe('ok');

      // 3. 标记为已执行（在未写入历史但结构已就绪的库上标记到 v1）：
      //    先测有 engineDiffs 时按 effectiveModel 比对通过；再测原地升级未验证版本回退基准模型报 mark_mismatch + 引导提示
      const v2Same: ChainVersion = {
        ...v1,
        id: 'v2',
        number: 2,
        parentId: 'v1',
        name: 'v2-noop',
        upSteps: [],
        downSteps: [],
        checksum: stepsChecksum([], []),
      };
      const markOk = await markApplied({
        db,
        dialect: 'pg',
        projectId: 'p-vdiff',
        projectName: 'vdiff',
        instanceId: 'inst-1',
        chain: [v1, v2Same],
        to: 'v2',
        executedBy: 'u1',
        dryRun: true,
      });
      expect(markOk.plan.to.id).toBe('v2');

      // 4. 模拟目标库原地升级后（指纹因新版本读回变化）尚未在新版本重新验证：chain 里没有当前 engineVersion 的验证记录与 diff
      await db.query("update dowel.versions set fingerprint = 'pre-upgrade-fp' where version_id = 'v1'");
      const v1UnverifiedOnTarget: ChainVersion = {
        ...v1,
        verifiedOn: ['14.0'],
        engineDiffs: undefined,
      };
      const v2UnverifiedOnTarget: ChainVersion = {
        ...v2Same,
        verifiedOn: ['14.0'],
        engineDiffs: undefined,
      };
      const driftFallback = await checkDrift({
        db,
        dialect: 'pg',
        projectId: 'p-vdiff',
        chain: [v1UnverifiedOnTarget],
      });
      expect(driftFallback.status).toBe('drifted');
      if (driftFallback.status === 'drifted') {
        expect(driftFallback.unverifiedEngineVersion).toBe(engineVersion);
      }

      await expect(
        markApplied({
          db,
          dialect: 'pg',
          projectId: 'p-vdiff',
          projectName: 'vdiff',
          instanceId: 'inst-1',
          chain: [v1UnverifiedOnTarget, v2UnverifiedOnTarget],
          to: 'v2',
          executedBy: 'u1',
          dryRun: true,
        }),
      ).rejects.toSatisfy((e: unknown) => {
        return (
          e instanceof ExecutorError &&
          e.code === 'mark_mismatch' &&
          e.details.unverifiedEngineVersion === engineVersion &&
          e.message.includes(REVERIFY_UPGRADE_HINT)
        );
      });
    });
  },
);

describe('SQLite：execute 保持严格基准比对且历史表记录 engineVersion', () => {
  test('SQLite 执行后 dowel_versions 记录 engineVersion 且 versionDiff 为 null', async () => {
    const handle = openSqliteDb(':memory:');
    try {
      const from = emptyModel('sqlite');
      createSchema(from, 'main', 's-main');
      const to = structuredClone(from);
      const t = createTable(to, 's-main', 'items', 't-items');
      addColumn(to, t, { name: 'id', type: 'INTEGER', notNull: true, id: 'c-id' });
      const up = plan(from, to).map((s) => ({ sql: s.sql, transactional: s.transactional !== false }));
      const down = plan(to, from).map((s) => ({ sql: s.sql, transactional: s.transactional !== false }));

      const v1: ChainVersion = {
        id: 'v1',
        number: 1,
        parentId: null,
        name: 'init',
        model: to,
        upSteps: up,
        downSteps: down,
        checksum: stepsChecksum(up, down),
        verified: true,
        publishedAt: '2026-01-01T00:00:00.000Z',
        publishedBy: null,
        scope: null,
      };
      await execute({
        db: handle.db,
        dialect: 'sqlite',
        projectId: 'p-sq',
        projectName: 'sq',
        instanceId: 'inst-1',
        chain: [v1],
        to: 'v1',
        executedBy: 'u1',
      });
      const state = await readState(handle.db, 'p-sq', 'sqlite');
      expect(state.versions[0]!.engineVersion).toMatch(/^\d+\.\d+/);
      expect(state.versions[0]!.versionDiff).toBeNull();
    } finally {
      handle.close();
    }
  });
});
