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
  dropExtension,
  dropSchema,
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

    // 修改扩展 version 在规划期抛 PlanError
    const pgMod = clonePlain(pg);
    (Object.values(pgMod.objects).find((o) => o.kind === 'extension') as Extension).version = '1.6';
    expect(() => plan(pg, pgMod)).toThrow(PlanError);

    for (const d of ['sqlite', 'mysql', 'mssql'] as const) {
      const m = emptyModel(d);
      const s = createSchema(m, getDialect(d).capabilities.defaultSchema);
      expect(() => createExtension(m, s, 'pg_trgm')).toThrow(EditError);
      expect(() => dropExtension(m, 'x')).toThrow(EditError);
    }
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
