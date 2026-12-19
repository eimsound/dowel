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

    // 3. 编辑侧仍禁止 setSequenceOwnedBy 指向生成列，但 PG 真实引擎允许导入 CREATE SEQUENCE ... OWNED BY 生成列，validate() 不应误拒
    expect(() => E.setSequenceOwnedBy(m1, seq.id, id)).toThrow(/生成列/);
    (m1.objects[seq.id] as E.Sequence).ownedBy = id;
    expect(E.validate(m1)).toEqual([]);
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

  test('SQL Server 普通列转为计算列时自动清空残余 collation（含 setGenerated 与 alterColumn）', () => {
    const m = E.emptyModel('mssql');
    const s = E.createSchema(m, 'dbo');
    const t = E.createTable(m, s, 'docs');
    E.addColumn(m, t, { id: 'c_a', name: 'a', type: 'nvarchar(50)', notNull: true });
    const c1 = E.addColumn(m, t, {
      id: 'c_1',
      name: 'label1',
      type: 'nvarchar(50)',
      collation: 'Latin1_General_CS_AS',
    });
    const c2 = E.addColumn(m, t, {
      id: 'c_2',
      name: 'label2',
      type: 'nvarchar(50)',
      collation: 'Latin1_General_CS_AS',
    });
    const c3 = E.addColumn(m, t, {
      id: 'c_3',
      name: 'label3',
      type: 'nvarchar(50)',
      collation: 'Latin1_General_CS_AS',
      generated: { expr: "([a] + N'_3')", stored: true },
    });
    expect(E.get(m, c3, 'column').collation).toBeNull();

    E.setGenerated(m, c1, { expr: "([a] + N'_1')", stored: true });
    expect(E.get(m, c1, 'column').collation).toBeNull();

    E.runMacro(m, 'alterColumn', { id: c2, generated: { expr: "([a] + N'_2')", stored: false } });
    expect(E.get(m, c2, 'column').collation).toBeNull();
    expect(E.validate(m)).toEqual([]);
  });

  test('四方言表达式列引用提取、validate() 与 renameColumn() 防误报回归（B1）', () => {
    // 1. PostgreSQL
    {
      const m = E.emptyModel('pg');
      const s = E.createSchema(m, 'public');
      const t = E.createTable(m, s, 'events');
      E.addColumn(m, t, { id: 'c_d', name: 'd', type: 'date', notNull: true });
      E.addColumn(m, t, { id: 'c_ts', name: 'ts', type: 'timestamp with time zone', notNull: true });
      E.addColumn(m, t, { id: 'c_a', name: 'a', type: 'integer', notNull: true });
      const cYear = E.addColumn(m, t, {
        id: 'c_year',
        name: 'year',
        type: 'integer',
        generated: { expr: 'extract(year from d)', stored: true },
      });
      E.addColumn(m, t, {
        id: 'c_y2',
        name: 'y2',
        type: 'integer',
        generated: { expr: 'extract(year from d)', stored: true },
      });
      E.addColumn(m, t, {
        id: 'c_time',
        name: 'time',
        type: 'time without time zone',
        generated: { expr: "((ts at time zone 'UTC')::time)", stored: true },
      });
      E.addColumn(m, t, {
        id: 'c_prec',
        name: 'precision',
        type: 'double precision',
        generated: { expr: 'a::double precision', stored: true },
      });
      const cEnd = E.addColumn(m, t, {
        id: 'c_end',
        name: 'end',
        type: 'integer',
        generated: { expr: 'CASE WHEN a > 0 THEN 1 ELSE 0 END', stored: true },
      });
      expect(E.validate(m)).toEqual([]);

      // VIRTUAL 列 year + 表达式索引 ((extract(year from d))) 不得误报引用虚拟列
      E.setGenerated(m, cYear, { expr: "date_part('year', d)", stored: false });
      E.addIndex(m, t, [{ expr: '(extract(year from d))' }]);
      expect(E.validate(m)).toEqual([]);

      // 重命名 year -> yr 不得破坏 extract(year from d)，但会改写真实列引用 year + 1
      const t2 = E.createTable(m, s, 'metrics');
      const mYear = E.addColumn(m, t2, { id: 'm_year', name: 'year', type: 'integer', notNull: true });
      E.addColumn(m, t2, { id: 'm_d', name: 'd', type: 'date', notNull: true });
      const mG = E.addColumn(m, t2, {
        id: 'm_g',
        name: 'g',
        type: 'integer',
        generated: { expr: 'extract(year from d) + year + 1', stored: true },
      });
      expect(() => E.setGenerated(m, mYear, { expr: 'year + 1', stored: true })).toThrow(/引用自身/);
      E.renameColumn(m, mYear, 'yr');
      expect(E.get(m, mG, 'column').generated?.expr).toBe('extract(year from d) + yr + 1');

      // 带引号列名 "end" 仍可被检测和改名，同时不碰 CASE ... END
      E.addCheck(m, t, 'CASE WHEN "end" > 0 THEN "end" ELSE 0 END >= 0');
      E.renameColumn(m, cEnd, 'end_val');
      const ck = E.all(m, 'check').find((x) => x.parent === t)!;
      expect(ck.expr).toBe('CASE WHEN end_val > 0 THEN end_val ELSE 0 END >= 0');
      expect(E.validate(m)).toEqual([]);
    }

    // 2. MySQL
    {
      const m = E.emptyModel('mysql');
      const s = E.createSchema(m, 'default');
      const t = E.createTable(m, s, 'events');
      E.addColumn(m, t, { id: 'c_d', name: 'd', type: 'date', notNull: true });
      E.addColumn(m, t, { id: 'c_a', name: 'a', type: 'datetime', notNull: true });
      E.addColumn(m, t, { id: 'c_b', name: 'b', type: 'datetime', notNull: true });
      const cCol = E.addColumn(m, t, { id: 'c_col', name: 'col', type: 'int', notNull: true });
      E.addColumn(m, t, {
        id: 'c_year',
        name: 'year',
        type: 'int',
        generated: { expr: 'extract(year from `d`)', stored: true },
      });
      E.addColumn(m, t, {
        id: 'c_day',
        name: 'day',
        type: 'int',
        generated: { expr: 'timestampdiff(day, `a`, `b`)', stored: true },
      });
      const cIntv = E.addColumn(m, t, {
        id: 'c_intv',
        name: 'next_date',
        type: 'date',
        generated: { expr: '(`d` + interval col day)', stored: true },
      });
      E.addColumn(m, t, {
        id: 'c_end',
        name: 'end',
        type: 'int',
        generated: { expr: 'CASE WHEN `col` > 0 THEN 1 ELSE 0 END', stored: true },
      });
      expect(E.validate(m)).toEqual([]);

      // INTERVAL col day 中的 col 必须被识别并在改名时改写，而单位 day 保持不变
      expect(
        E.getDialect('mysql')
          .columnRefs('(`d` + interval 1 day)')
          .map((x) => x.text),
      ).toEqual(['d']);
      expect(
        E.getDialect('mysql')
          .columnRefs('(`d` + interval col day)')
          .map((x) => x.text),
      ).toEqual(['d', 'col']);
      expect(
        E.getDialect('mysql')
          .columnRefs('(`d` + interval (col + 1) day)')
          .map((x) => x.text),
      ).toEqual(['d', 'col']);
      expect(
        E.getDialect('mysql')
          .columnRefs('(`d` + interval day day)')
          .map((x) => x.text),
      ).toEqual(['d', 'day']);
      expect(
        E.getDialect('mysql')
          .columnRefs('CAST(`a` AS UNSIGNED INTEGER) + CONVERT(`b`, DOUBLE PRECISION)')
          .map((x) => x.text),
      ).toEqual(['a', 'b']);
      E.renameColumn(m, cCol, 'offset_days');
      expect(E.get(m, cIntv, 'column').generated?.expr).toBe('(`d` + interval `offset_days` day)');

      // 正向：真实列 year + 1 仍会被检测为自引用 / 正常重命名
      const t2 = E.createTable(m, s, 'nums');
      const nYear = E.addColumn(m, t2, { id: 'n_year', name: 'year', type: 'int', notNull: true });
      const nG = E.addColumn(m, t2, {
        id: 'n_g',
        name: 'g',
        type: 'int',
        generated: { expr: 'year + 1', stored: true },
      });
      expect(() => E.setGenerated(m, nYear, { expr: 'year + 1', stored: true })).toThrow(/引用自身/);
      E.renameColumn(m, nYear, 'yr');
      expect(E.get(m, nG, 'column').generated?.expr).toBe('`yr` + 1');
    }

    // 3. SQL Server
    {
      const m = E.emptyModel('mssql');
      const s = E.createSchema(m, 'dbo');
      const t = E.createTable(m, s, 'events');
      E.addColumn(m, t, { id: 'c_ts', name: 'ts', type: 'datetime2', notNull: true });
      E.addColumn(m, t, { id: 'c_a', name: 'a', type: 'date', notNull: true });
      E.addColumn(m, t, { id: 'c_b', name: 'b', type: 'date', notNull: true });
      E.addColumn(m, t, {
        id: 'c_time',
        name: 'time',
        type: 'datetimeoffset',
        generated: { expr: "([ts] AT TIME ZONE 'UTC')", stored: false },
      });
      E.addColumn(m, t, {
        id: 'c_day',
        name: 'day',
        type: 'int',
        generated: { expr: 'DATEDIFF(day, [a], [b])', stored: true },
      });
      E.addColumn(m, t, {
        id: 'c_year',
        name: 'year',
        type: 'int',
        generated: { expr: 'DATEPART(year, [a])', stored: true },
      });
      const cEnd = E.addColumn(m, t, {
        id: 'c_end',
        name: 'end',
        type: 'int',
        generated: { expr: 'CASE WHEN [a] IS NOT NULL THEN 1 ELSE 0 END', stored: true },
      });
      expect(E.validate(m)).toEqual([]);

      // 正向：真实列 day + 1 / [end] 仍被识别与改写
      expect(
        E.getDialect('mssql')
          .columnRefs('day + 1')
          .map((x) => x.text),
      ).toEqual(['day']);
      expect(
        E.getDialect('mssql')
          .columnRefs('CASE WHEN [end] > 0 THEN [end] ELSE 0 END')
          .map((x) => x.text),
      ).toEqual(['end', 'end']);
      E.addCheck(m, t, 'CASE WHEN [end] > 0 THEN [end] ELSE 0 END >= 0');
      E.renameColumn(m, cEnd, 'end_val');
      expect(E.all(m, 'check').find((x) => x.parent === t)!.expr).toBe(
        'CASE WHEN [end_val] > 0 THEN [end_val] ELSE 0 END >= 0',
      );
      expect(E.validate(m)).toEqual([]);
    }

    // 4. SQLite
    {
      const m = E.emptyModel('sqlite');
      const s = E.createSchema(m, 'main');
      const t = E.createTable(m, s, 'items');
      E.addColumn(m, t, { id: 'c_a', name: 'a', type: 'INTEGER', notNull: true });
      const cEnd = E.addColumn(m, t, {
        id: 'c_end',
        name: 'end',
        type: 'INTEGER',
        generated: { expr: 'CASE WHEN a > 0 THEN 1 ELSE 0 END', stored: true },
      });
      const cPrec = E.addColumn(m, t, {
        id: 'c_prec',
        name: 'precision',
        type: 'REAL',
        generated: { expr: 'CAST(a AS double precision)', stored: true },
      });
      expect(E.validate(m)).toEqual([]);

      // 正向：真实列 precision + 1 / "end" 仍被识别与改写
      expect(
        E.getDialect('sqlite')
          .columnRefs('precision + 1')
          .map((x) => x.text),
      ).toEqual(['precision']);
      expect(
        E.getDialect('sqlite')
          .columnRefs('CASE WHEN "end" > 0 THEN "end" ELSE 0 END')
          .map((x) => x.text),
      ).toEqual(['end', 'end']);
      E.addCheck(m, t, 'CASE WHEN "end" > 0 THEN "end" ELSE 0 END >= 0');
      E.renameColumn(m, cEnd, 'end_val');
      expect(E.all(m, 'check').find((x) => x.parent === t)!.expr).toBe(
        'CASE WHEN end_val > 0 THEN end_val ELSE 0 END >= 0',
      );
      E.renameColumn(m, cPrec, 'prec_val');
      expect(E.get(m, cPrec, 'column').generated?.expr).toBe('CAST(a AS double precision)');
      expect(E.validate(m)).toEqual([]);
    }
  });

  test('B1 回归：未加引号列名（end / true / false / precision / master_bind）与 CASE ... END 嵌套、PG 谓词、MySQL 类型字面量', () => {
    // 1. SQLite: unquoted end, CASE ... END nesting, rename, self-ref, drop rebuild, and true/false columns
    {
      const refs = (expr: string) =>
        E.getDialect('sqlite')
          .columnRefs(expr)
          .map((t) => t.text);
      expect(refs('end - start')).toEqual(['end', 'start']);
      expect(refs('CASE WHEN a > 0 THEN 1 ELSE 0 END + end')).toEqual(['a', 'end']);
      expect(refs('CASE WHEN a > 0 THEN CASE WHEN b > 0 THEN 1 ELSE 2 END ELSE 3 END + end')).toEqual([
        'a',
        'b',
        'end',
      ]);
      expect(refs('CASE WHEN end > start THEN end - start ELSE 0 END')).toEqual([
        'end',
        'start',
        'end',
        'start',
      ]);
      expect(refs('CASE end WHEN 1 THEN 10 ELSE end END')).toEqual(['end', 'end']);
      expect(refs('true + 1')).toEqual(['true']);

      const m = E.emptyModel('sqlite');
      const s = E.createSchema(m, 'main');
      const t = E.createTable(m, s, 'ev');
      const id = E.addColumn(m, t, { id: 'c_id', name: 'id', type: 'INTEGER', notNull: true });
      E.addPrimaryKey(m, t, [id]);
      E.addColumn(m, t, { id: 'c_start', name: 'start', type: 'INTEGER' });
      const cEnd = E.addColumn(m, t, { id: 'c_end', name: 'end', type: 'INTEGER' });
      const cDur = E.addColumn(m, t, {
        id: 'c_dur',
        name: 'dur',
        type: 'INTEGER',
        generated: { expr: 'end - start', stored: false },
      });
      const cCase = E.addColumn(m, t, {
        id: 'c_case',
        name: 'flag',
        type: 'INTEGER',
        generated: { expr: 'CASE WHEN start > 0 THEN 1 ELSE 0 END + end', stored: false },
      });
      const ck = E.addCheck(m, t, 'end > start');
      expect(E.validate(m)).toEqual([]);

      // 自引用必须被拒绝
      expect(() => E.setGenerated(m, cEnd, { expr: 'end + 1', stored: false })).toThrow(/引用自身/);

      // 重命名 end -> finish 改写所有真实列引用但不破坏 CASE ... END
      const mRen = structuredClone(m);
      E.renameColumn(mRen, cEnd, 'finish');
      expect(E.get(mRen, cDur, 'column').generated?.expr).toBe('finish - start');
      expect(E.get(mRen, cCase, 'column').generated?.expr).toBe(
        'CASE WHEN start > 0 THEN 1 ELSE 0 END + finish',
      );
      expect(E.get(mRen, ck, 'check').expr).toBe('finish > start');
      expect(E.validate(mRen)).toEqual([]);

      // 删除被 CHECK/生成列引用的 unquoted end 列时必须触发 SQLite 重建表（不能只发 DROP COLUMN）
      const mDrop = structuredClone(m);
      E.dropColumn(mDrop, cDur);
      E.dropColumn(mDrop, cCase);
      E.dropColumn(mDrop, cEnd);
      const dropSteps = E.plan(m, mDrop);
      expect(dropSteps.some((st) => st.kind === 'rebuildTable')).toBe(true);

      // SQLite true/false 未加引号列：自引用检查与改名生效
      const mBool = E.emptyModel('sqlite');
      const sb = E.createSchema(mBool, 'main');
      const tb = E.createTable(mBool, sb, 'flags');
      E.addColumn(mBool, tb, { id: 'b_a', name: 'a', type: 'INTEGER' });
      const bTrue = E.addColumn(mBool, tb, { id: 'b_true', name: 'true', type: 'INTEGER' });
      const bG = E.addColumn(mBool, tb, {
        id: 'b_g',
        name: 'g',
        type: 'INTEGER',
        generated: { expr: 'true + 1', stored: false },
      });
      expect(() => E.setGenerated(mBool, bTrue, { expr: 'true + 1', stored: false })).toThrow(/引用自身/);
      expect(() => E.setGenerated(mBool, bTrue, { expr: 'a IS TRUE', stored: false })).toThrow(/引用自身/);
      E.renameColumn(mBool, bTrue, 'is_on');
      expect(E.get(mBool, bG, 'column').generated?.expr).toBe('is_on + 1');
    }

    // 2. MySQL: unquoted end / master_bind, CASE ... END nesting, and DATE '2020-01-01' / DATE\'2020-01-01\' readback
    {
      const refs = (expr: string) =>
        E.getDialect('mysql')
          .columnRefs(expr)
          .map((t) => t.text);
      expect(refs('end - start')).toEqual(['end', 'start']);
      expect(refs('CASE WHEN a > 0 THEN 1 ELSE 0 END + end')).toEqual(['a', 'end']);
      expect(refs('CASE WHEN a > 0 THEN CASE WHEN b > 0 THEN 1 ELSE 2 END ELSE 3 END + end')).toEqual([
        'a',
        'b',
        'end',
      ]);
      expect(refs('CASE WHEN end > start THEN end - start ELSE 0 END')).toEqual([
        'end',
        'start',
        'end',
        'start',
      ]);
      expect(refs('master_bind + master_ssl_verify_server_cert')).toEqual([
        'master_bind',
        'master_ssl_verify_server_cert',
      ]);
      expect(refs("DATE '2020-01-01'")).toEqual([]);
      expect(refs("DATE\\'2020-01-01\\'")).toEqual([]);
      expect(refs("TIME\\'12:34:56\\'")).toEqual([]);
      expect(refs("TIMESTAMP\\'2020-01-01 12:34:56\\'")).toEqual([]);
      expect(refs("(DATE\\'2020-01-01\\' + interval `a` day)")).toEqual(['a']);
      expect(refs("concat(_utf8mb4\\'it\\\\\\'s\\',`a`)")).toEqual(['a']);
      expect(refs('date + 1')).toEqual(['date']);

      const m = E.emptyModel('mysql');
      const s = E.createSchema(m, 'default');
      const t = E.createTable(m, s, 'ev');
      E.addColumn(m, t, { id: 'c_start', name: 'start', type: 'int' });
      const cEnd = E.addColumn(m, t, { id: 'c_end', name: 'end', type: 'int' });
      const cDate = E.addColumn(m, t, { id: 'c_date', name: 'date', type: 'int' });
      const cDur = E.addColumn(m, t, {
        id: 'c_dur',
        name: 'dur',
        type: 'int',
        generated: { expr: 'CASE WHEN start > 0 THEN end - start ELSE 0 END + end', stored: true },
      });
      E.addColumn(m, t, {
        id: 'c_dlit',
        name: 'd_lit',
        type: 'date',
        generated: { expr: "DATE\\'2020-01-01\\'", stored: true },
      });
      const cDsum = E.addColumn(m, t, {
        id: 'c_dsum',
        name: 'd_sum',
        type: 'int',
        generated: { expr: 'date + 1', stored: true },
      });
      expect(E.validate(m)).toEqual([]);
      expect(() => E.setGenerated(m, cEnd, { expr: 'end + 1', stored: true })).toThrow(/引用自身/);
      E.renameColumn(m, cEnd, 'finish');
      expect(E.get(m, cDur, 'column').generated?.expr).toBe(
        'CASE WHEN start > 0 THEN `finish` - start ELSE 0 END + `finish`',
      );
      E.renameColumn(m, cDate, 'dt_num');
      expect(E.get(m, cDsum, 'column').generated?.expr).toBe('`dt_num` + 1');

      // F1-a / F1-b / F2: MySQL charset(...) in parens, trailing-dot 0. END, and unquoted charset column
      const mysqlRefs = (expr: string) =>
        E.getDialect('mysql')
          .columnRefs(expr)
          .map((t) => t.text);
      expect(mysqlRefs('(CASE WHEN charset(a) = charset(b) THEN 1 ELSE 0 END)')).toEqual(['a', 'b']);
      expect(mysqlRefs('(CASE WHEN a > 0 THEN 1 ELSE 0. END)')).toEqual(['a']);
      expect(mysqlRefs('charset + 1')).toEqual(['charset']);
      expect(mysqlRefs('charset = a')).toEqual(['charset', 'a']);
      expect(mysqlRefs('CAST(charset AS CHAR CHARSET utf8mb4)')).toEqual(['charset']);
      expect(mysqlRefs('CONVERT(charset USING utf8mb4)')).toEqual(['charset']);
      expect(mysqlRefs("JSON_VALUE(doc, '$.date' RETURNING DATE)")).toEqual(['doc']);
      expect(mysqlRefs("JSON_VALUE(doc, '$.s' RETURNING CHAR(32) CHARSET utf8mb4)")).toEqual(['doc']);
      expect(
        mysqlRefs("JSON_VALUE(doc, '$.d' RETURNING DATE DEFAULT fallback ON EMPTY ERROR ON ERROR)"),
      ).toEqual(['doc', 'fallback']);
      expect(mysqlRefs("JSON_VALUE(returning, '$.d' RETURNING DATE)")).toEqual(['returning']);
      expect(mysqlRefs('returning + 1')).toEqual(['returning']);

      const mCs = E.emptyModel('mysql');
      const sCs = E.createSchema(mCs, 'default');
      const tCs = E.createTable(mCs, sCs, 'cs_t');
      E.addColumn(mCs, tCs, { id: 'cs_a', name: 'a', type: 'varchar(20)' });
      E.addColumn(mCs, tCs, { id: 'cs_b', name: 'b', type: 'varchar(20)' });
      const cCharset = E.addColumn(mCs, tCs, { id: 'cs_col', name: 'charset', type: 'int' });
      const cEndCs = E.addColumn(mCs, tCs, {
        id: 'cs_end',
        name: 'end',
        type: 'int',
        generated: { expr: '(CASE WHEN charset(a) = charset(b) THEN 1 ELSE 0 END)', stored: true },
      });
      const cEndDot = E.addColumn(mCs, tCs, {
        id: 'cs_end2',
        name: 'flag',
        type: 'decimal(10,1)',
        generated: { expr: '(CASE WHEN charset > 0 THEN 1. ELSE 0. END)', stored: true },
      });
      expect(E.validate(mCs)).toEqual([]);
      expect(() => E.setGenerated(mCs, cCharset, { expr: 'charset + 1', stored: true })).toThrow(/引用自身/);
      E.renameColumn(mCs, cCharset, 'cs_num');
      expect(E.get(mCs, cEndDot, 'column').generated?.expr).toBe(
        '(CASE WHEN `cs_num` > 0 THEN 1. ELSE 0. END)',
      );
      expect(E.get(mCs, cEndCs, 'column').generated?.expr).toBe(
        '(CASE WHEN charset(a) = charset(b) THEN 1 ELSE 0 END)',
      );

      // F1-b / F1-c: SQLite 0. END and CASE WHEN label LIKE/GLOB/REGEXP/MATCH end THEN ... END
      const sqliteRefs = (expr: string) =>
        E.getDialect('sqlite')
          .columnRefs(expr)
          .map((t) => t.text);
      expect(sqliteRefs('CASE WHEN a > 0 THEN 1 ELSE 0. END')).toEqual(['a']);
      expect(sqliteRefs('CASE WHEN label LIKE end THEN 1 ELSE 0 END')).toEqual(['label', 'end']);
      expect(sqliteRefs('CASE WHEN label NOT LIKE end THEN 1 ELSE 0 END')).toEqual(['label', 'end']);
      expect(sqliteRefs('CASE WHEN label GLOB end THEN 1 ELSE 0 END')).toEqual(['label', 'end']);
      expect(sqliteRefs('CASE WHEN label REGEXP end THEN 1 ELSE 0 END')).toEqual(['label', 'end']);
      expect(sqliteRefs('CASE WHEN label MATCH end THEN 1 ELSE 0 END')).toEqual(['label', 'end']);
      expect(sqliteRefs('CASE WHEN a = 1 THEN like ELSE 0 END')).toEqual(['a', 'like']);
      expect(sqliteRefs('CASE WHEN a THEN NOT like END')).toEqual(['a', 'like']);
      expect(sqliteRefs('CASE WHEN like LIKE end THEN 1 ELSE 0 END')).toEqual(['like', 'end']);

      const mSq = E.emptyModel('sqlite');
      const sSq = E.createSchema(mSq, 'main');
      const tSq = E.createTable(mSq, sSq, 'sq_case');
      E.addColumn(mSq, tSq, { id: 'sq_lbl', name: 'label', type: 'TEXT' });
      const cSqEnd = E.addColumn(mSq, tSq, { id: 'sq_end', name: 'end', type: 'TEXT' });
      const cSqMatch = E.addColumn(mSq, tSq, {
        id: 'sq_match',
        name: 'matched',
        type: 'INTEGER',
        generated: { expr: 'CASE WHEN label LIKE end THEN 1 ELSE 0. END', stored: false },
      });
      expect(E.validate(mSq)).toEqual([]);
      E.renameColumn(mSq, cSqEnd, 'finish');
      expect(E.get(mSq, cSqMatch, 'column').generated?.expr).toBe(
        'CASE WHEN label LIKE finish THEN 1 ELSE 0. END',
      );
    }

    // 3. MSSQL: precision / disk / dump / load / securityaudit & CASE ... END nesting
    {
      const refs = (expr: string) =>
        E.getDialect('mssql')
          .columnRefs(expr)
          .map((t) => t.text);
      expect(refs('precision + disk + dump + load + securityaudit')).toEqual([
        'precision',
        'disk',
        'dump',
        'load',
        'securityaudit',
      ]);
      expect(refs('end - start')).toEqual(['end', 'start']);
      expect(refs('CASE WHEN a > 0 THEN 1 ELSE 0. END')).toEqual(['a']);
      expect(refs('CASE WHEN dt AT TIME ZONE end IS NOT NULL THEN 1 ELSE 0 END')).toEqual(['dt', 'end']);
      expect(refs('CASE WHEN a > 0 THEN 1 ELSE 0 END + end')).toEqual(['a', 'end']);
      expect(refs('CASE WHEN a > 0 THEN CASE WHEN b > 0 THEN 1 ELSE 2 END ELSE 3 END + end')).toEqual([
        'a',
        'b',
        'end',
      ]);

      const m = E.emptyModel('mssql');
      const s = E.createSchema(m, 'dbo');
      const t = E.createTable(m, s, 'metrics');
      const cPrec = E.addColumn(m, t, { id: 'c_prec', name: 'precision', type: 'int', notNull: true });
      const cScaled = E.addColumn(m, t, {
        id: 'c_scaled',
        name: 'scaled',
        type: 'int',
        generated: { expr: 'precision + 1', stored: true },
      });
      const cEnd = E.addColumn(m, t, { id: 'c_end', name: 'end', type: 'int', notNull: true });
      expect(() => E.setGenerated(m, cPrec, { expr: 'precision + 1', stored: true })).toThrow(/引用自身/);
      expect(() => E.setGenerated(m, cEnd, { expr: 'end + 1', stored: true })).toThrow(/引用自身/);
      E.renameColumn(m, cPrec, 'prec');
      expect(E.get(m, cScaled, 'column').generated?.expr).toBe('[prec] + 1');
      expect(E.validate(m)).toEqual([]);
    }

    // 4. PG: s IS JSON / x IS DOCUMENT / s IS NORMALIZED with columns named json / document / normalized
    {
      const m = E.emptyModel('pg');
      const s = E.createSchema(m, 'public');
      const t = E.createTable(m, s, 'docs');
      E.addColumn(m, t, { id: 'c_s', name: 's', type: 'text', notNull: true });
      E.addColumn(m, t, { id: 'c_x', name: 'x', type: 'xml', notNull: true });
      E.addColumn(m, t, {
        id: 'c_json',
        name: 'json',
        type: 'boolean',
        generated: { expr: '(s IS JSON OBJECT WITH UNIQUE KEYS)', stored: true },
      });
      E.addColumn(m, t, {
        id: 'c_doc',
        name: 'document',
        type: 'boolean',
        generated: { expr: '(x IS DOCUMENT)', stored: true },
      });
      E.addColumn(m, t, {
        id: 'c_norm',
        name: 'normalized',
        type: 'boolean',
        generated: { expr: '(s IS NFC NORMALIZED)', stored: true },
      });
      expect(E.validate(m)).toEqual([]);
    }
  });
});
