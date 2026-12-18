// Issue #182：attach / takeover / wizard 创建的临时私有影子库句柄必须响应环境配置变更、
// SSRF 白名单收紧（forgetAll）与服务停机（Shadows.close），且绝不进入复用缓存 this.cache。
import type { TargetInfo, VerifyReport, WizardEvent } from '@dowel/api';
import { createSchema, createTable, emptyModel, newId } from '@dowel/core';
import type { Db, HistoryVersionRow } from '@dowel/engines';
import { stepsChecksum } from '@dowel/engines';
import type { TargetState } from '@dowel/executor';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import type { ClusterEvent, ClusterEventHandler, EventBus, ReconnectHandler } from '../src/bus.ts';
import { createApp, openPlatformDb, type PlatformDb } from '../src/index.ts';
import { KeyedLimiter, LoginLimiter } from '../src/rate-limit.ts';
import { encrypt } from '../src/secrets.ts';
import {
  type ImportableSql,
  type Shadow,
  ShadowConfigChangedError,
  ShadowShuttingDownError,
} from '../src/shadow.ts';
import { Shadows } from '../src/shadows.ts';
import { registerTargetDriver } from '../src/targets.ts';
import { pgTargetDriver } from '../src/targets/pg.ts';
import { sqliteMemoryShadow } from '../src/targets/sqlite.ts';
import type { PreparedShadow, ShadowSource } from '../src/targets/types.ts';
import { makeUser, PASSWORD } from './support.ts';

process.env.DOWEL_SECRET ??= 'shadow-ephemeral-invalidation-secret-012345';

const executorHook = vi.hoisted(() => ({
  attachVersions: [] as HistoryVersionRow[],
  takeoverVersions: [] as HistoryVersionRow[],
  projectId: '',
  instanceId: '',
}));

vi.mock('@dowel/executor', async (importOriginal) => {
  const real = await importOriginal<typeof import('@dowel/executor')>();
  return {
    ...real,
    inspectAttach: async () => {
      const versions = executorHook.attachVersions;
      const head = versions.at(-1) ?? null;
      return {
        hasHistory: true as const,
        aheadVersions: versions,
        retiredAheadIds: [],
        newActiveHead: head,
        engineDiffs: {},
        claim: {
          mine: true,
          instanceId: executorHook.instanceId,
          claimedAt: new Date().toISOString(),
        },
      };
    },
    readState: async (): Promise<TargetState> => {
      const versions = executorHook.takeoverVersions;
      const head = versions.at(-1) ?? null;
      return {
        historyExists: true,
        project: {
          projectId: executorHook.projectId,
          name: 'takeover-proj',
          instanceId: executorHook.instanceId,
          previousInstanceId: null,
          claimedAt: new Date().toISOString(),
          claimedBy: 'u1',
        },
        versions,
        runs: [],
        claims: [],
        unfinished: null,
        readbackFailure: null,
        current: head?.versionId ?? null,
      };
    },
    claimInstance: async () => ({ changed: false, previousInstanceId: null }),
    checkDrift: async () => ({
      current: null,
      drifted: false,
      diff: [],
      total: 0,
      version: '17.4',
      versionNum: 170004,
      state: {
        historyExists: true,
        project: null,
        versions: [],
        runs: [],
        claims: [],
        unfinished: null,
        readbackFailure: null,
        current: null,
      },
    }),
  };
});

const settle = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    (v) => v,
    (e: unknown) => e,
  );

const fakeBus = () => {
  const events = new Set<ClusterEventHandler>();
  const reconnects = new Set<ReconnectHandler>();
  const published: unknown[] = [];
  const bus = {
    replicaId: 'rep-local',
    onEvent: (h: ClusterEventHandler) => {
      events.add(h);
      return () => events.delete(h);
    },
    onReconnect: (h: ReconnectHandler) => {
      reconnects.add(h);
      return () => reconnects.delete(h);
    },
    publish: async (event: unknown) => {
      published.push(event);
    },
  };
  const deliver = async (event: Omit<ClusterEvent & { t: 'shadows.forget' }, 'origin'>) => {
    for (const h of events) await h({ ...event, origin: 'rep-remote' });
  };
  const reconnect = async () => {
    for (const h of reconnects) await h();
  };
  return { bus: bus as unknown as EventBus, published, deliver, reconnect };
};

const passingReport = (): VerifyReport => ({
  ok: true,
  up: [],
  down: [],
  upDiff: [],
  downDiff: [],
  risks: [],
  error: null,
  engineVersion: '17.4',
});

const emptyPgModel = () => {
  const m = emptyModel('pg');
  createSchema(m, 'public');
  return m;
};

const makeVersionChain = (count: number): HistoryVersionRow[] => {
  const out: HistoryVersionRow[] = [];
  let parentId: string | null = null;
  for (let i = 0; i < count; i++) {
    const id = newId();
    out.push({
      projectId: 'p-test',
      versionId: id,
      number: i,
      name: `v${i}`,
      parentId,
      model: emptyPgModel(),
      upSteps: [],
      downSteps: [],
      checksum: stepsChecksum([], []),
      fingerprint: `fp-${i}`,
      scope: null,
      publishedBy: 'u1',
      publishedAt: new Date().toISOString(),
    });
    parentId = id;
  }
  return out;
};

// ───── 1. Shadows.trackEphemeral & Shadows.forgetAll 单元测试 ─────

describe('Shadows 临时私有句柄生命周期跟踪与 forgetAll（Issue #182）', () => {
  const PID = 'p-eph';
  const E1 = 'e-eph-1';
  const E2 = 'e-eph-2';
  const URL_1 = 'postgres://u:p@127.0.0.1:5432/app1';
  const URL_2 = 'postgres://u:p@127.0.0.1:5432/app2';

  let db: PlatformDb;
  let fb: ReturnType<typeof fakeBus>;
  let blockedUrls: Set<string>;
  let shadows: Shadows;

  const makeMockShadow = () => {
    let closed = false;
    const close = vi.fn(async () => {
      closed = true;
    });
    const verifyScripts = vi.fn(async (): Promise<VerifyReport> => {
      if (closed) throw new ShadowConfigChangedError();
      return passingReport();
    });
    const shadow: Shadow = {
      importSql: vi.fn(async () => {
        if (closed) throw new ShadowConfigChangedError();
        return emptyPgModel();
      }),
      verify: vi.fn(async () => {
        if (closed) throw new ShadowConfigChangedError();
        return passingReport();
      }),
      verifyScripts,
      canonicalize: vi.fn(async () => {
        if (closed) throw new ShadowConfigChangedError();
        return [];
      }),
      close,
    };
    return { shadow, close, verifyScripts, isClosed: () => closed };
  };

  beforeEach(async () => {
    db = await openPlatformDb(':memory:');
    await db.query("insert into groups (id, slug, name) values ('g-eph', 'g-eph', '组')");
    await db.query(
      "insert into projects (id, name, dialect, group_id, slug) values ($1, '项目', 'pg', 'g-eph', 'p-eph')",
      [PID],
    );
    await db.query(
      `insert into environments (id, project_id, name, url_enc, production, allow_same_instance, shadow_url_enc)
       values ($1, $2, 'dev1', $3, false, false, null),
              ($4, $2, 'dev2', $5, false, false, null)`,
      [E1, PID, encrypt(URL_1), E2, encrypt(URL_2)],
    );
    fb = fakeBus();
    blockedUrls = new Set();
    shadows = new Shadows(
      db,
      async (url) => {
        if (blockedUrls.has(url)) throw new Error('blocked by allowlist');
      },
      fb.bus,
    );
  });

  afterEach(async () => {
    await shadows.close();
    await db.close();
  });

  test('临时句柄不进入复用缓存 this.cache，正常 close 后归零无泄漏', async () => {
    const raw = makeMockShadow();
    const env1 = await shadows.env(PID, E1);
    const tracked = await shadows.trackEphemeral(raw.shadow, {
      envId: E1,
      projectId: PID,
      envSnapshot: env1,
      urls: [URL_1],
    });

    expect(shadows.size).toBe(0);
    expect(shadows.has(E1)).toBe(false);
    expect(shadows.ephemeralSize).toBe(1);

    await tracked.assertValid();
    expect((await tracked.shadow.verifyScripts(emptyPgModel(), emptyPgModel(), [], [])).ok).toBe(true);

    await tracked.close();
    expect(raw.close).toHaveBeenCalledTimes(1);
    expect(shadows.ephemeralSize).toBe(0);
    expect(shadows.size).toBe(0);
  });

  test('forget(E1) 立即关闭匹配 E1 的临时句柄并报 ShadowConfigChangedError，不影响 E2', async () => {
    const raw1 = makeMockShadow();
    const raw2 = makeMockShadow();
    const env1 = await shadows.env(PID, E1);
    const env2 = await shadows.env(PID, E2);
    const t1 = await shadows.trackEphemeral(raw1.shadow, {
      envId: E1,
      projectId: PID,
      envSnapshot: env1,
      urls: [URL_1],
    });
    const t2 = await shadows.trackEphemeral(raw2.shadow, {
      envId: E2,
      projectId: PID,
      envSnapshot: env2,
      urls: [URL_2],
    });

    await shadows.forget(E1);

    expect(raw1.close).toHaveBeenCalledTimes(1);
    expect(raw2.close).not.toHaveBeenCalled();
    expect(shadows.ephemeralSize).toBe(1);

    expect(await settle(t1.assertValid())).toBeInstanceOf(ShadowConfigChangedError);
    expect(await settle(t1.shadow.verifyScripts(emptyPgModel(), emptyPgModel(), [], []))).toBeInstanceOf(
      ShadowConfigChangedError,
    );
    expect(raw1.verifyScripts).not.toHaveBeenCalled();

    await t2.assertValid();
    await t2.close();
    expect(shadows.ephemeralSize).toBe(0);
  });

  test('forgetAll() 关闭全部临时句柄并广播 all: true；Shadows.close() 映射为 ShadowShuttingDownError', async () => {
    const raw1 = makeMockShadow();
    const t1 = await shadows.trackEphemeral(raw1.shadow, { urls: [URL_1] });

    await shadows.forgetAll();
    expect(raw1.close).toHaveBeenCalledTimes(1);
    expect(shadows.ephemeralSize).toBe(0);
    expect(fb.published).toContainEqual({ t: 'shadows.forget', all: true });
    expect(await settle(t1.assertValid())).toBeInstanceOf(ShadowConfigChangedError);

    // 使用真实 sqliteMemoryShadow（其 close() 内部抛 ShadowConfigChangedError），
    // 验证 Shadows.close() 触发的停机仍按 ShadowShuttingDownError 抛出
    const memShadow = sqliteMemoryShadow();
    const t2 = await shadows.trackEphemeral(memShadow);
    expect(shadows.ephemeralSize).toBe(1);

    await shadows.close();
    expect(shadows.ephemeralSize).toBe(0);
    const errAssert = await settle(t2.assertValid());
    expect(errAssert).toBeInstanceOf(ShadowShuttingDownError);
    const errCall = await settle(t2.shadow.verify(emptyModel('sqlite'), emptyModel('sqlite')));
    expect(errCall).toBeInstanceOf(ShadowShuttingDownError);
  });

  test('远端 shadows.forget 事件按指纹复核：配置已变关闭，晚到且指纹仍一致则保留；总线重连全清', async () => {
    const raw = makeMockShadow();
    const env1 = await shadows.env(PID, E1);
    const tracked = await shadows.trackEphemeral(raw.shadow, {
      envId: E1,
      projectId: PID,
      envSnapshot: env1,
      urls: [URL_1],
    });

    // 晚到事件（DB 配置与当前句柄一致）：保留
    await fb.deliver({ t: 'shadows.forget', envIds: [E1] });
    expect(raw.close).not.toHaveBeenCalled();
    expect(shadows.ephemeralSize).toBe(1);

    // 改为生产禁止同实例后远端事件到达：立即关闭
    await db.query('update environments set production = true, allow_same_instance = false where id = $1', [
      E1,
    ]);
    await fb.deliver({ t: 'shadows.forget', envIds: [E1] });
    expect(raw.close).toHaveBeenCalledTimes(1);
    expect(shadows.ephemeralSize).toBe(0);
    expect(await settle(tracked.assertValid())).toBeInstanceOf(ShadowConfigChangedError);

    // 总线重连：关闭无 envId 的临时句柄
    const raw2 = makeMockShadow();
    const t2 = await shadows.trackEphemeral(raw2.shadow, { urls: [URL_2] });
    await fb.reconnect();
    expect(raw2.close).toHaveBeenCalledTimes(1);
    expect(shadows.ephemeralSize).toBe(0);
    expect(await settle(t2.assertValid())).toBeInstanceOf(ShadowConfigChangedError);
  });

  test('prepareShadow 期间发生 forgetAll / forget(E1) / close：trackEphemeral 通过 token 立刻关掉新建句柄并抛错', async () => {
    // 1. forgetAll 并发窗口
    const tok1 = shadows.ephemeralToken();
    await shadows.forgetAll();
    const raw1 = makeMockShadow();
    const e1 = await settle(shadows.trackEphemeral(raw1.shadow, { urls: [URL_1], token: tok1 }));
    expect(e1).toBeInstanceOf(ShadowConfigChangedError);
    expect(raw1.close).toHaveBeenCalledTimes(1);
    expect(shadows.ephemeralSize).toBe(0);

    // 2. forget(E1) + 改配置并发窗口
    const env1 = await shadows.env(PID, E1);
    const tok2 = shadows.ephemeralToken();
    await db.query('update environments set production = true, allow_same_instance = false where id = $1', [
      E1,
    ]);
    await shadows.forget(E1);
    const raw2 = makeMockShadow();
    const e2 = await settle(
      shadows.trackEphemeral(raw2.shadow, {
        envId: E1,
        projectId: PID,
        envSnapshot: env1,
        urls: [URL_1],
        token: tok2,
      }),
    );
    expect(e2).toBeInstanceOf(ShadowConfigChangedError);
    expect(raw2.close).toHaveBeenCalledTimes(1);
    expect(shadows.ephemeralSize).toBe(0);

    // 3. Shadows.close() 并发窗口
    const tok3 = shadows.ephemeralToken();
    await shadows.close();
    const raw3 = makeMockShadow();
    const e3 = await settle(shadows.trackEphemeral(raw3.shadow, { urls: [URL_2], token: tok3 }));
    expect(e3).toBeInstanceOf(ShadowShuttingDownError);
    expect(raw3.close).toHaveBeenCalledTimes(1);
    expect(shadows.ephemeralSize).toBe(0);
  });

  test('forgetAll() 在本机慢关句柄仍未结束时立即广播 shadows.forget，待本地关闭结束后返回', async () => {
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    const slowClose = vi.fn(async () => {
      await closeGate;
    });
    const slowShadow: Shadow = {
      importSql: vi.fn(async () => emptyPgModel()),
      verify: vi.fn(async () => passingReport()),
      verifyScripts: vi.fn(async () => passingReport()),
      canonicalize: vi.fn(async () => []),
      close: slowClose,
    };

    const tracked = await shadows.trackEphemeral(slowShadow, { urls: [URL_1] });
    expect(shadows.ephemeralSize).toBe(1);

    let forgetDone = false;
    const forgetPromise = shadows.forgetAll().then(() => {
      forgetDone = true;
    });

    // 让出微任务队列：publish 必须立即触发，绝不被慢关句柄阻塞
    await Promise.resolve();
    await Promise.resolve();

    expect(slowClose).toHaveBeenCalledTimes(1);
    expect(shadows.ephemeralSize).toBe(0);
    expect(fb.published).toContainEqual({ t: 'shadows.forget', all: true });
    expect(forgetDone).toBe(false);
    expect(await settle(tracked.shadow.verifyScripts(emptyPgModel(), emptyPgModel(), [], []))).toBeInstanceOf(
      ShadowConfigChangedError,
    );

    releaseClose();
    await forgetPromise;
    expect(forgetDone).toBe(true);
  });

  test('assertValid 遇到非 404 平台库查询错误时记录告警并按配置变更中止', async () => {
    const raw = makeMockShadow();
    const env1 = await shadows.env(PID, E1);
    const tracked = await shadows.trackEphemeral(raw.shadow, {
      envId: E1,
      projectId: PID,
      envSnapshot: env1,
      urls: [URL_1],
    });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const querySpy = vi.spyOn(db, 'query').mockRejectedValueOnce(new Error('platform db connection lost'));
    try {
      const err = await settle(tracked.assertValid());
      expect(err).toBeInstanceOf(ShadowConfigChangedError);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(raw.close).toHaveBeenCalledTimes(1);
    } finally {
      querySpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});

// ───── 2. HTTP 路由回归测试（attach / takeover / wizard） ─────

describe('HTTP 路由临时私有影子库失效回归（attach / takeover / wizard，Issue #182）', () => {
  const ENV_URL_EXISTING = 'postgres://u:p@127.0.0.1:5432/existing_db';
  const ENV_URL_ATTACH = 'postgres://u:p@127.0.0.1:5432/attach_db';

  let db: PlatformDb;
  let created: ReturnType<typeof createApp>;
  let adminCookie: string;
  let groupId: string;
  let pid: string;
  let existingEnvId: string;

  let executedVerifyCount: number;
  let shadowClosedCount: number;
  let dropShadowCalls: number;
  let onVerifyStep: ((stepIndex: number) => Promise<void> | void) | null;
  let verifyStepFailsAt: number | null;
  let onImportSql: (() => Promise<void> | void) | null;
  let prepareCreatesShadow: boolean;

  const call = async (method: string, path: string, json?: unknown) => {
    const headers: Record<string, string> = { cookie: adminCookie };
    if (json !== undefined) headers['content-type'] = 'application/json';
    const res = await created.app.request(path, {
      method,
      headers,
      body: json === undefined ? undefined : JSON.stringify(json),
    });
    const text = await res.text();
    let data: Record<string, unknown> = {};
    let events: WizardEvent[] = [];
    if (res.headers.get('content-type')?.includes('text/event-stream')) {
      events = text
        .split('\n\n')
        .filter((x) => x.trim())
        .map((chunk) => JSON.parse(chunk.replace(/^data: /, '')) as WizardEvent);
    } else {
      try {
        data = JSON.parse(text) as Record<string, unknown>;
      } catch {}
    }
    return { status: res.status, data, events };
  };

  const fakeTargetInfo = (): TargetInfo => ({
    database: 'app',
    version: '17.4',
    versionNum: 170004,
    canCreateDb: true,
    shadow: 'app_dowel',
    shadowExists: false,
    currentUser: 'u',
    superuser: false,
    canCreateSchema: true,
    schemas: [{ name: 'public', tables: 0 }],
    dowelSchema: true,
    dowelMeta: true,
  });

  beforeAll(() => {
    registerTargetDriver({
      ...pgTargetDriver,
      connect: () => ({
        db: {
          query: async () => [],
          exec: async () => {},
          transaction: async (fn: (tx: Db) => Promise<unknown>) =>
            fn({ query: async () => [], exec: async () => {} } as unknown as Db),
        } as unknown as Db,
        close: async () => {},
      }),
      inspectTarget: async (url, _timeout, guard) => {
        await guard?.(url);
        return fakeTargetInfo();
      },
      inspectTargetOn: async () => fakeTargetInfo(),
      pullSchema: async (url, _schemas, guard) => {
        await guard?.(url);
        return emptyPgModel();
      },
      claimShadow: async (url, guard) => {
        await guard?.(url);
      },
      dropSameInstanceShadow: async () => {
        dropShadowCalls++;
      },
      prepareShadow: async (env: ShadowSource | null, schemas, guard): Promise<PreparedShadow> => {
        if (!env) return pgTargetDriver.prepareShadow(env, schemas, guard);
        if (!env.shadowUrl && env.production && !env.allowSameInstance) {
          return pgTargetDriver.prepareShadow(env, schemas, guard);
        }
        await guard?.(env.shadowUrl ?? env.url);
        let closed = false;
        const shadow: Shadow = {
          importSql: async (_sql: ImportableSql) => {
            if (closed) throw new ShadowConfigChangedError();
            await onImportSql?.();
            if (closed) throw new ShadowConfigChangedError();
            return emptyPgModel();
          },
          verify: async () => {
            if (closed) throw new ShadowConfigChangedError();
            return passingReport();
          },
          verifyScripts: async () => {
            if (closed) throw new ShadowConfigChangedError();
            const idx = executedVerifyCount++;
            await onVerifyStep?.(idx);
            if (closed) throw new ShadowConfigChangedError();
            if (verifyStepFailsAt === idx) {
              return {
                ...passingReport(),
                ok: false,
                error: { step: null, message: 'simulated verify failure' },
              };
            }
            return passingReport();
          },
          canonicalize: async () => [],
          close: async () => {
            if (!closed) {
              closed = true;
              shadowClosedCount++;
            }
          },
        };
        const shadowUrl = env.shadowUrl ?? `${env.url}_dowel`;
        return {
          shadow,
          label: `${env.name}：shadow`,
          url: shadowUrl,
          created: prepareCreatesShadow ? { targetUrl: env.url, name: 'existing_db_dowel' } : null,
        };
      },
    });
  });

  afterAll(() => {
    registerTargetDriver(pgTargetDriver);
  });

  beforeEach(async () => {
    executedVerifyCount = 0;
    shadowClosedCount = 0;
    dropShadowCalls = 0;
    onVerifyStep = null;
    verifyStepFailsAt = null;
    onImportSql = null;
    prepareCreatesShadow = false;

    db = await openPlatformDb(':memory:');
    created = createApp(db, {
      loginLimiter: new LoginLimiter({ limit: 10_000, ipLimit: 10_000 }),
      connectionLimiter: new KeyedLimiter({ limit: 10_000, windowMs: 60_000 }),
    });
    created.exec.syncTarget = async () => ({
      historyExists: true,
      project: null,
      versions: [],
      runs: [],
      claims: [],
      unfinished: null,
      readbackFailure: null,
      current: null,
    });
    await makeUser(db, 'admin', { name: '管理员', role: 'admin' });
    const loginRes = await created.app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: PASSWORD }),
    });
    adminCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;

    const g = await call('POST', '/api/groups', { slug: 'g1', name: '组1' });
    groupId = g.data.id as string;
    const p = await call('POST', '/api/projects', { name: 'proj1', groupId, dialect: 'pg' });
    pid = p.data.id as string;
    existingEnvId = newId();
    await db.query(
      `insert into environments (id, project_id, name, url_enc, production, allow_same_instance, shadow_url_enc, engine_version, engine_version_num)
       values ($1, $2, 'e1', $3, false, false, null, '17.4', 170004)`,
      [existingEnvId, pid, encrypt(ENV_URL_EXISTING)],
    );
    executorHook.instanceId = 'inst-1';
    executorHook.projectId = newId();
    executorHook.attachVersions = makeVersionChain(3);
    executorHook.takeoverVersions = makeVersionChain(3);
  });

  afterEach(async () => {
    await created.refresher.drain();
    created.requests.stop();
    await created.webhooks.close();
    await created.rooms.flush();
    await created.shadows.close();
    await created.ha.stop();
    await created.bus.close();
    await db.close();
  });

  const attachBody = () => ({
    name: 'prod-attach',
    url: ENV_URL_ATTACH,
    // 新接入环境本身是生产且禁止同实例，强制借用项目已有环境 E1 作为影子库
    production: true,
    allowSameInstance: false,
    shadowUrl: null,
  });

  test('attach 正常流程：借用 E1 验证全部 3 个版本并在 finally 释放跟踪，不入复用缓存', async () => {
    const res = await call('POST', `/api/projects/${pid}/environments/attach`, attachBody());
    expect(res.status).toBe(201);
    expect(executedVerifyCount).toBe(3);
    expect(shadowClosedCount).toBe(1);
    expect(created.shadows.ephemeralSize).toBe(0);
    expect(created.shadows.size).toBe(0);
    expect(created.shadows.has(existingEnvId)).toBe(false);
  });

  test('attach 验证中途通过 API 把借用环境 E1 改为 production=true, allowSameInstance=false：立即关句柄、停跑后续版本、返 503 shadow_config_changed', async () => {
    prepareCreatesShadow = true;
    onVerifyStep = async (stepIndex) => {
      if (stepIndex === 0) {
        expect(created.shadows.ephemeralSize).toBe(1);
        expect(created.shadows.size).toBe(0);
        const patch = await call('PATCH', `/api/projects/${pid}/environments/${existingEnvId}`, {
          production: true,
          allowSameInstance: false,
        });
        expect(patch.status).toBe(200);
        expect(shadowClosedCount).toBe(1);
      }
    };

    const res = await call('POST', `/api/projects/${pid}/environments/attach`, attachBody());
    expect(res.status).toBe(503);
    expect(res.data.code).toBe('shadow_config_changed');
    // 只跑了 v0（并在完成前被失效丢弃），v1 / v2 绝未执行
    expect(executedVerifyCount).toBe(1);
    expect(shadowClosedCount).toBe(1);
    // 借用环境已改为生产禁同实例，绝不回连该实例执行 DROP DATABASE
    expect(dropShadowCalls).toBe(0);
    expect(created.shadows.ephemeralSize).toBe(0);
    expect(created.shadows.size).toBe(0);
  });

  test('attach 验证中途跨副本静默修改 DB（无 forget 事件）把 E1 改为生产禁同实例：步骤间重验拦截 v1、立即关句柄、返 503 shadow_config_changed', async () => {
    prepareCreatesShadow = true;
    onVerifyStep = async (stepIndex) => {
      if (stepIndex === 0) {
        // 直接改 DB，不调用 shadows.forget，模拟远端事件尚未送达
        await db.query(
          'update environments set production = true, allow_same_instance = false where id = $1',
          [existingEnvId],
        );
      }
    };

    const res = await call('POST', `/api/projects/${pid}/environments/attach`, attachBody());
    expect(res.status).toBe(503);
    expect(res.data.code).toBe('shadow_config_changed');
    expect(executedVerifyCount).toBe(1);
    expect(shadowClosedCount).toBe(1);
    expect(dropShadowCalls).toBe(0);
    expect(created.shadows.ephemeralSize).toBe(0);
  });

  test.each([
    {
      name: '删除借用环境 E1（带 shadows.forget）',
      trigger: async () => {
        await db.query('delete from environments where id = $1', [existingEnvId]);
        await created.shadows.forget(existingEnvId);
      },
    },
    {
      name: '跨副本静默删除借用环境 E1（无 forget 事件）',
      trigger: async () => {
        await db.query('delete from environments where id = $1', [existingEnvId]);
      },
    },
    {
      name: '直接调用 shadows.forget(E1)',
      trigger: async () => {
        await created.shadows.forget(existingEnvId);
      },
    },
    {
      name: '直接调用 shadows.forgetProject(pid)',
      trigger: async () => {
        await created.shadows.forgetProject(pid);
      },
    },
    {
      name: '管理员收紧 SSRF 白名单（PATCH /api/admin/settings → forgetAll）',
      trigger: async () => {
        const patch = await call('PATCH', '/api/admin/settings', {
          connectionAllowlist: ['10.255.255.0/24'],
        });
        expect(patch.status).toBe(200);
      },
    },
  ])('attach 验证中途 $name：中止后续版本并返回 503 shadow_config_changed', async ({ trigger }) => {
    onVerifyStep = async (stepIndex) => {
      if (stepIndex === 0) await trigger();
    };

    const res = await call('POST', `/api/projects/${pid}/environments/attach`, attachBody());
    expect(res.status).toBe(503);
    expect(res.data.code).toBe('shadow_config_changed');
    expect(executedVerifyCount).toBe(1);
    expect(shadowClosedCount).toBe(1);
    expect(created.shadows.ephemeralSize).toBe(0);
    expect(created.shadows.size).toBe(0);
  });

  test('attach 验证中途服务停机（shadows.close）：立即关闭句柄、中止后续版本并返回 503 shutting_down', async () => {
    onVerifyStep = async (stepIndex) => {
      if (stepIndex === 0) await created.shadows.close();
    };

    const res = await call('POST', `/api/projects/${pid}/environments/attach`, attachBody());
    expect(res.status).toBe(503);
    expect(res.data.code).toBe('shutting_down');
    expect(executedVerifyCount).toBe(1);
    expect(shadowClosedCount).toBe(1);
    expect(created.shadows.ephemeralSize).toBe(0);
  });

  const makeBranchDirty = async () => {
    const [br] = await db.query<{ id: string }>('select id from branches where project_id = $1 limit 1', [
      pid,
    ]);
    const dirty = emptyModel('pg');
    const pubId = createSchema(dirty, 'public');
    createTable(dirty, pubId, 'local_unsaved');
    await created.rooms.replace(br!.id, 'admin', dirty, 'dirtyTest');
    return br!.id;
  };

  test('attach 验证后发生 409 且借用环境仍有效时正常调用 dropSameInstanceShadow；验证后 flush 期间借用环境改为生产禁同实例则绝不调用 dropSameInstanceShadow', async () => {
    await makeBranchDirty();
    prepareCreatesShadow = true;

    // 对照：借用环境未变更，409 working_dirty_confirm 清理路径正常调用 dropSameInstanceShadow
    const okClean = await call('POST', `/api/projects/${pid}/environments/attach`, attachBody());
    expect(okClean.status).toBe(409);
    expect(okClean.data.code).toBe('working_dirty_confirm');
    expect(executedVerifyCount).toBe(3);
    expect(dropShadowCalls).toBe(1);

    // 回归：验证已结束、finally 已释放临时跟踪，随后 flush 阶段把借用环境 E1 改为 production=true, allowSameInstance=false
    executedVerifyCount = 0;
    shadowClosedCount = 0;
    dropShadowCalls = 0;
    const origFlush = created.refresher.flush.bind(created.refresher);
    const flushSpy = vi.spyOn(created.refresher, 'flush').mockImplementation(async (branchId) => {
      const patch = await call('PATCH', `/api/projects/${pid}/environments/${existingEnvId}`, {
        production: true,
        allowSameInstance: false,
      });
      expect(patch.status).toBe(200);
      return origFlush(branchId);
    });
    try {
      const res = await call('POST', `/api/projects/${pid}/environments/attach`, attachBody());
      expect(res.status).toBe(409);
      expect(res.data.code).toBe('working_dirty_confirm');
      expect(executedVerifyCount).toBe(3);
      expect(shadowClosedCount).toBe(1);
      expect(dropShadowCalls).toBe(0);
      expect(created.shadows.ephemeralSize).toBe(0);
    } finally {
      flushSpy.mockRestore();
    }
  });

  test('attach 最后一步验证中途跨副本静默修改 DB 把借用环境改为生产禁同实例：无论是 TakeoverRejected 还是后续 409 都绝不调用 dropSameInstanceShadow', async () => {
    await makeBranchDirty();
    prepareCreatesShadow = true;

    // 场景 A：最后一步（stepIndex=2）静默改 DB 后验证成功，随后命中的 409 working_dirty_confirm 清理前复核跳过删库
    onVerifyStep = async (stepIndex) => {
      if (stepIndex === 2) {
        await db.query(
          'update environments set production = true, allow_same_instance = false where id = $1',
          [existingEnvId],
        );
      }
    };
    const res409 = await call('POST', `/api/projects/${pid}/environments/attach`, attachBody());
    expect(res409.status).toBe(409);
    expect(res409.data.code).toBe('working_dirty_confirm');
    expect(executedVerifyCount).toBe(3);
    expect(shadowClosedCount).toBe(1);
    expect(dropShadowCalls).toBe(0);
    expect(created.shadows.ephemeralSize).toBe(0);

    // 恢复借用环境为非生产
    await db.query('update environments set production = false, allow_same_instance = false where id = $1', [
      existingEnvId,
    ]);
    executedVerifyCount = 0;
    shadowClosedCount = 0;
    dropShadowCalls = 0;

    // 场景 B：最后一步（stepIndex=2）静默改 DB 且该步验证失败（TakeoverRejected 422），清理前复核同样跳过删库
    verifyStepFailsAt = 2;
    const res422 = await call('POST', `/api/projects/${pid}/environments/attach`, attachBody());
    expect(res422.status).toBe(422);
    expect(executedVerifyCount).toBe(3);
    expect(shadowClosedCount).toBe(1);
    expect(dropShadowCalls).toBe(0);
    expect(created.shadows.ephemeralSize).toBe(0);
  });

  test('PATCH /api/admin/settings 传入未变化的 connectionAllowlist（如仅改实例名）不失效缓存与临时句柄，也不广播 shadows.forget', async () => {
    const publishSpy = vi.spyOn(created.bus, 'publish');
    try {
      // 1. 预热一个缓存句柄 + 一个临时私有句柄
      await created.shadows.forProject(pid, existingEnvId);
      expect(created.shadows.has(existingEnvId)).toBe(true);
      expect(created.shadows.size).toBe(1);

      const env1 = await created.shadows.env(pid, existingEnvId);
      const ephClose = vi.fn(async () => {});
      const tracked = await created.shadows.trackEphemeral(
        {
          importSql: async () => emptyPgModel(),
          verify: async () => passingReport(),
          verifyScripts: async () => passingReport(),
          canonicalize: async () => [],
          close: ephClose,
        },
        { envId: existingEnvId, projectId: pid, envSnapshot: env1, urls: [ENV_URL_EXISTING] },
      );
      expect(created.shadows.ephemeralSize).toBe(1);

      // 2. 前端保存实例名时一并发送未变的空 connectionAllowlist：绝不失效、绝不广播
      const noopEmpty = await call('PATCH', '/api/admin/settings', {
        name: 'Renamed Dowel',
        connectionAllowlist: [],
      });
      expect(noopEmpty.status).toBe(200);
      expect(created.shadows.has(existingEnvId)).toBe(true);
      expect(created.shadows.size).toBe(1);
      expect(created.shadows.ephemeralSize).toBe(1);
      expect(shadowClosedCount).toBe(0);
      expect(ephClose).not.toHaveBeenCalled();
      await tracked.assertValid();
      expect(
        publishSpy.mock.calls.filter(([ev]) => (ev as { t?: string }).t === 'shadows.forget'),
      ).toHaveLength(0);

      // 3. 真正修改 connectionAllowlist：缓存与临时句柄均立即失效并广播 shadows.forget(all: true)
      const changed = await call('PATCH', '/api/admin/settings', {
        connectionAllowlist: ['127.0.0.1', 'Example.COM'],
      });
      expect(changed.status).toBe(200);
      expect(created.shadows.size).toBe(0);
      expect(created.shadows.ephemeralSize).toBe(0);
      expect(shadowClosedCount).toBe(1);
      expect(ephClose).toHaveBeenCalledTimes(1);
      expect(await settle(tracked.assertValid())).toBeInstanceOf(ShadowConfigChangedError);
      expect(publishSpy.mock.calls.filter(([ev]) => (ev as { t?: string }).t === 'shadows.forget')).toEqual([
        [{ t: 'shadows.forget', all: true }],
      ]);

      // 4. 重建缓存与临时句柄后，用语义等价（大小写/空白/顺序/重复不同）的 allowlist 再保存：同样不失效、不广播
      publishSpy.mockClear();
      shadowClosedCount = 0;
      await created.shadows.forProject(pid, existingEnvId);
      const ephClose2 = vi.fn(async () => {});
      const tracked2 = await created.shadows.trackEphemeral(
        {
          importSql: async () => emptyPgModel(),
          verify: async () => passingReport(),
          verifyScripts: async () => passingReport(),
          canonicalize: async () => [],
          close: ephClose2,
        },
        { envId: existingEnvId, projectId: pid, envSnapshot: env1, urls: [ENV_URL_EXISTING] },
      );

      const noopEquivalent = await call('PATCH', '/api/admin/settings', {
        name: 'Renamed Again',
        connectionAllowlist: [' example.com ', '127.0.0.1', 'EXAMPLE.COM'],
      });
      expect(noopEquivalent.status).toBe(200);
      expect(created.shadows.has(existingEnvId)).toBe(true);
      expect(created.shadows.size).toBe(1);
      expect(created.shadows.ephemeralSize).toBe(1);
      expect(shadowClosedCount).toBe(0);
      expect(ephClose2).not.toHaveBeenCalled();
      await tracked2.assertValid();
      expect(
        publishSpy.mock.calls.filter(([ev]) => (ev as { t?: string }).t === 'shadows.forget'),
      ).toHaveLength(0);

      await tracked2.close();
    } finally {
      publishSpy.mockRestore();
    }
  });

  const takeoverBody = () => ({
    name: 'taken-over',
    groupId,
    dialect: 'pg',
    environments: [
      {
        name: 'dev',
        url: ENV_URL_EXISTING,
        production: false,
        allowSameInstance: false,
        shadowUrl: null,
      },
    ],
    content: {
      kind: 'takeover',
      projectId: executorHook.projectId,
      claim: true,
    },
  });

  test('takeover 正常流程完成并释放跟踪，无内存泄漏', async () => {
    const res = await call('POST', '/api/projects/wizard', takeoverBody());
    expect(res.status).toBe(200);
    expect(res.events.at(-1)?.stage).toBe('done');
    expect(executedVerifyCount).toBe(3);
    expect(shadowClosedCount).toBe(1);
    expect(created.shadows.ephemeralSize).toBe(0);
    expect(created.shadows.size).toBe(0);
  });

  test('takeover 验证中途 SSRF 白名单收紧（forgetAll）：立即关闭句柄、中止后续版本、SSE 返回 shadow_config_changed 且不建项目', async () => {
    onVerifyStep = async (stepIndex) => {
      if (stepIndex === 0) {
        expect(created.shadows.ephemeralSize).toBe(1);
        await created.shadows.forgetAll();
      }
    };

    const res = await call('POST', '/api/projects/wizard', takeoverBody());
    const last = res.events.at(-1);
    expect(last?.code).toBe('shadow_config_changed');
    expect(last?.error).toContain('配置已变更');
    expect(executedVerifyCount).toBe(1);
    expect(shadowClosedCount).toBe(1);
    expect(created.shadows.ephemeralSize).toBe(0);
    const rows = await db.query('select id from projects where id = $1', [executorHook.projectId]);
    expect(rows).toHaveLength(0);
  });

  test('takeover 验证中途跨副本静默收紧 DB 白名单（无 forgetAll 事件）：步骤间 assertValid 中止 v1 并返回 shadow_config_changed', async () => {
    onVerifyStep = async (stepIndex) => {
      if (stepIndex === 0) {
        await db.query(
          `insert into instance_settings (key, value) values ('connection_allowlist', $1::text::jsonb)
           on conflict (key) do update set value = excluded.value`,
          [JSON.stringify(['10.255.255.0/24'])],
        );
      }
    };

    const res = await call('POST', '/api/projects/wizard', takeoverBody());
    const last = res.events.at(-1);
    expect(last?.code).toBe('shadow_config_changed');
    expect(executedVerifyCount).toBe(1);
    expect(shadowClosedCount).toBe(1);
    expect(created.shadows.ephemeralSize).toBe(0);
    const rows = await db.query('select id from projects where id = $1', [executorHook.projectId]);
    expect(rows).toHaveLength(0);
  });

  test('takeover 验证中途服务停机（shadows.close）：立即关闭句柄、中止后续版本、SSE 返回 shutting_down 且不建项目', async () => {
    onVerifyStep = async (stepIndex) => {
      if (stepIndex === 0) await created.shadows.close();
    };

    const res = await call('POST', '/api/projects/wizard', takeoverBody());
    const last = res.events.at(-1);
    expect(last?.code).toBe('shutting_down');
    expect(last?.error).toContain('服务正在关闭');
    expect(executedVerifyCount).toBe(1);
    expect(shadowClosedCount).toBe(1);
    expect(created.shadows.ephemeralSize).toBe(0);
    const rows = await db.query('select id from projects where id = $1', [executorHook.projectId]);
    expect(rows).toHaveLength(0);
  });

  test('takeover 在 Shadows 已关闭后发起：进入流之前直接返回 HTTP 503 shutting_down', async () => {
    await created.shadows.close();
    const res = await call('POST', '/api/projects/wizard', takeoverBody());
    expect(res.status).toBe(503);
    expect(res.data.code).toBe('shutting_down');
    expect(executedVerifyCount).toBe(0);
  });

  const wizardSqlBody = () => ({
    name: 'from-sql',
    groupId,
    dialect: 'pg',
    environments: [
      {
        name: 'dev',
        url: ENV_URL_EXISTING,
        production: false,
        allowSameInstance: false,
        shadowUrl: null,
      },
    ],
    content: {
      kind: 'sql',
      sql: 'CREATE TABLE public.t (id int PRIMARY KEY);',
    },
  });

  test('wizard(sql) 正常流程完成并释放跟踪，无内存泄漏', async () => {
    const res = await call('POST', '/api/projects/wizard', wizardSqlBody());
    expect(res.status).toBe(200);
    expect(res.events.at(-1)?.stage).toBe('done');
    expect(executedVerifyCount).toBe(1);
    expect(shadowClosedCount).toBe(1);
    expect(created.shadows.ephemeralSize).toBe(0);
    expect(created.shadows.size).toBe(0);
  });

  test('wizard(sql) 在 importSql 途中发生 forgetAll：立即关闭句柄、不执行 verifyScripts、SSE 返回 shadow_config_changed', async () => {
    onImportSql = async () => {
      expect(created.shadows.ephemeralSize).toBe(1);
      await created.shadows.forgetAll();
    };

    const res = await call('POST', '/api/projects/wizard', wizardSqlBody());
    const last = res.events.at(-1);
    expect(last?.code).toBe('shadow_config_changed');
    expect(executedVerifyCount).toBe(0);
    expect(shadowClosedCount).toBe(1);
    expect(created.shadows.ephemeralSize).toBe(0);
    const rows = await db.query("select id from projects where name = 'from-sql'");
    expect(rows).toHaveLength(0);
  });

  test('wizard(sql) 在 importSql 与基线验证之间发生 forgetAll：不执行 verifyScripts、绝不吞成未验证项目、SSE 返回 shadow_config_changed', async () => {
    // 模拟 importSql 完成瞬间白名单变更（通过直接改 DB allowlist，无事件也由步骤间 assertValid 拦下）
    onImportSql = async () => {
      await db.query(
        `insert into instance_settings (key, value) values ('connection_allowlist', $1::text::jsonb)
         on conflict (key) do update set value = excluded.value`,
        [JSON.stringify(['10.255.255.0/24'])],
      );
    };

    const res = await call('POST', '/api/projects/wizard', wizardSqlBody());
    const last = res.events.at(-1);
    expect(last?.code).toBe('shadow_config_changed');
    expect(executedVerifyCount).toBe(0);
    expect(shadowClosedCount).toBe(1);
    expect(created.shadows.ephemeralSize).toBe(0);
    const rows = await db.query("select id from projects where name = 'from-sql'");
    expect(rows).toHaveLength(0);
  });

  test('wizard(sql) 基线验证途中服务停机（shadows.close）：不吞成未验证项目，SSE 返回 shutting_down', async () => {
    onVerifyStep = async () => {
      await created.shadows.close();
    };

    const res = await call('POST', '/api/projects/wizard', wizardSqlBody());
    const last = res.events.at(-1);
    expect(last?.code).toBe('shutting_down');
    expect(last?.error).toContain('服务正在关闭');
    expect(shadowClosedCount).toBe(1);
    expect(created.shadows.ephemeralSize).toBe(0);
    const rows = await db.query("select id from projects where name = 'from-sql'");
    expect(rows).toHaveLength(0);
  });

  test('wizard(sql) 在 Shadows 已关闭后发起：进入流之前直接返回 HTTP 503 shutting_down', async () => {
    await created.shadows.close();
    const res = await call('POST', '/api/projects/wizard', wizardSqlBody());
    expect(res.status).toBe(503);
    expect(res.data.code).toBe('shutting_down');
    expect(executedVerifyCount).toBe(0);
  });

  test('wizard(database) 基线验证途中 forgetAll：不吞成未验证项目，SSE 返回 shadow_config_changed', async () => {
    onVerifyStep = async () => {
      await created.shadows.forgetAll();
    };

    const res = await call('POST', '/api/projects/wizard', {
      name: 'from-db',
      groupId,
      dialect: 'pg',
      environments: [
        {
          name: 'dev',
          url: ENV_URL_EXISTING,
          production: false,
          allowSameInstance: false,
          shadowUrl: null,
        },
      ],
      content: {
        kind: 'database',
        env: 'dev',
      },
    });
    const last = res.events.at(-1);
    expect(last?.code).toBe('shadow_config_changed');
    expect(shadowClosedCount).toBe(1);
    expect(created.shadows.ephemeralSize).toBe(0);
    const rows = await db.query("select id from projects where name = 'from-db'");
    expect(rows).toHaveLength(0);
  });
});
