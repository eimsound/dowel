import { describe, expect, test } from 'vitest';

import {
  addCheck,
  addColumn,
  addEnumValue,
  addIndex,
  addPrimaryKey,
  addUnique,
  clonePlain,
  type Column,
  createEnum,
  createExtension,
  createSchema,
  createSequence,
  createTable,
  dropColumn,
  dropEnum,
  dropExtension,
  dropSchema,
  dropSequence,
  dropTable,
  EditError,
  emptyModel,
  type Enum,
  type Extension,
  getDialect,
  moveToSchema,
  MutableModelIndex,
  OverlayModelIndex,
  PlanError,
  plan,
  renameSchema,
  renameSequence,
  renameTable,
  runMutator,
  type Sequence,
  setComment,
  setEnumValues,
  setPartitionBy,
  validate,
  withModelIndex,
} from '../src/index.ts';

describe('PostgreSQL Extensions (createExtension / dropExtension)', () => {
  test('PG 创建、注释、版本与删除扩展及规划 SQL', () => {
    const m0 = emptyModel('pg');
    const pub = createSchema(m0, 'public', 's_pub');
    const extSch = createSchema(m0, 'ext', 's_ext');

    const m1 = clonePlain(m0);
    const e1 = createExtension(m1, pub, 'pg_trgm', null, 'ext_trgm');
    const e2 = createExtension(m1, extSch, 'citext', ' 1.6 ', 'ext_citext');
    setComment(m1, e1, 'trigram index support');

    expect((m1.objects[e1] as Extension).version).toBeNull();
    expect((m1.objects[e2] as Extension).version).toBe('1.6');
    expect(validate(m1)).toEqual([]);

    const up = plan(m0, m1).map((s) => s.sql);
    expect(up).toContain('CREATE EXTENSION pg_trgm WITH SCHEMA public');
    expect(up).toContain(`CREATE EXTENSION citext WITH SCHEMA ext VERSION '1.6'`);
    expect(up).toContain(`COMMENT ON EXTENSION pg_trgm IS 'trigram index support'`);

    const m2 = clonePlain(m1);
    dropExtension(m2, e1);
    expect(m2.objects[e1]).toBeUndefined();
    expect(validate(m2)).toEqual([]);
    const dropSql = plan(m1, m2).map((s) => s.sql);
    expect(dropSql).toEqual(['DROP EXTENSION pg_trgm']);
  });

  test('扩展校验：仅 PG、全库唯一、63 字节上限、非空 version、拒绝非法方言', () => {
    const pg = emptyModel('pg');
    const s1 = createSchema(pg, 'public', 's1');
    const s2 = createSchema(pg, 'extra', 's2');
    createExtension(pg, s1, 'pg_trgm');

    // 跨 schema 同名扩展也不允许（PG 扩展全库唯一）
    expect(() => createExtension(pg, s2, 'pg_trgm')).toThrow(EditError);
    // 空字符串 version 拒绝
    expect(() => createExtension(pg, s1, 'hstore', '   ')).toThrow(EditError);
    // 超过 63 UTF-8 字节拒绝
    expect(() => createExtension(pg, s1, 'a'.repeat(64))).toThrow(EditError);
    expect(() => createExtension(pg, s1, '中'.repeat(22))).toThrow(EditError);
    // 不存在的 schema 拒绝
    expect(() => createExtension(pg, 'missing', 'hstore')).toThrow(EditError);

    // 修改扩展 version / parent / comment 支持原地规划；不同锁定版本互转与重命名在规划期抛 PlanError
    const pgPin = clonePlain(pg);
    const extPin = Object.values(pgPin.objects).find((o) => o.kind === 'extension') as Extension;
    extPin.version = '1.6';
    expect(plan(pg, pgPin).map((s) => s.sql)).toEqual([`ALTER EXTENSION pg_trgm UPDATE TO '1.6'`]);
    // 取消版本锁定（'1.6' → null）不发射 SQL
    expect(plan(pgPin, pg)).toEqual([]);

    // 锁定版本直接改为另一个锁定版本（'1.6' → '1.7'）抛 PlanError，引导先取消锁定再锁定新版本
    const pgOtherVer = clonePlain(pgPin);
    (Object.values(pgOtherVer.objects).find((o) => o.kind === 'extension') as Extension).version = '1.7';
    expect(() => plan(pgPin, pgOtherVer)).toThrow(PlanError);
    expect(() => plan(pgPin, pgOtherVer)).toThrow(/取消版本锁定/);

    // 从未锁定版本迁移 schema + 锁定新版本 + 修改注释
    const pgMove = clonePlain(pg);
    const s3 = createSchema(pgMove, 'ext_new', 's3');
    const extMove = Object.values(pgMove.objects).find((o) => o.kind === 'extension') as Extension;
    extMove.parent = s3;
    extMove.version = '1.7';
    extMove.comment = 'moved ext';
    const moveSql = plan(pg, pgMove).map((s) => s.sql);
    expect(moveSql).toEqual([
      'CREATE SCHEMA ext_new',
      'ALTER EXTENSION pg_trgm SET SCHEMA ext_new',
      `ALTER EXTENSION pg_trgm UPDATE TO '1.7'`,
      `COMMENT ON EXTENSION pg_trgm IS 'moved ext'`,
    ]);

    // 删列（serial）时同步级联清理依赖其归属序列的视图，保持 validate(m) === []
    const pgSer = emptyModel('pg');
    const serSch = createSchema(pgSer, 'public', 'ser_s');
    const serTbl = createTable(pgSer, serSch, 'items', 'ser_t');
    const serId = addColumn(pgSer, serTbl, { id: 'ser_id', name: 'id', type: 'serial' });
    addColumn(pgSer, serTbl, { id: 'ser_v', name: 'val', type: 'integer' });
    const ownedSeq = Object.values(pgSer.objects).find((o) => o.kind === 'sequence' && o.ownedBy === serId)!;
    pgSer.objects['op_seq_view'] = {
      id: 'op_seq_view',
      kind: 'opaque',
      parent: serSch,
      objType: 'view',
      name: 'v_seq',
      ddl: [`CREATE VIEW public.v_seq AS SELECT nextval('public.${ownedSeq.name}'::regclass)`],
      drop: 'DROP VIEW public.v_seq',
      deps: [ownedSeq.id],
      order: 0,
      comment: null,
    };
    dropColumn(pgSer, serId);
    expect(pgSer.objects['op_seq_view']).toBeUndefined();
    expect(validate(pgSer)).toEqual([]);

    // PG 不支持重命名扩展
    const pgRename = clonePlain(pg);
    (Object.values(pgRename.objects).find((o) => o.kind === 'extension') as Extension).name = 'citext';
    expect(() => plan(pg, pgRename)).toThrow(PlanError);

    for (const d of ['sqlite', 'mysql', 'mssql'] as const) {
      const m = emptyModel(d);
      const s = createSchema(m, getDialect(d).capabilities.defaultSchema);
      expect(() => createExtension(m, s, 'pg_trgm')).toThrow(EditError);
      expect(() => dropExtension(m, 'x')).toThrow(EditError);
    }
  });

  test('同名扩展删建配对（dropExtension + createExtension）：不发射 DROP/CREATE，仅按需发射 SET SCHEMA / UPDATE TO / COMMENT', () => {
    const m0 = emptyModel('pg');
    const s1 = createSchema(m0, 'public', 's1');
    const s2 = createSchema(m0, 'ext_ns', 's2');
    const eOld = createExtension(m0, s1, 'citext', null, 'ext_old');
    setComment(m0, eOld, 'old comment');

    // 1) 同 schema、未锁版本、同注释：0 SQL
    const mSame = clonePlain(m0);
    dropExtension(mSame, eOld);
    const eSame = createExtension(mSame, s1, 'citext', null, 'ext_new_same');
    setComment(mSame, eSame, 'old comment');
    expect(plan(m0, mSame)).toEqual([]);

    // 2) 换 schema：仅 SET SCHEMA（加注释清空）
    const mOther = clonePlain(m0);
    dropExtension(mOther, eOld);
    createExtension(mOther, s2, 'citext', null, 'ext_new_other');
    expect(plan(m0, mOther).map((s) => s.sql)).toEqual([
      'ALTER EXTENSION citext SET SCHEMA ext_ns',
      'COMMENT ON EXTENSION citext IS NULL',
    ]);

    // 3) 锁定版本：仅 UPDATE TO（不发射 DROP/CREATE）
    const mVer = clonePlain(m0);
    dropExtension(mVer, eOld);
    const eVer = createExtension(mVer, s1, 'citext', '1.8', 'ext_new_ver');
    setComment(mVer, eVer, 'old comment');
    expect(plan(m0, mVer).map((s) => s.sql)).toEqual([`ALTER EXTENSION citext UPDATE TO '1.8'`]);
    // 反向取消版本锁定（配对且同 schema 同注释）：0 SQL
    expect(plan(mVer, m0)).toEqual([]);

    // 4) 同版本配对：0 SQL
    const mVerSame = clonePlain(mVer);
    dropExtension(mVerSame, eVer);
    const eVer2 = createExtension(mVerSame, s1, 'citext', '1.8', 'ext_new_ver_2');
    setComment(mVerSame, eVer2, 'old comment');
    expect(plan(mVer, mVerSame)).toEqual([]);
  });
});

describe('PostgreSQL Enum setEnumValues & 63-byte label limit', () => {
  test('setEnumValues 支持重排、编辑、删除并校验非空、去重与 63 字节上限', () => {
    const m = emptyModel('pg');
    const s = createSchema(m, 'public', 's1');
    const e = createEnum(m, s, 'status', ['draft', 'open', 'closed'], 'e1');

    setEnumValues(m, e, ['open', 'draft']);
    expect((m.objects[e] as Enum).values).toEqual(['open', 'draft']);
    expect(validate(m)).toEqual([]);

    expect(() => setEnumValues(m, e, [])).toThrow(EditError);
    expect(() => setEnumValues(m, e, ['open', 'open'])).toThrow(EditError);
    expect(() => setEnumValues(m, e, [''])).toThrow(EditError);
    expect(() => setEnumValues(m, e, ['x'.repeat(64)])).toThrow(EditError);
    expect(() => setEnumValues(m, e, ['中'.repeat(22)])).toThrow(EditError);
    expect(() => addEnumValue(m, e, 'y'.repeat(64))).toThrow(EditError);
    expect(() => createEnum(m, s, 'bad_enum', ['z'.repeat(64)])).toThrow(EditError);
    // 恰好 63 字节放行
    setEnumValues(m, e, ['x'.repeat(63), '中'.repeat(21)]);
    expect(validate(m)).toEqual([]);
  });

  test('setEnumValues 在分区键或早期不透明对象依赖时规划期抛 PlanError', () => {
    const m0 = emptyModel('pg');
    const s = createSchema(m0, 'public', 's1');
    const e = createEnum(m0, s, 'tier', ['free', 'pro', 'ent'], 'e1');
    const t = createTable(m0, s, 'accounts', 't1');
    const c = addColumn(m0, t, { id: 'c1', name: 'tier', type: '', typeRef: e, notNull: true });
    setPartitionBy(m0, t, {
      strategy: 'list',
      keys: [{ column: c, expr: null, opclass: null, collation: null }],
    });

    const m1 = clonePlain(m0);
    setEnumValues(m1, e, ['pro', 'free']);
    expect(() => plan(m0, m1)).toThrow(PlanError);

    // 早期不透明对象（domain）依赖枚举时也抛 PlanError
    const d0 = emptyModel('pg');
    const ds = createSchema(d0, 'public', 's1');
    const de = createEnum(d0, ds, 'mood', ['ok', 'sad'], 'e1');
    d0.objects.dom1 = {
      id: 'dom1',
      kind: 'opaque',
      objType: 'domain',
      parent: ds,
      name: 'good_mood',
      ddl: ['CREATE DOMAIN public.good_mood AS public.mood'],
      drop: 'DROP DOMAIN public.good_mood',
      deps: [de],
      order: 1,
      comment: null,
    };
    const d1 = clonePlain(d0);
    setEnumValues(d1, de, ['sad', 'ok']);
    expect(() => plan(d0, d1)).toThrow(PlanError);
  });
});

describe('dropSchema & renameSchema 守卫', () => {
  test('PG：禁止删除最后一个 schema；级联清理表/序列/枚举/扩展/不透明对象；跨 schema 枚举引用时原子拒绝', () => {
    const m = emptyModel('pg');
    const pub = createSchema(m, 'public', 's_pub');
    expect(() => dropSchema(m, pub)).toThrow(EditError);

    const app = createSchema(m, 'app', 's_app');
    const ext = createExtension(m, app, 'pg_trgm', null, 'ext1');
    const en = createEnum(m, app, 'role', ['admin', 'user'], 'en1');
    const sq = createSequence(m, app, 'app_seq', {}, 'sq1');
    const tApp = createTable(m, app, 'items', 't_app');
    addColumn(m, tApp, { id: 'c_app', name: 'id', type: 'integer', notNull: true });
    m.objects.v1 = {
      id: 'v1',
      kind: 'opaque',
      objType: 'view',
      parent: app,
      name: 'v_items',
      ddl: ['CREATE VIEW app.v_items AS SELECT id FROM app.items'],
      drop: 'DROP VIEW app.v_items',
      deps: [tApp],
      order: 1,
      comment: null,
    };

    // 若 public 中的表引用了 app 中的枚举，dropSchema(app) 必须原子拒绝且不误删任何对象
    const tPub = createTable(m, pub, 'users', 't_pub');
    const cRole = addColumn(m, tPub, { id: 'c_role', name: 'role', type: '', typeRef: en });
    const snapshotBefore = clonePlain(m);
    expect(() => dropSchema(m, app)).toThrow(EditError);
    expect(m).toEqual(snapshotBefore);

    // 解除引用后删除 app，全部子对象干净清理，validate 为空
    delete m.objects[cRole];
    dropSchema(m, app);
    expect(m.objects[app]).toBeUndefined();
    expect(m.objects[ext]).toBeUndefined();
    expect(m.objects[en]).toBeUndefined();
    expect(m.objects[sq]).toBeUndefined();
    expect(m.objects[tApp]).toBeUndefined();
    expect(m.objects.v1).toBeUndefined();
    expect(validate(m)).toEqual([]);
  });

  test('PG：dropEnum 与 dropSchema 守卫不透明对象枚举依赖，且 dropSchema / dropSequence / dropTable 级联清理跨 schema 依赖视图', () => {
    const m = emptyModel('pg');
    const a = createSchema(m, 'a', 's_a');
    const b = createSchema(m, 'b', 's_b');
    const en = createEnum(m, b, 'e', ['x', 'y'], 'en_b');
    const q = createSequence(m, b, 'q', {}, 'seq_b');
    const tb = createTable(m, b, 'k', 't_b');
    addColumn(m, tb, { id: 'c_tb', name: 'id', type: 'serial' });
    const ownedSeq = Object.values(m.objects).find(
      (o): o is Sequence => o.kind === 'sequence' && o.ownedBy === 'c_tb',
    )!;

    // 1) 跨 schema 函数 / 域依赖枚举 b.e：dropEnum 与 dropSchema(b) 均原子拒绝，validate 保持干净
    m.objects.fn_a = {
      id: 'fn_a',
      kind: 'opaque',
      objType: 'function',
      parent: a,
      name: 'f(b.e)',
      ddl: ['CREATE FUNCTION a.f(p b.e) RETURNS integer LANGUAGE sql AS $$SELECT 1$$'],
      drop: 'DROP FUNCTION a.f(b.e)',
      deps: [en],
      order: 1,
      comment: null,
    };
    const before = clonePlain(m);
    expect(() => dropEnum(m, en)).toThrow(EditError);
    expect(() => dropSchema(m, b)).toThrow(EditError);
    expect(m).toEqual(before);
    expect(validate(m)).toEqual([]);

    // 换作跨 schema domain 依赖同样拒绝
    delete m.objects.fn_a;
    m.objects.dom_a = {
      id: 'dom_a',
      kind: 'opaque',
      objType: 'domain',
      parent: a,
      name: 'd_e',
      ddl: ['CREATE DOMAIN a.d_e AS b.e'],
      drop: 'DROP DOMAIN a.d_e',
      deps: [en],
      order: 1,
      comment: null,
    };
    const beforeDom = clonePlain(m);
    expect(() => dropEnum(m, en)).toThrow(EditError);
    expect(() => dropSchema(m, b)).toThrow(EditError);
    expect(m).toEqual(beforeDom);
    delete m.objects.dom_a;

    // 2) 同 schema 内的函数 b.f(b.e) 与跨 schema 依赖序列的视图 a.v：dropSchema(b) 正常成功且级联清理 a.v，validate 为 []
    m.objects.fn_b = {
      id: 'fn_b',
      kind: 'opaque',
      objType: 'function',
      parent: b,
      name: 'f(b.e)',
      ddl: ['CREATE FUNCTION b.f(p b.e) RETURNS integer LANGUAGE sql AS $$SELECT 1$$'],
      drop: 'DROP FUNCTION b.f(b.e)',
      deps: [en],
      order: 1,
      comment: null,
    };
    m.objects.v_seq = {
      id: 'v_seq',
      kind: 'opaque',
      objType: 'view',
      parent: a,
      name: 'v_seq',
      ddl: [`CREATE VIEW a.v_seq AS SELECT nextval('b.q'::regclass)`],
      drop: 'DROP VIEW a.v_seq',
      deps: [q],
      order: 2,
      comment: null,
    };
    m.objects.v_owned = {
      id: 'v_owned',
      kind: 'opaque',
      objType: 'view',
      parent: a,
      name: 'v_owned',
      ddl: [`CREATE VIEW a.v_owned AS SELECT currval('b.k_id_seq'::regclass)`],
      drop: 'DROP VIEW a.v_owned',
      deps: [ownedSeq.id],
      order: 3,
      comment: null,
    };

    // 单独测试 dropSequence 与 dropTable 也会清理依赖不透明对象
    const mSeqOnly = clonePlain(m);
    dropSequence(mSeqOnly, q);
    expect(mSeqOnly.objects.v_seq).toBeUndefined();
    expect(validate(mSeqOnly)).toEqual([]);

    const mTblOnly = clonePlain(m);
    dropTable(mTblOnly, tb);
    expect(mTblOnly.objects.v_owned).toBeUndefined();
    expect(validate(mTblOnly)).toEqual([]);

    // dropSchema(b) 清理 b 自身全部对象（含同 schema 的 fn_b(b.e)）及跨 schema 依赖序列的视图
    dropSchema(m, b);
    expect(m.objects[b]).toBeUndefined();
    expect(m.objects[en]).toBeUndefined();
    expect(m.objects.fn_b).toBeUndefined();
    expect(m.objects.v_seq).toBeUndefined();
    expect(m.objects.v_owned).toBeUndefined();
    expect(validate(m)).toEqual([]);
  });

  test('MSSQL：禁止删除或重命名内置 dbo，且禁止删除最后一个 schema', () => {
    const m = emptyModel('mssql');
    const dbo = createSchema(m, 'dbo', 's_dbo');
    const sales = createSchema(m, 'sales', 's_sales');

    expect(() => dropSchema(m, dbo)).toThrow(EditError);
    expect(() => renameSchema(m, dbo, 'custom')).toThrow(EditError);
    dropSchema(m, sales);
    expect(m.objects[sales]).toBeUndefined();
    expect(() => dropSchema(m, dbo)).toThrow(EditError);
  });
});

describe('moveToSchema（PG & MSSQL）与 OverlayNameTracker 一致性', () => {
  test('PG 表（含 PK/UQ/INDEX/IDENTITY/SERIAL 归属序列）、独立序列、枚举跨 schema 移动与冲突校验', () => {
    const m0 = emptyModel('pg');
    const s1 = createSchema(m0, 'public', 's1');
    const s2 = createSchema(m0, 'app', 's2');

    const en = createEnum(m0, s1, 'mood', ['happy', 'sad'], 'en1');
    const seq = createSequence(m0, s1, 'code_seq', {}, 'seq1');
    const t = createTable(m0, s1, 'orders', 't1');
    const idCol = addColumn(m0, t, { id: 'c_id', name: 'id', type: 'serial' });
    const identityCol = addColumn(m0, t, {
      id: 'c_ident',
      name: 'num',
      type: 'bigint',
      identity: { always: false },
    });
    const codeCol = addColumn(m0, t, {
      id: 'c_code',
      name: 'code',
      type: 'bigint',
      default: { expr: `nextval('public.code_seq'::regclass)` },
    });
    const moodCol = addColumn(m0, t, {
      id: 'c_mood',
      name: 'mood',
      type: '',
      typeRef: en,
      default: { expr: `'happy'::public.mood` },
    });
    addPrimaryKey(m0, t, [idCol], 'pk1');
    addUnique(m0, t, [identityCol], false, 'uq1');
    addIndex(m0, t, [{ column: codeCol }], {}, 'ix1');
    addCheck(m0, t, `mood = 'happy'::public.mood`, 'ck1');
    m0.objects.v_mood = {
      id: 'v_mood',
      kind: 'opaque',
      objType: 'view',
      parent: s1,
      name: 'v_mood',
      ddl: [`CREATE VIEW public.v_mood AS SELECT 'happy'::public.mood AS m`],
      drop: 'DROP VIEW public.v_mood',
      deps: [en],
      order: 1,
      comment: null,
    };

    // 归属序列禁止单独跨 schema 移动
    const ownedSeq = Object.values(m0.objects).find(
      (o): o is Sequence => o.kind === 'sequence' && o.ownedBy === idCol,
    )!;
    expect(() => moveToSchema(m0, ownedSeq.id, s2)).toThrow(EditError);
    // 扩展、列等不可移动
    const ext = createExtension(m0, s1, 'pg_trgm', null, 'ext1');
    expect(() => moveToSchema(m0, ext, s2)).toThrow(EditError);
    expect(() => moveToSchema(m0, idCol, s2)).toThrow(EditError);

    // 冲突校验：目标 schema 有同名表 / 索引 / 归属序列时拒绝
    const clashModel = clonePlain(m0);
    createSequence(clashModel, s2, ownedSeq.name);
    expect(() => moveToSchema(clashModel, t, s2)).toThrow(EditError);

    const m1 = clonePlain(m0);
    moveToSchema(m1, t, s2);
    moveToSchema(m1, seq, s2);
    moveToSchema(m1, en, s2);
    // 无变化移动为 no-op
    moveToSchema(m1, t, s2);

    expect((m1.objects[t] as { parent: string }).parent).toBe(s2);
    // 归属序列随表同步迁移到 s2
    expect((m1.objects[ownedSeq.id] as Sequence).parent).toBe(s2);
    // 表达式与视图限定引用同步改写
    expect((m1.objects[codeCol] as Column).default).toEqual({ expr: `nextval('app.code_seq'::regclass)` });
    expect((m1.objects[moodCol] as Column).default).toEqual({ expr: `'happy'::app.mood` });
    expect((m1.objects.ck1 as { expr: string }).expr).toBe(`mood = 'happy'::app.mood`);
    expect((m1.objects.v_mood as { ddl: string[] }).ddl[0]).toBe(
      `CREATE VIEW public.v_mood AS SELECT 'happy'::app.mood AS m`,
    );
    expect(validate(m1)).toEqual([]);

    // 规划器：emit SET SCHEMA，且不为随表自动迁移的归属序列重复发射 ALTER SEQUENCE SET SCHEMA
    const steps = plan(m0, m1);
    const setSchemas = steps.filter((s) => s.kind === 'setSchema').map((s) => s.sql);
    expect(setSchemas).toContain('ALTER TABLE public.orders SET SCHEMA app');
    expect(setSchemas).toContain('ALTER SEQUENCE public.code_seq SET SCHEMA app');
    expect(setSchemas).toContain('ALTER TYPE public.mood SET SCHEMA app');
    expect(setSchemas.some((sql) => sql.includes(ownedSeq.name))).toBe(false);
    // 反向迁移也干净
    const down = plan(m1, m0);
    expect(down.filter((s) => s.kind === 'setSchema')).toHaveLength(3);
  });

  test('PG ::regclass 映射：moveToSchema / renameTable / renameSequence 同步改写表、identity 序列与独立序列的 ::regclass 引用且规划无多余重建', () => {
    const m0 = emptyModel('pg');
    const sa = createSchema(m0, 'a', 'sa');
    const sb = createSchema(m0, 'b', 'sb');
    const seq = createSequence(m0, sa, 'q', {}, 'q1');
    const t = createTable(m0, sa, 'k', 't1');
    addColumn(m0, t, { id: 'c_i', name: 'i', type: 'integer', identity: { always: false } });
    const cRef = addColumn(m0, t, {
      id: 'c_ref',
      name: 'last_i',
      type: 'bigint',
      default: { expr: `currval('a.k_i_seq'::regclass)` },
    });
    const cSeqRef = addColumn(m0, t, {
      id: 'c_seq_ref',
      name: 'last_q',
      type: 'bigint',
      default: { expr: `currval('a.q'::regclass)` },
    });
    addCheck(m0, t, `pg_relation_size('a.k'::regclass) >= 0`, 'ck_rel');

    // 1) moveToSchema(t, sb) 改写表与 identity 序列的 ::regclass
    const mMoved = clonePlain(m0);
    moveToSchema(mMoved, t, sb);
    expect((mMoved.objects[cRef] as Column).default).toEqual({ expr: `currval('b.k_i_seq'::regclass)` });
    expect((mMoved.objects.ck_rel as { expr: string }).expr).toBe(`pg_relation_size('b.k'::regclass) >= 0`);
    expect(plan(m0, mMoved).map((s) => s.sql)).toEqual(['ALTER TABLE a.k SET SCHEMA b']);

    // 2) renameSequence 改写独立序列 ::regclass
    const mSeqRen = clonePlain(m0);
    renameSequence(mSeqRen, seq, 'q2');
    expect((mSeqRen.objects[cSeqRef] as Column).default).toEqual({ expr: `currval('a.q2'::regclass)` });
    expect(plan(m0, mSeqRen).map((s) => s.sql)).toEqual(['ALTER SEQUENCE a.q RENAME TO q2']);

    // 3) renameTable 改写表与派生 identity 序列 ::regclass
    const mTblRen = clonePlain(m0);
    renameTable(mTblRen, t, 'k2');
    expect((mTblRen.objects[cRef] as Column).default).toEqual({ expr: `currval('a.k2_i_seq'::regclass)` });
    expect((mTblRen.objects.ck_rel as { expr: string }).expr).toBe(`pg_relation_size('a.k2'::regclass) >= 0`);
    const tblRenSteps = plan(m0, mTblRen);
    expect(tblRenSteps.every((s) => s.kind === 'rename')).toBe(true);
    expect(tblRenSteps.map((s) => s.sql)).toEqual([
      'ALTER TABLE a.k RENAME TO k2',
      'ALTER TABLE a.k2 RENAME CONSTRAINT k_i_not_null TO k2_i_not_null',
      'ALTER SEQUENCE a.k_i_seq RENAME TO k2_i_seq',
      'ALTER TABLE a.k2 RENAME CONSTRAINT k_check TO k2_check',
    ]);
  });

  test('PG 跨 schema 同名互换与迁移到新建 schema', () => {
    const m0 = emptyModel('pg');
    const s1 = createSchema(m0, 's1', 's1');
    const s2 = createSchema(m0, 's2', 's2');
    const t1 = createTable(m0, s1, 'items', 't1');
    const c1 = addColumn(m0, t1, { id: 'c1', name: 'id', type: 'integer', notNull: true });
    addPrimaryKey(m0, t1, [c1], 'pk1');
    const t2 = createTable(m0, s2, 'items', 't2');
    const c2 = addColumn(m0, t2, { id: 'c2', name: 'id', type: 'integer', notNull: true });
    addPrimaryKey(m0, t2, [c2], 'pk2');

    // 直接通过 s3 临时中转或模拟已互换的目标模型
    const mSwap = clonePlain(m0);
    (mSwap.objects[t1] as { parent: string }).parent = s2;
    (mSwap.objects[t2] as { parent: string }).parent = s1;
    expect(validate(mSwap)).toEqual([]);
    const swapSql = plan(m0, mSwap).map((s) => s.sql);
    expect(swapSql.some((sql) => sql.includes('SET SCHEMA s2'))).toBe(true);
    expect(swapSql.some((sql) => sql.includes('SET SCHEMA s1'))).toBe(true);

    // 迁移到新建 schema
    const mNew = clonePlain(m0);
    const s3 = createSchema(mNew, 'archive', 's3');
    moveToSchema(mNew, t1, s3);
    const newSql = plan(m0, mNew).map((s) => s.sql);
    const createIdx = newSql.findIndex((x) => x === 'CREATE SCHEMA archive');
    const moveIdx = newSql.findIndex((x) => x === 'ALTER TABLE s1.items SET SCHEMA archive');
    expect(createIdx).toBeGreaterThanOrEqual(0);
    expect(moveIdx).toBeGreaterThan(createIdx);
  });

  test('MSSQL 跨 schema 移动表与序列、约束名冲突拦截与表达式改写', () => {
    const m0 = emptyModel('mssql');
    const dbo = createSchema(m0, 'dbo', 's_dbo');
    const app = createSchema(m0, 'app', 's_app');
    const seq = createSequence(m0, dbo, 'order_seq', {}, 'seq1');
    const t = createTable(m0, dbo, 'orders', 't1');
    const cId = addColumn(m0, t, { id: 'c1', name: 'id', type: 'int', notNull: true });
    const cNo = addColumn(m0, t, {
      id: 'c2',
      name: 'order_no',
      type: 'bigint',
      default: { expr: '(NEXT VALUE FOR [dbo].[order_seq])' },
    });
    addPrimaryKey(m0, t, [cId], 'pk1');

    // 冲突校验：app 下已有同名约束名时拒绝
    const clash = clonePlain(m0);
    createTable(clash, app, 'PK_orders');
    expect(() => moveToSchema(clash, t, app)).toThrow(EditError);

    const m1 = clonePlain(m0);
    moveToSchema(m1, t, app);
    moveToSchema(m1, seq, app);
    expect((m1.objects[cNo] as Column).default).toEqual({ expr: '(NEXT VALUE FOR [app].[order_seq])' });
    expect(validate(m1)).toEqual([]);

    const up = plan(m0, m1).map((s) => s.sql);
    expect(up).toContain('ALTER SCHEMA [app] TRANSFER [dbo].[orders]');
    expect(up).toContain('ALTER SCHEMA [app] TRANSFER [dbo].[order_seq]');
  });

  test('SQLite / MySQL 拒绝 moveToSchema', () => {
    for (const d of ['sqlite', 'mysql'] as const) {
      const m = emptyModel(d);
      const s = createSchema(m, getDialect(d).capabilities.defaultSchema, 's1');
      const t = createTable(m, s, 'items', 't1');
      expect(() => moveToSchema(m, t, s)).toThrow(EditError);
    }
  });

  test('OverlayNameTracker / OverlayModelIndex 与全量扫描在 PG / MSSQL moveToSchema 后完全一致', () => {
    for (const dialect of ['pg', 'mssql'] as const) {
      const base = emptyModel(dialect);
      const s1 = createSchema(base, dialect === 'pg' ? 'public' : 'dbo', 's1');
      const s2 = createSchema(base, 'app', 's2');
      const t = createTable(base, s1, 'orders', 't1');
      const id = addColumn(base, t, {
        id: 'c1',
        name: 'id',
        type: dialect === 'pg' ? 'serial' : 'int',
        notNull: true,
        ...(dialect === 'mssql' ? { default: { expr: '((1))' } } : {}),
      });
      addPrimaryKey(base, t, [id], 'pk1');
      addIndex(base, t, [{ column: id }], {}, 'ix1');
      if (dialect === 'pg') createEnum(base, s1, 'status', ['ok'], 'e1');
      createSequence(base, s1, 'free_seq', {}, 'q1');

      const mutIdx = new MutableModelIndex(base);
      const draft = clonePlain(base);
      const overlay = new Map<string, (typeof base.objects)[string] | undefined>();
      const ovIdx = new OverlayModelIndex(mutIdx, overlay, draft);
      const note = ovIdx.trackWrites();
      const tr = ovIdx.nameTracker()!;

      const applyOnDraft = (opName: string, args: unknown) => {
        const before = clonePlain(draft);
        withModelIndex(draft, () => runMutator(draft, opName, args), ovIdx);
        for (const k of new Set([...Object.keys(before.objects), ...Object.keys(draft.objects)])) {
          if (JSON.stringify(before.objects[k]) !== JSON.stringify(draft.objects[k])) {
            overlay.set(k, draft.objects[k]);
            note(k);
          }
        }
        tr.flush();
      };

      applyOnDraft('moveToSchema', { id: t, schema: s2 });
      applyOnDraft('moveToSchema', { id: 'q1', schema: s2 });
      if (dialect === 'pg') applyOnDraft('moveToSchema', { id: 'e1', schema: s2 });

      const d = getDialect(dialect);
      const probeNames = [
        'orders',
        'orders_pkey',
        'PK_orders',
        'orders_id_idx',
        'free_seq',
        'status',
        'DF_orders_id',
      ];
      for (const sch of [s1, s2]) {
        for (const name of probeNames) {
          const ovRel = withModelIndex(draft, () => d.isNameTaken(draft, 'rel', sch, name, ''), ovIdx);
          const scanRel = d.isNameTaken(draft, 'rel', sch, name, '');
          expect(ovRel).toBe(scanRel);
          if (dialect === 'pg') {
            const ovType = withModelIndex(draft, () => d.isNameTaken(draft, 'type', sch, name, ''), ovIdx);
            const scanType = d.isNameTaken(draft, 'type', sch, name, '');
            expect(ovType).toBe(scanType);
          }
        }
      }
      tr.finish();
    }
  });
});
