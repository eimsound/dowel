import { describe, expect, test } from 'vitest';

import * as E from '../src/index.ts';

describe('表达式改写', () => {
  test('枚举改名后，默认值里的限定名跟着改', () => {
    const m = E.emptyModel();
    const s = E.createSchema(m, 'public');
    const e = E.createEnum(m, s, '名字', ['x']);
    const t = E.createTable(m, s, 't');
    const c = E.addColumn(m, t, { name: 'c', type: '', typeRef: e, default: { expr: `'x'::public."名字"` } });
    E.renameEnum(m, e, 'user');
    expect(E.get(m, c, 'column').default).toEqual({ expr: `'x'::public."user"` });
  });

  test('列改名只改列引用，不改函数名、类型名、字符串', () => {
    expect(E.renameInExpr(`(lower(a) <> 'a'::text) AND (a > 0) AND (b.a IS NULL)`, 'a', 'Mixed Case')).toBe(
      `(lower("Mixed Case") <> 'a'::text) AND ("Mixed Case" > 0) AND (b."Mixed Case" IS NULL)`,
    );
    expect(E.renameInExpr(`(text > 'x'::text)`, 'text', 'body')).toBe(`(body > 'x'::text)`);
    // 限定类型名的后半段不是列引用
    expect(E.renameInExpr(`'x'::public."user"`, 'user', '名字')).toBe(`'x'::public."user"`);
    expect(E.renameInExpr(`("user" = 'x'::public."user"[])`, 'user', 'u')).toBe(`(u = 'x'::public."user"[])`);
  });
});

test('类型名规范化', () => {
  const cases: [string, string][] = [
    ['int', 'integer'],
    ['VARCHAR(255)', 'character varying(255)'],
    ['timestamptz', 'timestamp with time zone'],
    ['timestamp(3)', 'timestamp(3) without time zone'],
    ['decimal(10, 2)', 'numeric(10,2)'],
    ['int[]', 'integer[]'],
    ['text [ ]', 'text[]'],
    ['bool', 'boolean'],
    ['uuid', 'uuid'],
    ['public.mood', 'public.mood'],
  ];
  for (const [a, b] of cases) expect(E.normalizeType(a)).toBe(b);
});

describe('setGenerated（生成列 / 计算列原地编辑，#189）', () => {
  const setupTable = (dialect: E.Dialect) => {
    const m = E.emptyModel(dialect);
    const s = E.createSchema(m, E.getDialect(dialect).capabilities.defaultSchema, 's1');
    const t = E.createTable(m, s, 'orders', 't1');
    const intType = dialect === 'sqlite' ? 'INTEGER' : dialect === 'pg' ? 'integer' : 'int';
    const price = E.addColumn(m, t, { id: 'c_price', name: 'price', type: intType, notNull: true });
    const qty = E.addColumn(m, t, { id: 'c_qty', name: 'qty', type: intType, notNull: true });
    const total = E.addColumn(m, t, {
      id: 'c_total',
      name: 'total',
      type: intType,
      generated: { expr: 'price * qty', stored: true },
    });
    return { m, s, t, price, qty, total };
  };

  test.each(['pg', 'mysql', 'sqlite', 'mssql'] as const)(
    '%s：原地修改 expr、切换 STORED/VIRTUAL、普通列与生成列互转并通过校验与规划',
    (dialect) => {
      const { m, t, total } = setupTable(dialect);
      const before = structuredClone(m);

      // 1. 修改表达式与存储模式
      E.runMutator(m, 'setGenerated', {
        id: total,
        generated: { expr: 'price * qty + 1', stored: false },
      });
      expect(E.get(m, total, 'column').generated).toEqual({ expr: 'price * qty + 1', stored: false });
      expect(E.validate(m)).toEqual([]);
      const planOpts = dialect === 'pg' ? { pgMajor: 18 } : undefined;
      const steps1 = E.getDialect(dialect).plan(before, m, planOpts);
      expect(steps1.length).toBeGreaterThan(0);

      // 2. 切换回 STORED / PERSISTED
      const mid = structuredClone(m);
      E.runMutator(m, 'setGenerated', {
        id: total,
        generated: { expr: 'price * qty + 1', stored: true },
      });
      expect(E.validate(m)).toEqual([]);
      expect(E.getDialect(dialect).plan(mid, m, planOpts).length).toBeGreaterThan(0);

      // 3. 清除生成列，转回普通列
      const genSnap = structuredClone(m);
      E.runMutator(m, 'setGenerated', { id: total, generated: null });
      expect(E.get(m, total, 'column').generated).toBeNull();
      expect(E.validate(m)).toEqual([]);
      expect(E.getDialect(dialect).plan(genSnap, m, planOpts).length).toBeGreaterThan(0);

      // 4. 普通列再转为生成列
      const plainSnap = structuredClone(m);
      const extra = E.addColumn(m, t, { id: 'c_extra', name: 'extra', type: E.get(m, total, 'column').type });
      E.runMutator(m, 'setGenerated', { id: extra, generated: { expr: 'price + qty', stored: true } });
      expect(E.get(m, extra, 'column').generated).toEqual({ expr: 'price + qty', stored: true });
      expect(E.validate(m)).toEqual([]);
      expect(E.getDialect(dialect).plan(plainSnap, m, planOpts).length).toBeGreaterThan(0);
    },
  );

  test('readsOf 追踪生成列表达式引用的同表列，清除时只依赖列自身', () => {
    const { m, price, qty, total } = setupTable('pg');
    expect(
      new Set(E.readsOf(m, { id: total, generated: { expr: 'price * qty', stored: true } }, 'setGenerated')),
    ).toEqual(new Set([total, price, qty]));
    expect(E.readsOf(m, { id: total, generated: null }, 'setGenerated')).toEqual([total]);
  });

  test('通用校验：拒绝空表达式、未知列引用、自引用、含默认值列及分区子表', () => {
    const { m, t, total } = setupTable('pg');
    expect(() => E.setGenerated(m, total, { expr: '   ', stored: true })).toThrow(E.EditError);
    expect(() => E.setGenerated(m, total, { expr: 'nonexistent + 1', stored: true })).toThrow(/不存在的列/);
    expect(() => E.setGenerated(m, total, { expr: 'total + 1', stored: true })).toThrow(/不能引用自身/);

    const withDef = E.addColumn(m, t, {
      id: 'c_def',
      name: 'discount',
      type: 'integer',
      default: { expr: '0' },
    });
    expect(() => E.setGenerated(m, withDef, { expr: 'price', stored: true })).toThrow(/默认值/);

    // 分区子表不能直接改列
    const pt = E.createTable(m, 's1', 'events', 't_part');
    const pk = E.addColumn(m, pt, { id: 'c_ev_k', name: 'k', type: 'integer' });
    E.setPartitionBy(m, pt, {
      strategy: 'range',
      keys: [{ column: pk, expr: null, opclass: null, collation: null }],
    });
    const child = E.createPartition(m, pt, 'events_p1', 'FOR VALUES FROM (0) TO (10)', 't_part_p1');
    expect(() => E.setGenerated(m, pk, { expr: '1', stored: true })).toThrow(/分区键/);
    expect(E.get(m, child, 'table').partitionOf?.parent).toBe(pt);
  });

  test('PG 互斥规则：IDENTITY / serial / 表达式分区键列均拒绝设为生成列', () => {
    const { m, t } = setupTable('pg');
    const cId = E.addColumn(m, t, {
      id: 'c_id',
      name: 'id',
      type: 'bigint',
      identity: { always: false },
    });
    expect(() => E.setGenerated(m, cId, { expr: 'price', stored: true })).toThrow(/IDENTITY/);

    const cSer = E.addColumn(m, t, { id: 'c_ser', name: 'seq_id', type: 'serial' });
    expect(() => E.setGenerated(m, cSer, { expr: 'price', stored: true })).toThrow(/默认值/);

    const pt = E.createTable(m, 's1', 'logs', 't_logs');
    const code = E.addColumn(m, pt, { id: 'c_code', name: 'code', type: 'text' });
    E.setPartitionBy(m, pt, {
      strategy: 'list',
      keys: [{ column: null, expr: 'lower(code)', opclass: null, collation: null }],
    });
    expect(() => E.setGenerated(m, code, { expr: "'x'", stored: true })).toThrow(/分区键/);
  });

  test('SQLite 互斥规则：AUTOINCREMENT 与生成列双向互斥', () => {
    const { m, t, total } = setupTable('sqlite');
    const id = E.addColumn(m, t, { id: 'c_id', name: 'id', type: 'INTEGER' });
    E.addPrimaryKey(m, t, [id]);
    E.setColumnExt(m, id, { sqlite: { autoincrement: true } });
    expect(() => E.setGenerated(m, id, { expr: 'price', stored: true })).toThrow(/AUTOINCREMENT/);
    expect(() => E.setColumnExt(m, total, { sqlite: { autoincrement: true } })).toThrow(/AUTOINCREMENT/);
  });

  test('MySQL 互斥规则：AUTO_INCREMENT / ON UPDATE CURRENT_TIMESTAMP 及引用 AUTO_INCREMENT 列', () => {
    const { m, t, total } = setupTable('mysql');
    const id = E.addColumn(m, t, {
      id: 'c_id',
      name: 'id',
      type: 'int',
      notNull: true,
      ext: { mysql: { autoIncrement: true } },
    });
    E.addPrimaryKey(m, t, [id]);
    const ts = E.addColumn(m, t, {
      id: 'c_ts',
      name: 'updated_at',
      type: 'timestamp',
      ext: { mysql: { onUpdateCurrentTimestamp: true } },
    });
    expect(() => E.setGenerated(m, id, { expr: 'price', stored: true })).toThrow(/AUTO_INCREMENT/);
    expect(() => E.setGenerated(m, ts, { expr: 'price', stored: true })).toThrow(
      /ON UPDATE CURRENT_TIMESTAMP/,
    );
    expect(() => E.setGenerated(m, total, { expr: 'id + 1', stored: true })).toThrow(/AUTO_INCREMENT/);
    expect(() => E.setColumnExt(m, total, { mysql: { autoIncrement: true } })).toThrow(/AUTO_INCREMENT/);
    expect(() => E.setColumnExt(m, total, { mysql: { onUpdateCurrentTimestamp: true } })).toThrow(
      /ON UPDATE CURRENT_TIMESTAMP/,
    );
  });

  test('SQL Server 互斥规则与 inferredNotNull 清理（ADR 08 §2）', () => {
    const { m, t, total } = setupTable('mssql');
    const id = E.addColumn(m, t, {
      id: 'c_id',
      name: 'id',
      type: 'int',
      notNull: true,
      ext: { mssql: { identity: { seed: '1', increment: '1' } } },
    });
    const sparse = E.addColumn(m, t, {
      id: 'c_sp',
      name: 'sp',
      type: 'int',
      ext: { mssql: { sparse: true } },
    });
    const guid = E.addColumn(m, t, {
      id: 'c_rg',
      name: 'rg',
      type: 'uniqueidentifier',
      ext: { mssql: { rowguidcol: true } },
    });

    expect(() => E.setGenerated(m, id, { expr: 'price', stored: true })).toThrow(/IDENTITY/);
    expect(() => E.setGenerated(m, sparse, { expr: 'price', stored: true })).toThrow(/SPARSE/);
    expect(() => E.setGenerated(m, guid, { expr: 'price', stored: true })).toThrow(/ROWGUIDCOL/);
    expect(() => E.setColumnExt(m, total, { mssql: { identity: { seed: '1', increment: '1' } } })).toThrow(
      /IDENTITY/,
    );
    expect(() => E.setColumnExt(m, total, { mssql: { sparse: true } })).toThrow(/SPARSE/);
    expect(() => E.setColumnExt(m, total, { mssql: { rowguidcol: true } })).toThrow(/ROWGUIDCOL/);

    // 显式 NOT NULL 时不能切为非 PERSISTED；非 PERSISTED 时 setNotNull(true) 也拒绝
    E.setNotNull(m, total, true);
    expect(() => E.setGenerated(m, total, { expr: 'price * qty', stored: false })).toThrow(/非 PERSISTED/);
    E.setNotNull(m, total, false);
    E.setGenerated(m, total, { expr: 'price * qty', stored: false });
    expect(() => E.setNotNull(m, total, true)).toThrow(/非 PERSISTED/);

    // 切回 PERSISTED 并写入推断非空后：无变化调用保留 inferredNotNull，改 expr / 切 non-persisted / 置 null 均清空
    E.setGenerated(m, total, { expr: 'price * qty', stored: true });
    E.setMssqlInferredNotNull(E.get(m, total, 'column'), true);
    E.setGenerated(m, total, { expr: 'price * qty', stored: true });
    expect(E.get(m, total, 'column').ext?.mssql?.inferredNotNull).toBe(true);

    E.setGenerated(m, total, { expr: 'price * qty + 1', stored: true });
    expect(E.get(m, total, 'column').ext?.mssql?.inferredNotNull).toBeUndefined();

    E.setMssqlInferredNotNull(E.get(m, total, 'column'), true);
    E.setGenerated(m, total, { expr: 'price * qty + 1', stored: false });
    expect(E.get(m, total, 'column').ext?.mssql?.inferredNotNull).toBeUndefined();

    E.setGenerated(m, total, { expr: 'price * qty', stored: true });
    E.setMssqlInferredNotNull(E.get(m, total, 'column'), true);
    E.setGenerated(m, total, null);
    expect(E.get(m, total, 'column').ext?.mssql?.inferredNotNull).toBeUndefined();

    // 仅由 inferredNotNull 满足主键的持久化计算列：不能直接切为非 PERSISTED 或取消计算列
    E.setGenerated(m, total, { expr: 'price * qty', stored: true });
    E.setMssqlInferredNotNull(E.get(m, total, 'column'), true);
    E.addPrimaryKey(m, t, [total]);
    E.setNotNull(m, total, false);
    expect(() => E.setGenerated(m, total, { expr: 'price * qty', stored: false })).toThrow(/主键列/);
    expect(() => E.setGenerated(m, total, null)).toThrow(/主键列必须 NOT NULL/);
  });
});
