// Issue #164：命名空间索引的失效点。
// 1. MutableModelIndex 的命名空间分桶与推导名状态（倒排索引、脏集合）在 applyObjectChange / applyBatch（提交）后与全量重建一致，
//    覆盖改表名、改列名、改约束名、删除、表换 schema、MSSQL 改表名（推导 DEFAULT 名随之变化）。
// 2. OverlayModelIndex 开启写入跟踪后的 PG 判重与原扫描实现逐项一致（含分区家族、叠加层改名 / 删除 / 新增）。
import { describe, expect, test } from 'vitest';

import {
  clonePlain,
  derivedNameStats,
  type Dialect,
  emptyModel,
  getDialect,
  type Model,
  MutableModelIndex,
  type Obj,
  OverlayModelIndex,
  resetDerivedNameStats,
  runMutator,
  stableJson,
  withModelIndex,
} from '../src/index.ts';
import { childNsDependsOnTable, nameEntriesOf, type NsEntry } from '../src/naming-ns.ts';

const INT: Record<Dialect, string> = { pg: 'integer', sqlite: 'INTEGER', mysql: 'int', mssql: 'int' };

const entriesOfModel = (m: Model): NsEntry[] => {
  const out: NsEntry[] = [];
  const tableOf = (id: string) => {
    const t = m.objects[id];
    return t?.kind === 'table' ? t : undefined;
  };
  for (const o of Object.values(m.objects)) nameEntriesOf(m.dialect, o, tableOf, out);
  return out;
};

/** 用历次出现过的全部 (命名空间, 名字) 探查：增量索引与全量重建的占用者集合必须相同（也能发现残留的旧条目） */
const expectSameNamespaces = (
  idx: MutableModelIndex,
  m: Model,
  probes: Map<string, NsEntry>,
  exactDirty = true,
) => {
  const fresh = new MutableModelIndex(m);
  const owners = (x: MutableModelIndex, e: NsEntry) =>
    [...(x.nsOwnersOf(e.ns, e.name)?.entries() ?? [])]
      .map(([owner, root]) => `${owner}=${root}`)
      .sort((p, q) => (p < q ? -1 : p > q ? 1 : 0));
  for (const e of entriesOfModel(m)) probes.set(`${e.ns}\0${e.name}`, e);
  for (const e of probes.values()) {
    expect(owners(idx, e), `${e.ns.replace('\0', ':')} ${e.name}`).toEqual(owners(fresh, e));
  }
  // 推导名状态：倒排索引（(表, 标识符) → CHECK、列 → 约束 / 索引）与脏集合同样与全量重建一致
  const dump = (x: MutableModelIndex) => {
    const st = x.namingState();
    const flat = (mm: Map<string, Set<string>>) =>
      [...mm].map(([k, v]) => `${k}=${[...v].sort(cmp).join(',')}`).sort(cmp);
    const flatRefs = (mm: Map<string, Map<string, Set<string>>>) =>
      [...mm]
        .flatMap(([t, byIdent]) =>
          [...byIdent].map(([ident, ids]) => `${t}\0${ident}=${[...ids].sort(cmp).join(',')}`),
        )
        .sort(cmp);
    return {
      refTables: [...st.refIndex.refs.keys()].sort(cmp),
      refs: flatRefs(st.refIndex.refs),
      cols: flat(st.refIndex.cols),
    };
  };
  expect(dump(idx)).toEqual(dump(fresh));
  // 脏集合：提交（applyBatch）后只读校验，与全量重建相同；单对象路径（applyObjectChange）不校验，只要求是超集
  const dirty = (x: MutableModelIndex) => x.namingState().dirty.ids().sort(cmp);
  if (exactDirty) expect(dirty(idx)).toEqual(dirty(fresh));
  else for (const id of dirty(fresh)) expect(dirty(idx)).toContain(id);
};

const cmp = (p: string, q: string) => (p < q ? -1 : p > q ? 1 : 0);

const buildModel = (dialect: Dialect): Model => {
  const m = emptyModel(dialect);
  const def = { pg: 'public', sqlite: 'main', mysql: 'default', mssql: 'dbo' }[dialect];
  runMutator(m, 'createSchema', { id: 's0', name: def });
  if (dialect === 'pg' || dialect === 'mssql') runMutator(m, 'createSchema', { id: 's1', name: 'other' });
  runMutator(m, 'createTable', { id: 't0', schema: 's0', name: 'orders' });
  runMutator(m, 'addColumn', {
    table: 't0',
    column: {
      id: 'c0',
      name: 'id',
      type: INT[dialect],
      notNull: true,
      ...(dialect === 'mssql' ? { default: { expr: '((0))' } } : {}),
      ...(dialect === 'pg' ? { identity: { always: false } } : {}),
    },
  });
  runMutator(m, 'addColumn', { table: 't0', column: { id: 'c1', name: 'a', type: INT[dialect] } });
  runMutator(m, 'addPrimaryKey', { id: 'pk0', table: 't0', columns: ['c0'] });
  runMutator(m, 'addUnique', { id: 'uq0', table: 't0', columns: ['c1'] });
  runMutator(m, 'addCheck', { id: 'ck0', table: 't0', expr: 'a > 0' });
  runMutator(m, 'addIndex', { id: 'ix0', table: 't0', elements: [{ column: 'c1' }] });
  runMutator(m, 'createTable', { id: 't1', schema: 's0', name: 'items' });
  runMutator(m, 'addColumn', { table: 't1', column: { id: 'c2', name: 'oid', type: INT[dialect] } });
  runMutator(m, 'addForeignKey', {
    id: 'fk0',
    table: 't1',
    columns: ['c2'],
    refTable: 't0',
    refColumns: ['c0'],
  });
  return m;
};

/** 以提交的形式（新对象替换旧对象）应用一组修改，同时增量维护索引 */
const commit = (idx: MutableModelIndex, m: Model, edit: (draft: Model) => void): Model => {
  const draft = clonePlain(m);
  edit(draft);
  const ids = new Set([...Object.keys(m.objects), ...Object.keys(draft.objects)]);
  const batch: { id: string; prev: Obj | undefined; next: Obj | undefined }[] = [];
  for (const id of ids) {
    const prev = m.objects[id];
    const next = draft.objects[id];
    if (JSON.stringify(prev) !== JSON.stringify(next)) batch.push({ id, prev, next });
  }
  idx.applyBatch(draft, batch);
  return draft;
};

describe('MutableModelIndex 命名空间分桶：增量维护与全量重建一致', () => {
  for (const dialect of ['pg', 'sqlite', 'mysql', 'mssql'] as const) {
    test(`${dialect}: 改名 / 删除 / 换 schema / 回放快照`, () => {
      let m = buildModel(dialect);
      const idx = new MutableModelIndex(m);
      const probes = new Map<string, NsEntry>();
      idx.namingState(); // 先建好分桶与推导名状态，之后全走增量路径
      expectSameNamespaces(idx, m, probes);
      const steps: ((d: Model) => void)[] = [
        (d) => runMutator(d, 'renameTable', { id: 't0', name: 'orders2' }),
        (d) => runMutator(d, 'renameColumn', { id: 'c0', name: 'ident' }),
        (d) => runMutator(d, 'renameKey', { id: 'ck0', name: 'my_check' }),
        (d) => runMutator(d, 'resetKeyName', { id: 'ck0' }),
        (d) => runMutator(d, 'setCheckExpr', { id: 'ck0', expr: 'a > 1 AND ident > 0' }),
        (d) => runMutator(d, 'setCheckExpr', { id: 'ck0', expr: '1 = 1' }),
        (d) => runMutator(d, 'setCheckExpr', { id: 'ck0', expr: 'a > 0' }),
        (d) => runMutator(d, 'addCheck', { id: 'ck1', table: 't1', expr: 'oid > 0' }),
        (d) => {
          const ck1 = d.objects.ck1;
          if (ck1?.kind === 'check') ck1.parent = 't0';
        },
        (d) => {
          const ck1 = d.objects.ck1;
          if (ck1?.kind === 'check') ck1.parent = 't1';
        },
        (d) => runMutator(d, 'addCheck', { id: 'ck_drop', table: 't1', expr: 'oid > 1' }),
        (d) => runMutator(d, 'dropKey', { id: 'ck_drop' }),
        (d) => runMutator(d, 'dropKey', { id: 'uq0' }),
        (d) => runMutator(d, 'addUnique', { id: 'uq1', table: 't1', columns: ['c2'] }),
        // 表换 schema：提交里直接出现（历史恢复 / 外部导入），没有对应的 mutator
        (d) => {
          const t = d.objects.t1;
          if (t?.kind === 'table' && d.objects.s1) t.parent = 's1';
        },
        (d) => runMutator(d, 'dropTable', { id: 't1' }),
        (d) => runMutator(d, 'setNotNull', { id: 'c1', notNull: true }),
        (d) => runMutator(d, 'renameTable', { id: 't0', name: 'orders' }),
      ];
      for (const step of steps) {
        m = commit(idx, m, step);
        expectSameNamespaces(idx, m, probes);
      }
      // 单对象路径（applyObjectChange）
      const draft = clonePlain(m);
      runMutator(draft, 'renameKey', { id: 'ix0', name: 'renamed_ix' });
      idx.applyObjectChange('ix0', m.objects.ix0, draft.objects.ix0);
      idx.setModel(draft);
      expectSameNamespaces(idx, draft, probes, false);
    });
  }
});

// ───── 写入跟踪的叠加层判重与原扫描实现一致 ─────

describe('OverlayModelIndex 写入跟踪：PG 判重与扫描实现一致', () => {
  test('叠加层新增 / 改名 / 删除，含分区家族', () => {
    const m = emptyModel('pg');
    runMutator(m, 'createSchema', { id: 's0', name: 'public' });
    runMutator(m, 'createTable', { id: 'p', schema: 's0', name: 'p' });
    runMutator(m, 'addColumn', {
      table: 'p',
      column: { id: 'pk', name: 'k', type: 'integer', notNull: true },
    });
    runMutator(m, 'setPartitionBy', {
      id: 'p',
      partitionBy: {
        strategy: 'range',
        keys: [{ column: 'pk', expr: null, opclass: null, collation: null }],
      },
    });
    runMutator(m, 'createPartition', {
      id: 'p1',
      parent: 'p',
      name: 'p_1',
      bound: 'FOR VALUES FROM (0) TO (10)',
    });
    runMutator(m, 'addCheck', { id: 'ck', table: 'p', expr: 'k > 0' });
    runMutator(m, 'createTable', { id: 't', schema: 's0', name: 't' });
    runMutator(m, 'addColumn', {
      table: 't',
      column: { id: 'ta', name: 'a', type: 'integer', notNull: true },
    });
    runMutator(m, 'addUnique', { id: 'tu', table: 't', columns: ['ta'] });
    runMutator(m, 'addIndex', { id: 'ti', table: 't', elements: [{ column: 'ta' }] });
    runMutator(m, 'createEnum', { id: 'e', schema: 's0', name: 'mood', values: ['a'] });

    const base = new MutableModelIndex(m);
    const overlay = new Map<string, Obj | undefined>();
    // 草稿：基线对象 + 叠加层克隆（直接改克隆，再通知跟踪器）
    const draft: Model = { ...m, objects: { ...m.objects } };
    const tracked = new OverlayModelIndex(base, overlay, draft);
    const note = tracked.trackWrites();
    const scan = new OverlayModelIndex(base, overlay, draft);
    const touch = (id: string, f: (o: Obj) => void) => {
      const o = clonePlain(overlay.has(id) ? overlay.get(id)! : m.objects[id]!);
      f(o);
      overlay.set(id, o);
      draft.objects[id] = o;
      note(id);
    };
    const add = (o: Obj) => {
      overlay.set(o.id, o);
      draft.objects[o.id] = o;
      note(o.id);
    };
    const del = (id: string) => {
      overlay.set(id, undefined);
      delete draft.objects[id];
      note(id);
    };

    const names = new Set<string>([
      'p_k_not_null',
      'p_k_check',
      'p_check',
      't_a_key',
      't_a_idx',
      'mood',
      'x',
      'p_1',
    ]);
    const selves = ['', 'ck', 'tu', 'ti', 'pk#nn', 'ta#nn', 'p1', 'new_ck', 'new_ix'];
    const compare = () => {
      for (const o of Object.values(draft.objects)) if ('name' in o) names.add(o.name);
      for (const n of names) {
        for (const self of selves) {
          for (const table of ['p', 'p1', 't']) {
            expect(tracked.isPgConTaken(table, n, self), `con ${table} ${n} ${self}`).toBe(
              scan.isPgConTaken(table, n, self),
            );
          }
          expect(tracked.isPgRelTaken('s0', n, self), `rel ${n} ${self}`).toBe(
            scan.isPgRelTaken('s0', n, self),
          );
          expect(tracked.isPgTypeTaken('s0', n, self), `type ${n} ${self}`).toBe(
            scan.isPgTypeTaken('s0', n, self),
          );
        }
      }
    };

    compare();
    touch('ck', (o) => {
      if (o.kind === 'check') o.name = 'p_check';
    });
    compare();
    add({
      id: 'new_ck',
      kind: 'check',
      parent: 'p1',
      name: 'p_k_check',
      nameMode: 'derived',
      expr: 'k > 1',
      noInherit: false,
      comment: null,
    });
    compare();
    touch('tu', (o) => {
      if (o.kind === 'unique') o.name = 'x';
    });
    touch('ta', (o) => {
      if (o.kind === 'column') o.notNullName = 'p_check';
    });
    compare();
    del('ti');
    touch('t', (o) => {
      if (o.kind === 'table') o.name = 't_a_idx';
    });
    compare();
    add({
      id: 'p2',
      kind: 'table',
      parent: 's0',
      name: 'p_2',
      partitionBy: null,
      partitionOf: { parent: 'p', bound: 'FOR VALUES FROM (10) TO (20)' },
      comment: null,
    });
    add({
      id: 'new_ix',
      kind: 'primaryKey',
      parent: 'p2',
      name: 'p_check',
      nameMode: 'explicit',
      columns: ['pk'],
      comment: null,
    });
    compare();
    del('p1');
    compare();
    expect(tracked.nameTracker()).toBeDefined();
    tracked.finishTracking();
  });
});

// ───── Issue #198：childNsDependsOnTable 单一事实源守卫 + 叠加层表换 schema / MSSQL 改表名不失效 ─────

describe('childNsDependsOnTable 与 nameEntriesOf 严格一致', () => {
  const sampleChildren = (): Obj[] => [
    {
      id: 'col_plain',
      kind: 'column',
      parent: 't0',
      name: 'a',
      pos: 'a0',
      type: 'integer',
      typeRef: null,
      notNull: false,
      notNullName: null,
      notNullNameMode: 'derived',
      default: null,
      identity: null,
      generated: null,
      collation: null,
      comment: null,
    },
    {
      id: 'col_nn',
      kind: 'column',
      parent: 't0',
      name: 'b',
      pos: 'a1',
      type: 'integer',
      typeRef: null,
      notNull: true,
      notNullName: 'orders_b_not_null',
      notNullNameMode: 'derived',
      default: null,
      identity: null,
      generated: null,
      collation: null,
      comment: null,
    },
    {
      id: 'col_ident',
      kind: 'column',
      parent: 't0',
      name: 'id',
      pos: 'a2',
      type: 'integer',
      typeRef: null,
      notNull: true,
      notNullName: null,
      notNullNameMode: 'derived',
      default: null,
      identity: {
        always: false,
        sequenceName: 'orders_id_seq',
        sequenceNameMode: 'derived',
        options: {
          type: 'integer',
          increment: '1',
          min: null,
          max: null,
          start: null,
          cache: '1',
          cycle: false,
        },
      },
      generated: null,
      collation: null,
      comment: null,
    },
    {
      id: 'col_df_implicit',
      kind: 'column',
      parent: 't0',
      name: 'd1',
      pos: 'a3',
      type: 'int',
      typeRef: null,
      notNull: false,
      notNullName: null,
      notNullNameMode: 'derived',
      default: { expr: '((0))' },
      identity: null,
      generated: null,
      collation: null,
      comment: null,
    },
    {
      id: 'col_df_named',
      kind: 'column',
      parent: 't0',
      name: 'd2',
      pos: 'a4',
      type: 'int',
      typeRef: null,
      notNull: false,
      notNullName: null,
      notNullNameMode: 'derived',
      default: { expr: '((0))' },
      identity: null,
      generated: null,
      collation: null,
      comment: null,
      ext: { mssql: { defaultName: 'DF_orders_d2', defaultNameMode: 'derived' } },
    },
    {
      id: 'pk0',
      kind: 'primaryKey',
      parent: 't0',
      name: 'orders_pkey',
      nameMode: 'derived',
      columns: ['col_ident'],
      comment: null,
    },
    {
      id: 'uq0',
      kind: 'unique',
      parent: 't0',
      name: 'orders_a_key',
      nameMode: 'derived',
      columns: ['col_plain'],
      nullsNotDistinct: false,
      deferrable: false,
      initiallyDeferred: false,
      comment: null,
    },
    {
      id: 'ck0',
      kind: 'check',
      parent: 't0',
      name: 'orders_a_check',
      nameMode: 'derived',
      expr: 'a > 0',
      noInherit: false,
      comment: null,
    },
    {
      id: 'fk0',
      kind: 'foreignKey',
      parent: 't0',
      name: 'orders_a_fkey',
      nameMode: 'derived',
      columns: ['col_plain'],
      refTable: 't0',
      refColumns: ['col_ident'],
      onDelete: 'noAction',
      onUpdate: 'noAction',
      match: 'simple',
      deferrable: false,
      initiallyDeferred: false,
      comment: null,
    },
    {
      id: 'ix0',
      kind: 'index',
      parent: 't0',
      name: 'orders_a_idx',
      nameMode: 'derived',
      unique: false,
      method: 'btree',
      elements: [
        { column: 'col_plain', expr: null, desc: false, nullsFirst: null, opclass: null, collation: null },
      ],
      include: [],
      where: null,
      nullsNotDistinct: false,
      comment: null,
    },
    {
      id: 'tr0',
      kind: 'opaque',
      objType: 'trigger',
      parent: 't0',
      name: 'TR_orders',
      ddl: ['CREATE TRIGGER TR_orders'],
      drop: 'DROP TRIGGER TR_orders',
      deps: ['t0'],
      order: 0,
      comment: null,
    } as Obj,
  ];

  for (const dialect of ['pg', 'sqlite', 'mysql', 'mssql'] as const) {
    test(`${dialect}: nameEntriesOf 发生变化的子对象必被 childNsDependsOnTable 捕获，且无关子对象被跳过`, () => {
      const transitions = [
        { prev: { name: 'orders', parent: 's0' }, next: { name: 'orders', parent: 's1' } },
        { prev: { name: 'orders', parent: 's0' }, next: { name: 'invoices', parent: 's0' } },
        { prev: { name: 'orders', parent: 's0' }, next: { name: 'invoices', parent: 's1' } },
      ];
      for (const { prev, next } of transitions) {
        for (const child of sampleChildren()) {
          const prevEntries: NsEntry[] = [];
          const nextEntries: NsEntry[] = [];
          nameEntriesOf(dialect, child, (id) => (id === 't0' ? prev : undefined), prevEntries);
          nameEntriesOf(dialect, child, (id) => (id === 't0' ? next : undefined), nextEntries);
          const changed = stableJson(prevEntries) !== stableJson(nextEntries);
          const flagged = childNsDependsOnTable(dialect, child, prev, next);
          if (changed) {
            expect(flagged, `${dialect} ${child.id} ${JSON.stringify(prev)} -> ${JSON.stringify(next)}`).toBe(
              true,
            );
          } else {
            expect(flagged, `${dialect} ${child.id} 不受影响应被跳过`).toBe(false);
          }
        }
      }
    });
  }
});

describe('OverlayNameTracker: 表换 schema / MSSQL 改表名后保持增量跟踪不退回全模型扫描（Issue #198）', () => {
  /** 极简写时复制代理：在叠加层草稿上自动把属性写入通知给 trackWrites 回调（与 sync/protocol.ts 的 execute 同契约） */
  const createTrackedDraft = (baseModel: Model) => {
    const base = new MutableModelIndex(baseModel);
    const overlay = new Map<string, Obj | undefined>();
    const rawDraft: Model = { ...baseModel, objects: { ...baseModel.objects } };
    const tracked = new OverlayModelIndex(base, overlay, rawDraft);
    const note = tracked.trackWrites();
    const scan = new OverlayModelIndex(base, overlay, rawDraft);
    const wrapObj = <T extends object>(rootId: string, obj: T): T =>
      new Proxy(obj, {
        get(target, prop, receiver) {
          const val = Reflect.get(target, prop, receiver);
          return val !== null && typeof val === 'object' ? wrapObj(rootId, val as object) : val;
        },
        set(target, prop, value, receiver) {
          const ok = Reflect.set(target, prop, value, receiver);
          note(rootId);
          return ok;
        },
        deleteProperty(target, prop) {
          const ok = Reflect.deleteProperty(target, prop);
          note(rootId);
          return ok;
        },
      });
    const proxyObjects = new Proxy(rawDraft.objects, {
      get(target, prop, receiver) {
        if (typeof prop !== 'string') return Reflect.get(target, prop, receiver);
        const cur = Object.hasOwn(target, prop) ? target[prop] : undefined;
        return cur ? wrapObj(prop, cur) : undefined;
      },
      set(target, prop, value) {
        if (typeof prop !== 'string') return false;
        const cloned = clonePlain(value as Obj);
        overlay.set(prop, cloned);
        target[prop] = cloned;
        note(prop);
        return true;
      },
      deleteProperty(target, prop) {
        if (typeof prop !== 'string') return true;
        overlay.set(prop, undefined);
        delete target[prop];
        note(prop);
        return true;
      },
    });
    const draft: Model = { ...baseModel, objects: proxyObjects };
    const ensureOverlay = (id: string) => {
      if (!overlay.has(id) && Object.hasOwn(baseModel.objects, id)) {
        const cloned = clonePlain(baseModel.objects[id]!);
        overlay.set(id, cloned);
        rawDraft.objects[id] = cloned;
      }
    };
    const touch = (id: string, f: (o: Obj) => void) => {
      ensureOverlay(id);
      f(proxyObjects[id]!);
    };
    return { rawDraft, draft, tracked, scan, ensureOverlay, touch };
  };

  test('pg: 同一次叠加层内表多次换 schema（含索引 / PK / UQ / IDENTITY 冲突与释放），跟踪器保持有效且刷新不走 plainRefresh', () => {
    const m = emptyModel('pg');
    runMutator(m, 'createSchema', { id: 's0', name: 'public' });
    runMutator(m, 'createSchema', { id: 's1', name: 'other' });
    runMutator(m, 'createTable', { id: 't0', schema: 's0', name: 'orders' });
    runMutator(m, 'addColumn', {
      table: 't0',
      column: { id: 'c0', name: 'id', type: 'integer', notNull: true, identity: { always: false } },
    });
    runMutator(m, 'addColumn', { table: 't0', column: { id: 'c1', name: 'a', type: 'integer' } });
    runMutator(m, 'addPrimaryKey', { id: 'pk0', table: 't0', columns: ['c0'] });
    runMutator(m, 'addUnique', { id: 'uq0', table: 't0', columns: ['c1'] });
    runMutator(m, 'addCheck', { id: 'ck0', table: 't0', expr: 'a > 0' });
    runMutator(m, 'addIndex', { id: 'ix0', table: 't0', elements: [{ column: 'c1' }] });

    // s1 里预先放一张同名冲突对象：t0 移入 s1 后，索引 / PK / UQ / IDENTITY 序列名全部撞名
    runMutator(m, 'createTable', { id: 't1', schema: 's1', name: 'other_orders' });
    runMutator(m, 'addColumn', { table: 't1', column: { id: 't1_a', name: 'a', type: 'integer' } });
    runMutator(m, 'addIndex', { id: 't1_ix', table: 't1', elements: [{ column: 't1_a' }] });
    runMutator(m, 'renameKey', { id: 't1_ix', name: 'orders_a_idx' });
    runMutator(m, 'createSequence', { id: 't1_seq', schema: 's1', name: 'orders_id_seq' });

    // s0 里的另一张表：t0 移走后应能直接复用腾出的 orders_a_idx
    runMutator(m, 'createTable', { id: 't2', schema: 's0', name: 'orders_a' });
    runMutator(m, 'addColumn', { table: 't2', column: { id: 't2_x', name: 'x', type: 'integer' } });

    const { rawDraft, draft, tracked, scan, ensureOverlay, touch } = createTrackedDraft(m);
    const d = getDialect('pg');

    const compareNameTaken = () => {
      const fresh = new MutableModelIndex(rawDraft);
      const names = [
        'orders',
        'orders_pkey',
        'orders_a_key',
        'orders_a_idx',
        'orders_a_idx1',
        'orders_id_seq',
        'orders_id_seq1',
        'orders_a_check',
      ];
      const selves = ['', 't0', 'ix0', 't1_ix', 'pk0', 'uq0', 'c0#seq', 't1_seq'];
      for (const sch of ['s0', 's1']) {
        for (const n of names) {
          for (const self of selves) {
            expect(tracked.isPgRelTaken(sch, n, self), `rel ${sch} ${n} ${self}`).toBe(
              scan.isPgRelTaken(sch, n, self),
            );
            expect(tracked.isPgRelTaken(sch, n, self), `rel fresh ${sch} ${n} ${self}`).toBe(
              fresh.isPgRelTaken(sch, n, self),
            );
            expect(tracked.isPgTypeTaken(sch, n, self), `type ${sch} ${n} ${self}`).toBe(
              scan.isPgTypeTaken(sch, n, self),
            );
          }
        }
      }
    };

    // 1. t0 从 s0 移到 s1
    touch('t0', (o) => {
      if (o.kind === 'table') o.parent = 's1';
    });
    expect(tracked.nameTracker()).toBeDefined();
    compareNameTaken();
    expect(tracked.isPgRelTaken('s0', 'orders_a_idx', '')).toBe(false);
    expect(tracked.isPgRelTaken('s1', 'orders_a_idx', 't1_ix')).toBe(true);
    expect(tracked.isPgRelTaken('s0', 'orders_id_seq', '')).toBe(false);
    expect(tracked.isPgRelTaken('s1', 'orders_id_seq', 't1_seq')).toBe(true);

    // 2. 在叠加层上刷新 t0：对比普通模型的 plainRefresh，且必须走跟踪路径（plainPasses === 0）
    const plainDraft = clonePlain(rawDraft);
    for (const cid of ['c0', 'c1', 'pk0', 'uq0', 'ck0', 'ix0']) ensureOverlay(cid);
    resetDerivedNameStats();
    withModelIndex(draft, () => d.refreshDerivedNames(draft, 't0'), tracked);
    expect(derivedNameStats.plainPasses).toBe(0);
    expect(derivedNameStats.passes).toBe(1);
    expect(tracked.nameTracker()).toBeDefined();

    d.refreshDerivedNames(plainDraft, 't0');
    expect(stableJson(rawDraft)).toBe(stableJson(plainDraft));
    expect((rawDraft.objects.ix0 as Extract<Obj, { kind: 'index' }>).name).toBe('orders_a_idx1');
    expect((rawDraft.objects.c0 as Extract<Obj, { kind: 'column' }>).identity?.sequenceName).toBe(
      'orders_id_seq1',
    );
    compareNameTaken();

    // 3. 同一叠加层内把 t0 再移回 s0：跟踪器依旧准确且不失效
    touch('t0', (o) => {
      if (o.kind === 'table') o.parent = 's0';
    });
    expect(tracked.nameTracker()).toBeDefined();
    compareNameTaken();
    expect(tracked.isPgRelTaken('s0', 'orders_a_idx1', '')).toBe(true);
    expect(tracked.isPgRelTaken('s1', 'orders_a_idx1', '')).toBe(false);
    tracked.finishTracking();
  });

  test('mssql: 同一次叠加层内先后改表名与换 schema（含隐式/推导/显式 DEFAULT 与触发器），跟踪器不失效且与扫描完全等价', () => {
    const m = emptyModel('mssql');
    runMutator(m, 'createSchema', { id: 's0', name: 'dbo' });
    runMutator(m, 'createSchema', { id: 's1', name: 'sales' });
    runMutator(m, 'createTable', { id: 't0', schema: 's0', name: 'orders' });
    runMutator(m, 'addColumn', { table: 't0', column: { id: 'c0', name: 'id', type: 'int', notNull: true } });
    runMutator(m, 'addColumn', {
      table: 't0',
      column: { id: 'c_der', name: 'a', type: 'int', default: { expr: '((0))' } },
    });
    runMutator(m, 'addColumn', {
      table: 't0',
      column: { id: 'c_exp', name: 'b', type: 'int', default: { expr: '((1))' } },
    });
    runMutator(m, 'setColumnExt', {
      id: 'c_exp',
      ext: { mssql: { defaultName: 'DF_Custom_Exp', defaultNameMode: 'explicit' } },
    });
    runMutator(m, 'addPrimaryKey', { id: 'pk0', table: 't0', columns: ['c0'] });
    runMutator(m, 'addCheck', { id: 'ck0', table: 't0', expr: 'a > 0' });
    runMutator(m, 'addIndex', { id: 'ix0', table: 't0', elements: [{ column: 'c_der' }] });
    // 隐式 DEFAULT（在刷新之后挂入，不带 ext.mssql.defaultName，命名空间条目直接依赖表名 DF_orders_c）
    m.objects.c_imp = {
      id: 'c_imp',
      kind: 'column',
      parent: 't0',
      name: 'c',
      pos: 'zz',
      type: 'int',
      typeRef: null,
      notNull: false,
      notNullName: null,
      notNullNameMode: 'derived',
      default: { expr: '((2))' },
      identity: null,
      generated: null,
      collation: null,
      comment: null,
    };
    m.objects.tr0 = {
      id: 'tr0',
      kind: 'opaque',
      objType: 'trigger',
      parent: 't0',
      name: 'TR_orders',
      ddl: ['CREATE TRIGGER TR_orders'],
      drop: 'DROP TRIGGER TR_orders',
      deps: ['t0'],
      order: 0,
      comment: null,
    } as Obj;

    // s1 冲突对象
    runMutator(m, 'createTable', { id: 't1', schema: 's1', name: 'other' });
    runMutator(m, 'addColumn', { table: 't1', column: { id: 't1_a', name: 'a', type: 'int' } });
    runMutator(m, 'addCheck', { id: 't1_ck', table: 't1', expr: 'a > 0' });
    runMutator(m, 'renameKey', { id: 't1_ck', name: 'CK_renamed_a' });

    const { rawDraft, draft, tracked, scan, ensureOverlay, touch } = createTrackedDraft(m);
    const d = getDialect('mssql');

    const compareAll = () => {
      const fresh = new MutableModelIndex(rawDraft);
      const names = [
        'orders',
        'renamed',
        'DF_orders_a',
        'DF_orders_c',
        'DF_renamed_a',
        'DF_renamed_c',
        'DF_Custom_Exp',
        'PK_orders',
        'PK_renamed',
        'CK_orders_a',
        'CK_renamed_a',
        'CK_renamed_a_1',
        'IX_orders_a',
        'IX_renamed_a',
        'TR_orders',
      ];
      const selves = ['', 't0', 'c_imp', 'c_imp#df', 'c_der', 'c_der#df', 'c_exp#df', 'ck0', 't1_ck', 'tr0'];
      for (const container of ['s0', 's1', 't0', 't1']) {
        const space = container.startsWith('s') ? 'rel' : 'con';
        for (const n of names) {
          for (const self of selves) {
            const want = d.isNameTaken(rawDraft, space, container, n, self);
            expect(
              withModelIndex(rawDraft, () => d.isNameTaken(rawDraft, space, container, n, self), tracked),
              `${space} ${container} ${n} ${self}`,
            ).toBe(want);
            expect(
              withModelIndex(rawDraft, () => d.isNameTaken(rawDraft, space, container, n, self), scan),
              `scan ${space} ${container} ${n} ${self}`,
            ).toBe(want);
            expect(
              withModelIndex(rawDraft, () => d.isNameTaken(rawDraft, space, container, n, self), fresh),
              `fresh ${space} ${container} ${n} ${self}`,
            ).toBe(want);
          }
        }
      }
    };

    // 1. 先改表名（同 schema：触发 nsDependsOnTable，隐式 DEFAULT 随之重索引）
    touch('t0', (o) => {
      if (o.kind === 'table') o.name = 'renamed';
    });
    expect(tracked.nameTracker()).toBeDefined();
    compareAll();
    expect(
      withModelIndex(rawDraft, () => d.isNameTaken(rawDraft, 'rel', 's0', 'DF_orders_c', ''), tracked),
    ).toBe(false);
    expect(
      withModelIndex(rawDraft, () => d.isNameTaken(rawDraft, 'rel', 's0', 'DF_renamed_c', ''), tracked),
    ).toBe(true);

    // 2. 紧接着同一叠加层内把表移到 s1（再次触发 nsDependsOnTable）
    touch('t0', (o) => {
      if (o.kind === 'table') o.parent = 's1';
    });
    expect(tracked.nameTracker()).toBeDefined();
    compareAll();
    expect(
      withModelIndex(rawDraft, () => d.isNameTaken(rawDraft, 'rel', 's0', 'TR_orders', ''), tracked),
    ).toBe(false);
    expect(
      withModelIndex(rawDraft, () => d.isNameTaken(rawDraft, 'rel', 's1', 'TR_orders', ''), tracked),
    ).toBe(true);
    expect(
      withModelIndex(rawDraft, () => d.isNameTaken(rawDraft, 'rel', 's0', 'DF_Custom_Exp', ''), tracked),
    ).toBe(false);
    expect(
      withModelIndex(rawDraft, () => d.isNameTaken(rawDraft, 'rel', 's1', 'DF_Custom_Exp', ''), tracked),
    ).toBe(true);

    // 3. 刷新 t0 推导名：必须走跟踪路径（plainPasses === 0）且结果与普通模型 plainRefresh 完全一致
    const plainDraft = clonePlain(rawDraft);
    for (const cid of ['c0', 'c_der', 'c_exp', 'c_imp', 'pk0', 'ck0', 'ix0']) ensureOverlay(cid);
    resetDerivedNameStats();
    withModelIndex(draft, () => d.refreshDerivedNames(draft, 't0'), tracked);
    expect(derivedNameStats.plainPasses).toBe(0);
    expect(derivedNameStats.passes).toBe(1);
    expect(tracked.nameTracker()).toBeDefined();

    d.refreshDerivedNames(plainDraft, 't0');
    expect(stableJson(rawDraft)).toBe(stableJson(plainDraft));
    expect((rawDraft.objects.ck0 as Extract<Obj, { kind: 'check' }>).name).toBe('CK_renamed_a_1');
    expect((rawDraft.objects.c_imp as Extract<Obj, { kind: 'column' }>).ext?.mssql?.defaultName).toBe(
      'DF_renamed_c',
    );
    compareAll();

    // 4. 再移回 s0：依旧保持等价
    touch('t0', (o) => {
      if (o.kind === 'table') o.parent = 's0';
    });
    expect(tracked.nameTracker()).toBeDefined();
    compareAll();
    tracked.finishTracking();
  });
});
