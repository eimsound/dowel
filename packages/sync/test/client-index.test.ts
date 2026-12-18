// Issue #206：SyncClient 在存在 pending 修改与 rebuild 重放时始终维护独立增量索引，
// 与服务端 Room 对齐 DerivedNameBudget 边界，杜绝退回无索引 / 不计费 plainRefresh 路径，
// 并确保乐观修改、失败回滚、拒绝与 rebase 绝不污染 confirmed / confirmedIndex。
import {
  clonePlain,
  createSchema,
  type Dialect,
  DerivedNameBudgetError,
  derivedNameStats,
  EditError,
  emptyModel,
  getDialect,
  type Model,
  resetDerivedNameStats,
  runMutator,
  stableJson,
} from '@dowel/core';
import { describe, expect, test } from 'vitest';

import {
  emptyRoomState,
  memoryStore,
  Room,
  SyncClient,
  SyncMessageTooLargeError,
  type ToServer,
} from '../src/index.ts';

const DIALECTS: readonly Dialect[] = ['pg', 'sqlite', 'mysql', 'mssql'];
const INT: Record<Dialect, string> = { pg: 'integer', sqlite: 'INTEGER', mysql: 'int', mssql: 'int' };

const CK = (dialect: Dialect, table: string, j: number) =>
  dialect === 'mssql' ? `CK_${table}${j ? `_${j}` : ''}` : `${table}_check${j || ''}`;

const nameOf = (m: Model, id: string): string | undefined => {
  const o = m.objects[id];
  return o && 'name' in o ? o.name : undefined;
};

/** 快速构造包含指定数量推导名 CHECK 的大表模型（直接写入对象映射，避免初始化耗时） */
const buildBigCheckModel = (dialect: Dialect, checkCount: number): Model => {
  const m = emptyModel(dialect);
  const sch = createSchema(m, getDialect(dialect).capabilities.defaultSchema, 's0');
  runMutator(m, 'createTable', { id: 'big', schema: sch, name: 'big' });
  for (const c of ['a', 'b', 'c', 'd']) {
    runMutator(m, 'addColumn', { table: 'big', column: { id: `big_${c}`, name: c, type: INT[dialect] } });
  }
  runMutator(m, 'createTable', { id: 'other', schema: sch, name: 'other' });
  runMutator(m, 'addColumn', {
    table: 'other',
    column: { id: 'other_id', name: 'id', type: INT[dialect], notNull: true },
  });
  for (let i = 0; i < checkCount; i++) {
    m.objects[`k${i}`] = {
      kind: 'check',
      id: `k${i}`,
      parent: 'big',
      name: CK(dialect, 'big', i),
      nameMode: 'derived',
      expr: 'a > 0 AND b > 0',
      noInherit: false,
      comment: null,
    };
  }
  return m;
};

describe('SyncClient pending 增量索引与 DerivedNameBudget 客户端/服务端对齐（Issue #206）', () => {
  test('pending.length > 0 时单步超预算修改在本地抛 DerivedNameBudgetError（与服务端 Room 一致）', async () => {
    // 70_000 条推导名 CHECK 上单步 renameTable 约消耗 210_000 步 > DERIVED_NAME_WORK_BUDGET(200_000)
    const room = new Room(emptyRoomState(buildBigCheckModel('pg', 70_000)), memoryStore());

    // 1. 服务端基线确认：Room 对该单步 renameTable 以 invalid + 超预算错误拒绝
    const serverRes = await room.handle('probe', 'alice', {
      t: 'op',
      op: {
        client: 'probe',
        n: 1,
        name: 'renameTable',
        args: { id: 'big', name: 'big_renamed' },
        reads: [['big', 0]],
      },
    });
    expect(serverRes).toEqual([
      {
        to: 'probe',
        msg: expect.objectContaining({
          t: 'reject',
          n: 1,
          code: 'invalid',
          message: expect.stringContaining('推导名重算工作量超出上限'),
        }),
      },
    ]);

    // 2. 客户端验证：pending = 0、pending = 1（viewIndex 首次建立）、pending = 2（复用已有 viewIndex）均本地拒绝
    const client = new SyncClient('c1', buildBigCheckModel('pg', 70_000));
    const sent: ToServer[] = [];
    client.send = (m) => sent.push(m);
    client.online = true;
    client.ready = true;

    const confirmedKeysBefore = Object.keys(client.confirmed.objects).length;

    // pending === 0
    resetDerivedNameStats();
    expect(() => client.mutate('renameTable', { id: 'big', name: 'big_renamed' })).toThrow(
      DerivedNameBudgetError,
    );
    expect(derivedNameStats.plainPasses).toBe(0);
    expect(client.pending).toHaveLength(0);
    expect(sent).toHaveLength(0);

    // 排队第 1 条良性修改：pending.length === 1，view !== confirmed
    client.mutate('renameTable', { id: 'other', name: 'other_1' });
    expect(client.pending).toHaveLength(1);
    expect(sent).toHaveLength(1);

    resetDerivedNameStats();
    expect(() => client.mutate('renameTable', { id: 'big', name: 'big_renamed' })).toThrow(
      DerivedNameBudgetError,
    );
    expect(derivedNameStats.plainPasses).toBe(0);
    expect(client.pending).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(nameOf(client.view, 'big')).toBe('big');
    expect(nameOf(client.view, 'other')).toBe('other_1');

    // 排队第 2 条良性修改：pending.length === 2，此时 viewIndex 已存在并随增量前进
    client.mutate('addColumn', {
      table: 'other',
      column: { id: 'other_c2', name: 'note', type: 'text' },
    });
    expect(client.pending).toHaveLength(2);
    expect(sent).toHaveLength(2);

    resetDerivedNameStats();
    expect(() => client.mutate('renameTable', { id: 'big', name: 'big_renamed' })).toThrow(
      DerivedNameBudgetError,
    );
    expect(derivedNameStats.plainPasses).toBe(0);
    expect(client.pending).toHaveLength(2);
    expect(sent).toHaveLength(2);
    expect(nameOf(client.view, 'big')).toBe('big');

    // 超预算失败后 viewIndex 仍保持一致，后续合法修改照常生效，且 confirmed 零泄漏
    client.mutate('renameTable', { id: 'other', name: 'other_2' });
    expect(client.pending).toHaveLength(3);
    expect(nameOf(client.view, 'other')).toBe('other_2');
    expect(nameOf(client.confirmed, 'other')).toBe('other');
    expect(nameOf(client.confirmed, 'big')).toBe('big');
    expect(client.confirmed.objects.other_c2).toBeUndefined();
    expect(Object.keys(client.confirmed.objects).length).toBe(confirmedKeysBefore);
  });

  test('rebuild() 重放 pending 时同样走索引路径并拦截超预算单步修改（标为 stale）', () => {
    // 初始模型很小：客户端离线连续排队两条修改，本地都成功
    const small = buildBigCheckModel('pg', 2);
    const client = new SyncClient('c1', clonePlain(small));
    client.mutate('renameTable', { id: 'other', name: 'other_v2' });
    client.mutate('renameTable', { id: 'big', name: 'big_v2' });
    expect(client.pending).toHaveLength(2);
    expect(nameOf(client.view, 'other')).toBe('other_v2');
    expect(nameOf(client.view, 'big')).toBe('big_v2');

    // 收到远端 snapshot：big 表已被扩充到 70_000 条 CHECK，pending[0] 仍合法（令 view !== confirmed），
    // pending[1]（renameTable big）在 rebuild() 重放时必须命中 DerivedNameBudgetError 并被标为 stale
    const huge = buildBigCheckModel('pg', 70_000);
    resetDerivedNameStats();
    client.receive({
      t: 'snapshot',
      seq: 10,
      model: huge,
      versions: {},
      lastProcessed: 0,
    });
    expect(derivedNameStats.plainPasses).toBe(0);
    expect(client.pending[0]!.stale).toBe(false);
    expect(client.pending[1]!.stale).toBe(true);
    expect(nameOf(client.view, 'other')).toBe('other_v2');
    expect(nameOf(client.view, 'big')).toBe('big');
    expect(nameOf(client.confirmed, 'other')).toBe('other');
  });

  for (const dialect of DIALECTS) {
    test(`${dialect}: pending.length > 0 连续单步修改走增量索引（plainPasses=0，每步工作量与表大小无关）`, () => {
      const measureBurst = (checkCount: number) => {
        const base = buildBigCheckModel(dialect, checkCount);
        const client = new SyncClient('c1', base);
        // 第 1 步使 view 与 confirmed 分叉，第 2 步初始化 viewIndex
        client.mutate('addCheck', { id: 'p_init0', table: 'big', expr: 'd > 0' });
        client.mutate('addCheck', { id: 'p_init1', table: 'big', expr: 'd > 1' });
        resetDerivedNameStats();
        for (let i = 0; i < 15; i++) {
          client.mutate('addCheck', { id: `p_${i}`, table: 'big', expr: `d > ${i + 10}` });
          if (i % 3 === 0) client.mutate('dropKey', { id: `k${i}` });
          if (i % 3 === 1) client.mutate('renameKey', { id: `k${i}`, name: `exp_${i}` });
        }
        return {
          plainPasses: derivedNameStats.plainPasses,
          stateBuilds: derivedNameStats.stateBuilds,
          work: derivedNameStats.validations + derivedNameStats.probes + derivedNameStats.marks,
          pendingCount: client.pending.length,
        };
      };

      const small = measureBurst(500);
      const large = measureBurst(2000);
      expect(small.plainPasses).toBe(0);
      expect(large.plainPasses).toBe(0);
      expect(small.stateBuilds).toBe(0);
      expect(large.stateBuilds).toBe(0);
      expect(large.work).toBe(small.work);
      expect(small.pendingCount).toBe(27);
    });
  }

  test('rebuild() 在远端提交、乱序缓冲、部分确认、拒绝与 rebase 后始终走索引且与服务端收敛', async () => {
    const base = buildBigCheckModel('pg', 400);
    const room = new Room(emptyRoomState(clonePlain(base)), memoryStore());
    const alice = new SyncClient('alice', clonePlain(base));
    const bob = new SyncClient('bob', clonePlain(base));

    const aliceOut: ToServer[] = [];
    const bobOut: ToServer[] = [];
    alice.send = (m) => aliceOut.push(structuredClone(m));
    bob.send = (m) => bobOut.push(structuredClone(m));
    alice.online = true;
    alice.ready = true;
    bob.online = true;
    bob.ready = true;

    // alice 离线/延迟排队 5 条修改：其中第 2 条将与 bob 冲突，第 3 条依赖第 2 条
    alice.mutate('addCheck', { id: 'a_ck1', table: 'big', expr: 'c > 0' });
    alice.mutate('renameColumn', { id: 'other_id', name: 'uid_alice' });
    alice.mutate('addCheck', { id: 'a_ck_dep', table: 'other', expr: 'uid_alice > 0' });
    alice.mutate('dropKey', { id: 'k0' });
    alice.mutate('addCheck', { id: 'a_ck2', table: 'big', expr: 'a > 0 AND b > 0' });
    expect(nameOf(alice.view, 'a_ck2')).toBe('big_check');

    // bob 先提交两条修改（seq=1 改 other_id 导致 alice 第 2/3 条冲突；seq=2 给 big 加一条 check）
    bob.mutate('renameColumn', { id: 'other_id', name: 'uid_bob' });
    bob.mutate('addCheck', { id: 'b_ck1', table: 'big', expr: 'd > 99' });

    const bobCommits = [];
    for (const msg of bobOut.splice(0)) {
      const outs = await room.handle('bob', 'Bob', msg);
      for (const o of outs) {
        if (o.msg.t === 'commit') bobCommits.push(o.msg);
        if (o.to === '*' || o.to === 'bob') bob.receive(structuredClone(o.msg));
      }
    }
    expect(bobCommits).toHaveLength(2);

    // 先投递乱序的 seq=2：应仅缓冲不触发 rebuild / plainRefresh
    resetDerivedNameStats();
    alice.receive(structuredClone(bobCommits[1]!));
    expect(derivedNameStats.plainPasses).toBe(0);
    expect(derivedNameStats.passes).toBe(0);
    expect(alice.seq).toBe(0);

    // 再投递 seq=1：一次性排空 seq=1、2 并触发 indexed rebuild
    resetDerivedNameStats();
    alice.receive(structuredClone(bobCommits[0]!));
    expect(derivedNameStats.plainPasses).toBe(0);
    expect(derivedNameStats.stateBuilds).toBeLessThanOrEqual(1);
    expect(alice.seq).toBe(2);
    // alice 第 2 条（renameColumn other_id）已改到新列名仍可执行，第 3 条也合法，第 5 条继续复用 k0 腾出的 big_check
    expect(alice.pending.every((p) => !p.stale)).toBe(true);
    expect(nameOf(alice.view, 'a_ck2')).toBe('big_check');

    // 依次把 alice 的 5 条消息交给服务端处理并回投给双方
    resetDerivedNameStats();
    for (const msg of aliceOut.splice(0)) {
      const outs = await room.handle('alice', 'Alice', msg);
      for (const o of outs) {
        if (o.to === '*' || o.to === 'alice') alice.receive(structuredClone(o.msg));
        if (o.to === '*' || o.to === 'bob') bob.receive(structuredClone(o.msg));
      }
    }
    expect(derivedNameStats.plainPasses).toBe(0);
    expect(alice.pending).toEqual([]);
    expect(alice.notices).toHaveLength(2); // 第 2 条冲突 + 第 3 条依赖被拒
    expect(stableJson(alice.view)).toBe(stableJson(room.model));
    expect(stableJson(bob.view)).toBe(stableJson(room.model));
    expect(nameOf(room.model, 'a_ck2')).toBe('big_check');
    expect(nameOf(room.model, 'other_id')).toBe('uid_bob');
  });
});

describe('confirmed / confirmedIndex 零泄漏守卫', () => {
  for (const dialect of DIALECTS) {
    test(`${dialect}: 乐观修改占用空位后失败、超消息上限、被拒绝或 dropPending，均不吞掉 confirmedIndex 的最小空位`, async () => {
      const base = emptyModel(dialect);
      const sch = createSchema(base, getDialect(dialect).capabilities.defaultSchema, 's0');
      runMutator(base, 'createTable', { id: 't0', schema: sch, name: 'orders' });
      runMutator(base, 'addColumn', { table: 't0', column: { id: 'c1', name: 'a', type: INT[dialect] } });
      runMutator(base, 'addCheck', { id: 'k0', table: 't0', expr: '1 = 1' });
      runMutator(base, 'addCheck', { id: 'k1', table: 't0', expr: '2 = 2' });

      const room = new Room(emptyRoomState(clonePlain(base)), memoryStore());
      // 给较紧的 maxMessageBytes，方便触发 SyncMessageTooLargeError
      const client = new SyncClient('c1', clonePlain(base), { maxMessageBytes: 600 });
      const sent: ToServer[] = [];
      client.send = (m) => sent.push(structuredClone(m));
      client.online = true;
      client.ready = true;

      // 提交一次 dropKey k0：confirmedIndex 激活并把空位 0 放回最小堆
      client.mutate('dropKey', { id: 'k0' });
      const dropOuts = await room.handle('c1', 'alice', sent.shift()!);
      for (const o of dropOuts) client.receive(structuredClone(o.msg));
      expect(client.pending).toEqual([]);
      const confirmedSnap = stableJson(client.confirmed);

      // 连续乐观修改占用空位 0 与下一个空位 2
      const n1 = client.mutate('addCheck', { id: 'opt1', table: 't0', expr: '3 = 3' });
      const n2 = client.mutate('addCheck', { id: 'opt2', table: 't0', expr: '4 = 4' });
      expect(nameOf(client.view, 'opt1')).toBe(CK(dialect, 'orders', 0));
      expect(nameOf(client.view, 'opt2')).toBe(CK(dialect, 'orders', 2));

      // 在 pending > 0 时触发普通 EditError 与 SyncMessageTooLargeError：均不污染 view / confirmed
      expect(() => client.mutate('addCheck', { id: 'bad', table: 'missing', expr: '1 = 1' })).toThrow(
        EditError,
      );
      expect(() =>
        client.mutate('addCheck', { id: 'huge', table: 't0', expr: `a > 0 AND '${'x'.repeat(700)}' <> ''` }),
      ).toThrow(SyncMessageTooLargeError);
      expect(client.pending).toHaveLength(2);
      expect(stableJson(client.confirmed)).toBe(confirmedSnap);

      // 服务端拒绝 opt1、opt2 后回到 confirmed：新建 CHECK 必须仍然拿到最小空位 0
      client.receive({ t: 'reject', n: n1, code: 'conflict', message: 'rejected 1' });
      client.receive({ t: 'reject', n: n2, code: 'dependency', message: 'rejected 2' });
      expect(client.pending).toEqual([]);
      expect(stableJson(client.view)).toBe(confirmedSnap);

      const n3 = client.mutate('addCheck', { id: 'fresh1', table: 't0', expr: '5 = 5' });
      expect(nameOf(client.view, 'fresh1')).toBe(CK(dialect, 'orders', 0));

      // dropPending 后同样不泄漏空位，再建仍拿空位 0
      client.mutate('addCheck', { id: 'opt3', table: 't0', expr: '6 = 6' });
      expect(client.dropPending('c2')).toBe(2);
      expect(n3).toBeGreaterThan(0);
      expect(stableJson(client.view)).toBe(confirmedSnap);

      client.mutate('addCheck', { id: 'fresh2', table: 't0', expr: '7 = 7' });
      expect(nameOf(client.view, 'fresh2')).toBe(CK(dialect, 'orders', 0));
    });
  }

  test('pg: 乐观 dropTable + 同名重建后被拒绝，confirmedIndex 仍准确保留原表与关系名占用', () => {
    const base = emptyModel('pg');
    const sch = createSchema(base, 'public', 's0');
    runMutator(base, 'createTable', { id: 't1', schema: sch, name: 'orders' });
    runMutator(base, 'addColumn', {
      table: 't1',
      column: { id: 'c1', name: 'id', type: 'bigint', notNull: true },
    });
    runMutator(base, 'setPrimaryKey', { id: 'pk1', table: 't1', columns: ['c1'] });
    runMutator(base, 'addIndex', {
      id: 'idx1',
      table: 't1',
      elements: [{ column: 'c1', expr: null, opclass: null, order: null, nulls: null }],
    });

    const client = new SyncClient('c1', clonePlain(base));
    const confirmedBefore = stableJson(client.confirmed);

    // 乐观删表并复用同名 orders 建表、主键与索引
    const nDrop = client.mutate('dropTable', { id: 't1' });
    const nCreate = client.mutate('createTable', { id: 't2', schema: sch, name: 'orders' });
    const nCol = client.mutate('addColumn', {
      table: 't2',
      column: { id: 'c2', name: 'id', type: 'bigint', notNull: true },
    });
    const nPk = client.mutate('setPrimaryKey', { id: 'pk2', table: 't2', columns: ['c2'] });
    expect(nameOf(client.view, 'pk2')).toBe('orders_pkey');

    // 仅拒绝 dropTable：rebuild 必须发现 orders 仍在 confirmed 中，将后续 3 条标为 stale
    client.receive({ t: 'reject', n: nDrop, code: 'conflict', message: '表已被他人修改' });
    expect(client.pending.map((p) => p.stale)).toEqual([true, true, true]);
    expect(nameOf(client.view, 't1')).toBe('orders');
    expect(client.view.objects.t2).toBeUndefined();

    // 拒绝剩余 3 条后，confirmedIndex 仍完整记录原表与 orders_id_idx
    client.receive({ t: 'reject', n: nCreate, code: 'dependency', message: 'dep' });
    client.receive({ t: 'reject', n: nCol, code: 'dependency', message: 'dep' });
    client.receive({ t: 'reject', n: nPk, code: 'dependency', message: 'dep' });
    expect(stableJson(client.confirmed)).toBe(confirmedBefore);

    // 不能再建同名 orders 表
    expect(() => client.mutate('createTable', { id: 't3', schema: sch, name: 'orders' })).toThrow(EditError);
    // 在原表加新索引必须避让原 orders_id_idx，取 orders_id_idx1
    client.mutate('addIndex', {
      id: 'idx2',
      table: 't1',
      elements: [{ column: 'c1', expr: null, opclass: null, order: null, nulls: null }],
    });
    expect(nameOf(client.view, 'idx2')).toBe('orders_id_idx1');
  });

  test('pg: 乐观 createTable + addCheck 被拒绝后，confirmedIndex 不残留旧表与推导名占用', () => {
    const base = emptyModel('pg');
    const sch = createSchema(base, 'public', 's0');
    const client = new SyncClient('c1', clonePlain(base));

    const n1 = client.mutate('createTable', { id: 't_opt', schema: sch, name: 'invoices' });
    const n2 = client.mutate('addColumn', {
      table: 't_opt',
      column: { id: 'c_opt', name: 'amount', type: 'integer' },
    });
    const n3 = client.mutate('addCheck', { id: 'ck_opt', table: 't_opt', expr: 'amount > 0' });
    expect(nameOf(client.view, 'ck_opt')).toBe('invoices_amount_check');

    // welcome 携带全部拒绝记录（模拟重连发现断线期修改被拒）
    client.receive({
      t: 'welcome',
      lastProcessed: n3,
      rejected: [
        { n: n1, code: 'conflict', message: 'r1' },
        { n: n2, code: 'dependency', message: 'r2' },
        { n: n3, code: 'dependency', message: 'r3' },
      ],
    });
    expect(client.pending).toEqual([]);
    expect(client.view.objects.t_opt).toBeUndefined();

    // 重新建同名 invoices 表与 CHECK：不应因残留缓存误起名 invoices_amount_check1
    client.mutate('createTable', { id: 't_real', schema: sch, name: 'invoices' });
    client.mutate('addColumn', {
      table: 't_real',
      column: { id: 'c_real', name: 'amount', type: 'integer' },
    });
    client.mutate('addCheck', { id: 'ck_real', table: 't_real', expr: 'amount > 0' });
    expect(nameOf(client.view, 'ck_real')).toBe('invoices_amount_check');
  });
});
