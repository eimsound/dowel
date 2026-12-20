// Issue #180 确定性单元测试：关闭外部影子库句柄（PG / MySQL / MSSQL）时主动取消服务端在途查询并有界返回，
// 且不破坏 #154 的 ShadowConfigChangedError 与关闭后永不重连不变量。
import { MYSQL_SHADOW_MARK_TABLE } from '@dowel/core';
import { abortMssqlDb, fromMssql, runMssqlTransaction } from '@dowel/engines';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { type ImportableSql, ShadowConfigChangedError } from '../src/shadow.ts';
import { connectMssql, mssqlShadow } from '../src/targets/mssql.ts';
import { mysqlShadow } from '../src/targets/mysql.ts';
import { pgShadow } from '../src/targets/pg.ts';
import { SHADOW_MARK } from '../src/targets/types.ts';

const pgMock = vi.hoisted(() => ({
  factory: null as ((url: string, opts: Record<string, unknown>) => unknown) | null,
}));

const mysqlMock = vi.hoisted(() => ({
  createPool: null as ((opts: Record<string, unknown>) => unknown) | null,
}));

const mssqlMock = vi.hoisted(() => ({
  poolFactory: null as ((config: Record<string, unknown>) => unknown) | null,
  requestFactory: null as ((parent: unknown) => unknown) | null,
  txFactory: null as ((parent: unknown) => unknown) | null,
}));

vi.mock('postgres', async (orig) => {
  const m = await orig<typeof import('postgres')>();
  const wrapped = (url: string, opts?: Record<string, unknown>) =>
    pgMock.factory ? pgMock.factory(url, opts ?? {}) : m.default(url, opts);
  return { ...m, default: wrapped };
});

vi.mock('mysql2/promise', async (orig) => {
  const m = await orig<typeof import('mysql2/promise')>();
  return {
    ...m,
    createPool: (opts: Record<string, unknown>) =>
      mysqlMock.createPool ? mysqlMock.createPool(opts) : m.createPool(opts),
  };
});

vi.mock('mssql', async (orig) => {
  const m = await orig<typeof import('mssql') & { default?: typeof import('mssql') }>();
  const base = m.default ?? m;
  class MockPool {
    constructor(config: Record<string, unknown>) {
      if (mssqlMock.poolFactory) return mssqlMock.poolFactory(config) as MockPool;
      return new base.ConnectionPool(config as never) as unknown as MockPool;
    }
  }
  class MockRequest {
    constructor(parent: unknown) {
      if (mssqlMock.requestFactory) return mssqlMock.requestFactory(parent) as MockRequest;
      return new base.Request(parent as never) as unknown as MockRequest;
    }
  }
  class MockTransaction {
    constructor(parent: unknown) {
      if (mssqlMock.txFactory) return mssqlMock.txFactory(parent) as MockTransaction;
      return new base.Transaction(parent as never) as unknown as MockTransaction;
    }
  }
  return {
    ...m,
    default: {
      ...base,
      ConnectionPool: MockPool,
      Request: MockRequest,
      Transaction: MockTransaction,
    },
  };
});

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}

const deferred = <T = void>(): Deferred<T> => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const settle = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    (v) => v,
    (e: unknown) => e,
  );

afterEach(() => {
  pgMock.factory = null;
  mysqlMock.createPool = null;
  mssqlMock.poolFactory = null;
  mssqlMock.requestFactory = null;
  mssqlMock.txFactory = null;
  vi.useRealTimers();
});

describe('PG 影子库句柄：close() 取消服务端在途查询', () => {
  const URL = 'postgres://u:p@127.0.0.1:5432/app_dowel';

  test('在途查询期间 close()：经带外短超时连接发 pg_cancel_backend($1)，关闭取消连接并抛 ShadowConfigChangedError，且永不重连', async () => {
    const BACKEND_PID = 42424;
    const enteredSlow = deferred();
    const slowQuery = deferred<unknown[]>();
    const instances: {
      opts: Record<string, unknown>;
      queries: { sql: string; params?: unknown[] }[];
      endCalls: ({ timeout?: number } | undefined)[];
    }[] = [];

    pgMock.factory = (_url, opts) => {
      const rec = {
        opts,
        queries: [] as { sql: string; params?: unknown[] }[],
        endCalls: [] as ({ timeout?: number } | undefined)[],
      };
      instances.push(rec);
      return {
        unsafe: async (q: string, params?: unknown[]) => {
          rec.queries.push({ sql: q, params });
          if (q.includes('pg_try_advisory_lock')) return [{ ok: true, pid: BACKEND_PID }];
          if (q.includes('shobj_description')) return [{ c: SHADOW_MARK }];
          if (q.includes('pg_cancel_backend')) {
            const err = Object.assign(new Error('canceling statement due to user request'), {
              code: '57014',
            });
            slowQuery.reject(err);
            return [{ ok: true }];
          }
          if (q.includes('SLOW_PG_DDL')) {
            enteredSlow.resolve();
            return slowQuery.promise;
          }
          return [];
        },
        end: async (endOpts?: { timeout?: number }) => {
          rec.endCalls.push(endOpts);
        },
      };
    };

    const guard = vi.fn(async () => {});
    const shadow = pgShadow(URL, null, guard);
    const inFlight = settle(shadow.importSql('SLOW_PG_DDL;' as ImportableSql));
    await enteredSlow.promise;

    // 并发调用两次 close()：只应开一次带外取消连接，且两次都等待关闭完成
    await Promise.all([shadow.close(), shadow.close()]);

    expect(await inFlight).toBeInstanceOf(ShadowConfigChangedError);
    // 1 次主连接 + 1 次带外取消连接
    expect(instances).toHaveLength(2);
    expect(guard).toHaveBeenCalledTimes(2);
    const [mainConn, cancelConn] = instances;
    expect(cancelConn!.opts.connect_timeout).toBeLessThanOrEqual(2);
    expect(cancelConn!.queries).toContainEqual({
      sql: 'select pg_cancel_backend($1) as ok',
      params: [BACKEND_PID],
    });
    expect(cancelConn!.endCalls.length).toBeGreaterThanOrEqual(1);
    expect(mainConn!.endCalls).toEqual([{ timeout: 2 }]);

    // 关闭后再次操作：直接抛 ShadowConfigChangedError，绝不再建连
    expect(await settle(shadow.importSql('SELECT 1;' as ImportableSql))).toBeInstanceOf(
      ShadowConfigChangedError,
    );
    expect(instances).toHaveLength(2);
    expect(guard).toHaveBeenCalledTimes(2);
  });

  test('空闲态 close() 与锁等待休眠中 close()：不发带外 pg_cancel_backend，且立刻唤醒休眠', async () => {
    const lockAttempted = deferred();
    let created = 0;

    pgMock.factory = () => {
      created++;
      return {
        unsafe: async (q: string) => {
          if (q.includes('pg_try_advisory_lock')) {
            lockAttempted.resolve();
            return [{ ok: false, pid: 999 }];
          }
          return [];
        },
        end: async () => {},
      };
    };

    const guard = vi.fn(async () => {});
    const shadow = pgShadow(URL, null, guard);
    const inFlight = settle(shadow.importSql('SELECT 1;' as ImportableSql));
    await lockAttempted.promise;

    const t0 = Date.now();
    await shadow.close();
    expect(await inFlight).toBeInstanceOf(ShadowConfigChangedError);
    // 必须立刻唤醒 500ms 休眠，而不是等完整 500ms
    expect(Date.now() - t0).toBeLessThan(300);
    // 只建了主连接，未建取消连接
    expect(created).toBe(1);
    expect(guard).toHaveBeenCalledTimes(1);
  });

  test('带外取消被 guard 拦截（例如白名单收紧）：不抛错、立即走 timeout:0 强关主连接', async () => {
    const enteredSlow = deferred();
    const slowQuery = deferred<unknown[]>();
    const mainEndCalls: ({ timeout?: number } | undefined)[] = [];
    let guardCount = 0;

    pgMock.factory = () => ({
      unsafe: async (q: string) => {
        if (q.includes('pg_try_advisory_lock')) return [{ ok: true, pid: 555 }];
        if (q.includes('shobj_description')) return [{ c: SHADOW_MARK }];
        if (q.includes('SLOW_PG_DDL')) {
          enteredSlow.resolve();
          return slowQuery.promise;
        }
        return [];
      },
      end: async (endOpts?: { timeout?: number }) => {
        mainEndCalls.push(endOpts);
        slowQuery.reject(new Error('CONNECTION_DESTROYED'));
      },
    });

    const guard = vi.fn(async () => {
      guardCount++;
      if (guardCount >= 2) throw new Error('blocked by tightened SSRF allowlist');
    });

    const shadow = pgShadow(URL, null, guard);
    const inFlight = settle(shadow.importSql('SLOW_PG_DDL;' as ImportableSql));
    await enteredSlow.promise;

    await expect(shadow.close()).resolves.toBeUndefined();
    expect(await inFlight).toBeInstanceOf(ShadowConfigChangedError);
    // 取消失败后直接 timeout: 0 强拆，不额外白等 2 秒
    expect(mainEndCalls).toContainEqual({ timeout: 0 });
  });

  test('带外 pg_cancel_backend 挂死超时：到达上限后强制关闭取消连接与主连接，绝不挂死', async () => {
    vi.useFakeTimers();
    const enteredSlow = deferred();
    const slowQuery = deferred<unknown[]>();
    const endCallsByInstance: ({ timeout?: number } | undefined)[][] = [];

    pgMock.factory = () => {
      const endCalls: ({ timeout?: number } | undefined)[] = [];
      endCallsByInstance.push(endCalls);
      return {
        unsafe: async (q: string) => {
          if (q.includes('pg_try_advisory_lock')) return [{ ok: true, pid: 777 }];
          if (q.includes('shobj_description')) return [{ c: SHADOW_MARK }];
          if (q.includes('pg_cancel_backend')) return new Promise(() => {});
          if (q.includes('SLOW_PG_DDL')) {
            enteredSlow.resolve();
            return slowQuery.promise;
          }
          return [];
        },
        end: async (endOpts?: { timeout?: number }) => {
          endCalls.push(endOpts);
          if (endOpts?.timeout === 0) slowQuery.reject(new Error('CONNECTION_DESTROYED'));
        },
      };
    };

    const shadow = pgShadow(URL);
    const inFlight = settle(shadow.importSql('SLOW_PG_DDL;' as ImportableSql));
    await enteredSlow.promise;

    let done = false;
    const closing = shadow.close().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(3_100);
    await closing;

    expect(done).toBe(true);
    expect(await inFlight).toBeInstanceOf(ShadowConfigChangedError);
    expect(endCallsByInstance).toHaveLength(2);
    // 取消连接和主连接都走了 timeout: 0 强制销毁
    expect(endCallsByInstance[1]).toContainEqual({ timeout: 0 });
    expect(endCallsByInstance[0]).toContainEqual({ timeout: 0 });
  });
});

describe('MySQL 影子库句柄：close() 发送 KILL QUERY 并先销毁活跃连接', () => {
  const URL = 'mysql://u:p@127.0.0.1:3306/app_dowel';

  test('在途查询期间 close()：发 KILL QUERY <id>，且在 pool.end() 前销毁独占连接，不阻塞 close()', async () => {
    const CONN_ID = 778899;
    const enteredSlow = deferred();
    const slowQuery = deferred<[unknown[], unknown]>();
    const events: string[] = [];
    const pools: {
      opts: Record<string, unknown>;
      ended: boolean;
      destroyed: boolean;
      queries: string[];
    }[] = [];

    mysqlMock.createPool = (opts) => {
      const rec = { opts, ended: false, destroyed: false, queries: [] as string[] };
      const idx = pools.length;
      pools.push(rec);

      const conn = {
        query: async (sqlText: string) => {
          rec.queries.push(sqlText);
          if (sqlText.includes('GET_LOCK')) return [[{ ok: 1, cid: String(CONN_ID) }], []];
          if (sqlText.includes('information_schema.TABLES') && sqlText.includes('COUNT(*)'))
            return [[{ n: 1 }], []];
          if (sqlText.includes(MYSQL_SHADOW_MARK_TABLE)) return [[{ mark: SHADOW_MARK }], []];
          if (sqlText.startsWith('KILL QUERY')) {
            events.push(sqlText);
            const err = Object.assign(new Error('Query execution was interrupted'), { errno: 1317 });
            slowQuery.reject(err);
            return [[], []];
          }
          if (sqlText.includes('SLOW_MYSQL_DDL')) {
            enteredSlow.resolve();
            return slowQuery.promise;
          }
          return [[], []];
        },
        release: () => {
          events.push(`pool${idx}:release`);
        },
        destroy: () => {
          rec.destroyed = true;
          events.push(`pool${idx}:destroy`);
        },
      };

      return {
        getConnection: async () => conn,
        query: conn.query,
        end: async () => {
          // 模拟真实 mysql2：若主连接池的活跃连接尚未销毁，pool.end() 会一直阻塞
          if (idx === 0 && !rec.destroyed) {
            await new Promise(() => {});
          }
          rec.ended = true;
          events.push(`pool${idx}:end`);
        },
      };
    };

    const guard = vi.fn(async () => {});
    const shadow = mysqlShadow(URL, null, guard);
    const inFlight = settle(shadow.importSql('SLOW_MYSQL_DDL;' as ImportableSql));
    await enteredSlow.promise;

    await shadow.close();
    expect(await inFlight).toBeInstanceOf(ShadowConfigChangedError);

    expect(pools).toHaveLength(2);
    expect(guard).toHaveBeenCalledTimes(2);
    expect(pools[1]!.opts.connectionLimit).toBe(1);
    expect(pools[1]!.queries).toContain(`KILL QUERY ${CONN_ID}`);
    expect(pools[1]!.destroyed).toBe(true);
    expect(pools[1]!.ended).toBe(true);
    expect(pools[0]!.destroyed).toBe(true);
    expect(pools[0]!.ended).toBe(true);
    // 顺序保证：先 KILL QUERY，再销毁主会话连接，再结束主连接池
    expect(events.indexOf(`KILL QUERY ${CONN_ID}`)).toBeLessThan(events.indexOf('pool0:destroy'));
    expect(events.indexOf('pool0:destroy')).toBeLessThan(events.indexOf('pool0:end'));

    // 关闭后绝不重连
    expect(await settle(shadow.importSql('SELECT 1;' as ImportableSql))).toBeInstanceOf(
      ShadowConfigChangedError,
    );
    expect(pools).toHaveLength(2);
    expect(guard).toHaveBeenCalledTimes(2);
  });

  test('锁等待休眠中 close()：立刻唤醒、销毁独占连接、不发 KILL QUERY', async () => {
    const lockAttempted = deferred();
    let poolCount = 0;

    mysqlMock.createPool = () => {
      poolCount++;
      let destroyed = false;
      const conn = {
        query: async (sqlText: string) => {
          if (sqlText.includes('GET_LOCK')) {
            lockAttempted.resolve();
            return [[{ ok: 0, cid: 123 }], []];
          }
          return [[], []];
        },
        release: () => {},
        destroy: () => {
          destroyed = true;
        },
      };
      return {
        getConnection: async () => conn,
        query: conn.query,
        end: async () => {
          expect(destroyed).toBe(true);
        },
      };
    };

    const guard = vi.fn(async () => {});
    const shadow = mysqlShadow(URL, null, guard);
    const inFlight = settle(shadow.importSql('SELECT 1;' as ImportableSql));
    await lockAttempted.promise;

    const t0 = Date.now();
    await shadow.close();
    expect(await inFlight).toBeInstanceOf(ShadowConfigChangedError);
    expect(Date.now() - t0).toBeLessThan(300);
    expect(poolCount).toBe(1);
    expect(guard).toHaveBeenCalledTimes(1);
  });

  test('带外 KILL QUERY 被 guard 拦截：不抛错、仍销毁主连接并快速结束 close()', async () => {
    const enteredSlow = deferred();
    const slowQuery = deferred<[unknown[], unknown]>();
    let guardCalls = 0;
    let mainDestroyed = false;
    let mainEnded = false;

    mysqlMock.createPool = () => {
      const conn = {
        query: async (sqlText: string) => {
          if (sqlText.includes('GET_LOCK')) return [[{ ok: 1, cid: 88 }], []];
          if (sqlText.includes('information_schema.TABLES') && sqlText.includes('COUNT(*)'))
            return [[{ n: 1 }], []];
          if (sqlText.includes(MYSQL_SHADOW_MARK_TABLE)) return [[{ mark: SHADOW_MARK }], []];
          if (sqlText.includes('SLOW_MYSQL_DDL')) {
            enteredSlow.resolve();
            return slowQuery.promise;
          }
          return [[], []];
        },
        release: () => {},
        destroy: () => {
          mainDestroyed = true;
          slowQuery.reject(new Error('PROTOCOL_CONNECTION_LOST'));
        },
      };
      return {
        getConnection: async () => conn,
        query: conn.query,
        end: async () => {
          if (!mainDestroyed) await new Promise(() => {});
          mainEnded = true;
        },
      };
    };

    const guard = vi.fn(async () => {
      guardCalls++;
      if (guardCalls >= 2) throw new Error('blocked');
    });

    const shadow = mysqlShadow(URL, null, guard);
    const inFlight = settle(shadow.importSql('SLOW_MYSQL_DDL;' as ImportableSql));
    await enteredSlow.promise;

    await expect(shadow.close()).resolves.toBeUndefined();
    expect(await inFlight).toBeInstanceOf(ShadowConfigChangedError);
    expect(mainDestroyed).toBe(true);
    expect(mainEnded).toBe(true);
  });

  test('带外 KILL QUERY 挂死超时：到达上限后销毁取消连接与主会话连接，绝不挂死', async () => {
    vi.useFakeTimers();
    const enteredSlow = deferred();
    const slowQuery = deferred<[unknown[], unknown]>();
    const destroyedByPool: boolean[] = [];
    const endedByPool: boolean[] = [];

    mysqlMock.createPool = () => {
      const idx = destroyedByPool.length;
      destroyedByPool.push(false);
      endedByPool.push(false);
      const conn = {
        query: async (sqlText: string) => {
          if (sqlText.includes('GET_LOCK')) return [[{ ok: 1, cid: 99 }], []];
          if (sqlText.includes('information_schema.TABLES') && sqlText.includes('COUNT(*)'))
            return [[{ n: 1 }], []];
          if (sqlText.includes(MYSQL_SHADOW_MARK_TABLE)) return [[{ mark: SHADOW_MARK }], []];
          if (sqlText.startsWith('KILL QUERY')) return new Promise<[unknown[], unknown]>(() => {});
          if (sqlText.includes('SLOW_MYSQL_DDL')) {
            enteredSlow.resolve();
            return slowQuery.promise;
          }
          return [[], []];
        },
        release: () => {},
        destroy: () => {
          destroyedByPool[idx] = true;
          if (idx === 0) slowQuery.reject(new Error('PROTOCOL_CONNECTION_LOST'));
        },
      };
      return {
        getConnection: async () => conn,
        query: conn.query,
        end: async () => {
          if (!destroyedByPool[idx]) await new Promise(() => {});
          endedByPool[idx] = true;
        },
      };
    };

    const shadow = mysqlShadow(URL);
    const inFlight = settle(shadow.importSql('SLOW_MYSQL_DDL;' as ImportableSql));
    await enteredSlow.promise;

    let done = false;
    const closing = shadow.close().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(3_100);
    await closing;

    expect(done).toBe(true);
    expect(await inFlight).toBeInstanceOf(ShadowConfigChangedError);
    expect(destroyedByPool).toEqual([true, true]);
    expect(endedByPool).toEqual([true, true]);
  });
});

describe('MSSQL 影子库句柄与适配器：close() 取消活跃 Request 并回滚活跃事务', () => {
  const URL = 'mssql://sa:Pass123!@127.0.0.1:1433/app_dowel?trustServerCertificate=true';

  test('mssqlShadow 在途 Request 期间 close()：主动 request.cancel()，pool.close() 不阻塞，且永不重连', async () => {
    const enteredSlow = deferred();
    const slowDone = deferred<{ recordset: unknown[] }>();
    let activeBorrowed = 0;
    let poolClosedWaiter: (() => void) | null = null;
    let cancelCalls = 0;
    let poolCount = 0;

    mssqlMock.poolFactory = () => {
      poolCount++;
      return {
        on: () => {},
        connect: async () => {},
        close: async () => {
          // 模拟真实 tarn：只要还有借出未归还的连接，pool.close() 就会一直等
          if (activeBorrowed > 0) {
            await new Promise<void>((r) => {
              poolClosedWaiter = r;
            });
          }
        },
      };
    };

    mssqlMock.requestFactory = () => ({
      input: () => {},
      query: async (q: string) => {
        if (q.includes('sp_getapplock')) return { recordset: [{ rc: 0 }] };
        if (q.includes('DB_NAME()')) return { recordset: [{ dbName: 'app_dowel' }] };
        if (q.includes('sys.extended_properties') && q.includes('class = 0')) {
          return { recordset: [{ v: SHADOW_MARK }] };
        }
        return { recordset: [] };
      },
      batch: async (q: string) => {
        if (q.includes('WAITFOR DELAY')) {
          activeBorrowed++;
          enteredSlow.resolve();
          try {
            return await slowDone.promise;
          } finally {
            activeBorrowed--;
            if (activeBorrowed === 0) poolClosedWaiter?.();
          }
        }
        return { recordset: [] };
      },
      cancel: () => {
        cancelCalls++;
        const err = Object.assign(new Error('Canceled.'), { code: 'ECANCEL' });
        slowDone.reject(err);
      },
    });

    const guard = vi.fn(async () => {});
    const shadow = mssqlShadow(URL, null, guard);
    const inFlight = settle(shadow.importSql("WAITFOR DELAY '00:01:00';" as ImportableSql));
    await enteredSlow.promise;

    await shadow.close();
    expect(await inFlight).toBeInstanceOf(ShadowConfigChangedError);
    expect(cancelCalls).toBe(1);
    expect(activeBorrowed).toBe(0);

    // 关闭后绝不重连
    expect(await settle(shadow.importSql('SELECT 1;' as ImportableSql))).toBeInstanceOf(
      ShadowConfigChangedError,
    );
    expect(poolCount).toBe(1);
    expect(guard).toHaveBeenCalledTimes(1);
  });

  test('fromMssql + runMssqlTransaction：在途请求 cancel 触发回滚；语句间隙空闲事务直接 rollback 释放连接', async () => {
    let txRolledBack = 0;
    let reqCanceled = 0;
    const reqGate = deferred<{ recordset: unknown[] }>();
    const reqEntered = deferred();

    mssqlMock.txFactory = () => ({
      begin: async () => {},
      commit: async () => {},
      rollback: async () => {
        txRolledBack++;
      },
    });

    mssqlMock.requestFactory = () => ({
      input: () => {},
      query: async () => {
        reqEntered.resolve();
        return reqGate.promise;
      },
      batch: async () => ({ recordset: [] }),
      cancel: () => {
        reqCanceled++;
        reqGate.reject(Object.assign(new Error('Canceled.'), { code: 'ECANCEL' }));
      },
    });

    // 场景 1：事务内有在途请求 → abortMssqlDb 调 request.cancel() → runMssqlTransaction 捕获后自动 rollback
    const db1 = fromMssql({} as never);
    const txRun1 = settle(runMssqlTransaction(db1, () => db1.query('SELECT 1')));
    await reqEntered.promise;
    abortMssqlDb(db1);
    const err1 = await txRun1;
    expect(err1).toBeInstanceOf(Error);
    expect(reqCanceled).toBe(1);
    expect(txRolledBack).toBe(1);

    // 场景 2：事务打开但正处于语句间隙（无在途请求）→ abortMssqlDb 直接触发 tx.rollback() 释放连接
    const pauseGate = deferred();
    const enteredPause = deferred();
    const db2 = fromMssql({} as never);
    const txRun2 = settle(
      runMssqlTransaction(db2, async () => {
        enteredPause.resolve();
        await pauseGate.promise;
      }),
    );
    await enteredPause.promise;
    abortMssqlDb(db2);
    expect(txRolledBack).toBe(2);
    pauseGate.resolve();
    const err2 = await txRun2;
    expect(err2).toBeInstanceOf(Error);
  });

  test('connectMssql：若 pool.close() 仍挂死（如网络黑洞），超时后强制关闭 beforeConnect 记录的底层连接并返回', async () => {
    vi.useFakeTimers();
    let tdsClosed = false;

    mssqlMock.poolFactory = (config) => ({
      on: () => {},
      connect: async () => {
        const beforeConnect = config.beforeConnect as ((c: unknown) => void) | undefined;
        beforeConnect?.({
          once: () => {},
          close: () => {
            tdsClosed = true;
          },
        });
      },
      close: () => new Promise<void>(() => {}),
    });

    mssqlMock.requestFactory = () => ({
      input: () => {},
      query: async () => ({ recordset: [{ n: 1 }] }),
      batch: async () => ({ recordset: [] }),
      cancel: () => {},
    });

    const c = connectMssql(URL, 5);
    await c.db.query('SELECT 1');

    let finished = false;
    const closing = c.close().then(() => {
      finished = true;
    });
    await vi.advanceTimersByTimeAsync(3_100);
    await closing;

    expect(finished).toBe(true);
    expect(tdsClosed).toBe(true);
  });

  test('MSSQL 事务终结严格串行（模拟 tedious _acquiredConnection 一次性约束）：语句间隙 abort 后 fn 抛错、reserve 子事务 mid-COMMIT 时 close、beforeCommit 内 abort 均绝不二次终结', async () => {
    // 模拟 mssql@12.8.4 tedious/transaction.js 的真实约束：
    // begin() 持有单一 _acquiredConnection；commit()/rollback() 结束时移除监听并置空 _acquiredConnection；
    // 若在途终结期间再发起第二次 commit()/rollback()，第一个完成后置空连接，第二个必抛 TypeError 崩溃。
    const createStrictTx = (gates: {
      commitStarted?: Deferred;
      commitGate?: Deferred;
      rollbackStarted?: Deferred;
      rollbackGate?: Deferred;
    }) => {
      let acquiredConnection: { removeListener: () => void } | null = null;
      let inFlightEnd: 'commit' | 'rollback' | null = null;
      const stats = { commitCalls: 0, rollbackCalls: 0, crashes: [] as unknown[] };
      const tx = {
        begin: async () => {
          acquiredConnection = { removeListener: () => {} };
        },
        commit: async () => {
          stats.commitCalls++;
          if (!acquiredConnection)
            throw Object.assign(new Error('Transaction has not begun.'), { code: 'ENOTBEGUN' });
          if (inFlightEnd) {
            const crash = new TypeError("Cannot read properties of null (reading 'commitTransaction')");
            stats.crashes.push(crash);
            throw crash;
          }
          inFlightEnd = 'commit';
          gates.commitStarted?.resolve();
          await gates.commitGate?.promise;
          try {
            acquiredConnection!.removeListener();
          } catch (e) {
            stats.crashes.push(e);
            throw e;
          } finally {
            acquiredConnection = null;
            inFlightEnd = null;
          }
        },
        rollback: async () => {
          stats.rollbackCalls++;
          if (!acquiredConnection)
            throw Object.assign(new Error('Transaction has not begun.'), { code: 'ENOTBEGUN' });
          if (inFlightEnd) {
            const crash = new TypeError("Cannot read properties of null (reading 'rollbackTransaction')");
            stats.crashes.push(crash);
            throw crash;
          }
          inFlightEnd = 'rollback';
          gates.rollbackStarted?.resolve();
          await gates.rollbackGate?.promise;
          try {
            acquiredConnection!.removeListener();
          } catch (e) {
            stats.crashes.push(e);
            throw e;
          } finally {
            acquiredConnection = null;
            inFlightEnd = null;
          }
        },
      };
      return { tx, stats };
    };

    // 场景 A：事务语句间隙 abortMssqlDb 启动 rollback，在 rollback 完成前 fn 抛出错误
    {
      const rollbackStarted = deferred();
      const rollbackGate = deferred();
      const enteredPause = deferred();
      const pauseGate = deferred();
      const strict = createStrictTx({ rollbackStarted, rollbackGate });
      mssqlMock.txFactory = () => strict.tx;

      const db = fromMssql({} as never);
      let txSettled = false;
      const txRun = settle(
        runMssqlTransaction(db, async () => {
          enteredPause.resolve();
          await pauseGate.promise;
          throw new Error('fn failed between statements');
        }),
      ).then((res) => {
        txSettled = true;
        return res;
      });

      await enteredPause.promise;
      abortMssqlDb(db);
      await rollbackStarted.promise;

      // rollback 仍在途时恢复 fn 并抛错：catch 必须复用同一 rollback Promise，绝不发第二次 tx.rollback()
      pauseGate.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(strict.stats.rollbackCalls).toBe(1);
      expect(strict.stats.commitCalls).toBe(0);
      expect(strict.stats.crashes).toEqual([]);
      expect(txSettled).toBe(false);

      rollbackGate.resolve();
      const err = await txRun;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe('fn failed between statements');
      expect(strict.stats).toEqual({ commitCalls: 0, rollbackCalls: 1, crashes: [] });
    }

    // 场景 B：connectMssql().db.reserve() 子连接事务处于 mid-COMMIT 期间触发 c.close()
    {
      const commitStarted = deferred();
      const commitGate = deferred();
      const strict = createStrictTx({ commitStarted, commitGate });
      let activeChildTx = 0;
      let childPoolCloseWaiter: (() => void) | null = null;
      let childPoolClosed = false;
      let poolIndex = 0;

      mssqlMock.poolFactory = () => {
        const idx = poolIndex++;
        return {
          on: () => {},
          connect: async () => {},
          close: async () => {
            if (idx === 1 && activeChildTx > 0) {
              await new Promise<void>((r) => {
                childPoolCloseWaiter = r;
              });
            }
            if (idx === 1) childPoolClosed = true;
          },
        };
      };
      mssqlMock.txFactory = () => ({
        begin: async () => {
          activeChildTx++;
          await strict.tx.begin();
        },
        commit: async () => {
          try {
            await strict.tx.commit();
          } finally {
            activeChildTx--;
            if (activeChildTx === 0) childPoolCloseWaiter?.();
          }
        },
        rollback: async () => {
          try {
            await strict.tx.rollback();
          } finally {
            activeChildTx--;
            if (activeChildTx === 0) childPoolCloseWaiter?.();
          }
        },
      });

      const c = connectMssql(URL, 5);
      const child = await c.db.reserve!();
      const txRun = runMssqlTransaction(child, async () => 'committed-ok');
      await commitStarted.promise;

      // mid-COMMIT 期间关闭父连接：级联 abortMssqlDb(child) 必须复用在途 commit Promise，绝不并发 rollback
      const closing = c.close();
      expect(strict.stats.commitCalls).toBe(1);
      expect(strict.stats.rollbackCalls).toBe(0);
      expect(strict.stats.crashes).toEqual([]);

      commitGate.resolve();
      await expect(txRun).resolves.toBe('committed-ok');
      await closing;
      await Promise.resolve();
      expect(childPoolClosed).toBe(true);
      expect(strict.stats).toEqual({ commitCalls: 1, rollbackCalls: 0, crashes: [] });
    }

    // 场景 C：beforeCommit 钩子内发生 abortMssqlDb → 必须在 tx.commit() 前拦下并只走一次 rollback
    {
      const rollbackGate = deferred();
      const strict = createStrictTx({ rollbackGate });
      mssqlMock.txFactory = () => strict.tx;
      const afterCommit = vi.fn();

      const db = fromMssql({} as never);
      const txRun = settle(
        runMssqlTransaction(db, async () => 'never-committed', {
          beforeCommit: () => {
            abortMssqlDb(db);
          },
          afterCommit,
        }),
      );

      rollbackGate.resolve();
      const err = await txRun;
      expect(err).toBeInstanceOf(Error);
      expect((err as { code?: string }).code).toBe('ECONNCLOSED');
      expect(afterCommit).not.toHaveBeenCalled();
      expect(strict.stats).toEqual({ commitCalls: 0, rollbackCalls: 1, crashes: [] });
    }

    // 场景 D：在途 Request 尚未完成取消时重复调用 abortMssqlDb → 只 cancel 一次、绝不抢跑 rollback
    {
      const reqEntered = deferred();
      const reqGate = deferred<{ recordset: unknown[] }>();
      let cancelCalls = 0;
      const strict = createStrictTx({});
      mssqlMock.txFactory = () => strict.tx;
      mssqlMock.requestFactory = () => ({
        input: () => {},
        query: async () => {
          reqEntered.resolve();
          return reqGate.promise;
        },
        batch: async () => ({ recordset: [] }),
        cancel: () => {
          cancelCalls++;
        },
      });

      const db = fromMssql({} as never);
      const txRun = settle(runMssqlTransaction(db, () => db.query('SELECT 1')));
      await reqEntered.promise;

      abortMssqlDb(db);
      abortMssqlDb(db);
      expect(cancelCalls).toBe(1);
      expect(strict.stats.rollbackCalls).toBe(0);

      reqGate.reject(Object.assign(new Error('Canceled.'), { code: 'ECANCEL' }));
      const err = await txRun;
      expect(err).toBeInstanceOf(Error);
      expect(strict.stats).toEqual({ commitCalls: 0, rollbackCalls: 1, crashes: [] });
    }
  });
});
