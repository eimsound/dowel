// 外部影子库句柄（PG / MySQL / MSSQL）共用的连接生命周期：操作串行排队、懒建连、出错丢弃连接、关闭后永不重连。
import { ShadowConfigChangedError } from '../shadow.ts';
import type { TargetConnection } from './types.ts';

export interface ShadowConnection<C extends TargetConnection = TargetConnection> {
  /**
   * 排队执行一次影子库操作。`op` 拿到本次要用的连接；连接状态不可信（建连 / 加锁失败、操作没跑完、解锁失败……）时
   * 调 `discard` 丢弃它，下一次操作再重新建连。
   */
  run<T>(op: (conn: C, discard: () => Promise<void>) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/**
 * 关闭语义（Issue #154 / #180）：
 * - `close()` 同步把句柄标为已关闭，再关掉当前连接；可重复调用，并发调用会等待同一次关闭完成。
 * - 关闭之后**不再建连**：新调用的 `run`、以及排队中还没开始的操作，都直接以 ShadowConfigChangedError 拒绝，
 *   不会拿到正在关闭的连接，也不会 `connect()` 出一条没人负责关闭的新连接（缓存淘汰旧句柄后，拿着它的调用方
 *   不能悄悄连回旧影子库——例如环境已改为生产、禁止同实例影子库）。
 * - 关闭时**正在跑**的操作：无论这次操作本身成功还是失败，都以 ShadowConfigChangedError 结束、结果丢弃——
 *   配置已经变了，旧影子库上得出的结论不能再用。底层驱动会主动取消服务端在途语句并有界返回：
 *   - PG：记录会话 `pg_backend_pid()`，关闭时经短超时带外连接发 `pg_cancel_backend($1)` 后结束连接，及时释放 `dowel_shadow` 咨询锁；
 *   - MySQL：记录会话 `CONNECTION_ID()`，关闭时经短超时带外连接发 `KILL QUERY <id>`，先销毁活跃独占连接再结束连接池，不阻塞 `close()`；
 *   - MSSQL：追踪活跃 `Request`、事务与底层 TDS 连接，关闭时主动 `request.cancel()` 并经单一入口回滚空闲事务（不与在途 `commit`/`rollback` 竞态），随后关闭连接池（超时强断底层 TDS 会话以触发服务端回滚并释放 `sp_getapplock`），使 `close()` 有界返回。
 */
export const serialShadowConnection = <C extends TargetConnection = TargetConnection>(
  connect: () => C,
): ShadowConnection<C> => {
  let conn: C | null = null;
  let closed = false;
  let queue: Promise<unknown> = Promise.resolve();
  let closing: Promise<void> | null = null;
  const discard = async () => {
    const old = conn;
    conn = null;
    if (!old) return;
    const p = old.close().catch(() => {});
    const prev = closing;
    const combined = prev ? Promise.all([prev, p]).then(() => undefined) : p;
    closing = combined;
    try {
      await p;
    } finally {
      if (closing === combined) closing = null;
    }
  };
  return {
    run: <T>(op: (conn: C, discard: () => Promise<void>) => Promise<T>): Promise<T> => {
      if (closed) return Promise.reject(new ShadowConfigChangedError());
      const p = queue.then(async () => {
        if (closed) throw new ShadowConfigChangedError();
        conn ??= connect();
        let result: T;
        try {
          result = await op(conn, discard);
        } catch (e) {
          if (closed) throw new ShadowConfigChangedError();
          throw e;
        }
        if (closed) throw new ShadowConfigChangedError();
        return result;
      });
      queue = p.catch(() => {});
      return p;
    },
    close: async () => {
      closed = true;
      await discard();
      await closing;
    },
  };
};
