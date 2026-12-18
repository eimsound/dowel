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

    // 仅由 inferredNotNull 满足主键的持久化计算列：不能直接切为非 PERSISTED 或取消计算列，
    // 但原地修改表达式时保留 inferredNotNull 直到影子库规范化刷新，避免 validate() 提前 422
    E.setGenerated(m, total, { expr: 'price * qty', stored: true });
    E.setMssqlInferredNotNull(E.get(m, total, 'column'), true);
    E.addPrimaryKey(m, t, [total]);
    E.setNotNull(m, total, false);
    expect(() => E.setGenerated(m, total, { expr: 'price * qty', stored: false })).toThrow(/主键列/);
    expect(() => E.setGenerated(m, total, null)).toThrow(/主键列必须 NOT NULL/);
    E.setGenerated(m, total, { expr: 'price + qty', stored: true });
    expect(E.get(m, total, 'column').ext?.mssql?.inferredNotNull).toBe(true);
    expect(E.validate(m)).toEqual([]);
  });

  test('PG serial 转为生成列自动解绑序列（绝不静默删序列），并禁止序列归属于生成列（Finding 2）', () => {
    const m = E.emptyModel('pg');
    const s = E.createSchema(m, 'public', 's1');
    const t = E.createTable(m, s, 'orders', 't1');
    E.addColumn(m, t, { id: 'c_a', name: 'a', type: 'integer', notNull: true });
    const id = E.addColumn(m, t, { id: 'c_id', name: 'id', type: 'serial' });
    const seq = E.all(m, 'sequence')[0]!;
    expect(seq.ownedBy).toBe(id);

    // 1. setDefault(null) + setGenerated 自动解绑序列（不删序列）
    const m1 = structuredClone(m);
    E.setDefault(m1, id, null);
    E.setGenerated(m1, id, { expr: 'a + 1', stored: true });
    const seq1 = E.get(m1, seq.id, 'sequence');
    expect(seq1.ownedBy).toBeNull();
    expect(E.validate(m1)).toEqual([]);

    // 2. alterColumn 一步完成 { default: null, generated }
    const m2 = structuredClone(m);
    E.runMacro(m2, 'alterColumn', {
      id,
      default: null,
      generated: { expr: 'a + 1', stored: true },
    });
    expect(E.get(m2, seq.id, 'sequence').ownedBy).toBeNull();
    expect(E.get(m2, id, 'column').generated).toEqual({ expr: 'a + 1', stored: true });
    expect(E.validate(m2)).toEqual([]);

    // 3. 禁止 setSequenceOwnedBy 指向生成列，且 raw IR 强行写入时 validate() 报错
    expect(() => E.setSequenceOwnedBy(m1, seq.id, id)).toThrow(/生成列/);
    (m1.objects[seq.id] as E.Sequence).ownedBy = id;
    expect(E.validate(m1).some((err) => err.includes('不能归属于生成列'))).toBe(true);
  });

  test('四方言拒绝循环生成列引用，且损坏 IR 上的 dropColumn 带环保护不栈溢出（Finding 3）', () => {
    for (const dialect of ['pg', 'mysql', 'sqlite', 'mssql'] as const) {
      const m = E.emptyModel(dialect);
      const s = E.createSchema(
        m,
        dialect === 'pg' ? 'public' : dialect === 'mssql' ? 'dbo' : dialect === 'mysql' ? 'default' : 'main',
      );
      const t = E.createTable(m, s, 'cyc');
      const base = E.addColumn(m, t, { id: 'c_base', name: 'base', type: 'int', notNull: true });
      const a = E.addColumn(m, t, { id: 'c_a', name: 'a', type: 'int' });
      const b = E.addColumn(m, t, { id: 'c_b', name: 'b', type: 'int' });
      E.setGenerated(m, a, { expr: 'b + 1', stored: true });
      expect(() => E.setGenerated(m, b, { expr: 'a + 1', stored: true })).toThrow(
        /循环引用|不能引用|定义在它之前/,
      );

      // 构造损坏的原始 IR（a <-> b 互相引用）
      const corrupted = structuredClone(m);
      (corrupted.objects[b] as E.Column).generated = { expr: 'a + 1', stored: true };
      expect(E.validate(corrupted).some((err) => err.includes('循环引用'))).toBe(true);

      // dropColumn 不会 RangeError: Maximum call stack size exceeded
      expect(() => E.dropColumn(corrupted, a)).not.toThrow();
      expect(corrupted.objects[a]).toBeUndefined();
      expect(corrupted.objects[b]).toBeUndefined();
      expect(corrupted.objects[base]).toBeDefined();
    }
  });

  test('四方言真实引擎生成列硬规则：SQLite / PG / MySQL / SQL Server 写入与 validate() 统一拦死（Finding 4）', () => {
    // 1. SQLite：PK 不能含生成列；表至少保留一个非生成列；非循环链式生成列允许
    {
      const m = E.emptyModel('sqlite');
      const s = E.createSchema(m, 'main');
      const t = E.createTable(m, s, 'items');
      const a = E.addColumn(m, t, { id: 'c_a', name: 'a', type: 'INTEGER', notNull: true });
      const g1 = E.addColumn(m, t, {
        id: 'c_g1',
        name: 'g1',
        type: 'INTEGER',
        notNull: true,
        generated: { expr: 'a + 1', stored: true },
      });
      const g2 = E.addColumn(m, t, {
        id: 'c_g2',
        name: 'g2',
        type: 'INTEGER',
        generated: { expr: 'g1 + 1', stored: false },
      });
      expect(E.validate(m)).toEqual([]);
      expect(() => E.addPrimaryKey(m, t, [g1])).toThrow(/SQLite 生成列/);
      expect(() => E.addPrimaryKey(m, t, [a, g1])).toThrow(/SQLite 生成列/);
      E.addPrimaryKey(m, t, [a]);
      expect(() => E.setPrimaryKey(m, t, [g1])).toThrow(/SQLite 生成列/);
      expect(() => E.setGenerated(m, a, { expr: '1', stored: true })).toThrow(/SQLite/);
      // 无主键时把最后一个普通列设为生成列或删掉最后一个普通列均拒绝
      const mSolo = E.emptyModel('sqlite');
      const sSolo = E.createSchema(mSolo, 'main');
      const tSolo = E.createTable(mSolo, sSolo, 'solo');
      const sa = E.addColumn(mSolo, tSolo, { id: 'sa', name: 'a', type: 'INTEGER' });
      const sg = E.addColumn(mSolo, tSolo, {
        id: 'sg',
        name: 'g',
        type: 'INTEGER',
        generated: { expr: '1 + 1', stored: true },
      });
      expect(() => E.setGenerated(mSolo, sa, { expr: '2 + 2', stored: true })).toThrow(/非生成列/);
      expect(() => E.dropColumn(mSolo, sa)).toThrow(/非生成列/);
      (mSolo.objects[sa] as E.Column).generated = { expr: '2 + 2', stored: true };
      expect(E.validate(mSolo).some((e) => e.includes('非生成列'))).toBe(true);
      expect(g2).toBe('c_g2');
      expect(sg).toBe('sg');
    }

    // 2. PostgreSQL：生成列不能引用生成列；VIRTUAL 禁 PK/UNIQUE/INDEX/FK；FK 子表生成列禁 ON UPDATE CASCADE/SET NULL/SET DEFAULT 与 ON DELETE SET NULL/SET DEFAULT
    {
      const m = E.emptyModel('pg');
      const s = E.createSchema(m, 'public');
      const p = E.createTable(m, s, 'parents');
      const pid = E.addColumn(m, p, { id: 'p_id', name: 'id', type: 'integer', notNull: true });
      E.addPrimaryKey(m, p, [pid]);

      const t = E.createTable(m, s, 'child');
      const a = E.addColumn(m, t, { id: 'c_a', name: 'a', type: 'integer', notNull: true });
      const b = E.addColumn(m, t, { id: 'c_b', name: 'b', type: 'integer', notNull: true });
      const g1 = E.addColumn(m, t, {
        id: 'c_g1',
        name: 'g1',
        type: 'integer',
        notNull: true,
        generated: { expr: 'a + 1', stored: true },
      });
      // 生成列不能引用另一生成列（双向拦截）
      expect(() =>
        E.addColumn(m, t, { name: 'g2', type: 'integer', generated: { expr: 'g1 + 1', stored: true } }),
      ).toThrow(/不能引用其他生成列/);
      expect(() => E.setGenerated(m, b, { expr: 'g1 + 1', stored: true })).toThrow(/不能引用其他生成列/);
      expect(() => E.setGenerated(m, a, { expr: 'b + 1', stored: true })).toThrow(/不能引用其他生成列/);

      // VIRTUAL 禁 PK / UNIQUE / INDEX（列/表达式/INCLUDE/WHERE）/ FK
      const gv = E.addColumn(m, t, {
        id: 'c_gv',
        name: 'gv',
        type: 'integer',
        notNull: true,
        generated: { expr: 'b + 1', stored: false },
      });
      expect(() => E.addPrimaryKey(m, t, [gv])).toThrow(/VIRTUAL/);
      expect(() => E.addUnique(m, t, [gv])).toThrow(/VIRTUAL/);
      expect(() => E.addIndex(m, t, [{ column: gv }])).toThrow(/VIRTUAL/);
      expect(() => E.addIndex(m, t, [{ expr: 'gv + 1' }])).toThrow(/VIRTUAL/);
      expect(() => E.addIndex(m, t, [{ column: b }], { include: [gv] })).toThrow(/VIRTUAL/);
      expect(() => E.addIndex(m, t, [{ column: b }], { where: 'gv > 0' })).toThrow(/VIRTUAL/);
      expect(() => E.addForeignKey(m, t, [gv], p, [pid])).toThrow(/VIRTUAL/);

      // STORED 允许 PK / UNIQUE / INDEX / FK (NO ACTION / RESTRICT / ON DELETE CASCADE)，但禁 ON UPDATE CASCADE & ON DELETE SET NULL
      expect(() => E.addForeignKey(m, t, [g1], p, [pid], { onUpdate: 'cascade' })).toThrow(/ON UPDATE/);
      expect(() => E.addForeignKey(m, t, [g1], p, [pid], { onUpdate: 'setNull' })).toThrow(/ON UPDATE/);
      expect(() => E.addForeignKey(m, t, [g1], p, [pid], { onDelete: 'setNull' })).toThrow(/ON DELETE/);
      expect(() => E.addForeignKey(m, t, [g1], p, [pid], { onDelete: 'setDefault' })).toThrow(/ON DELETE/);
      E.addForeignKey(m, t, [g1], p, [pid], { onUpdate: 'noAction', onDelete: 'cascade' });
      // 已有约束时不能切回 VIRTUAL
      expect(() => E.setGenerated(m, g1, { expr: 'a + 1', stored: false })).toThrow(/VIRTUAL/);
      expect(E.validate(m)).toEqual([]);
    }

    // 3. MySQL：VIRTUAL 禁 PK/FK；STORED 允许 PK 与 ON DELETE CASCADE，但禁子列 ON UPDATE CASCADE 与基础列级联 FK；链式引用必须先定义后引用
    {
      const m = E.emptyModel('mysql');
      const s = E.createSchema(m, 'default');
      const p = E.createTable(m, s, 'parents');
      const pid = E.addColumn(m, p, { id: 'p_id', name: 'id', type: 'int', notNull: true });
      E.addPrimaryKey(m, p, [pid]);

      const t = E.createTable(m, s, 'child');
      const a = E.addColumn(m, t, { id: 'c_a', name: 'a', type: 'int', notNull: true });
      const b = E.addColumn(m, t, { id: 'c_b', name: 'b', type: 'int', notNull: true });
      const gv = E.addColumn(m, t, {
        id: 'c_gv',
        name: 'gv',
        type: 'int',
        notNull: true,
        generated: { expr: '`a` + 1', stored: false },
      });
      const gs = E.addColumn(m, t, {
        id: 'c_gs',
        name: 'gs',
        type: 'int',
        notNull: true,
        generated: { expr: '`gv` + 1', stored: true },
      });
      expect(E.validate(m)).toEqual([]);
      // MySQL 禁止向前引用后面定义的生成列（含 moveColumn 破坏顺序）
      expect(() => E.moveColumn(m, gs, gv)).toThrow(/定义在它之前/);
      expect(() => E.setGenerated(m, b, { expr: '`gs` + 1', stored: false })).toThrow(/定义在它之前/);

      expect(() => E.addPrimaryKey(m, t, [gv])).toThrow(/VIRTUAL/);
      expect(() => E.addForeignKey(m, t, [gv], p, [pid])).toThrow(/VIRTUAL/);
      expect(() => E.addForeignKey(m, t, [gs], p, [pid], { onUpdate: 'cascade' })).toThrow(/ON UPDATE/);
      expect(() => E.addForeignKey(m, t, [gs], p, [pid], { onDelete: 'setNull' })).toThrow(/ON DELETE/);
      // 基础列 a 被 STORED 生成列 gs 间接引用 → 禁级联/置空 FK，允许 NO ACTION / RESTRICT
      expect(() => E.addForeignKey(m, t, [a], p, [pid], { onUpdate: 'cascade' })).toThrow(/STORED/);
      expect(() => E.addForeignKey(m, t, [a], p, [pid], { onDelete: 'cascade' })).toThrow(/STORED/);
      E.addPrimaryKey(m, t, [gs]);
      E.addForeignKey(m, t, [gs], p, [pid], { onUpdate: 'noAction', onDelete: 'cascade' });
      E.addForeignKey(m, t, [a], p, [pid], { onUpdate: 'noAction', onDelete: 'restrict' });
      expect(E.validate(m)).toEqual([]);
    }

    // 4. SQL Server：计算列不能引用计算列；非 PERSISTED 禁 PK/CHECK/FK（允许 UNIQUE/INDEX）；PERSISTED 子 FK 禁 ON UPDATE CASCADE / ON DELETE SET NULL
    {
      const m = E.emptyModel('mssql');
      const s = E.createSchema(m, 'dbo');
      const p = E.createTable(m, s, 'parents');
      const pid = E.addColumn(m, p, { id: 'p_id', name: 'id', type: 'int', notNull: true });
      E.addPrimaryKey(m, p, [pid]);

      const t = E.createTable(m, s, 'child');
      E.addColumn(m, t, { id: 'c_a', name: 'a', type: 'int', notNull: true });
      const gnp = E.addColumn(m, t, {
        id: 'c_gnp',
        name: 'gnp',
        type: 'int',
        generated: { expr: '[a] + 1', stored: false },
      });
      const gp = E.addColumn(m, t, {
        id: 'c_gp',
        name: 'gp',
        type: 'int',
        notNull: true,
        generated: { expr: '[a] + 2', stored: true },
      });

      expect(() =>
        E.addColumn(m, t, { name: 'g2', type: 'int', generated: { expr: '[gp] + 1', stored: true } }),
      ).toThrow(/不能引用其他计算列/);
      expect(() => E.addPrimaryKey(m, t, [gnp])).toThrow(/非 PERSISTED/);
      expect(() => E.addCheck(m, t, '[gnp] > 0')).toThrow(/非 PERSISTED/);
      expect(() => E.addForeignKey(m, t, [gnp], p, [pid])).toThrow(/非 PERSISTED/);
      // SQL Server 2022 实测允许在非 PERSISTED 确定性计算列上建 UNIQUE / INDEX
      E.addUnique(m, t, [gnp]);
      E.addIndex(m, t, [{ column: gnp }]);

      expect(() => E.addForeignKey(m, t, [gp], p, [pid], { onUpdate: 'cascade' })).toThrow(/ON UPDATE/);
      expect(() => E.addForeignKey(m, t, [gp], p, [pid], { onDelete: 'setNull' })).toThrow(/ON DELETE/);
      E.addCheck(m, t, '[gp] > 0');
      E.addForeignKey(m, t, [gp], p, [pid], { onUpdate: 'noAction', onDelete: 'cascade' });
      expect(() => E.setGenerated(m, gp, { expr: '[a] + 2', stored: false })).toThrow(/非 PERSISTED/);
      expect(E.validate(m)).toEqual([]);
    }
  });
});
