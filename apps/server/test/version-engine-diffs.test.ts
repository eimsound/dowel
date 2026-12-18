// ADR 09（每版本读回真相）服务端集成测试：
// - version_engine_diffs 稀疏存储、外键级联删除、双向采集（含惰性写入父版本且绝不标父版本已验证、已有冲突仅告警不覆盖）；
// - 同版本规范化自检 console.warn（不阻塞发布）；
// - 编辑冻结脚本清除 version_engine_diffs；
// - GET /versions/:vid 与 POST /verify 暴露中性可读 engineDiffs；
// - SQL Server Shadows.forProjectTarget 最低大版本优先（2019 < 2022 < 2025）；
// - 接手 verifyVersionChain 多版本验证 + 合并目标历史与影子库差异。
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
import { type Shadow, type ShadowVerifyReport } from '../src/shadow.ts';
import { Shadows } from '../src/shadows.ts';
import { insertRestoredVersions, mergeCollectedEngineDiffs, verifyVersionChain } from '../src/takeover.ts';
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

describe('ADR 09：version_engine_diffs、双向采集、编辑清理、多版本接手与 SQL Server 选影', () => {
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
    // 推进黄金基线，避免测试中触发外部影子库 canonicalize
    await pdb.query('update branches set baseline = $2::text::jsonb where id = $1', [
      branch,
      JSON.stringify(m),
    ]);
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

  test('同版本规范化自检出现非空 diff：记录 console.warn 但不阻塞发布（ADR 09 决定 1）', async () => {
    const { pid, branch } = await makePgProject('same-ver-warn');
    let checkId = '';
    await editModel(branch, (m) => {
      const s = all(m, 'schema')[0]!.id;
      const t = createTable(m, s, 'logs', 't-logs');
      addColumn(m, t, { name: 'id', type: 'integer', notNull: true, id: 'c-id' });
      checkId = addCheck(m, t, 'id > 0', 'k-id');
    });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const unexpectedDiff: VersionEngineDiff = {
      patch: { [checkId]: { set: { expr: '(id > 0)' } } },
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
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('同版本读回自检发现非空差异'),
      expect.any(String),
    );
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
    expect(result.engineDiffs).toEqual({ [row.versionId]: { '18.0': diff18 } });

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
});
