// ADR 07 第 7 节 / ADR 02 第 2、5 节（每版本读回真相）服务端集成测试：
// - version_engine_diffs 稀疏存储、外键级联删除、双向采集（含惰性写入父版本且绝不标父版本已验证、已有差异或已验证零差异冲突仅告警不覆盖）；
// - 同版本规范化自检 console.warn（仅发布时针对新增/修改对象，原地升级后未触碰对象与历史版本重新验证不误报，且不阻塞发布）；
// - 编辑冻结脚本清除 version_engine_diffs；
// - GET /versions/:vid 与 POST /verify 暴露中性可读 engineDiffs；
// - SQL Server Shadows.forProjectTarget 最低大版本优先（2019 < 2022 < 2025）；
// - 接手 / 接入 verifyVersionChain 多版本验证（含单影子库不可达降级跳过）、实测零差异覆盖历史差异、已有父版本差异保留。
import type {
  MigrationVerifyResponse,
  ProjectCreated,
  ProjectInfo,
  VersionCreated,
  VersionDetail,
  VersionVerifyResponse,
} from '@dowel/api';
import {
  addCheck,
  addColumn,
  all,
  createSchema,
  createTable,
  emptyModel,
  type Model,
  newId,
  plan,
  type VersionEngineDiff,
} from '@dowel/core';
import { type HistoryVersionRow, stepsChecksum } from '@dowel/engines';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';

import { createApp, openPlatformDb, type PlatformDb } from '../src/index.ts';
import { KeyedLimiter } from '../src/rate-limit.ts';
import { encrypt } from '../src/secrets.ts';
import {
  type Shadow,
  ShadowConfigChangedError,
  ShadowError,
  ShadowShuttingDownError,
  type ShadowVerifyReport,
} from '../src/shadow.ts';
import { Shadows } from '../src/shadows.ts';
import {
  collectExistingVersionDiffs,
  insertRestoredVersions,
  mergeCollectedEngineDiffs,
  TakeoverRejected,
  verifyVersionChain,
} from '../src/takeover.ts';
import { saveExistingVersionCollectedDiffs } from '../src/version-diffs.ts';
import { makeUser, PASSWORD } from './support.ts';

process.env.DOWEL_SECRET ??= 'test-secret-0123456789';

const makePassReport = (
  engineVersion: string,
  capturedDiffs?: { up: VersionEngineDiff | null; down: VersionEngineDiff | null },
): ShadowVerifyReport => ({
  ok: true,
  up: [],
  down: [],
  upDiff: [],
  downDiff: [],
  risks: [],
  error: null,
  engineVersion,
  ...(capturedDiffs ? { capturedDiffs } : {}),
});

describe('ADR 07 / ADR 02：version_engine_diffs、双向采集、编辑清理、多版本接手与 SQL Server 选影', () => {
  let pdb: PlatformDb;
  let created: ReturnType<typeof createApp>;
  let cookie = '';
  let groupId = '';

  const req = (method: string, url: string, body?: unknown) =>
    created.app.request(url, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  beforeAll(async () => {
    pdb = await openPlatformDb(':memory:');
    created = createApp(pdb, { connectionLimiter: new KeyedLimiter({ limit: 1000, windowMs: 60_000 }) });
    await makeUser(pdb, 'alice', { role: 'admin' });
    const login = await created.app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: PASSWORD }),
    });
    expect(login.status).toBe(200);
    cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
    const { groups } = (await (await req('GET', '/api/groups')).json()) as { groups: { id: string }[] };
    if (groups[0]) groupId = groups[0].id;
    else {
      const g = await req('POST', '/api/groups', { name: 'Team', slug: 'team' });
      groupId = ((await g.json()) as { id: string }).id;
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    created?.requests.stop();
    await created?.shadows.close();
    await pdb?.close();
  });

  const makePgProject = async (name: string) => {
    const res = await req('POST', '/api/projects', { name, groupId, dialect: 'pg' });
    expect(res.status).toBe(201);
    const pid = ((await res.json()) as ProjectCreated).id;
    const info = (await (await req('GET', `/api/projects/${pid}`)).json()) as ProjectInfo;
    return { pid, branch: info.branch };
  };

  const editModel = async (branch: string, fn: (m: Model) => void) => {
    const m = structuredClone((await created.rooms.model(branch)).model);
    fn(m);
    await created.rooms.replace(branch, 'alice', m, 'seed');
    // 同步推进内存与平台库里的黄金基线，避免测试中触发外部影子库 canonicalize
    await created.refresher.reset(branch, m);
    return m;
  };

  const mockShadow = (fn: (from: Model, to: Model) => ShadowVerifyReport): Shadow =>
    ({
      verifyScripts: async (from: Model, to: Model) => fn(from, to),
      verify: async (from: Model, to: Model) => fn(from, to),
      canonicalize: async () => [],
      importSql: async () => emptyModel('pg'),
      close: async () => {},
    }) as Shadow;

  test('稀疏存储 + 双向采集 + 透明展示 + 冲突告警不覆盖 + 编辑冻结脚本清除差异', async () => {
    const { pid, branch } = await makePgProject('bidir-diffs');
    let checkId = '';
    await editModel(branch, (m) => {
      const s = all(m, 'schema')[0]!.id;
      const t = createTable(m, s, 'orders', 't-orders');
      addColumn(m, t, { name: 'id', type: 'integer', notNull: true, id: 'c-id' });
      addColumn(m, t, { name: 'qty', type: 'integer', id: 'c-qty' });
      checkId = addCheck(m, t, 'qty > 0', 'k-qty');
    });

    // 1. 发布 v1：只在 PG 15.8 上验证且零差异 → 稀疏存储：version_engine_diffs 应无行
    vi.spyOn(created.shadows, 'forProjectEngineVersions').mockResolvedValueOnce({
      entries: [
        {
          engineVersion: '15.8',
          envId: 'e15',
          label: 'dev15',
          shadow: mockShadow(() => makePassReport('15.8', { up: null, down: null })),
        },
      ],
      skipped: [],
      environments: [{ id: 'e15', name: 'dev15', engineVersion: '15.8' }],
      identical: false,
      normalizationEngineVersion: '15.8',
    });

    const v1Res = await req('POST', `/api/projects/${pid}/versions`, { name: 'v1' });
    expect(v1Res.status).toBe(201);
    const v1 = (await v1Res.json()) as VersionCreated;
    expect(v1.verifiedOn).toEqual(['15.8']);
    expect(await pdb.query('select * from version_engine_diffs where version_id = $1', [v1.id])).toEqual([]);

    // 2. 编辑模型准备 v2，新增 PG 18.0 环境；在 15.8（零差异）和 18.0（up 与 down 均有差异）上预览验证 & 发布 v2
    await editModel(branch, (m) => {
      addColumn(m, 't-orders', { name: 'note', type: 'text', id: 'c-note' });
    });
    const diff18Up: VersionEngineDiff = {
      patch: { [checkId]: { set: { expr: '((qty > 0))' } } },
    };
    const diff18Down: VersionEngineDiff = {
      patch: { [checkId]: { set: { expr: '((qty > 0))' } } },
    };

    const twoVersionSelection = () => ({
      entries: [
        {
          engineVersion: '15.8',
          envId: 'e15',
          label: 'dev15',
          shadow: mockShadow(() => makePassReport('15.8', { up: null, down: null })),
        },
        {
          engineVersion: '18.0',
          envId: 'e18',
          label: 'prod18',
          shadow: mockShadow(() => makePassReport('18.0', { up: diff18Up, down: diff18Down })),
        },
      ],
      skipped: [],
      environments: [
        { id: 'e15', name: 'dev15', engineVersion: '15.8' },
        { id: 'e18', name: 'prod18', engineVersion: '18.0' },
      ],
      identical: false,
      normalizationEngineVersion: '15.8',
    });

    // 2a. POST /verify 返回可读的 engineDiffs
    vi.spyOn(created.shadows, 'forProjectEngineVersions').mockResolvedValueOnce(twoVersionSelection());
    const previewRes = await req('POST', `/api/projects/${pid}/verify`, { from: v1.id, to: 'head' });
    expect(previewRes.status).toBe(200);
    const preview = (await previewRes.json()) as MigrationVerifyResponse;
    expect(preview.ok).toBe(true);
    expect(preview.engineDiffs).toEqual([
      {
        engineVersion: '18.0',
        total: 1,
        items: [
          expect.objectContaining({
            property: 'expr',
            baseValue: 'qty > 0',
            actualValue: '((qty > 0))',
          }),
        ],
      },
    ]);

    // 2b. 发布 v2：写入 (v2, 18.0)，且惰性写入 (v1, 18.0) 但绝不把 18.0 加入 v1.verifiedOn
    vi.spyOn(created.shadows, 'forProjectEngineVersions').mockResolvedValueOnce(twoVersionSelection());
    const v2Res = await req('POST', `/api/projects/${pid}/versions`, { name: 'v2' });
    expect(v2Res.status).toBe(201);
    const v2 = (await v2Res.json()) as VersionCreated;
    expect(v2.verifiedOn).toEqual(['15.8', '18.0']);

    const v2Detail = (await (
      await req('GET', `/api/projects/${pid}/versions/${v2.id}`)
    ).json()) as VersionDetail;
    expect(v2Detail.engineDiffs).toEqual([
      expect.objectContaining({
        engineVersion: '18.0',
        total: 1,
        items: [
          expect.objectContaining({ property: 'expr', baseValue: 'qty > 0', actualValue: '((qty > 0))' }),
        ],
      }),
    ]);

    // v1 惰性获得了 18.0 的 diff，但 verifiedOn 仍是 ['15.8']（绝不标已验证！）
    const v1Detail = (await (
      await req('GET', `/api/projects/${pid}/versions/${v1.id}`)
    ).json()) as VersionDetail;
    expect(v1Detail.verifiedOn).toEqual(['15.8']);
    expect(v1Detail.engineDiffs).toEqual([
      expect.objectContaining({
        engineVersion: '18.0',
        total: 1,
      }),
    ]);

    // 3. 重新验证 v2 时若 (v1, 18.0) 已有行且本次 down diff 不一致 → 记 console.warn 且保留原行不覆盖
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const conflictingDown: VersionEngineDiff = {
      patch: { [checkId]: { set: { expr: '(((qty > 0)))' } } },
    };
    vi.spyOn(created.shadows, 'forProjectEngineVersions').mockResolvedValueOnce({
      entries: [
        {
          engineVersion: '18.0',
          envId: 'e18',
          label: 'prod18',
          shadow: mockShadow(() => makePassReport('18.0', { up: diff18Up, down: conflictingDown })),
        },
      ],
      skipped: [],
      environments: [{ id: 'e18', name: 'prod18', engineVersion: '18.0' }],
      identical: false,
      normalizationEngineVersion: '15.8',
    });
    const revRes = await req('POST', `/api/projects/${pid}/versions/${v2.id}/verify`, {});
    expect(revRes.status).toBe(200);
    const revBody = (await revRes.json()) as VersionVerifyResponse;
    expect(revBody.engineDiffs).toHaveLength(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('回滚得到的父版本'));

    const [v1Row] = await pdb.query<{ diff: VersionEngineDiff }>(
      'select diff from version_engine_diffs where version_id = $1 and engine_version = $2',
      [v1.id, '18.0'],
    );
    expect(v1Row!.diff).toEqual(diff18Down);

    // 4. 编辑链尾未执行版本 v2 的冻结脚本 → 清空验证记录的同时清空 version_engine_diffs
    const editRes = await req('PATCH', `/api/projects/${pid}/versions/${v2.id}/steps`, {
      up: [{ sql: 'ALTER TABLE "public"."orders" ADD COLUMN "note" text /* edited */', transactional: true }],
      down: [{ sql: 'ALTER TABLE "public"."orders" DROP COLUMN "note"', transactional: true }],
    });
    expect(editRes.status).toBe(200);
    const editedDetail = (await editRes.json()) as VersionDetail;
    expect(editedDetail.verifiedAt).toBeNull();
    expect(editedDetail.engineDiffs).toBeUndefined();
    expect(await pdb.query('select * from version_engine_diffs where version_id = $1', [v2.id])).toEqual([]);
  });

  test('同版本规范化自检告警：仅发布新增/修改对象时告警，原地升级后未触碰历史对象与历史重检不误报', async () => {
    const { pid, branch } = await makePgProject('same-ver-warn');
    let legacyCheckId = '';
    await editModel(branch, (m) => {
      const s = all(m, 'schema')[0]!.id;
      const t = createTable(m, s, 'logs', 't-logs');
      addColumn(m, t, { name: 'id', type: 'integer', notNull: true, id: 'c-id' });
      legacyCheckId = addCheck(m, t, 'id > 0', 'k-id');
    });

    // 1. 首次发布 v1：新增的 k-id 在规范化同版本 16.4 上出现非空 diff → 记 console.warn 且不阻塞发布
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const unexpectedDiff: VersionEngineDiff = {
      patch: { [legacyCheckId]: { set: { expr: '(id > 0)' } } },
    };
    vi.spyOn(created.shadows, 'forProjectEngineVersions').mockResolvedValueOnce({
      entries: [
        {
          engineVersion: '16.4',
          envId: 'e16',
          label: 'dev16',
          shadow: mockShadow(() => makePassReport('16.4', { up: unexpectedDiff, down: null })),
        },
      ],
      skipped: [],
      environments: [{ id: 'e16', name: 'dev16', engineVersion: '16.4' }],
      identical: false,
      normalizationEngineVersion: '16.4',
    });

    const pubRes = await req('POST', `/api/projects/${pid}/versions`, { name: 'v1' });
    expect(pubRes.status).toBe(201);
    const v1 = (await pubRes.json()) as VersionCreated;
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('同版本读回自检发现非空差异'),
      expect.any(String),
    );

    // 2. 模拟原地升级到 PG 18.0（normalizationEngineVersion 变为 '18.0'）：
    //    2a. 重新验证历史版本 v1 在 18.0 上出现历史对象 k-id 的 diff → 不触发规范化自检误报
    warnSpy.mockClear();
    const legacy18Diff: VersionEngineDiff = {
      patch: { [legacyCheckId]: { set: { expr: '((id > 0))' } } },
    };
    vi.spyOn(created.shadows, 'forProjectEngineVersions').mockResolvedValueOnce({
      entries: [
        {
          engineVersion: '18.0',
          envId: 'e18',
          label: 'prod18',
          shadow: mockShadow(() => makePassReport('18.0', { up: legacy18Diff, down: null })),
        },
      ],
      skipped: [],
      environments: [{ id: 'e18', name: 'prod18', engineVersion: '18.0' }],
      identical: false,
      normalizationEngineVersion: '18.0',
    });
    const revRes = await req('POST', `/api/projects/${pid}/versions/${v1.id}/verify`, {});
    expect(revRes.status).toBe(200);
    expect(warnSpy).not.toHaveBeenCalled();

    //    2b. 发布 v2 只新增无关列 note，未触碰历史对象 k-id：18.0 仍返回 k-id 的 diff → 不触发误报，且 diff 照常持久化
    await editModel(branch, (m) => {
      addColumn(m, 't-logs', { name: 'note', type: 'text', id: 'c-note' });
    });
    vi.spyOn(created.shadows, 'forProjectEngineVersions').mockResolvedValueOnce({
      entries: [
        {
          engineVersion: '18.0',
          envId: 'e18',
          label: 'prod18',
          shadow: mockShadow(() => makePassReport('18.0', { up: legacy18Diff, down: legacy18Diff })),
        },
      ],
      skipped: [],
      environments: [{ id: 'e18', name: 'prod18', engineVersion: '18.0' }],
      identical: false,
      normalizationEngineVersion: '18.0',
    });
    const v2Res = await req('POST', `/api/projects/${pid}/versions`, { name: 'v2' });
    expect(v2Res.status).toBe(201);
    const v2 = (await v2Res.json()) as VersionCreated;
    expect(warnSpy).not.toHaveBeenCalled();
    const v2Detail = (await (
      await req('GET', `/api/projects/${pid}/versions/${v2.id}`)
    ).json()) as VersionDetail;
    expect(v2Detail.engineDiffs).toHaveLength(1);

    //    2c. 发布 v3 新增约束 k-new，18.0 同时返回未触碰对象 k-id 与新增对象 k-new 的 diff → 仅针对新增对象告警
    let newCheckId = '';
    await editModel(branch, (m) => {
      newCheckId = addCheck(m, 't-logs', "note <> ''", 'k-note');
    });
    const mixed18Diff: VersionEngineDiff = {
      patch: {
        [legacyCheckId]: { set: { expr: '((id > 0))' } },
        [newCheckId]: { set: { expr: "(note <> ''::text)" } },
      },
    };
    vi.spyOn(created.shadows, 'forProjectEngineVersions').mockResolvedValueOnce({
      entries: [
        {
          engineVersion: '18.0',
          envId: 'e18',
          label: 'prod18',
          shadow: mockShadow(() => makePassReport('18.0', { up: mixed18Diff, down: legacy18Diff })),
        },
      ],
      skipped: [],
      environments: [{ id: 'e18', name: 'prod18', engineVersion: '18.0' }],
      identical: false,
      normalizationEngineVersion: '18.0',
    });
    const v3Res = await req('POST', `/api/projects/${pid}/versions`, { name: 'v3' });
    expect(v3Res.status).toBe(201);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('同版本读回自检发现非空差异'),
      expect.stringContaining(newCheckId),
    );
    expect(warnSpy.mock.calls[0]![1]).not.toContain(legacyCheckId);
  });

  test('父版本已在 E 上验证为零差异时，子版本发布回滚出现冲突 down diff 须告警并保留零差异（绝不静默覆盖）', async () => {
    const { pid, branch } = await makePgProject('verified-zero-guard');
    let checkId = '';
    await editModel(branch, (m) => {
      const s = all(m, 'schema')[0]!.id;
      const t = createTable(m, s, 'accounts', 't-acc');
      addColumn(m, t, { name: 'id', type: 'integer', notNull: true, id: 'c-id' });
      checkId = addCheck(m, t, 'id > 0', 'k-acc');
    });

    // v1 在 15.8 上验证通过且零差异（version_engine_diffs 无行）
    vi.spyOn(created.shadows, 'forProjectEngineVersions').mockResolvedValueOnce({
      entries: [
        {
          engineVersion: '15.8',
          envId: 'e15',
          label: 'dev15',
          shadow: mockShadow(() => makePassReport('15.8', { up: null, down: null })),
        },
      ],
      skipped: [],
      environments: [{ id: 'e15', name: 'dev15', engineVersion: '15.8' }],
      identical: false,
      normalizationEngineVersion: '15.8',
    });
    const v1Res = await req('POST', `/api/projects/${pid}/versions`, { name: 'v1' });
    expect(v1Res.status).toBe(201);
    const v1 = (await v1Res.json()) as VersionCreated;

    // 发布 v2 时，15.8 返回了针对 v1 的非空冲突 down diff → 必须告警并保留 v1 在 15.8 的已验证零差异
    await editModel(branch, (m) => {
      addColumn(m, 't-acc', { name: 'bio', type: 'text', id: 'c-bio' });
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const conflictingDown: VersionEngineDiff = {
      patch: { [checkId]: { set: { expr: '((id > 0))' } } },
    };
    vi.spyOn(created.shadows, 'forProjectEngineVersions').mockResolvedValueOnce({
      entries: [
        {
          engineVersion: '15.8',
          envId: 'e15',
          label: 'dev15',
          shadow: mockShadow(() => makePassReport('15.8', { up: null, down: conflictingDown })),
        },
      ],
      skipped: [],
      environments: [{ id: 'e15', name: 'dev15', engineVersion: '15.8' }],
      identical: false,
      normalizationEngineVersion: '15.8',
    });
    const v2Res = await req('POST', `/api/projects/${pid}/versions`, { name: 'v2' });
    expect(v2Res.status).toBe(201);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('回滚得到的父版本'));
    // (v1, '15.8') 不得被静默写入冲突 diff
    expect(
      await pdb.query('select * from version_engine_diffs where version_id = $1 and engine_version = $2', [
        v1.id,
        '15.8',
      ]),
    ).toEqual([]);
  });

  test('SQL Server：Shadows.forProjectTarget 按最低大版本优先（2019 < 2022 < 2025），不可用时顺延', async () => {
    const res = await req('POST', '/api/projects', { name: 'mssql-matrix', groupId, dialect: 'mssql' });
    expect(res.status).toBe(201);
    const pid = ((await res.json()) as ProjectCreated).id;

    // 插入三个 SQL Server 环境：2025（170000）、2022（160000）、2019（150000）
    const e2025 = newId();
    const e2022 = newId();
    const e2019 = newId();
    const insertEnv = (
      id: string,
      name: string,
      ver: string,
      num: number,
      prod = false,
      shadowUrl?: string,
    ) =>
      pdb.query(
        `insert into environments (id, project_id, name, url_enc, production, allow_same_instance, shadow_url_enc, engine_version, engine_version_num)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          id,
          pid,
          name,
          encrypt(`mssql://sa:pw@localhost/${name}`),
          prod,
          false,
          shadowUrl ? encrypt(shadowUrl) : null,
          ver,
          num,
        ],
      );
    await insertEnv(e2025, 'sql2025', '17.0.1000.7', 170000, false, 'mssql://sa:pw@localhost/s2025');
    await insertEnv(e2022, 'sql2022', '16.0.4175.1', 160000, false);
    await insertEnv(e2019, 'sql2019', '15.0.4415.2', 150000, false);

    const s = new Shadows(pdb);
    const picked: string[] = [];
    vi.spyOn(Shadows.prototype, 'forProject').mockImplementation(async (_p, eid) => {
      picked.push(eid!);
      return { shadow: mockShadow(() => makePassReport('15.0.4415.2')), label: eid! };
    });

    const chosen = await s.forProjectTarget(pid);
    expect(chosen.label).toBe(e2019);
    // 命中 2019 即立即返回，不为 2022 / 2025 建连
    expect(picked).toEqual([e2019]);

    // 将 2019 设为不允许同实例的生产环境后，选影自动回退到 2022（仍低于 2025）
    await pdb.query('update environments set production = $2 where id = $1', [e2019, true]);
    picked.length = 0;
    vi.spyOn(Shadows.prototype, 'forProject').mockImplementation(async (_p, eid) => {
      picked.push(eid!);
      if (eid === e2019) {
        const { ShadowError } = await import('../src/shadow.ts');
        throw new ShadowError('生产环境不允许同实例影子库', { preConnect: true });
      }
      return { shadow: mockShadow(() => makePassReport('16.0.4175.1')), label: eid! };
    });
    const chosen2 = await s.forProjectTarget(pid);
    expect(chosen2.label).toBe(e2022);
    expect(picked).toEqual([e2019, e2022]);
    await s.close();
  });

  test('多版本接手 verifyVersionChain：逐完整版本验证、合并 records、采集并合并目标历史与影子库差异', async () => {
    const { pid, branch } = await makePgProject('multi-takeover');
    const empty = emptyModel('pg');
    createSchema(empty, 'public', 's-pub');
    const v1Model = structuredClone(empty);
    const t = createTable(v1Model, 's-pub', 'items', 't-items');
    addColumn(v1Model, t, { name: 'id', type: 'integer', notNull: true, id: 'c-id' });
    addCheck(v1Model, t, 'id > 0', 'k-id');
    const up = plan(empty, v1Model).map((st) => ({ sql: st.sql, transactional: st.transactional !== false }));
    const down = plan(v1Model, empty).map((st) => ({
      sql: st.sql,
      transactional: st.transactional !== false,
    }));

    const row: HistoryVersionRow = {
      projectId: pid,
      versionId: newId(),
      number: 1,
      parentId: null,
      name: 'v1',
      model: v1Model,
      upSteps: up,
      downSteps: down,
      checksum: stepsChecksum(up, down),
      fingerprint: 'fp-1',
      publishedAt: '2026-01-01T00:00:00.000Z',
      publishedBy: null,
      scope: ['public'],
      engineVersion: '16.4',
      versionDiff: { patch: { 'k-id': { set: { expr: '((id > 0))' } } } },
    };

    const diff18: VersionEngineDiff = { patch: { 'k-id': { set: { expr: '(id > 0)' } } } };
    const result = await verifyVersionChain({
      targets: [
        {
          shadow: mockShadow(() => makePassReport('15.8', { up: null, down: null })),
          shadowLabel: 'env15',
          engineVersion: '15.8',
        },
        {
          shadow: mockShadow(() => makePassReport('18.0', { up: diff18, down: null })),
          shadowLabel: 'env18',
          engineVersion: '18.0',
        },
      ],
      versions: [row],
    });

    const rep = result.reports.get(row.versionId)!;
    expect(rep.ok).toBe(true);
    expect(rep.records?.map((r) => r.engineVersion)).toEqual(['15.8', '18.0']);
    expect(result.engineDiffs).toEqual({ [row.versionId]: { '15.8': null, '18.0': diff18 } });

    const historyDiffs = { [row.versionId]: { '16.4': row.versionDiff! } };
    const combined = mergeCollectedEngineDiffs(historyDiffs, result.engineDiffs);

    await pdb.transaction(async (tx) => {
      await insertRestoredVersions(tx, {
        pid,
        branch,
        versions: [row],
        verifiedReports: result.reports,
        engineDiffs: combined,
      });
    });

    const savedRows = await pdb.query<{ engine_version: string; diff: VersionEngineDiff }>(
      'select engine_version, diff from version_engine_diffs where version_id = $1 order by engine_version',
      [row.versionId],
    );
    expect(savedRows).toEqual([
      { engine_version: '16.4', diff: row.versionDiff },
      { engine_version: '18.0', diff: diff18 },
    ]);
  });

  test('影子库实测零差异（null）显式清除目标库历史里过时或被篡改的差异', () => {
    const stale18: VersionEngineDiff = { patch: { 'k-id': { set: { expr: '((tampered))' } } } };
    const hist16: VersionEngineDiff = { patch: { 'k-id': { set: { expr: '(id > 0)' } } } };
    const merged = mergeCollectedEngineDiffs(
      { v1: { '16.4': hist16, '18.0': stale18 } },
      { v1: { '18.0': null } },
    );
    // 18.0 经影子库实测为零差异，篡改历史被清除；未验证的 16.4 历史差异继续保留
    expect(merged).toEqual({ v1: { '16.4': hist16 } });

    // 若唯一历史条目都被实测零差异清除，整个版本键也不留空对象
    const mergedAllCleared = mergeCollectedEngineDiffs({ v1: { '18.0': stale18 } }, { v1: { '18.0': null } });
    expect(mergedAllCleared).toEqual({});
  });

  test('verifyVersionChain：同批已验证零差异的父版本不被子版本冲突 down diff 覆盖，且单影子库不可达时跳过继续验证其余版本', async () => {
    const { pid } = await makePgProject('chain-guard-and-resilience');
    const empty = emptyModel('pg');
    createSchema(empty, 'public', 's-pub');
    const v1Model = structuredClone(empty);
    const t = createTable(v1Model, 's-pub', 'items', 't-items');
    addColumn(v1Model, t, { name: 'id', type: 'integer', notNull: true, id: 'c-id' });
    addCheck(v1Model, t, 'id > 0', 'k-id');

    const v2Model = structuredClone(v1Model);
    addColumn(v2Model, 't-items', { name: 'note', type: 'text', id: 'c-note' });

    const mkSteps = (a: Model, b: Model) => ({
      up: plan(a, b).map((st) => ({ sql: st.sql, transactional: st.transactional !== false })),
      down: plan(b, a).map((st) => ({ sql: st.sql, transactional: st.transactional !== false })),
    });
    const s1 = mkSteps(empty, v1Model);
    const s2 = mkSteps(v1Model, v2Model);
    const v1Row: HistoryVersionRow = {
      projectId: pid,
      versionId: newId(),
      number: 1,
      parentId: null,
      name: 'v1',
      model: v1Model,
      upSteps: s1.up,
      downSteps: s1.down,
      checksum: stepsChecksum(s1.up, s1.down),
      fingerprint: 'fp-1',
      publishedAt: '2026-01-01T00:00:00.000Z',
      publishedBy: null,
      scope: ['public'],
      engineVersion: null,
      versionDiff: null,
    };
    const v2Row: HistoryVersionRow = {
      projectId: pid,
      versionId: newId(),
      number: 2,
      parentId: v1Row.versionId,
      name: 'v2',
      model: v2Model,
      upSteps: s2.up,
      downSteps: s2.down,
      checksum: stepsChecksum(s2.up, s2.down),
      fingerprint: 'fp-2',
      publishedAt: '2026-01-02T00:00:00.000Z',
      publishedBy: null,
      scope: ['public'],
      engineVersion: null,
      versionDiff: null,
    };

    // 1. 两个引擎版本中 18.0 影子库不可达（ECONNREFUSED），15.8 成功；
    //    同时 v1 在 15.8 实测零差异，v2 回滚却返回冲突 down diff → 告警并保留 v1 的 null，且 15.8 不跳过风险分析
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const conflictingDown: VersionEngineDiff = { patch: { 'k-id': { set: { expr: '((id > 0))' } } } };
    const seenSkipRisk: boolean[] = [];
    const unreachableShadow: Shadow = {
      verifyScripts: async () => {
        throw new ShadowError('connect ECONNREFUSED 127.0.0.1:5439');
      },
      verify: async () => {
        throw new ShadowError('connect ECONNREFUSED 127.0.0.1:5439');
      },
      canonicalize: async () => [],
      importSql: async () => emptyModel('pg'),
      close: async () => {},
    };
    const ok15Shadow: Shadow = {
      verifyScripts: async (_from, to, _up, _down, opts) => {
        seenSkipRisk.push(Boolean(opts?.skipRisk));
        const isV2 = 'c-note' in to.objects;
        return makePassReport('15.8', isV2 ? { up: null, down: conflictingDown } : { up: null, down: null });
      },
      verify: async () => makePassReport('15.8'),
      canonicalize: async () => [],
      importSql: async () => emptyModel('pg'),
      close: async () => {},
    };

    const res = await verifyVersionChain({
      targets: [
        { shadow: unreachableShadow, shadowLabel: 'env18', engineVersion: '18.0' },
        { shadow: ok15Shadow, shadowLabel: 'env15', engineVersion: '15.8' },
      ],
      versions: [v1Row, v2Row],
    });
    expect(res.reports.get(v1Row.versionId)!.records?.map((r) => r.engineVersion)).toEqual(['15.8']);
    expect(res.reports.get(v2Row.versionId)!.records?.map((r) => r.engineVersion)).toEqual(['15.8']);
    // 首个成功目标（15.8）两个版本都必须执行风险分析（skipRisk === false）
    expect(seenSkipRisk).toEqual([false, false]);
    // v1 已验证零差异不被 v2 的冲突 down diff 覆盖
    expect(res.engineDiffs[v1Row.versionId]).toEqual({ '15.8': null });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('回滚得到的父版本'));

    // 2. 所有目标都抛出 ShadowError 时必须以 shadow_unavailable 拒绝
    const allFailedErr = await verifyVersionChain({
      targets: [{ shadow: unreachableShadow, shadowLabel: 'env18', engineVersion: '18.0' }],
      versions: [v1Row],
    }).catch((e: unknown) => e);
    expect(allFailedErr).toBeInstanceOf(TakeoverRejected);
    expect((allFailedErr as TakeoverRejected).code).toBe('shadow_unavailable');

    // 3. ShadowConfigChangedError / ShadowShuttingDownError 绝不当成单目标不可达吞掉，立即抛出
    const configChangedShadow: Shadow = {
      ...unreachableShadow,
      verifyScripts: async () => {
        throw new ShadowConfigChangedError();
      },
    };
    await expect(
      verifyVersionChain({
        targets: [
          { shadow: configChangedShadow, shadowLabel: 'env18', engineVersion: '18.0' },
          { shadow: ok15Shadow, shadowLabel: 'env15', engineVersion: '15.8' },
        ],
        versions: [v1Row],
      }),
    ).rejects.toBeInstanceOf(ShadowConfigChangedError);

    const shuttingDownShadow: Shadow = {
      ...unreachableShadow,
      verifyScripts: async () => {
        throw new ShadowShuttingDownError();
      },
    };
    await expect(
      verifyVersionChain({
        targets: [
          { shadow: shuttingDownShadow, shadowLabel: 'env18', engineVersion: '18.0' },
          { shadow: ok15Shadow, shadowLabel: 'env15', engineVersion: '15.8' },
        ],
        versions: [v1Row],
      }),
    ).rejects.toBeInstanceOf(ShadowShuttingDownError);
  });

  test('接入领先版本时为平台已有父版本保留新引擎版本采集到的 down diff（绝不标已验证），且不覆盖已有已验证零差异', async () => {
    const { pid, branch } = await makePgProject('attach-existing-parent-diff');
    let checkId = '';
    const v1Model = await editModel(branch, (m) => {
      const s = all(m, 'schema')[0]!.id;
      const t = createTable(m, s, 'orders', 't-orders');
      addColumn(m, t, { name: 'id', type: 'integer', notNull: true, id: 'c-id' });
      checkId = addCheck(m, t, 'id > 0', 'k-id');
    });

    // 平台先在 PG 15.8 上发布 v1（零差异）
    vi.spyOn(created.shadows, 'forProjectEngineVersions').mockResolvedValueOnce({
      entries: [
        {
          engineVersion: '15.8',
          envId: 'e15',
          label: 'dev15',
          shadow: mockShadow(() => makePassReport('15.8', { up: null, down: null })),
        },
      ],
      skipped: [],
      environments: [{ id: 'e15', name: 'dev15', engineVersion: '15.8' }],
      identical: false,
      normalizationEngineVersion: '15.8',
    });
    const v1Res = await req('POST', `/api/projects/${pid}/versions`, { name: 'v1' });
    expect(v1Res.status).toBe(201);
    const v1 = (await v1Res.json()) as VersionCreated;

    // 目标库原地升级到 PG 18.0 并领先一个版本 v2（parentId = v1.id）
    const v2Model = structuredClone(v1Model);
    addColumn(v2Model, 't-orders', { name: 'memo', type: 'text', id: 'c-memo' });
    const up2 = plan(v1Model, v2Model).map((st) => ({
      sql: st.sql,
      transactional: st.transactional !== false,
    }));
    const down2 = plan(v2Model, v1Model).map((st) => ({
      sql: st.sql,
      transactional: st.transactional !== false,
    }));
    const v2Row: HistoryVersionRow = {
      projectId: pid,
      versionId: newId(),
      number: 2,
      parentId: v1.id,
      name: 'v2',
      model: v2Model,
      upSteps: up2,
      downSteps: down2,
      checksum: stepsChecksum(up2, down2),
      fingerprint: 'fp-2',
      publishedAt: '2026-01-03T00:00:00.000Z',
      publishedBy: null,
      scope: ['public'],
      engineVersion: '18.0',
      versionDiff: null,
    };

    const diff18Parent: VersionEngineDiff = { patch: { [checkId]: { set: { expr: '((id > 0))' } } } };
    const tampered15: VersionEngineDiff = { patch: { [checkId]: { set: { expr: '((bad))' } } } };

    // attach 阶段用 15.8（对 v1 冲突 down diff）和 18.0（对 v1 采集到新版本 down diff）验证领先版本 v2
    const verified = await verifyVersionChain({
      targets: [
        {
          shadow: mockShadow(() => makePassReport('15.8', { up: null, down: tampered15 })),
          shadowLabel: 'dev15',
          engineVersion: '15.8',
        },
        {
          shadow: mockShadow(() => makePassReport('18.0', { up: diff18Parent, down: diff18Parent })),
          shadowLabel: 'prod18',
          engineVersion: '18.0',
        },
      ],
      versions: [v2Row],
      existingModels: new Map([[v1.id, v1Model]]),
    });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const existingIds = new Set([v1.id]);
    const historyDiffs = { [v1.id]: { '15.8': tampered15 } };
    const existingCollected = collectExistingVersionDiffs(existingIds, historyDiffs, verified.engineDiffs);
    const mergedForAhead = mergeCollectedEngineDiffs(historyDiffs, verified.engineDiffs);

    await pdb.transaction(async (tx) => {
      await insertRestoredVersions(tx, {
        pid,
        branch,
        versions: [v2Row],
        verifiedReports: verified.reports,
        engineDiffs: mergedForAhead,
      });
      await saveExistingVersionCollectedDiffs(tx, existingCollected, new Date().toISOString());
    });

    // 1. v1 获得了 (v1, '18.0') 的读回差异，但 verifiedOn 仍是 ['15.8']（绝不标记 v1 已在 18.0 上验证！）
    const v1Detail = (await (
      await req('GET', `/api/projects/${pid}/versions/${v1.id}`)
    ).json()) as VersionDetail;
    expect(v1Detail.verifiedOn).toEqual(['15.8']);
    expect(v1Detail.engineDiffs).toEqual([
      expect.objectContaining({
        engineVersion: '18.0',
        total: 1,
      }),
    ]);

    // 2. (v1, '15.8') 因为 v1 已在 15.8 上验证为零差异，冲突 diff 告警且绝不写入
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('既有版本'));
    expect(
      await pdb.query('select * from version_engine_diffs where version_id = $1 and engine_version = $2', [
        v1.id,
        '15.8',
      ]),
    ).toEqual([]);
  });
});
