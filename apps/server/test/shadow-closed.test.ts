// 影子库句柄关闭之后不能再用、也不能悄悄重连（Issue #154）：
// - serialShadowConnection（PG / MySQL / MSSQL 共用）的关闭语义：关闭后新操作 / 排队中的操作拒绝且不建连，
//   在途操作以 ShadowConfigChangedError 结束，close() 进行中开始的操作拿不到正在关闭的连接；
// - 三个外部影子库实现的真实接线：用“连接前检查”（guard）当建连计数器，不连任何真实数据库；
// - 生产环境的例子：环境改成禁止同实例影子库时，拿着旧句柄、正在做多步操作的请求连不回旧影子库；
// - Shadows.forProject 每次 await 之后都重新检查 closed 与失效代际，不把旧配置句柄或关闭之后建出的句柄放进缓存。
import { emptyModel } from '@dowel/core';
import type { Db } from '@dowel/engines';
import { HTTPException } from 'hono/http-exception';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import type { ClusterEvent, ClusterEventHandler, EventBus, ReconnectHandler } from '../src/bus.ts';
import { openPlatformDb } from '../src/db.ts';
import { encrypt } from '../src/secrets.ts';
import {
  type ImportableSql,
  type Shadow,
  ShadowConfigChangedError,
  ShadowError,
  ShadowShuttingDownError,
  ShadowUnavailableError,
} from '../src/shadow.ts';
import { ProjectGoneError, Shadows } from '../src/shadows.ts';
import { registerTargetDriver } from '../src/targets.ts';
import { mssqlShadow } from '../src/targets/mssql.ts';
import { mysqlShadow } from '../src/targets/mysql.ts';
import { pgShadow, pgTargetDriver } from '../src/targets/pg.ts';
import { serialShadowConnection } from '../src/targets/shadow-handle.ts';
import { sqliteMemoryShadow } from '../src/targets/sqlite.ts';
import type {
  ConnectionGuard,
  PreparedShadow,
  ShadowSource,
  TargetConnection,
} from '../src/targets/types.ts';
import { verifyOnShadows } from '../src/versions.ts';

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

const deferred = (): Deferred => {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

/** 立刻挂上处理器（避免未处理的 rejection），返回 resolve 值或 rejection 原因 */
const settle = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    (v) => v,
    (e: unknown) => e,
  );

const empty = emptyModel('pg');

/** 依次调用句柄的全部操作，返回每个操作的结果 / 错误 */
const everyOp = (s: Shadow) =>
  Promise.all([
    settle(s.importSql('select 1' as ImportableSql)),
    settle(s.verify(empty, empty)),
    settle(s.verifyScripts(empty, empty, [], [])),
    settle(s.canonicalize(empty, empty)),
  ]);

describe('serialShadowConnection：关闭语义', () => {
  const fakeConnections = () => {
    const opened: (TargetConnection & { close: ReturnType<typeof vi.fn<() => Promise<void>>> })[] = [];
    let closeGate: Promise<void> | null = null;
    const connect = () => {
      const c = {
        db: {} as Db,
        close: vi.fn(async () => {
          await closeGate;
        }),
      };
      opened.push(c);
      return c;
    };
    return {
      opened,
      connect,
      holdClose: (p: Promise<void>) => {
        closeGate = p;
      },
    };
  };

  test('关闭后：新操作与排队中的操作都拒绝、不建连；在途操作即使成功也丢弃结果', async () => {
    const { opened, connect } = fakeConnections();
    const s = serialShadowConnection(connect);
    expect(await s.run(async () => 'first')).toBe('first');
    expect(opened).toHaveLength(1);

    const entered = deferred();
    const gate = deferred();
    const inFlight = settle(
      s.run(async () => {
        entered.resolve();
        await gate.promise;
        return 'stale result';
      }),
    );
    const queuedOp = vi.fn(async () => 'queued');
    const queued = settle(s.run(queuedOp));
    await entered.promise;

    await s.close();
    expect(opened[0]!.close).toHaveBeenCalledTimes(1);
    const afterOp = vi.fn(async () => 'after');
    const after = settle(s.run(afterOp));

    gate.resolve();
    expect(await inFlight).toBeInstanceOf(ShadowConfigChangedError);
    expect(await queued).toBeInstanceOf(ShadowConfigChangedError);
    expect(await after).toBeInstanceOf(ShadowConfigChangedError);
    expect(queuedOp).not.toHaveBeenCalled();
    expect(afterOp).not.toHaveBeenCalled();
    expect(opened).toHaveLength(1);
  });

  test('在途操作失败（连接被关掉引发的驱动错误）：同样以“配置已变更”结束，不是“影子库不可用”', async () => {
    const { opened, connect } = fakeConnections();
    const s = serialShadowConnection(connect);
    const entered = deferred();
    const gate = deferred();
    const inFlight = settle(
      s.run(async () => {
        entered.resolve();
        await gate.promise;
        throw new ShadowUnavailableError('连接失败：write CONNECTION_ENDED');
      }),
    );
    await entered.promise;
    await s.close();
    gate.resolve();
    const e = await inFlight;
    expect(e).toBeInstanceOf(ShadowConfigChangedError);
    expect((e as Error).message).toBe('影子库配置已变更，请重试');
    expect(opened).toHaveLength(1);
  });

  test('close() 进行中（还在等旧连接关完）开始的操作直接拒绝，拿不到正在关闭的连接', async () => {
    const { opened, connect, holdClose } = fakeConnections();
    const s = serialShadowConnection(connect);
    await s.run(async () => {});
    const closeGate = deferred();
    holdClose(closeGate.promise);

    const closing = s.close();
    const op = vi.fn(async () => 'x');
    const during = settle(s.run(op));
    expect(await during).toBeInstanceOf(ShadowConfigChangedError);
    expect(op).not.toHaveBeenCalled();
    closeGate.resolve();
    await closing;
    // 重复关闭无害
    await s.close();
    expect(opened).toHaveLength(1);
  });

  test('未关闭时：出错丢弃连接，下一次操作照常重新建连（原有行为）', async () => {
    const { opened, connect } = fakeConnections();
    const s = serialShadowConnection(connect);
    const e = await settle(
      s.run(async (_c, discard) => {
        await discard();
        throw new ShadowUnavailableError('连接失败');
      }),
    );
    expect(e).toBeInstanceOf(ShadowUnavailableError);
    expect(e).not.toBeInstanceOf(ShadowConfigChangedError);
    expect(await s.run(async () => 'ok')).toBe('ok');
    expect(opened).toHaveLength(2);
    expect(opened[0]!.close).toHaveBeenCalledTimes(1);
  });
});

// 连接前检查（guard）在每条新连接第一次用之前调用一次：用它数“建了几条连接”，并让它失败或挂起，不连任何真实数据库
describe.each([
  { engine: 'PG', make: (g: ConnectionGuard) => pgShadow('postgres://u:p@127.0.0.1:1/app_dowel', null, g) },
  {
    engine: 'MySQL',
    make: (g: ConnectionGuard) => mysqlShadow('mysql://u:p@127.0.0.1:1/app_dowel', null, g),
  },
  {
    engine: 'MSSQL',
    make: (g: ConnectionGuard) => mssqlShadow('mssql://u:p@127.0.0.1:1/app_dowel', null, g),
  },
])('$engine 影子库句柄：关闭后不重连', ({ make }) => {
  test('关闭后每个操作都以“配置已变更”拒绝，且不再建连', async () => {
    const guard = vi.fn(async () => {
      throw new Error('test: blocked before connecting');
    });
    const s = make(guard);
    // 关闭前：照常建连（这里被 guard 拦下），报的是“影子库不可用”
    const before = await settle(s.verify(empty, empty));
    expect(before).toBeInstanceOf(ShadowUnavailableError);
    expect(guard).toHaveBeenCalledTimes(1);

    await s.close();
    for (const r of await everyOp(s)) expect(r).toBeInstanceOf(ShadowConfigChangedError);
    expect(guard).toHaveBeenCalledTimes(1);
  });

  test('正在建连的在途操作遇到 close()：以“配置已变更”结束；关闭期间和之后的操作不建新连接', async () => {
    const entered = deferred();
    const gate = deferred();
    const guard = vi.fn(async () => {
      entered.resolve();
      await gate.promise;
    });
    const s = make(guard);
    const inFlight = settle(s.verify(empty, empty));
    await entered.promise;

    // MySQL / MSSQL 的连接关闭要等正在进行的建连结束，所以先不 await
    const closing = s.close();
    const during = settle(s.verifyScripts(empty, empty, [], []));
    gate.resolve();
    await closing;

    expect(await inFlight).toBeInstanceOf(ShadowConfigChangedError);
    expect(await during).toBeInstanceOf(ShadowConfigChangedError);
    for (const r of await everyOp(s)) expect(r).toBeInstanceOf(ShadowConfigChangedError);
    expect(guard).toHaveBeenCalledTimes(1);
  });
});

describe('SQLite :memory: 影子库句柄：关闭后拒绝所有操作', () => {
  const emptySqlite = emptyModel('sqlite');

  test('关闭后全部 4 个操作以“配置已变更”拒绝；在途操作完成前关闭也丢弃结果', async () => {
    const s = sqliteMemoryShadow();
    expect((await s.verify(emptySqlite, emptySqlite)).ok).toBe(true);

    // 发起在途操作并在其完成前触发 close()，结果必须被丢弃并报配置已变更
    const inFlight = settle(s.verify(emptySqlite, emptySqlite));
    await s.close();
    expect(await inFlight).toBeInstanceOf(ShadowConfigChangedError);

    const results = await Promise.all([
      settle(s.importSql('CREATE TABLE t (id INTEGER PRIMARY KEY);' as ImportableSql)),
      settle(s.verify(emptySqlite, emptySqlite)),
      settle(s.verifyScripts(emptySqlite, emptySqlite, [], [])),
      settle(s.canonicalize(emptySqlite, emptySqlite)),
    ]);
    for (const r of results) expect(r).toBeInstanceOf(ShadowConfigChangedError);
  });
});

// ───── Shadows 缓存 ─────

const PID = 'p-closed';
const EID = 'e-closed';
const URL_1 = 'postgres://u:p@db-1.invalid:5432/app';
const URL_2 = 'postgres://u:p@db-2.invalid:5432/app';
const URL_3 = 'postgres://u:p@db-3.invalid:5432/app';

type Prepare = (env: ShadowSource, schemas: string[] | null) => Promise<PreparedShadow>;
let prepareImpl: Prepare | null = null;
const prevSecret = process.env.DOWEL_SECRET;

beforeAll(() => {
  process.env.DOWEL_SECRET = 'shadow-closed-test-16chars';
  registerTargetDriver({
    ...pgTargetDriver,
    prepareShadow: (env, schemas) => prepareImpl!(env!, schemas),
  });
});

afterAll(() => {
  registerTargetDriver(pgTargetDriver);
  if (prevSecret === undefined) delete process.env.DOWEL_SECRET;
  else process.env.DOWEL_SECRET = prevSecret;
});

/** 假总线：事件只在测试调用 deliver 时送达，并等处理器跑完 */
const fakeBus = () => {
  const events = new Set<ClusterEventHandler>();
  const reconnects = new Set<ReconnectHandler>();
  const bus = {
    replicaId: 'rep-b',
    onEvent: (h: ClusterEventHandler) => {
      events.add(h);
      return () => events.delete(h);
    },
    onReconnect: (h: ReconnectHandler) => {
      reconnects.add(h);
      return () => reconnects.delete(h);
    },
    publish: async () => {},
  };
  const deliver = async (event: Omit<ClusterEvent & { t: 'shadows.forget' }, 'origin'>) => {
    for (const h of events) await h({ ...event, origin: 'rep-a' });
  };
  return { bus: bus as unknown as EventBus, deliver };
};

const setup = async (env: { production: boolean; allowSameInstance: boolean }) => {
  const db = await openPlatformDb(':memory:');
  await db.query("insert into groups (id, slug, name) values ('g-closed', 'g-closed', '组')");
  await db.query(
    "insert into projects (id, name, group_id, slug) values ($1, '项目', 'g-closed', 'p-closed')",
    [PID],
  );
  await db.query(
    `insert into environments (id, project_id, name, url_enc, production, allow_same_instance, shadow_url_enc)
     values ($1, $2, 'prod', $3, $4, $5, null)`,
    [EID, PID, encrypt(URL_1), env.production, env.allowSameInstance],
  );
  const fb = fakeBus();
  // 不注入 guard：forProject 自己的白名单复查不参与计数，建连只由影子库句柄自己的 guard 计数
  const shadows = new Shadows(db, undefined, fb.bus);
  return { db, shadows, deliver: fb.deliver };
};

describe('生产环境的例子：改为禁止同实例影子库后，拿着旧句柄的请求连不回旧影子库', () => {
  const SAME_INSTANCE = 'postgres://u:p@127.0.0.1:1/app_dowel';
  let ctx: Awaited<ReturnType<typeof setup>>;
  let entered: Deferred;
  let gate: Deferred;
  let connGuard: ReturnType<typeof vi.fn<ConnectionGuard>>;

  beforeEach(async () => {
    ctx = await setup({ production: true, allowSameInstance: true });
    entered = deferred();
    gate = deferred();
    // 旧句柄的第一条连接“正在建立”（多步操作的第一步在途）
    connGuard = vi.fn<ConnectionGuard>(async () => {
      entered.resolve();
      await gate.promise;
    });
    prepareImpl = async (env, schemas) => {
      // 生产且不允许同实例：交给真实的 PG 驱动，它在连库之前就拒绝（preConnect）
      if (env.production && !env.allowSameInstance) return pgTargetDriver.prepareShadow(env, schemas);
      return {
        shadow: pgShadow(SAME_INSTANCE, schemas, connGuard),
        label: `${env.name}：app_dowel`,
        url: SAME_INSTANCE,
        created: null,
      };
    };
  });

  afterEach(async () => {
    gate.resolve();
    prepareImpl = null;
    await ctx.shadows.close();
    await ctx.db.close();
  });

  const forbidSameInstance = () =>
    ctx.db.query('update environments set allow_same_instance = false where id = $1', [EID]);

  test.each([
    { via: '本副本改配置（路由调用 shadows.forget）', evict: () => ctx.shadows.forget(EID) },
    {
      via: '其他副本改配置（shadows.forget 事件按最新配置复核）',
      evict: () => ctx.deliver({ t: 'shadows.forget', envIds: [EID] }),
    },
  ])('$via', async ({ evict }) => {
    const held = await ctx.shadows.forProject(PID, EID);
    const step1 = settle(held.shadow.verify(empty, empty));
    await entered.promise;

    await forbidSameInstance();
    await evict();
    expect(ctx.shadows.size).toBe(0);
    gate.resolve();

    expect(await step1).toBeInstanceOf(ShadowConfigChangedError);
    // 多步操作的下一步：拿着旧句柄，也连不回旧的同实例影子库
    expect(await settle(held.shadow.verifyScripts(empty, empty, [], []))).toBeInstanceOf(
      ShadowConfigChangedError,
    );
    expect(await settle(held.shadow.canonicalize(empty, empty))).toBeInstanceOf(ShadowConfigChangedError);
    expect(connGuard).toHaveBeenCalledTimes(1);

    // 重新取影子库：按最新配置，生产环境禁止同实例
    const again = await settle(ctx.shadows.forProject(PID, EID));
    expect(again).toBeInstanceOf(ShadowError);
    expect((again as ShadowError).preConnect).toBe(true);
    expect(connGuard).toHaveBeenCalledTimes(1);
    expect(ctx.shadows.size).toBe(0);
  });
});

interface FakeShadow extends Shadow {
  url: string;
  close: ReturnType<typeof vi.fn<() => Promise<void>>>;
  /** 让下一次 close() 挂起，直到 release */
  holdClose(): { entered: Promise<void>; release: () => void };
}

describe('Shadows.forProject：每次 await 之后都重新检查 closed 与失效代际', () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  const built: FakeShadow[] = [];
  /** 按 prepareShadow 调用顺序挂起：hooks[i] 存在就在第 i 次调用里等它 */
  let hooks: (() => Promise<void>)[] = [];
  let calls = 0;

  const holdPrepare = (index: number) => {
    const entered = deferred();
    const gate = deferred();
    hooks[index] = async () => {
      entered.resolve();
      await gate.promise;
    };
    return { entered: entered.promise, release: () => gate.resolve() };
  };

  beforeEach(async () => {
    ctx = await setup({ production: false, allowSameInstance: false });
    built.length = 0;
    hooks = [];
    calls = 0;
    prepareImpl = async (env) => {
      const url = env.url;
      await hooks[calls++]?.();
      let hold: { entered: Deferred; gate: Deferred } | null = null;
      const shadow: FakeShadow = {
        url,
        importSql: async () => {
          throw new Error('not used');
        },
        verify: async () => {
          throw new Error('not used');
        },
        verifyScripts: async () => {
          throw new Error('not used');
        },
        canonicalize: async () => [],
        close: vi.fn(async () => {
          const h = hold;
          hold = null;
          if (h) {
            h.entered.resolve();
            await h.gate.promise;
          }
        }),
        holdClose: () => {
          const h = { entered: deferred(), gate: deferred() };
          hold = h;
          return { entered: h.entered.promise, release: () => h.gate.resolve() };
        },
      };
      built.push(shadow);
      return { shadow, label: env.name, url, created: null };
    };
  });

  afterEach(async () => {
    prepareImpl = null;
    await ctx.shadows.close();
    await ctx.db.close();
  });

  const changeUrl = (url: string) =>
    ctx.db.query('update environments set url_enc = $2 where id = $1', [EID, encrypt(url)]);

  /** 挂起下一次读环境配置的 SQL（forProject 的复核查库） */
  const holdNextEnvQuery = () => {
    const entered = deferred();
    const gate = deferred();
    const origQuery = ctx.db.query.bind(ctx.db);
    let intercepted = false;
    const spy = vi.spyOn(ctx.db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
      if (!intercepted && sql.includes('from environments e join projects p')) {
        intercepted = true;
        entered.resolve();
        await gate.promise;
      }
      return origQuery(sql, params);
    }) as typeof ctx.db.query);
    return {
      entered: entered.promise,
      release: () => gate.resolve(),
      restore: () => {
        gate.resolve();
        spy.mockRestore();
      },
    };
  };

  /** 先查库拿到当前配置快照，再把结果挂起，模拟读环境配置晚到 */
  const holdNextEnvResult = () => {
    const entered = deferred();
    const gate = deferred();
    const origQuery = ctx.db.query.bind(ctx.db);
    let intercepted = false;
    const spy = vi.spyOn(ctx.db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
      if (!intercepted && sql.includes('from environments e join projects p')) {
        intercepted = true;
        const result = await origQuery(sql, params);
        entered.resolve();
        await gate.promise;
        return result;
      }
      return origQuery(sql, params);
    }) as typeof ctx.db.query);
    return {
      entered: entered.promise,
      release: () => gate.resolve(),
      restore: () => {
        gate.resolve();
        spy.mockRestore();
      },
    };
  };

  test('旧配置的请求晚完成：不关掉缓存里按新配置建好的条目，自己的旧句柄关掉并返回新条目', async () => {
    // 请求 A 读到旧连接串、卡在建连
    const a = holdPrepare(0);
    const pA = ctx.shadows.forProject(PID, EID);
    await a.entered;
    // 配置改了；另一个请求按新配置建好条目放进缓存
    await changeUrl(URL_2);
    const b = (await ctx.shadows.forProject(PID, EID)).shadow as FakeShadow;
    expect(b.url).toBe(URL_2);

    a.release();
    const res = await pA;
    const sA = built.find((s) => s.url === URL_1)!;
    expect(built).toHaveLength(2);
    expect(res.shadow).toBe(b);
    expect(sA.close).toHaveBeenCalledTimes(1);
    expect(b.close).not.toHaveBeenCalled();
    expect(ctx.shadows.size).toBe(1);
    expect((await ctx.shadows.forProject(PID, EID)).shadow).toBe(b);
  });

  /**
   * 共同前奏：请求 C 读到 URL_1 卡在建连；配置改成 URL_2（事件还没到）；请求 A 读到 URL_2 也卡在建连；
   * C 先完成，把 URL_1 的条目放进缓存；A 完成时发现缓存里的条目和自己不一致、复核后确认自己才是最新配置，
   * 于是去关 C 的条目——这次关闭被挂起，返回挂起时的状态。
   */
  const staleEntryBeingClosed = async () => {
    const c = holdPrepare(0);
    const pC = ctx.shadows.forProject(PID, EID);
    await c.entered;
    await changeUrl(URL_2);
    const a = holdPrepare(1);
    const pA = settle(ctx.shadows.forProject(PID, EID));
    await a.entered;
    c.release();
    const sC = (await pC).shadow as FakeShadow;
    expect(sC.url).toBe(URL_1);
    const closingC = sC.holdClose();
    a.release();
    await closingC.entered;
    const sA = built[1]!;
    expect(sA.url).toBe(URL_2);
    return { pA, sA, sC, releaseCloseC: closingC.release };
  };

  test('关旧条目期间晚到的失效事件（配置又变了）：不把已过期的句柄放进缓存，按最新配置重建', async () => {
    const { pA, sA, sC, releaseCloseC } = await staleEntryBeingClosed();
    await changeUrl(URL_3);
    // 晚到的事件：此时缓存已空，复核什么都没做就返回
    await ctx.deliver({ t: 'shadows.forget', envIds: [EID] });
    releaseCloseC();

    const res = (await pA) as { shadow: FakeShadow };
    expect(res.shadow.url).toBe(URL_3);
    expect(sA.close).toHaveBeenCalledTimes(1);
    expect(sC.close).toHaveBeenCalledTimes(1);
    expect(res.shadow.close).not.toHaveBeenCalled();
    expect(ctx.shadows.size).toBe(1);
    expect((await ctx.shadows.forProject(PID, EID)).shadow).toBe(res.shadow);
  });

  test('关旧条目期间 Shadows.close()：不把句柄放进已关闭的缓存，关掉它并报服务正在关闭', async () => {
    const { pA, sA, releaseCloseC } = await staleEntryBeingClosed();
    const closing = ctx.shadows.close();
    releaseCloseC();
    await closing;

    const e = await pA;
    expect(e).toBeInstanceOf(ShadowShuttingDownError);
    expect(e).not.toBeInstanceOf(ShadowError);
    expect((e as ShadowShuttingDownError).code).toBe('shutting_down');
    expect((e as Error).message).toContain('服务正在关闭');
    expect(sA.close).toHaveBeenCalledTimes(1);
    expect(ctx.shadows.size).toBe(0);
  });

  test('复核最新配置（读平台库）期间 Shadows.close()：同样关掉新建的句柄，缓存保持为空', async () => {
    const a = holdPrepare(0);
    const pA = settle(ctx.shadows.forProject(PID, EID));
    await a.entered;
    // 建连期间收到失效事件（缓存为空，只推进代际），A 完成后要复核最新配置
    await ctx.deliver({ t: 'shadows.forget', envIds: [EID] });
    const held = holdNextEnvQuery();
    try {
      a.release();
      await held.entered;
      await ctx.shadows.close();
      held.release();

      const e = await pA;
      expect(e).toBeInstanceOf(ShadowShuttingDownError);
      expect(e).not.toBeInstanceOf(ShadowError);
      expect(built[0]!.close).toHaveBeenCalledTimes(1);
      expect(ctx.shadows.size).toBe(0);
    } finally {
      held.restore();
    }
  });

  test('Shadows.close() 之后再取影子库：直接以 ShadowShuttingDownError 拒绝，不建任何影子库', async () => {
    await ctx.shadows.close();
    const err = await settle(ctx.shadows.forProject(PID, EID));
    expect(err).toBeInstanceOf(ShadowShuttingDownError);
    expect(err).not.toBeInstanceOf(ShadowError);
    expect((err as ShadowShuttingDownError).code).toBe('shutting_down');
    expect(await settle(ctx.shadows.forProject(PID))).toBeInstanceOf(ShadowShuttingDownError);
    expect(await settle(ctx.shadows.forProjectTarget(PID))).toBeInstanceOf(ShadowShuttingDownError);
    expect(await settle(ctx.shadows.forProjectEngineVersions(PID))).toBeInstanceOf(ShadowShuttingDownError);
    expect(built).toHaveLength(0);
    expect(ctx.shadows.size).toBe(0);
  });

  test('配置一直在变、重试用尽：报“配置已变更，请重试”，不带“影子库不可用”前缀', async () => {
    // 每次建连期间都来一次失效事件并改配置
    const urls = [URL_2, URL_3, URL_1, URL_2];
    for (let i = 0; i < 4; i++) {
      hooks[i] = async () => {
        await changeUrl(urls[i]!);
        await ctx.deliver({ t: 'shadows.forget', envIds: [EID] });
      };
    }
    const e = await settle(ctx.shadows.forProject(PID, EID));
    expect(e).toBeInstanceOf(ShadowConfigChangedError);
    expect((e as Error).message).toBe('影子库配置已变更，请重试');
    expect(ctx.shadows.size).toBe(0);
    for (const s of built) expect(s.close).toHaveBeenCalledTimes(1);
  });

  test('单影子库选影（forProjectTarget）：候选环境报“配置已变更”时整体抛出重试，不把这个版本组当成不可用回退', async () => {
    const urls = [URL_2, URL_3, URL_1, URL_2];
    for (let i = 0; i < 4; i++) {
      hooks[i] = async () => {
        await changeUrl(urls[i]!);
        await ctx.deliver({ t: 'shadows.forget', envIds: [EID] });
      };
    }
    expect(await settle(ctx.shadows.forProjectTarget(PID))).toBeInstanceOf(ShadowConfigChangedError);
    expect(ctx.shadows.size).toBe(0);
  });

  describe('单影子库选影（forProjectTarget）：拿到第一个可用影子库即返回（Issue #202）', () => {
    const E15 = 'e-target-15';
    const E16 = 'e-target-16';
    /** 环境按 URL 区分：EID（未探测版本，null 组）= URL_1，PG 15 = URL_2，PG 16 = URL_3 */
    const failing = new Map<string, () => Error>();

    beforeEach(async () => {
      failing.clear();
      for (const [id, name, url, num] of [
        [E16, 'pg16', URL_3, 160004],
        [E15, 'pg15', URL_2, 150007],
      ] as const) {
        await ctx.db.query(
          `insert into environments (id, project_id, name, url_enc, production, allow_same_instance, shadow_url_enc, engine_version_num)
           values ($1, $2, $3, $4, false, false, null, $5)`,
          [id, PID, name, encrypt(url), num],
        );
      }
      const base = prepareImpl!;
      prepareImpl = async (env, schemas) => {
        const err = failing.get(env.url);
        if (err) throw err();
        return base(env, schemas);
      };
    });

    test('最低版本组可用：只为它建影子库，其余版本组（含未知版本组）不建连', async () => {
      const res = await ctx.shadows.forProjectTarget(PID);
      expect(res.label).toBe('pg15');
      expect(built.map((b) => b.url)).toEqual([URL_2]);
      expect(ctx.shadows.has(E15)).toBe(true);
      expect(ctx.shadows.has(E16)).toBe(false);
      expect(ctx.shadows.has(EID)).toBe(false);
    });

    test('最低版本组不可用（ShadowError）：回退到下一个版本组，拿到后不再尝试未知版本组', async () => {
      failing.set(URL_2, () => new ShadowError('pg15 连不上'));
      const res = await ctx.shadows.forProjectTarget(PID);
      expect(res.label).toBe('pg16');
      expect(built.map((b) => b.url)).toEqual([URL_3]);
      expect(ctx.shadows.has(EID)).toBe(false);
    });

    test('全部版本组都不可用：报最低版本组的首个原因（已脱敏）', async () => {
      failing.set(URL_2, () => new ShadowError('pg15 连不上：postgres://u:secret@db-2.invalid:5432/app'));
      failing.set(URL_3, () => new ShadowError('pg16 连不上'));
      failing.set(URL_1, () => new ShadowError('未知版本连不上'));
      const e = await settle(ctx.shadows.forProjectTarget(PID));
      expect(e).toBeInstanceOf(ShadowError);
      expect((e as Error).message).toMatch(/^pg15 连不上/);
      expect((e as Error).message).not.toContain('secret');
      expect(built).toHaveLength(0);
    });

    test.each([
      {
        name: 'ShadowConfigChangedError',
        make: () => new ShadowConfigChangedError(),
        type: ShadowConfigChangedError,
      },
      {
        name: 'ShadowShuttingDownError',
        make: () => new ShadowShuttingDownError(),
        type: ShadowShuttingDownError,
      },
      { name: 'ProjectGoneError', make: () => new ProjectGoneError(), type: ProjectGoneError },
    ])('最低版本组报 $name：直接抛出，不回退到后面的版本组', async ({ make, type }) => {
      failing.set(URL_2, make);
      expect(await settle(ctx.shadows.forProjectTarget(PID))).toBeInstanceOf(type);
      expect(built).toHaveLength(0);
      expect(ctx.shadows.size).toBe(0);
    });

    test('Issue #208：全部候选都在连库前失败（preConnect: true）时保留 preConnect: true 与首个原因', async () => {
      failing.set(
        URL_2,
        () =>
          new ShadowError('pg15 生产禁同实例：postgres://u:secret@db-2.invalid:5432/app', {
            preConnect: true,
          }),
      );
      failing.set(URL_3, () => new ShadowError('pg16 生产禁同实例', { preConnect: true }));
      failing.set(URL_1, () => new ShadowError('未知版本生产禁同实例', { preConnect: true }));
      const e = await settle(ctx.shadows.forProjectTarget(PID));
      expect(e).toBeInstanceOf(ShadowError);
      expect((e as ShadowError).preConnect).toBe(true);
      expect((e as Error).message).toMatch(/^pg15 生产禁同实例/);
      expect((e as Error).message).not.toContain('secret');
      expect(built).toHaveLength(0);
    });

    test('Issue #208：真实 PG 生产环境（allowSameInstance: false）全部候选 preConnect 拒绝时保留 preConnect: true', async () => {
      await ctx.db.query(
        'update environments set production = true, allow_same_instance = false where project_id = $1',
        [PID],
      );
      prepareImpl = (env, schemas) => pgTargetDriver.prepareShadow(env, schemas);
      const e = await settle(ctx.shadows.forProjectTarget(PID));
      expect(e).toBeInstanceOf(ShadowError);
      expect((e as ShadowError).preConnect).toBe(true);
      expect((e as Error).message).toContain('生产环境');
    });

    test('Issue #208：混合失败（先 preConnect 后建连失败）时 preConnect 必须为 false', async () => {
      failing.set(URL_2, () => new ShadowError('pg15 生产禁同实例', { preConnect: true }));
      failing.set(URL_3, () => new ShadowUnavailableError('pg16 连接被拒绝'));
      failing.set(URL_1, () => new ShadowError('未知版本生产禁同实例', { preConnect: true }));
      const e = await settle(ctx.shadows.forProjectTarget(PID));
      expect(e).toBeInstanceOf(ShadowError);
      expect((e as ShadowError).preConnect).toBe(false);
      expect((e as Error).message).toBe('pg15 生产禁同实例');
    });

    test('Issue #208：混合失败（先建连失败后 preConnect）时 preConnect 必须为 false', async () => {
      failing.set(URL_2, () => new ShadowUnavailableError('pg15 连接被拒绝'));
      failing.set(URL_3, () => new ShadowError('pg16 生产禁同实例', { preConnect: true }));
      failing.set(URL_1, () => new ShadowError('未知版本生产禁同实例', { preConnect: true }));
      const e = await settle(ctx.shadows.forProjectTarget(PID));
      expect(e).toBeInstanceOf(ShadowError);
      expect((e as ShadowError).preConnect).toBe(false);
      expect((e as Error).message).toContain('pg15 连接被拒绝');
    });

    test('Issue #208：同版本组内混合失败（非生产建连失败 + 生产 preConnect 失败）时 preConnect 必须为 false', async () => {
      const E15_PROD = 'e-target-15-prod';
      const URL_4 = 'postgres://u:p@db-4.invalid:5432/app';
      await ctx.db.query(
        `insert into environments (id, project_id, name, url_enc, production, allow_same_instance, shadow_url_enc, engine_version_num)
         values ($1, $2, 'pg15-prod', $3, true, false, null, 150007)`,
        [E15_PROD, PID, encrypt(URL_4)],
      );
      failing.set(URL_2, () => new ShadowUnavailableError('pg15 非生产连接失败'));
      failing.set(URL_4, () => new ShadowError('pg15 生产禁同实例', { preConnect: true }));
      failing.set(URL_3, () => new ShadowError('pg16 生产禁同实例', { preConnect: true }));
      failing.set(URL_1, () => new ShadowError('未知版本生产禁同实例', { preConnect: true }));
      const e = await settle(ctx.shadows.forProjectTarget(PID));
      expect(e).toBeInstanceOf(ShadowError);
      expect((e as ShadowError).preConnect).toBe(false);
    });
  });

  test('按完整版本选影（forProjectEngineVersions）：候选环境报“配置已变更”时整体抛出重试，不记录到 skipped', async () => {
    const urls = [URL_2, URL_3, URL_1, URL_2];
    for (let i = 0; i < 4; i++) {
      hooks[i] = async () => {
        await changeUrl(urls[i]!);
        await ctx.deliver({ t: 'shadows.forget', envIds: [EID] });
      };
    }
    expect(await settle(ctx.shadows.forProjectEngineVersions(PID))).toBeInstanceOf(ShadowConfigChangedError);
    expect(ctx.shadows.size).toBe(0);
  });

  test('多版本闭环验证（verifyOnShadows）：任一完整版本组遇到已关闭句柄时直接抛出 ShadowConfigChangedError，不跳过漏验', async () => {
    const closed = pgShadow('postgres://u:p@127.0.0.1:1/app_dowel');
    await closed.close();
    const passingShadow: Shadow = {
      importSql: async () => {
        throw new Error('not used');
      },
      verify: async () => {
        throw new Error('not used');
      },
      verifyScripts: async () => ({
        ok: true,
        up: [],
        down: [],
        upDiff: [],
        downDiff: [],
        risks: [],
        error: null,
        engineVersion: '18.0',
      }),
      canonicalize: async () => [],
      close: async () => {},
    };
    const spy = vi.spyOn(ctx.shadows, 'forProjectEngineVersions').mockResolvedValueOnce({
      entries: [
        { engineVersion: '18.0', envId: EID, shadow: passingShadow, label: 'env-18' },
        { engineVersion: '17.4', envId: 'e-17', shadow: closed, label: 'env-17' },
      ],
      skipped: [],
      environments: [
        { id: EID, name: 'env-18', engineVersion: '18.0' },
        { id: 'e-17', name: 'env-17', engineVersion: '17.4' },
      ],
      identical: false,
    });
    try {
      const err = await settle(
        verifyOnShadows(ctx.shadows, PID, 'pg', {
          from: empty,
          to: empty,
          up: [],
          down: [],
          checkDown: true,
          scope: null,
        }),
      );
      expect(err).toBeInstanceOf(ShadowConfigChangedError);
    } finally {
      spy.mockRestore();
    }
  });

  test('读环境配置返回旧快照且晚到（本副本改配置 + forget）：不关掉 B 已建好的新条目，也不按旧配置 prepareShadow', async () => {
    const held = holdNextEnvResult();
    try {
      const pA = ctx.shadows.forProject(PID, EID);
      await held.entered;

      await changeUrl(URL_2);
      await ctx.shadows.forget(EID);
      const b = (await ctx.shadows.forProject(PID, EID)).shadow as FakeShadow;
      expect(b.url).toBe(URL_2);

      held.release();
      const resA = await pA;
      expect(b.close).not.toHaveBeenCalled();
      expect(resA.shadow).toBe(b);
      expect(built.map((s) => s.url)).toEqual([URL_2]);
      expect(ctx.shadows.size).toBe(1);
    } finally {
      held.restore();
    }
  });

  test('读环境配置返回旧快照且晚到（本副本改配置 + forget，缓存为空）：不拿旧配置去 prepareShadow', async () => {
    const held = holdNextEnvResult();
    try {
      const pA = ctx.shadows.forProject(PID, EID);
      await held.entered;

      await changeUrl(URL_2);
      await ctx.shadows.forget(EID);

      held.release();
      const resA = await pA;
      expect(built.map((s) => s.url)).toEqual([URL_2]);
      expect((resA.shadow as FakeShadow).url).toBe(URL_2);
      expect(ctx.shadows.size).toBe(1);
    } finally {
      held.restore();
    }
  });

  test('读环境配置返回旧快照且晚到（他副本改配置、事件未送达，B 已按新配置建好）：不关掉 B 的新条目，也不缓存旧配置', async () => {
    const held = holdNextEnvResult();
    try {
      const pA = ctx.shadows.forProject(PID, EID);
      await held.entered;

      await changeUrl(URL_2);
      const b = (await ctx.shadows.forProject(PID, EID)).shadow as FakeShadow;
      expect(b.url).toBe(URL_2);

      held.release();
      const resA = await pA;
      expect(b.close).not.toHaveBeenCalled();
      expect(resA.shadow).toBe(b);
      expect(built.map((s) => s.url)).toEqual([URL_2]);
      expect(ctx.shadows.size).toBe(1);
    } finally {
      held.restore();
    }
  });

  test('他副本改配置且缓存为空、事件尚未送达：暂存句柄会在事件送达后立刻关闭，持有者报“配置已变更”且不重连', async () => {
    const connGuard = vi.fn<ConnectionGuard>(async () => {});
    prepareImpl = async (env, schemas) => {
      const shadow = pgShadow(env.url, schemas, connGuard);
      built.push({
        url: env.url,
        importSql: shadow.importSql.bind(shadow),
        verify: shadow.verify.bind(shadow),
        verifyScripts: shadow.verifyScripts.bind(shadow),
        canonicalize: shadow.canonicalize.bind(shadow),
        close: vi.fn(() => shadow.close()),
        holdClose: () => {
          throw new Error('not used');
        },
      });
      return { shadow, label: env.name, url: env.url, created: null };
    };
    const held = holdNextEnvResult();
    try {
      const pA = ctx.shadows.forProject(PID, EID);
      await held.entered;

      // 另一副本把配置改为 URL_2，但缓存为空且事件尚未送达，本副本此时客观上无法得知
      await changeUrl(URL_2);
      held.release();
      const resA = await pA;
      expect(built).toHaveLength(1);
      expect(built[0]!.url).toBe(URL_1);
      expect(ctx.shadows.size).toBe(1);

      // 一旦远端 shadows.forget 事件送达，立即按最新配置淘汰并关闭该旧句柄
      await ctx.deliver({ t: 'shadows.forget', envIds: [EID] });
      expect(ctx.shadows.size).toBe(0);
      expect(await settle(resA.shadow.verify(empty, empty))).toBeInstanceOf(ShadowConfigChangedError);
      expect(connGuard).not.toHaveBeenCalled();

      const fresh = await ctx.shadows.forProject(PID, EID);
      expect(built).toHaveLength(2);
      expect(built[1]!.url).toBe(URL_2);
      expect(fresh.shadow).not.toBe(resA.shadow);
    } finally {
      held.restore();
    }
  });

  test('resolveBeforePrepare 期间配置一直在变（防活锁）：重试用尽报“配置已变更”，不调用 prepareShadow', async () => {
    const origQuery = ctx.db.query.bind(ctx.db);
    const spy = vi.spyOn(ctx.db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
      const rows = await origQuery(sql, params);
      if (sql.includes('from environments e join projects p')) {
        await ctx.deliver({ t: 'shadows.forget', envIds: [EID] });
      }
      return rows;
    }) as typeof ctx.db.query);
    try {
      const e = await settle(ctx.shadows.forProject(PID, EID));
      expect(e).toBeInstanceOf(ShadowConfigChangedError);
      expect((e as Error).message).toBe('影子库配置已变更，请重试');
      expect(built).toHaveLength(0);
      expect(ctx.shadows.size).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  test('resolveBeforePrepare 关旧条目期间 Shadows.close()：不拿新配置 prepareShadow，关完后报服务正在关闭', async () => {
    const s1 = (await ctx.shadows.forProject(PID, EID)).shadow as FakeShadow;
    expect(s1.url).toBe(URL_1);
    await changeUrl(URL_2);

    const closingS1 = s1.holdClose();
    const pB = settle(ctx.shadows.forProject(PID, EID));
    await closingS1.entered;

    const closingShadows = ctx.shadows.close();
    closingS1.release();
    await closingShadows;

    const e = await pB;
    expect(e).toBeInstanceOf(ShadowShuttingDownError);
    expect(e).not.toBeInstanceOf(ShadowError);
    expect((e as Error).message).toContain('服务正在关闭');
    expect(built).toHaveLength(1);
    expect(ctx.shadows.size).toBe(0);
  });

  test('admit 复核期间白名单收紧：重新校验 guard 并拒绝、关掉自建句柄，不放进缓存', async () => {
    let blocked = false;
    const fb = fakeBus();
    const guard = vi.fn(async () => {
      if (blocked) throw new ShadowUnavailableError('目标主机不在白名单中');
    });
    const guarded = new Shadows(ctx.db, guard, fb.bus);
    const a = holdPrepare(0);
    try {
      const pA = settle(guarded.forProject(PID, EID));
      await a.entered;

      // 建连期间 URL 没变，仅收紧白名单并推进失效代际，触发 admit 复核
      blocked = true;
      await fb.deliver({ t: 'shadows.forget', envIds: [EID] });
      a.release();

      const e = await pA;
      expect(e).toBeInstanceOf(ShadowUnavailableError);
      expect((e as Error).message).toContain('白名单');
      expect(built).toHaveLength(1);
      expect(built[0]!.close).toHaveBeenCalledTimes(1);
      expect(guarded.size).toBe(0);
    } finally {
      a.release();
      await guarded.close();
    }
  });

  test('resolveBeforePrepare：第二次读配置晚到期间缓存被替换成更新条目，不能误杀', async () => {
    const x = (await ctx.shadows.forProject(PID, EID)).shadow as FakeShadow;
    await changeUrl(URL_2);
    const origQuery = ctx.db.query.bind(ctx.db);
    let n = 0;
    const entered = deferred();
    const gate = deferred();
    const spy = vi.spyOn(ctx.db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
      if (sql.includes('from environments e join projects p') && ++n === 2) {
        const r = await origQuery(sql, params);
        entered.resolve();
        await gate.promise;
        return r;
      }
      return origQuery(sql, params);
    }) as typeof ctx.db.query);
    try {
      const pA = ctx.shadows.forProject(PID, EID);
      await entered.promise;
      await changeUrl(URL_3);
      const y = (await ctx.shadows.forProject(PID, EID)).shadow as FakeShadow;
      expect(y.url).toBe(URL_3);
      expect(x.close).toHaveBeenCalledTimes(1);

      gate.resolve();
      const resA = await pA;
      expect(y.close).not.toHaveBeenCalled();
      expect(resA.shadow).toBe(y);
      expect(built.map((s) => s.url)).toEqual([URL_1, URL_3]);
      expect(ctx.shadows.size).toBe(1);
    } finally {
      gate.resolve();
      spy.mockRestore();
    }
  });

  test('admit：复核读配置晚到期间缓存被替换成更新条目，不能误杀', async () => {
    const a = holdPrepare(0);
    const pA = ctx.shadows.forProject(PID, EID);
    await a.entered;
    await ctx.deliver({ t: 'shadows.forget', envIds: [EID] });

    const held = holdNextEnvResult();
    try {
      a.release();
      await held.entered;
      await changeUrl(URL_2);
      const y = (await ctx.shadows.forProject(PID, EID)).shadow as FakeShadow;
      expect(y.url).toBe(URL_2);

      held.release();
      const resA = await pA;
      expect(y.close).not.toHaveBeenCalled();
      expect(resA.shadow).toBe(y);
      expect(built[0]!.close).toHaveBeenCalledTimes(1);
      expect(ctx.shadows.size).toBe(1);
    } finally {
      held.restore();
    }
  });

  test('resolveBeforePrepare：重读配置期间配置回退且失效代际推进（缓存仍为原条目），不误杀', async () => {
    const x = (await ctx.shadows.forProject(PID, EID)).shadow as FakeShadow;
    await changeUrl(URL_2);
    const origQuery = ctx.db.query.bind(ctx.db);
    let n = 0;
    const entered = deferred();
    const gate = deferred();
    const spy = vi.spyOn(ctx.db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
      if (sql.includes('from environments e join projects p') && ++n === 2) {
        const r = await origQuery(sql, params);
        entered.resolve();
        await gate.promise;
        return r;
      }
      return origQuery(sql, params);
    }) as typeof ctx.db.query);
    try {
      const pA = ctx.shadows.forProject(PID, EID);
      await entered.promise;
      await changeUrl(URL_1);
      await ctx.deliver({ t: 'shadows.forget', envIds: [EID] });

      gate.resolve();
      const resA = await pA;
      expect(x.close).not.toHaveBeenCalled();
      expect(resA.shadow).toBe(x);
      expect(built).toHaveLength(1);
      expect(ctx.shadows.size).toBe(1);
    } finally {
      gate.resolve();
      spy.mockRestore();
    }
  });

  test('readValidatedEnv：旧快照晚到被白名单拒绝时，不误杀缓存里已按新配置建好的合法条目', async () => {
    const blockedUrls = new Set([URL_1]);
    const fb = fakeBus();
    const guard = vi.fn(async (url: string) => {
      if (blockedUrls.has(url)) throw new ShadowUnavailableError('目标主机不在白名单中');
    });
    const guarded = new Shadows(ctx.db, guard, fb.bus);
    const held = holdNextEnvResult();
    try {
      const pA = settle(guarded.forProject(PID, EID));
      await held.entered;

      await changeUrl(URL_2);
      const b = (await guarded.forProject(PID, EID)).shadow as FakeShadow;
      expect(b.url).toBe(URL_2);

      held.release();
      const errA = await pA;
      expect(errA).toBeInstanceOf(ShadowUnavailableError);
      expect((errA as Error).message).toContain('白名单');
      expect(b.close).not.toHaveBeenCalled();
      expect(guarded.size).toBe(1);
      expect((await guarded.forProject(PID, EID)).shadow).toBe(b);

      // 对照：最新配置本身也被白名单拒绝时，命中同指纹的条目会正常关闭淘汰
      blockedUrls.add(URL_2);
      const errB = await settle(guarded.forProject(PID, EID));
      expect(errB).toBeInstanceOf(ShadowUnavailableError);
      expect((errB as Error).message).toContain('白名单');
      expect(b.close).toHaveBeenCalledTimes(1);
      expect(guarded.size).toBe(0);
    } finally {
      held.restore();
      await guarded.close();
    }
  });

  test('admit：复核读配置期间配置回退且失效代际推进（缓存仍为原条目），不误杀', async () => {
    const c = holdPrepare(0);
    const pC = ctx.shadows.forProject(PID, EID);
    await c.entered;
    await changeUrl(URL_2);
    const a = holdPrepare(1);
    const pA = ctx.shadows.forProject(PID, EID);
    await a.entered;

    c.release();
    const x = (await pC).shadow as FakeShadow;
    expect(x.url).toBe(URL_1);

    const held = holdNextEnvResult();
    try {
      a.release();
      await held.entered;
      await changeUrl(URL_1);
      await ctx.deliver({ t: 'shadows.forget', envIds: [EID] });

      held.release();
      const resA = await pA;
      expect(x.close).not.toHaveBeenCalled();
      expect(resA.shadow).toBe(x);
      expect(built[1]!.close).toHaveBeenCalledTimes(1);
      expect(ctx.shadows.size).toBe(1);
    } finally {
      held.restore();
    }
  });

  test('forgetProject：查库补全环境 ID 期间不误关已按新配置建好的条目', async () => {
    const x = (await ctx.shadows.forProject(PID, EID)).shadow as FakeShadow;
    await ctx.db.query('update projects set schemas = $2 where id = $1', [PID, JSON.stringify(['app'])]);

    const origQuery = ctx.db.query.bind(ctx.db);
    const entered = deferred();
    const gate = deferred();
    let intercepted = false;
    const spy = vi.spyOn(ctx.db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
      if (
        !intercepted &&
        sql.includes('select id from environments where project_id = $1') &&
        !sql.includes('order by')
      ) {
        intercepted = true;
        entered.resolve();
        await gate.promise;
      }
      return origQuery(sql, params);
    }) as typeof ctx.db.query);
    try {
      const forgetting = ctx.shadows.forgetProject(PID);
      await entered.promise;
      expect(x.close).toHaveBeenCalledTimes(1);

      const y = (await ctx.shadows.forProject(PID, EID)).shadow as FakeShadow;
      gate.resolve();
      await forgetting;

      expect(x.close).toHaveBeenCalledTimes(1);
      expect(y.close).not.toHaveBeenCalled();
      expect(ctx.shadows.size).toBe(1);
      expect((await ctx.shadows.forProject(PID, EID)).shadow).toBe(y);
    } finally {
      gate.resolve();
      spy.mockRestore();
    }
  });

  test('pruneRemovedForProject：列环境返回旧快照且晚到时，不误杀挂起期间新建并已缓存的环境', async () => {
    const e1 = (await ctx.shadows.forProject(PID, EID)).shadow as FakeShadow;

    const origQuery = ctx.db.query.bind(ctx.db);
    const entered = deferred();
    const gate = deferred();
    let intercepted = false;
    const spy = vi.spyOn(ctx.db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
      if (
        !intercepted &&
        sql.includes('select id from environments where project_id = $1 order by created_at')
      ) {
        intercepted = true;
        const r = await origQuery(sql, params);
        entered.resolve();
        await gate.promise;
        return r;
      }
      return origQuery(sql, params);
    }) as typeof ctx.db.query);
    try {
      const pList = ctx.shadows.forProject(PID);
      await entered.promise;

      await ctx.db.query(
        `insert into environments (id, project_id, name, url_enc, production, allow_same_instance, shadow_url_enc)
         values ('e-closed-2', $1, 'staging', $2, false, false, null)`,
        [PID, encrypt(URL_2)],
      );
      const e2 = (await ctx.shadows.forProject(PID, 'e-closed-2')).shadow as FakeShadow;
      expect(e2.url).toBe(URL_2);

      gate.resolve();
      const resList = await pList;
      expect(resList.shadow).toBe(e1);
      expect(e2.close).not.toHaveBeenCalled();
      expect(ctx.shadows.has('e-closed-2')).toBe(true);
      expect(ctx.shadows.size).toBe(2);
    } finally {
      gate.resolve();
      spy.mockRestore();
    }
  });

  test('forProjectEngineVersions / pruneRemovedForProject：列环境返回旧快照且晚到时，不误杀挂起期间新建并已缓存的环境', async () => {
    const e1 = (await ctx.shadows.forProject(PID, EID)).shadow as FakeShadow;

    const origQuery = ctx.db.query.bind(ctx.db);
    const entered = deferred();
    const gate = deferred();
    let intercepted = false;
    const spy = vi.spyOn(ctx.db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
      if (
        !intercepted &&
        sql.includes('engine_version, engine_version_num') &&
        sql.includes('from environments where project_id = $1 order by created_at')
      ) {
        intercepted = true;
        const r = await origQuery(sql, params);
        entered.resolve();
        await gate.promise;
        return r;
      }
      return origQuery(sql, params);
    }) as typeof ctx.db.query);
    try {
      const pList = ctx.shadows.forProjectEngineVersions(PID);
      await entered.promise;

      await ctx.db.query(
        `insert into environments (id, project_id, name, url_enc, production, allow_same_instance, shadow_url_enc)
         values ('e-closed-2', $1, 'staging', $2, false, false, null)`,
        [PID, encrypt(URL_2)],
      );
      const e2 = (await ctx.shadows.forProject(PID, 'e-closed-2')).shadow as FakeShadow;
      expect(e2.url).toBe(URL_2);

      gate.resolve();
      const sel = await pList;
      expect(sel.entries.map((e) => e.envId)).toEqual([EID]);
      expect(sel.entries[0]?.shadow).toBe(e1);
      expect(e2.close).not.toHaveBeenCalled();
      expect(ctx.shadows.has('e-closed-2')).toBe(true);
      expect(ctx.shadows.size).toBe(2);
    } finally {
      gate.resolve();
      spy.mockRestore();
    }
  });

  test('Issue #181：SQLite 项目在 Shadows.close() 之后调用 forProject / forProjectTarget / forProjectEngineVersions 也报 ShadowShuttingDownError', async () => {
    const pidSqlite = 'p-closed-sqlite';
    await ctx.db.query(
      "insert into projects (id, name, dialect, group_id, slug) values ($1, 'sqlite项目', 'sqlite', 'g-closed', 'p-closed-sqlite')",
      [pidSqlite],
    );
    await ctx.shadows.close();
    expect(await settle(ctx.shadows.forProject(pidSqlite))).toBeInstanceOf(ShadowShuttingDownError);
    expect(await settle(ctx.shadows.forProjectTarget(pidSqlite))).toBeInstanceOf(ShadowShuttingDownError);
    expect(await settle(ctx.shadows.forProjectEngineVersions(pidSqlite))).toBeInstanceOf(
      ShadowShuttingDownError,
    );
  });

  test('Issue #181：forProjectEngineVersions 多版本组中途遇到 Shadows.close() 直接抛出 ShadowShuttingDownError，不记入 skipped', async () => {
    const E2 = 'e-closed-v2';
    await ctx.db.query(
      `insert into environments (id, project_id, name, url_enc, production, allow_same_instance, shadow_url_enc, engine_version, engine_version_num)
       values ($1, $2, 'pg17', $3, false, false, null, '17.4', 170004)`,
      [E2, PID, encrypt(URL_2)],
    );
    hooks[0] = async () => {
      await ctx.shadows.close();
    };
    const err = await settle(ctx.shadows.forProjectEngineVersions(PID));
    expect(err).toBeInstanceOf(ShadowShuttingDownError);
    expect(err).not.toBeInstanceOf(ShadowError);
    expect(ctx.shadows.size).toBe(0);
  });

  test('Issue #190：跨项目传入其他项目的 env ID 报 404，绝不驱逐或关闭归属项目的缓存句柄，也不干扰其在途建连', async () => {
    const pidOther = 'p-other';
    await ctx.db.query(
      "insert into projects (id, name, group_id, slug) values ($1, '其他项目', 'g-closed', 'p-other')",
      [pidOther],
    );

    // 1. 已缓存条目：跨项目传入 EID 返回 404，不驱逐缓存也不关闭句柄
    const owned = (await ctx.shadows.forProject(PID, EID)).shadow as FakeShadow;
    expect(ctx.shadows.has(EID)).toBe(true);

    const err = await settle(ctx.shadows.forProject(pidOther, EID));
    expect(err).toBeInstanceOf(HTTPException);
    expect((err as HTTPException).status).toBe(404);
    expect((err as HTTPException).message).toBe('环境不存在');
    expect(owned.close).not.toHaveBeenCalled();
    expect(ctx.shadows.has(EID)).toBe(true);
    expect((await ctx.shadows.forProject(PID, EID)).shadow).toBe(owned);

    // 2. 在途建连期间：跨项目传入另一个已归属 PID 的 env ID 报 404，不推进 invalidationGen、不导致在途建连额外复核或重试
    const E2 = 'e-owned-inflight';
    await ctx.db.query(
      `insert into environments (id, project_id, name, url_enc, production, allow_same_instance, shadow_url_enc)
       values ($1, $2, 'staging', $3, false, false, null)`,
      [E2, PID, encrypt(URL_2)],
    );
    const held = holdPrepare(1);
    const inFlight = ctx.shadows.forProject(PID, E2);
    await held.entered;
    const crossErr = await settle(ctx.shadows.forProject(pidOther, E2));
    expect(crossErr).toBeInstanceOf(HTTPException);
    expect((crossErr as HTTPException).status).toBe(404);
    held.release();
    const settledOwned = await inFlight;
    expect(ctx.shadows.has(E2)).toBe(true);
    expect((settledOwned.shadow as FakeShadow).close).not.toHaveBeenCalled();
  });

  test('Issue #190：同项目删除环境返回 404 时，仍然正常驱逐并关闭本地缓存句柄', async () => {
    const owned = (await ctx.shadows.forProject(PID, EID)).shadow as FakeShadow;
    expect(ctx.shadows.has(EID)).toBe(true);

    await ctx.db.query('delete from environments where id = $1', [EID]);
    const err = await settle(ctx.shadows.forProject(PID, EID));
    expect(err).toBeInstanceOf(HTTPException);
    expect((err as HTTPException).status).toBe(404);
    expect((err as HTTPException).message).toBe('环境不存在');
    expect(owned.close).toHaveBeenCalledTimes(1);
    expect(ctx.shadows.has(EID)).toBe(false);
    expect(ctx.shadows.size).toBe(0);
  });
});
