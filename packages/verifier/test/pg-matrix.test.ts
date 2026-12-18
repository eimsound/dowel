// PostgreSQL 15–19 多版本矩阵闭环验证测试。
// 通过环境变量 DOWEL_PG_IMAGE=pgvector/pgvector:pg15|pg16|pg17|pg18|pg19 在不同版本容器上运行，
// 验证版本探测、跨版本冻结脚本验证、域 NOT NULL 往返、NULLS NOT DISTINCT、生成列、风险分析与漂移比对。
import {
  addColumn,
  addPrimaryKey,
  addUnique,
  type Column,
  createEnum,
  createSchema,
  createTable,
  detachPartition,
  emptyModel,
  type Enum,
  MIN_PG_MAJOR,
  type Model,
  type Opaque,
  pgMajorOf,
  PlanError,
  plan,
  renameColumn,
  renameEnum,
  renameSchema,
  renameTable,
  type Schema,
  setNotNull,
  type Table,
} from '@dowel/core';
import {
  type Db,
  diffSnapshots,
  getEngine,
  importSnapshot,
  readSnapshot,
  reconcileIds,
  toScriptSteps,
} from '@dowel/engines';
import { diffAgainst, importLive, planDiff } from '@dowel/executor';
import { describe, expect, test } from 'vitest';

import { PG_URL, useTestDb } from '../../../test/pg.ts';
import { analyze, build, resetShadow, runSteps, verify, verifyScripts } from '../src/index.ts';

const conn = useTestDb('pg_matrix');

/** 从 PG 影子库读取 server_version_num 并提取大版本号（测试本地工具） */
const readTestPgMajor = async (db: Db): Promise<number | null> => {
  const vNum = await getEngine('pg').readVersionNum?.(db);
  return vNum !== null && vNum !== undefined ? pgMajorOf(vNum) : null;
};

const baseModel = () => {
  const m = emptyModel();
  const pub = createSchema(m, 'public');
  return { m, pub };
};

describe.skipIf(!PG_URL)('PG 15–19 多版本矩阵验证', () => {
  test('自动探测影子库 PG 大版本', async () => {
    const major = await readTestPgMajor(conn());
    expect(major).not.toBeNull();
    expect(major!).toBeGreaterThanOrEqual(MIN_PG_MAJOR);
  });

  test('NOT NULL 建表、增删 NOT NULL 迁移与风险分析适配当前 PG 版本', async () => {
    const db = conn();
    const major = (await readTestPgMajor(db))!;

    const { m: m1, pub } = baseModel();
    const t = createTable(m1, pub, 'orders');
    const id = addColumn(m1, t, { name: 'id', type: 'bigint', notNull: true, identity: { always: false } });
    addPrimaryKey(m1, t, [id]);
    const code = addColumn(m1, t, { name: 'code', type: 'text', notNull: false });

    const m2 = structuredClone(m1);
    setNotNull(m2, code, true);
    addUnique(m2, t, [code], true);
    addColumn(m2, t, {
      name: 'code_upper',
      type: 'text',
      generated: { expr: 'upper(code)', stored: true },
    });

    const r = await verify(db, m1, m2);
    expect(r.upDiff).toEqual([]);
    expect(r.downDiff).toEqual([]);

    if (major < 18) {
      expect(r.up.some((s) => /ADD CONSTRAINT .* NOT NULL/i.test(s.sql))).toBe(false);
      expect(r.up.some((s) => /ALTER COLUMN .* SET NOT NULL/i.test(s.sql))).toBe(true);
    }

    const risks = await analyze(db, m1, r.up);
    expect(risks).toHaveLength(r.up.length);
  });

  test('按 PG 15 冻结的迁移脚本可在 PG 15–19 任意容器闭环验证通过', async () => {
    const db = conn();
    const { m: m1, pub } = baseModel();
    const t = createTable(m1, pub, 'users');
    const id = addColumn(m1, t, { name: 'id', type: 'int', notNull: true });
    addPrimaryKey(m1, t, [id]);

    const m2 = structuredClone(m1);
    const email = addColumn(m2, t, { name: 'email', type: 'text', notNull: true });
    addUnique(m2, t, [email], true);

    // 模拟项目最低环境为 PG 15：冻结脚本严格按 PG 15 规划（不发 CONSTRAINT ... NOT NULL）
    const up = toScriptSteps(plan(m1, m2, { pgMajor: 15 }));
    const down = toScriptSteps(plan(m2, m1, { pgMajor: 15 }));
    expect(up.some((s) => /CONSTRAINT .* NOT NULL/i.test(s.sql))).toBe(false);

    // verifyScripts 建 from/to 基准库自动适配当前容器 PG 版本，执行冻结脚本本身
    const r = await verifyScripts(db, m1, m2, up, down);
    expect(r.upDiff).toEqual([]);
    expect(r.downDiff).toEqual([]);
  });

  test('按 PG 15 冻结含 renameTable / renameColumn（含 NOT NULL 列）的迁移脚本在 PG 15–19 验证通过且零漂移', async () => {
    const db = conn();
    const major = (await readTestPgMajor(db))!;
    const { m: m1, pub } = baseModel();
    const t = createTable(m1, pub, 'legacy_orders');
    const id = addColumn(m1, t, { name: 'id', type: 'integer', notNull: true });
    addPrimaryKey(m1, t, [id]);
    const oldCol = addColumn(m1, t, { name: 'buyer_email', type: 'text', notNull: true });

    const m2 = structuredClone(m1);
    renameTable(m2, t, 'orders');
    renameColumn(m2, oldCol, 'customer_email');

    // 按 PG 15 冻结：不含 PG 18+ 的 RENAME CONSTRAINT ... NOT NULL
    const upSteps = plan(m1, m2, { pgMajor: 15 });
    const downSteps = plan(m2, m1, { pgMajor: 15 });
    expect(upSteps.some((s) => /RENAME CONSTRAINT .*not_null/i.test(s.sql))).toBe(false);

    // 1) verifyScripts 在 PG 15–19（尤其 PG 18/19）不得报 derived notNullName 假阴，且返回实测 shadowMajor
    const r = await verifyScripts(db, m1, m2, toScriptSteps(upSteps), toScriptSteps(downSteps));
    expect(r.shadowMajor).toBe(major);
    expect(r.upDiff).toEqual([]);
    expect(r.downDiff).toEqual([]);

    // 2) verify(db, m1, m2, { pgMajor: 15 }) 跨版本预览验证也必须通过
    const vr = await verify(db, m1, m2, { pgMajor: 15 });
    expect(vr.shadowMajor).toBe(major);
    expect(vr.upDiff).toEqual([]);
    expect(vr.downDiff).toEqual([]);

    // 3) 模拟线上执行按 PG 15 冻结的 up 脚本，执行器 diffAgainst 与 importLive（pull 链路）必须零漂移且不污染 explicit 约束名
    await build(db, m1);
    await runSteps(db, upSteps);
    const afterUpSnap = await readSnapshot(db);
    expect(diffAgainst(afterUpSnap, m2)).toEqual({ total: 0, items: [] });
    const pulled = importLive(afterUpSnap, m2);
    expect(planDiff(m2, pulled, { pgMajor: 15 })).toEqual({ total: 0, items: [] });

    // 4) 模拟从 PG 15–17 导入的模型（notNullName: null, notNullNameMode: 'explicit'）改表名/列名后在 PG 15–19 验证与拉取
    const imported15 = structuredClone(m1);
    for (const o of Object.values(imported15.objects)) {
      if (o.kind === 'column' && o.notNull) {
        o.notNullName = null;
        o.notNullNameMode = 'explicit';
      }
    }
    const imported15Next = structuredClone(imported15);
    renameTable(imported15Next, t, 'orders');
    renameColumn(imported15Next, oldCol, 'customer_email');
    const up15 = plan(imported15, imported15Next, { pgMajor: 15 });
    const down15 = plan(imported15Next, imported15, { pgMajor: 15 });
    const r15 = await verifyScripts(
      db,
      imported15,
      imported15Next,
      toScriptSteps(up15),
      toScriptSteps(down15),
    );
    expect(r15.upDiff).toEqual([]);
    expect(r15.downDiff).toEqual([]);
    const vr15 = await verify(db, imported15, imported15Next, { pgMajor: 15 });
    expect(vr15.upDiff).toEqual([]);
    expect(vr15.downDiff).toEqual([]);
    await build(db, imported15);
    await runSteps(db, up15);
    const after15Snap = await readSnapshot(db);
    expect(diffAgainst(after15Snap, imported15Next)).toEqual({ total: 0, items: [] });
    const pulled15 = importLive(after15Snap, imported15Next);
    expect(planDiff(imported15Next, pulled15, { pgMajor: 15 })).toEqual({ total: 0, items: [] });
  });

  test('CREATE DOMAIN ... NOT NULL 与 CHECK (VALUE IS NOT NULL) 在 PG 15–19 产出一致 DDL 且往返通过', async () => {
    const db = conn();
    await resetShadow(db);
    await db.exec('CREATE SCHEMA public');
    await db.exec(`
      SET search_path = public;
      CREATE DOMAIN pos_int AS integer NOT NULL;
      CREATE DOMAIN non_null_text AS text NOT NULL CHECK (VALUE IS NOT NULL);
      CREATE DOMAIN pos_amount AS numeric(12, 2) NOT NULL DEFAULT 0 CHECK (VALUE >= 0);
      CREATE TABLE invoices (
        id int PRIMARY KEY,
        qty pos_int,
        note non_null_text,
        amount pos_amount
      );
    `);
    const s1 = await readSnapshot(db);
    const posInt = Object.values(s1.opaques).find((o) => o.objType === 'domain' && o.name === 'pos_int');
    const nonNullText = Object.values(s1.opaques).find(
      (o) => o.objType === 'domain' && o.name === 'non_null_text',
    );
    const posAmount = Object.values(s1.opaques).find(
      (o) => o.objType === 'domain' && o.name === 'pos_amount',
    );
    expect(posInt?.ddl[0]).toBe('CREATE DOMAIN public.pos_int AS integer NOT NULL');
    expect(nonNullText?.ddl[0]).toBe(
      'CREATE DOMAIN public.non_null_text AS text NOT NULL CONSTRAINT non_null_text_check CHECK ((VALUE IS NOT NULL))',
    );
    expect(posAmount?.ddl[0]).toBe(
      'CREATE DOMAIN public.pos_amount AS numeric(12,2) DEFAULT 0 NOT NULL CONSTRAINT pos_amount_check CHECK ((VALUE >= (0)::numeric))',
    );

    const m = importSnapshot(s1);
    const s2 = await build(db, m);
    expect(diffSnapshots(s1, s2)).toEqual([]);
  });

  test('VIRTUAL 生成列在 PG 18+ 往返通过，且对 PG < 18 目标被静态拦截', async () => {
    const db = conn();
    const major = (await readTestPgMajor(db))!;
    const { m: m1, pub } = baseModel();
    const t = createTable(m1, pub, 'products');
    const id = addColumn(m1, t, { name: 'id', type: 'int', notNull: true });
    addPrimaryKey(m1, t, [id]);
    addColumn(m1, t, { name: 'price', type: 'int', notNull: true });

    const m2 = structuredClone(m1);
    addColumn(m2, t, {
      name: 'double_price',
      type: 'int',
      generated: { expr: 'price * 2', stored: false },
    });

    // 目标 PG 17 / 16 / 15 必须直接抛 PlanError
    expect(() => plan(m1, m2, { pgMajor: 17 })).toThrow(PlanError);
    expect(() => plan(m1, m2, { pgMajor: 15 })).toThrow(PlanError);

    if (major >= 18) {
      const r = await verify(db, m1, m2);
      expect(r.upDiff).toEqual([]);
      expect(r.downDiff).toEqual([]);
    }
  });

  test('executor diffAgainst 从 snapshot.version 推导 PG 大版本生成贴合版本的修复脚本', async () => {
    const db = conn();
    const major = (await readTestPgMajor(db))!;

    const { m: target, pub } = baseModel();
    const t = createTable(target, pub, 'items');
    const id = addColumn(target, t, { name: 'id', type: 'integer', notNull: true });
    addPrimaryKey(target, t, [id]);
    addColumn(target, t, { name: 'title', type: 'text', notNull: true });

    // 线上库少一个 not null 约束
    const live = structuredClone(target);
    const titleCol = Object.values(live.objects).find((o) => o.kind === 'column' && o.name === 'title')!;
    setNotNull(live, titleCol.id, false);

    const liveSnap = await build(db, live);
    const diff = diffAgainst(liveSnap, target);
    expect(diff.total).toBeGreaterThan(0);
    if (major < 18) {
      expect(diff.items.some((s) => /ADD CONSTRAINT .* NOT NULL/i.test(s.sql))).toBe(false);
      expect(diff.items.some((s) => /SET NOT NULL/i.test(s.sql))).toBe(true);
    }
  });
});

// #160：两个枚举对调名字、轮换、删后重建同名枚举时，引用它们的表达式对象要按新版本模型绑定（PG 按 OID 绑定类型）
describe.skipIf(!PG_URL)('PG 枚举换绑定时重建依赖对象（#160）', () => {
  const DDL = `
    SET search_path = public;
    CREATE TYPE mood AS ENUM ('ok', 'sad');
    CREATE TYPE tone AS ENUM ('ok', 'sad', 'meh');
    CREATE TABLE t (
      id int PRIMARY KEY,
      k text DEFAULT ('ok'::mood)::text,
      g boolean GENERATED ALWAYS AS ('ok'::mood < 'sad'::mood) STORED,
      CONSTRAINT t_mood_check CHECK ('ok'::mood IS NOT NULL)
    );
    CREATE INDEX t_part ON t (id) WHERE ('ok'::mood IS NOT NULL);
    CREATE INDEX t_expr ON t ((('ok'::mood < 'sad'::mood)));
    CREATE VIEW v AS SELECT 'ok'::mood AS x;
    RESET search_path;
  `;
  const load = async (db: Db): Promise<Model> => {
    await resetShadow(db);
    await db.exec('CREATE SCHEMA public');
    await db.exec(DDL);
    return importSnapshot(await readSnapshot(db));
  };
  const enumId = (m: Model, name: string) =>
    Object.values(m.objects).find((o): o is Enum => o.kind === 'enum' && o.name === name)!.id;
  const view = (m: Model) => Object.values(m.objects).find((o): o is Opaque => o.kind === 'opaque')!;
  /** 各依赖对象在库里实际绑定的枚举：名字与值（按 pg_depend 查 OID，不看表达式文本） */
  const boundEnums = async (db: Db) =>
    db.query<{ what: string; typ: string; labels: string }>(`
      SELECT CASE d.classid
               WHEN 'pg_constraint'::regclass THEN 'check'
               WHEN 'pg_attrdef'::regclass THEN 'default'
               WHEN 'pg_rewrite'::regclass THEN 'view'
               ELSE (SELECT relname FROM pg_class WHERE oid = d.objid) || ':' || d.objsubid
             END AS what,
             t.typname AS typ,
             (SELECT string_agg(enumlabel, ',' ORDER BY enumsortorder) FROM pg_enum WHERE enumtypid = t.oid) AS labels
        FROM pg_depend d JOIN pg_type t ON t.oid = d.refobjid
       WHERE d.refclassid = 'pg_type'::regclass AND t.typtype = 'e' AND d.deptype = 'n'
       ORDER BY 1`);

  test('两个枚举对调名字：迁移后 CHECK / 默认值 / 部分索引 / 表达式索引 / 生成列 / 视图都绑定到模型所写的枚举，数据保留，回滚复原', async () => {
    const db = conn();
    const m1 = await load(db);
    const before = await boundEnums(db);
    expect(new Set(before.map((r) => `${r.typ}=${r.labels}`))).toEqual(new Set(['mood=ok,sad']));
    const m2 = structuredClone(m1);
    const e1 = enumId(m1, 'mood');
    const e2 = enumId(m1, 'tone');
    (m2.objects[e1] as Enum).name = 'tone';
    (m2.objects[e2] as Enum).name = 'mood';
    // 视图按依赖的 ID 表达绑定：新版本里它依赖的是现在叫 mood 的那个枚举
    view(m2).deps = view(m2).deps.map((d) => (d === e1 ? e2 : d));

    const r = await verify(db, m1, m2);
    expect(r.upDiff).toEqual([]);
    expect(r.downDiff).toEqual([]);

    await build(db, m1);
    await db.exec(`INSERT INTO public.t (id) VALUES (1), (2)`);
    await runSteps(db, plan(m1, m2));
    const after = await boundEnums(db);
    expect(after.length).toBe(before.length);
    // 名字仍是 mood，但绑定的是原来的 tone（三个值）
    expect(new Set(after.map((r) => `${r.typ}=${r.labels}`))).toEqual(new Set(['mood=ok,sad,meh']));
    expect(await db.query(`SELECT id, k, g FROM public.t ORDER BY id`)).toEqual([
      { id: 1, k: 'ok', g: true },
      { id: 2, k: 'ok', g: true },
    ]);
    const def = await db.query<{ d: string }>(
      `SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 't_mood_check'`,
    );
    expect(def[0]!.d).toMatch(/'ok'::(public\.)?mood/);

    await runSteps(db, plan(m2, m1));
    expect(new Set((await boundEnums(db)).map((r) => `${r.typ}=${r.labels}`))).toEqual(
      new Set(['mood=ok,sad']),
    );
    expect((await db.query(`SELECT count(*)::int AS n FROM public.t`))[0]).toEqual({ n: 2 });
  });

  test('三个枚举轮换名字：闭环验证通过', async () => {
    const db = conn();
    const m1 = await load(db);
    createEnum(m1, Object.values(m1.objects).find((o) => o.kind === 'schema')!.id, 'hue', ['ok', 'sad']);
    const m2 = structuredClone(m1);
    const [e1, e2, e3] = [enumId(m1, 'mood'), enumId(m1, 'tone'), enumId(m1, 'hue')];
    (m2.objects[e1] as Enum).name = 'tone';
    (m2.objects[e2] as Enum).name = 'hue';
    (m2.objects[e3] as Enum).name = 'mood';
    view(m2).deps = view(m2).deps.map((d) => (d === e1 ? e3 : d));
    const r = await verify(db, m1, m2);
    expect(r.upDiff).toEqual([]);
    expect(r.downDiff).toEqual([]);
  });

  test('只是改名（表达式跟着改写）：不重建任何对象（含视图），闭环验证通过', async () => {
    const db = conn();
    const m1 = await load(db);
    const m2 = structuredClone(m1);
    renameEnum(m2, enumId(m1, 'mood'), 'feeling');
    const r = await verify(db, m1, m2);
    expect(r.upDiff).toEqual([]);
    expect(r.downDiff).toEqual([]);
    expect(r.up.every((s) => s.sql.startsWith('ALTER TYPE'))).toBe(true);
    expect(r.down.every((s) => s.sql.startsWith('ALTER TYPE'))).toBe(true);
  });

  test('删掉枚举再建同名枚举（只被表达式引用）：迁移成功执行，依赖对象绑定到新类型，回滚复原', async () => {
    const db = conn();
    const m1 = await load(db);
    const m2 = structuredClone(m1);
    const e1 = enumId(m1, 'mood');
    const sch = (m1.objects[e1] as Enum).parent;
    delete m2.objects[e1];
    const e9 = createEnum(m2, sch, 'mood', ['ok', 'sad', 'new']);
    view(m2).deps = view(m2).deps.map((d) => (d === e1 ? e9 : d));

    const r = await verify(db, m1, m2);
    expect(r.upDiff).toEqual([]);
    expect(r.downDiff).toEqual([]);

    await build(db, m1);
    await db.exec(`INSERT INTO public.t (id) VALUES (1)`);
    await runSteps(db, plan(m1, m2));
    expect(new Set((await boundEnums(db)).map((r) => `${r.typ}=${r.labels}`))).toEqual(
      new Set(['mood=ok,sad,new']),
    );
    expect(await db.query(`SELECT id, k, g FROM public.t`)).toEqual([{ id: 1, k: 'ok', g: true }]);
    await runSteps(db, plan(m2, m1));
    expect(new Set((await boundEnums(db)).map((r) => `${r.typ}=${r.labels}`))).toEqual(
      new Set(['mood=ok,sad']),
    );
  });

  /** 从一段 DDL 导入模型（用于下面几个小场景） */
  const loadDdl = async (db: Db, ddl: string): Promise<Model> => {
    await resetShadow(db);
    await db.exec('CREATE SCHEMA public');
    await db.exec(`SET search_path = public; ${ddl}; RESET search_path;`);
    return importSnapshot(await readSnapshot(db));
  };
  const reorder = (m: Model) => {
    const b = structuredClone(m);
    const e = b.objects[enumId(m, 'mood')] as Enum;
    e.values = [...e.values].reverse();
    return b;
  };

  test('枚举重排值（需重建类型）时，依赖枚举列的视图与生成列一起重建，闭环验证通过', async () => {
    const db = conn();
    const m1 = await loadDdl(
      db,
      `CREATE TYPE mood AS ENUM ('ok', 'sad');
       CREATE TABLE t (id int, m mood, g boolean GENERATED ALWAYS AS (m IS NULL) STORED);
       CREATE VIEW v AS SELECT m FROM t`,
    );
    const r = await verify(db, m1, reorder(m1));
    expect(r.upDiff).toEqual([]);
    expect(r.downDiff).toEqual([]);
  });

  test('枚举重排值而它是分区键列、函数签名依赖被删掉重建的枚举：规划时明确报错', async () => {
    const db = conn();
    const p1 = await loadDdl(
      db,
      `CREATE TYPE mood AS ENUM ('ok', 'sad');
       CREATE TABLE p (id int, m mood) PARTITION BY LIST (m);
       CREATE TABLE p1 PARTITION OF p FOR VALUES IN ('ok')`,
    );
    expect(() => plan(p1, reorder(p1))).toThrow(PlanError);
    const f1 = await loadDdl(
      db,
      `CREATE TYPE mood AS ENUM ('ok', 'sad');
       CREATE FUNCTION f(x mood) RETURNS int LANGUAGE sql IMMUTABLE AS 'select 1'`,
    );
    const f2 = structuredClone(f1);
    const e1 = enumId(f1, 'mood');
    delete f2.objects[e1];
    const e9 = createEnum(f2, (f1.objects[e1] as Enum).parent, 'mood', ['ok', 'sad', 'x']);
    for (const o of Object.values(f2.objects))
      if (o.kind === 'opaque') o.deps = o.deps.map((d) => (d === e1 ? e9 : d));
    expect(() => plan(f1, f2)).toThrow(/依赖的枚举 public\.mood/);
  });

  test('枚举重排值（只被表达式引用，表里没有该枚举类型的列）：执行成功并绑定到新类型，回滚复原', async () => {
    const db = conn();
    const m1 = await load(db);
    const m2 = reorder(m1);

    const r = await verify(db, m1, m2);
    expect(r.upDiff).toEqual([]);
    expect(r.downDiff).toEqual([]);

    await build(db, m1);
    await db.exec(`INSERT INTO public.t (id) VALUES (1)`);
    await runSteps(db, plan(m1, m2));
    const after = await boundEnums(db);
    expect(after.length).toBeGreaterThanOrEqual(5);
    expect(new Set(after.map((row) => `${row.typ}=${row.labels}`))).toEqual(new Set(['mood=sad,ok']));
    expect(await db.query(`SELECT id, k, g FROM public.t`)).toEqual([{ id: 1, k: 'ok', g: false }]);

    await runSteps(db, plan(m2, m1));
    expect(new Set((await boundEnums(db)).map((row) => `${row.typ}=${row.labels}`))).toEqual(
      new Set(['mood=ok,sad']),
    );
    expect(await db.query(`SELECT id, k, g FROM public.t`)).toEqual([{ id: 1, k: 'ok', g: true }]);
  });

  test('域 / 复合类型 / 函数同版本改为不再依赖被删枚举，或与被删枚举一并删除：PG 真实执行与回滚闭环通过', async () => {
    const db = conn();
    const m1 = await loadDdl(
      db,
      `CREATE TYPE gone AS ENUM ('x', 'y');
       CREATE DOMAIN d AS gone;
       CREATE TYPE comp AS (a gone, b int);
       CREATE FUNCTION f_ret(x int) RETURNS gone LANGUAGE sql IMMUTABLE AS 'select ''x''::public.gone';
       CREATE FUNCTION f_arg(x gone) RETURNS int LANGUAGE sql IMMUTABLE AS 'select 1'`,
    );
    const rawM2 = await loadDdl(
      db,
      `CREATE DOMAIN d AS text;
       CREATE TYPE comp AS (a text, b int);
       CREATE FUNCTION f_ret(x int) RETURNS text LANGUAGE sql IMMUTABLE AS 'select ''x''::text';
       CREATE FUNCTION f_arg(x text) RETURNS int LANGUAGE sql IMMUTABLE AS 'select 1'`,
    );
    const m2 = reconcileIds(m1, rawM2);

    const r = await verify(db, m1, m2);
    expect(r.upDiff).toEqual([]);
    expect(r.downDiff).toEqual([]);

    const m3 = reconcileIds(m1, await loadDdl(db, ''));
    const rDrop = await verify(db, m1, m3);
    expect(rDrop.upDiff).toEqual([]);
    expect(rDrop.downDiff).toEqual([]);
  });

  test('函数仅修改或新增参数默认值时原地 CREATE OR REPLACE，被 CHECK / 默认值 / BEGIN ATOMIC 函数依赖时执行与回滚闭环通过', async () => {
    const db = conn();
    const m1 = await loadDdl(
      db,
      `CREATE FUNCTION f(a int DEFAULT 5) RETURNS int LANGUAGE sql IMMUTABLE AS 'select a';
       CREATE TABLE t (x int DEFAULT f(1) CHECK (f(x) > 0));
       CREATE FUNCTION g() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT f(2); END`,
    );
    const m2 = reconcileIds(
      m1,
      await loadDdl(
        db,
        `CREATE FUNCTION f(a int DEFAULT 7) RETURNS int LANGUAGE sql IMMUTABLE AS 'select a';
         CREATE TABLE t (x int DEFAULT f(1) CHECK (f(x) > 0));
         CREATE FUNCTION g() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT f(2); END`,
      ),
    );
    const r = await verify(db, m1, m2);
    expect(r.upDiff).toEqual([]);
    expect(r.downDiff).toEqual([]);
    expect(r.up.map((s) => s.sql)).toHaveLength(1);
    expect(r.up[0]!.sql).toMatch(/^CREATE OR REPLACE FUNCTION public\.f\(a integer DEFAULT 7\)/);
    expect(r.down.map((s) => s.sql)).toHaveLength(1);
    expect(r.down[0]!.sql).toMatch(/^CREATE OR REPLACE FUNCTION public\.f\(a integer DEFAULT 5\)/);

    // 新增参数默认值（无默认 → 有默认）升级同样原地替换，不触发 DROP FUNCTION
    const mNoDef = await loadDdl(
      db,
      `CREATE FUNCTION f_add(a int) RETURNS int LANGUAGE sql IMMUTABLE AS 'select a';
       CREATE TABLE t_add (x int DEFAULT f_add(1) CHECK (f_add(x) > 0))`,
    );
    const mWithDef = reconcileIds(
      mNoDef,
      await loadDdl(
        db,
        `CREATE FUNCTION f_add(a int DEFAULT 5) RETURNS int LANGUAGE sql IMMUTABLE AS 'select a';
         CREATE TABLE t_add (x int DEFAULT f_add(1) CHECK (f_add(x) > 0))`,
      ),
    );
    const addSteps = plan(mNoDef, mWithDef);
    expect(addSteps).toHaveLength(1);
    expect(addSteps[0]!.sql).toMatch(/^CREATE OR REPLACE FUNCTION public\.f_add\(a integer DEFAULT 5\)/);
    await build(db, mNoDef);
    await runSteps(db, addSteps);
    const snapAfter = await readSnapshot(db);
    await build(db, mWithDef);
    const snapExpected = await readSnapshot(db);
    expect(diffSnapshots(snapExpected, snapAfter)).toEqual([]);
  });

  test('嵌套域同时修改定义时按逆拓扑顺序删除、正拓扑顺序重建，闭环验证通过', async () => {
    const db = conn();
    const m1 = await loadDdl(
      db,
      `CREATE DOMAIN d1 AS int;
       CREATE DOMAIN d2 AS d1`,
    );
    const m2 = reconcileIds(
      m1,
      await loadDdl(
        db,
        `CREATE DOMAIN d1 AS int CHECK (VALUE > 0);
         CREATE DOMAIN d2 AS d1 CHECK (VALUE < 100)`,
      ),
    );
    const r = await verify(db, m1, m2);
    expect(r.upDiff).toEqual([]);
    expect(r.downDiff).toEqual([]);
    const upSqls = r.up.map((s) => s.sql);
    expect(upSqls.indexOf('DROP DOMAIN public.d2')).toBeGreaterThanOrEqual(0);
    expect(upSqls.indexOf('DROP DOMAIN public.d2')).toBeLessThan(upSqls.indexOf('DROP DOMAIN public.d1'));
  });

  test('#183：视图同时引用两个对调/三方轮换枚举及双 schema 对调：直接换绑定重建视图且闭环通过；renameEnum/renameSchema 跟随不重建', async () => {
    const db = conn();
    // 1) 视图同时引用 public.mood 与 public.tone
    const m1 = await loadDdl(
      db,
      `CREATE TYPE mood AS ENUM ('ok', 'sad');
       CREATE TYPE tone AS ENUM ('ok', 'sad', 'meh');
       CREATE VIEW v AS SELECT 'ok'::mood AS x, 'ok'::tone AS y`,
    );
    const e1 = enumId(m1, 'mood');
    const e2 = enumId(m1, 'tone');

    // 1a) 直接对调枚举名（v.deps 集合仍是 ['e1','e2']，v.ddl 文本不变）：必须重建视图，使 x 绑到新 mood（3 值）、y 绑到新 tone（2 值）
    const directSwap = structuredClone(m1);
    (directSwap.objects[e1] as Enum).name = 'tone';
    (directSwap.objects[e2] as Enum).name = 'mood';
    const rSwap = await verify(db, m1, directSwap);
    expect(rSwap.upDiff).toEqual([]);
    expect(rSwap.downDiff).toEqual([]);
    expect(rSwap.up.some((s) => s.sql === 'DROP VIEW public.v')).toBe(true);
    await build(db, m1);
    await runSteps(db, plan(m1, directSwap));
    const colsAfterSwap = await db.query<{ col: string; typ: string; labels: string }>(`
      SELECT a.attname AS col, t.typname AS typ,
             (SELECT string_agg(enumlabel, ',' ORDER BY enumsortorder) FROM pg_enum WHERE enumtypid = t.oid) AS labels
        FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_type t ON t.oid = a.atttypid
       WHERE c.relname = 'v' AND a.attnum > 0 ORDER BY a.attnum`);
    expect(colsAfterSwap).toEqual([
      { col: 'x', typ: 'mood', labels: 'ok,sad,meh' },
      { col: 'y', typ: 'tone', labels: 'ok,sad' },
    ]);

    // 1b) 3 步 renameEnum 对调（视图跟随原 OID）：不重建视图，仅发 ALTER TYPE，闭环通过
    const followSwap = structuredClone(m1);
    renameEnum(followSwap, e1, 'tmp_e');
    renameEnum(followSwap, e2, 'mood');
    renameEnum(followSwap, e1, 'tone');
    const rFollow = await verify(db, m1, followSwap);
    expect(rFollow.upDiff).toEqual([]);
    expect(rFollow.downDiff).toEqual([]);
    expect(rFollow.up.every((s) => s.sql.startsWith('ALTER TYPE'))).toBe(true);
    expect(rFollow.down.every((s) => s.sql.startsWith('ALTER TYPE'))).toBe(true);

    // 2) 三方轮换枚举
    const m3 = await loadDdl(
      db,
      `CREATE TYPE mood AS ENUM ('ok', 'sad');
       CREATE TYPE tone AS ENUM ('ok', 'sad', 'meh');
       CREATE TYPE hue AS ENUM ('ok', 'warm');
       CREATE VIEW v AS SELECT 'ok'::mood AS x, 'ok'::tone AS y, 'ok'::hue AS z`,
    );
    const [r1, r2, r3] = [enumId(m3, 'mood'), enumId(m3, 'tone'), enumId(m3, 'hue')];
    const directRot = structuredClone(m3);
    (directRot.objects[r1] as Enum).name = 'tone';
    (directRot.objects[r2] as Enum).name = 'hue';
    (directRot.objects[r3] as Enum).name = 'mood';
    const rRot = await verify(db, m3, directRot);
    expect(rRot.upDiff).toEqual([]);
    expect(rRot.downDiff).toEqual([]);

    // 3) 双 schema 对调（视图在 public 下引用 a.mood 与 b.mood，并含表别名 a.id）
    await resetShadow(db);
    await db.exec(`
      CREATE SCHEMA public;
      CREATE SCHEMA a;
      CREATE SCHEMA b;
      CREATE TYPE a.mood AS ENUM ('ok', 'sad');
      CREATE TYPE b.mood AS ENUM ('ok', 'sad', 'meh');
      CREATE TABLE public.users (id int);
      CREATE VIEW public.v AS SELECT a.id, 'ok'::a.mood AS x, 'ok'::b.mood AS y FROM public.users a;
    `);
    const sm1 = importSnapshot(await readSnapshot(db));
    const schId = (m: Model, name: string) =>
      Object.values(m.objects).find((o): o is Schema => o.kind === 'schema' && o.name === name)!.id;
    const sa = schId(sm1, 'a');
    const sb = schId(sm1, 'b');

    const smDirect = structuredClone(sm1);
    (smDirect.objects[sa] as Schema).name = 'b';
    (smDirect.objects[sb] as Schema).name = 'a';
    const rSmDirect = await verify(db, sm1, smDirect);
    expect(rSmDirect.upDiff).toEqual([]);
    expect(rSmDirect.downDiff).toEqual([]);

    const smFollow = structuredClone(sm1);
    renameSchema(smFollow, sa, 'tmp_s');
    renameSchema(smFollow, sb, 'a');
    renameSchema(smFollow, sa, 'b');
    const rSmFollow = await verify(db, sm1, smFollow);
    expect(rSmFollow.upDiff).toEqual([]);
    expect(rSmFollow.downDiff).toEqual([]);
    expect(rSmFollow.up.every((s) => s.sql.startsWith('ALTER SCHEMA'))).toBe(true);
    expect(rSmFollow.down.every((s) => s.sql.startsWith('ALTER SCHEMA'))).toBe(true);
  });

  test('#185（Option A）：未改动早期不透明对象依赖被修改/重建早期对象时在规划期抛 PlanError，两步迁移闭环通过', async () => {
    const db = conn();
    const m1 = await loadDdl(
      db,
      `CREATE DOMAIN d1 AS int;
       CREATE DOMAIN d2 AS d1;
       CREATE FUNCTION f(x d1) RETURNS int LANGUAGE sql IMMUTABLE AS 'select x::int';
       CREATE FUNCTION fn_base(a int) RETURNS int LANGUAGE sql IMMUTABLE AS 'select a';
       CREATE FUNCTION fn_caller() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT public.fn_base(1); END`,
    );
    // 1) 修改 d1 但 d2 与 f 未改动 → up 与 down 均在规划期抛 PlanError
    const m2Domain = reconcileIds(
      m1,
      await loadDdl(
        db,
        `CREATE DOMAIN d1 AS int CHECK (VALUE > 0);
         CREATE DOMAIN d2 AS d1;
         CREATE FUNCTION f(x d1) RETURNS int LANGUAGE sql IMMUTABLE AS 'select x::int';
         CREATE FUNCTION fn_base(a int) RETURNS int LANGUAGE sql IMMUTABLE AS 'select a';
         CREATE FUNCTION fn_caller() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT public.fn_base(1); END`,
      ),
    );
    expect(() => plan(m1, m2Domain)).toThrow(PlanError);
    expect(() => plan(m2Domain, m1)).toThrow(PlanError);

    // 2) 修改 fn_base 参数名（触发先删后建）但 BEGIN ATOMIC 的 fn_caller 未改动 → up 与 down 均在规划期抛 PlanError
    const m2Fn = reconcileIds(
      m1,
      await loadDdl(
        db,
        `CREATE DOMAIN d1 AS int;
         CREATE DOMAIN d2 AS d1;
         CREATE FUNCTION f(x d1) RETURNS int LANGUAGE sql IMMUTABLE AS 'select x::int';
         CREATE FUNCTION fn_base(b int) RETURNS int LANGUAGE sql IMMUTABLE AS 'select b';
         CREATE FUNCTION fn_caller() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT public.fn_base(1); END`,
      ),
    );
    expect(() => plan(m1, m2Fn)).toThrow(PlanError);
    expect(() => plan(m2Fn, m1)).toThrow(PlanError);

    // 3) 按提示分两步迁移（先删依赖对象 → 改 d1 → 再重建依赖对象）闭环验证通过
    const mStep1 = reconcileIds(
      m1,
      await loadDdl(
        db,
        `CREATE DOMAIN d1 AS int;
         CREATE FUNCTION fn_base(a int) RETURNS int LANGUAGE sql IMMUTABLE AS 'select a';
         CREATE FUNCTION fn_caller() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT public.fn_base(1); END`,
      ),
    );
    const mStep2 = reconcileIds(
      mStep1,
      await loadDdl(
        db,
        `CREATE DOMAIN d1 AS int CHECK (VALUE > 0);
         CREATE FUNCTION fn_base(a int) RETURNS int LANGUAGE sql IMMUTABLE AS 'select a';
         CREATE FUNCTION fn_caller() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT public.fn_base(1); END`,
      ),
    );
    const mStep3 = reconcileIds(mStep2, m2Domain);
    for (const [a, b] of [
      [m1, mStep1],
      [mStep1, mStep2],
      [mStep2, mStep3],
    ] as const) {
      const r = await verify(db, a, b);
      expect(r.upDiff).toEqual([]);
      expect(r.downDiff).toEqual([]);
    }
  });

  test('#191：函数与存储过程仅改参数名（含 reconcileIds 同 ID、未对齐不同 ID、重载与 IN/OUT/INOUT/VARIADIC/DEFAULT）闭环通过', async () => {
    const db = conn();
    const ddl1 = `
      CREATE FUNCTION f(a int) RETURNS int LANGUAGE sql IMMUTABLE AS 'select a';
      CREATE FUNCTION f(a text) RETURNS text LANGUAGE sql IMMUTABLE AS 'select a';
      CREATE FUNCTION f(a int, b text DEFAULT 'x') RETURNS text LANGUAGE sql IMMUTABLE AS 'select b || a::text';
      CREATE FUNCTION g(IN a int, OUT b text, VARIADIC c int[] DEFAULT ARRAY[1]) RETURNS text LANGUAGE sql AS $$select coalesce(c[1]::text, '')$$;
      CREATE PROCEDURE p(IN a int, OUT b text, INOUT c numeric) LANGUAGE plpgsql AS $$BEGIN b := 'ok'; c := c + a; END$$;
      CREATE PROCEDURE p_simple(IN a int DEFAULT 1) LANGUAGE sql AS 'select 1'
    `;
    const ddl2 = `
      CREATE FUNCTION f(x int) RETURNS int LANGUAGE sql IMMUTABLE AS 'select x';
      CREATE FUNCTION f(a text) RETURNS text LANGUAGE sql IMMUTABLE AS 'select a';
      CREATE FUNCTION f(n int, s text DEFAULT 'x') RETURNS text LANGUAGE sql IMMUTABLE AS 'select s || n::text';
      CREATE FUNCTION g(IN k int, OUT msg text, VARIADIC vals int[] DEFAULT ARRAY[1]) RETURNS text LANGUAGE sql AS $$select coalesce(vals[1]::text, '')$$;
      CREATE PROCEDURE p(IN x int, OUT y text, INOUT z numeric) LANGUAGE plpgsql AS $$BEGIN y := 'ok'; z := z + x; END$$;
      CREATE PROCEDURE p_simple(IN b int DEFAULT 1) LANGUAGE sql AS 'select 1'
    `;
    const m1 = await loadDdl(db, ddl1);
    const rawM2 = await loadDdl(db, ddl2);
    const m2 = reconcileIds(m1, rawM2);

    // 1) reconcileIds 保持所有 6 个例程 ID 不变，且三个重载 f(...) 各自独立不混并
    const routineIds = (m: Model) =>
      Object.values(m.objects)
        .filter((o): o is Opaque => o.kind === 'opaque')
        .map((o) => [o.name, o.id] as const)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    expect(routineIds(m2)).toEqual(routineIds(m1));
    expect(routineIds(m1).map(([name]) => name)).toEqual([
      'f(integer)',
      'f(integer, text)',
      'f(text)',
      'g(integer, integer[])',
      'p(integer, numeric)',
      'p_simple(integer)',
    ]);

    // 2) 同 ID（经 reconcileIds）：up / down 闭环通过，未改动的 f(text) 不出现在迁移步骤里
    const rSameId = await verify(db, m1, m2);
    expect(rSameId.upDiff).toEqual([]);
    expect(rSameId.downDiff).toEqual([]);
    expect(rSameId.up.some((s) => s.sql.includes('f(a text)'))).toBe(false);

    // 3) 不同 ID（未走 reconcileIds，保留 rawM2 独立例程 ID，仅对齐 schema ID）：P8b 仍先删后建且 P14 不误删新例程
    const pub1 = Object.values(m1.objects).find((o) => o.kind === 'schema' && o.name === 'public')!.id;
    const pub2 = Object.values(rawM2.objects).find((o) => o.kind === 'schema' && o.name === 'public')!.id;
    const m2DiffIds = JSON.parse(JSON.stringify(rawM2).replaceAll(pub2, pub1)) as Model;
    const rDiffId = await verify(db, m1, m2DiffIds);
    expect(rDiffId.upDiff).toEqual([]);
    expect(rDiffId.downDiff).toEqual([]);
  });

  test('Review Finding 1：renameEnum / renameSchema 不破坏同名列引用与同名函数，且视图/域/复合类型/函数上的枚举对调闭环通过', async () => {
    const db = conn();

    // 1) 列引用 orders.status 与枚举 orders.status 同名（含 JOIN orders.c）
    await resetShadow(db);
    await db.exec(`
      CREATE SCHEMA public;
      CREATE SCHEMA orders;
      CREATE TYPE orders.status AS ENUM ('a', 'b');
      CREATE TABLE orders.orders (id int, status orders.status);
      CREATE TABLE orders.c (id int, n text);
      CREATE VIEW public.v AS
        SELECT orders.status, c.n, 'a'::orders.status AS tag
          FROM orders.orders
          JOIN orders.c ON orders.c.id = orders.orders.id;
    `);
    const mCol1 = importSnapshot(await readSnapshot(db));
    const statusEnumId = Object.values(mCol1.objects).find(
      (o): o is Enum => o.kind === 'enum' && o.name === 'status',
    )!.id;
    const ordersSchemaId = Object.values(mCol1.objects).find(
      (o): o is Schema => o.kind === 'schema' && o.name === 'orders',
    )!.id;

    // 1a) renameEnum(status -> order_status)：仅改写 ::orders.status，不误改 SELECT orders.status
    const mColEnumRenamed = structuredClone(mCol1);
    renameEnum(mColEnumRenamed, statusEnumId, 'order_status');
    const vEnumRenamed = Object.values(mColEnumRenamed.objects).find(
      (o): o is Opaque => o.kind === 'opaque' && o.name === 'v',
    )!;
    expect(vEnumRenamed.ddl[0]).toContain('orders.status');
    expect(vEnumRenamed.ddl[0]).toContain('::orders.order_status');
    const rColEnum = await verify(db, mCol1, mColEnumRenamed);
    expect(rColEnum.upDiff).toEqual([]);
    expect(rColEnum.downDiff).toEqual([]);
    expect(rColEnum.up).toEqual([
      expect.objectContaining({ sql: 'ALTER TYPE orders.status RENAME TO order_status' }),
    ]);

    // 1b) renameSchema(orders -> sales)：不误改列引用 orders.status 为 sales.status，仅改写类型引用 ::sales.status
    const mColSchemaRenamed = structuredClone(mCol1);
    renameSchema(mColSchemaRenamed, ordersSchemaId, 'sales');
    const vSchemaRenamed = Object.values(mColSchemaRenamed.objects).find(
      (o): o is Opaque => o.kind === 'opaque' && o.name === 'v',
    )!;
    expect(vSchemaRenamed.ddl[0]).toContain('orders.status');
    expect(vSchemaRenamed.ddl[0]).not.toContain('sales.status,');
    expect(vSchemaRenamed.ddl[0]).toContain('::sales.status');
    // 模拟规范化后的目标模型（表 FROM orders.* 随 ALTER SCHEMA 变为 FROM sales.*，列引用仍保持 orders.status）
    await build(db, mCol1);
    await db.exec('ALTER SCHEMA orders RENAME TO sales');
    const mColSchemaCanon = reconcileIds(mColSchemaRenamed, importSnapshot(await readSnapshot(db)));
    const rColSchema = await verify(db, mCol1, mColSchemaCanon);
    expect(rColSchema.upDiff).toEqual([]);
    expect(rColSchema.downDiff).toEqual([]);

    // 2) 同名函数 public.mood(int) 与枚举 public.mood 共存，且另有重载 public.mood(public.mood)
    const mFn1 = await loadDdl(
      db,
      `CREATE TYPE public.mood AS ENUM ('ok', 'sad');
       CREATE FUNCTION public.mood(x int) RETURNS int LANGUAGE sql IMMUTABLE AS 'select x';
       CREATE FUNCTION public.mood(x public.mood) RETURNS public.mood LANGUAGE sql IMMUTABLE AS 'select x';
       CREATE VIEW public.v_fn AS SELECT public.mood(1) AS n, public.mood('ok'::public.mood) AS m`,
    );
    const mFn2 = structuredClone(mFn1);
    renameEnum(mFn2, enumId(mFn1, 'mood'), 'feeling');
    const fnInt = Object.values(mFn2.objects).find(
      (o): o is Opaque => o.kind === 'opaque' && o.name === 'mood(integer)',
    )!;
    expect(fnInt.ddl[0]).toContain('FUNCTION public.mood(x integer)');
    expect(fnInt.drop).toBe('DROP FUNCTION public.mood(x integer)');
    const fnEnum = Object.values(mFn2.objects).find(
      (o): o is Opaque => o.kind === 'opaque' && o.name === 'mood(public.feeling)',
    )!;
    expect(fnEnum.ddl[0]).toContain('FUNCTION public.mood(x public.feeling)');
    expect(fnEnum.ddl[0]).toContain('RETURNS public.feeling');
    expect(fnEnum.drop).toBe('DROP FUNCTION public.mood(x public.feeling)');
    const rFn = await verify(db, mFn1, mFn2);
    expect(rFn.upDiff).toEqual([]);
    expect(rFn.downDiff).toEqual([]);
    expect(rFn.up).toEqual([expect.objectContaining({ sql: 'ALTER TYPE public.mood RENAME TO feeling' })]);

    // 3) 视图 / 域 / 复合类型 / 函数同时引用两个对调枚举（通过 renameEnum 跟随原 OID）闭环通过
    const mMix1 = await loadDdl(
      db,
      `CREATE TYPE public.e1 AS ENUM ('a', 'b');
       CREATE TYPE public.e2 AS ENUM ('a', 'b', 'c');
       CREATE DOMAIN public.d_mix AS public.e1 DEFAULT 'a'::public.e1;
       CREATE TYPE public.ct_mix AS (x public.e1, y public.e2);
       CREATE FUNCTION public.fn_mix(a public.e1, b public.e2) RETURNS public.e1 LANGUAGE sql IMMUTABLE AS 'select a';
       CREATE VIEW public.v_mix AS SELECT 'a'::public.e1 AS x, 'b'::public.e2 AS y`,
    );
    const mMix2 = structuredClone(mMix1);
    renameEnum(mMix2, enumId(mMix1, 'e1'), 'tmp_e');
    renameEnum(mMix2, enumId(mMix1, 'e2'), 'e1');
    renameEnum(mMix2, enumId(mMix1, 'e1'), 'e2');
    const rMix = await verify(db, mMix1, mMix2);
    expect(rMix.upDiff).toEqual([]);
    expect(rMix.downDiff).toEqual([]);
    expect(rMix.up.every((s) => s.sql.startsWith('ALTER TYPE'))).toBe(true);
    expect(rMix.down.every((s) => s.sql.startsWith('ALTER TYPE'))).toBe(true);
  });

  test('Review Finding 2：同 ID 例程改参数名并发生 早期 ↔ 晚期 切换（RETURNS t 与 BEGIN ATOMIC）双向闭环通过且 #185 守门生效', async () => {
    const db = conn();

    // 1) RETURNS int（早期） <-> RETURNS t（晚期）+ 改参数名 a -> b
    const m1 = await loadDdl(
      db,
      `CREATE TABLE public.t (id int);
       CREATE FUNCTION public.f(a int) RETURNS int LANGUAGE sql AS 'select 1'`,
    );
    const m2RetTable = reconcileIds(
      m1,
      await loadDdl(
        db,
        `CREATE TABLE public.t (id int);
         CREATE FUNCTION public.f(b int) RETURNS public.t LANGUAGE sql AS 'select row(1)::public.t'`,
      ),
    );
    const rRet = await verify(db, m1, m2RetTable);
    expect(rRet.upDiff).toEqual([]);
    expect(rRet.downDiff).toEqual([]);
    const rRetRev = await verify(db, m2RetTable, m1);
    expect(rRetRev.upDiff).toEqual([]);
    expect(rRetRev.downDiff).toEqual([]);

    // 2) AS 'select 1'（早期） <-> BEGIN ATOMIC 读表 t（晚期）+ 改参数名 a -> b
    const m2Atomic = reconcileIds(
      m1,
      await loadDdl(
        db,
        `CREATE TABLE public.t (id int);
         CREATE FUNCTION public.f(b int) RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT count(*)::int + b FROM public.t; END`,
      ),
    );
    const rAtomic = await verify(db, m1, m2Atomic);
    expect(rAtomic.upDiff).toEqual([]);
    expect(rAtomic.downDiff).toEqual([]);
    const rAtomicRev = await verify(db, m2Atomic, m1);
    expect(rAtomicRev.upDiff).toEqual([]);
    expect(rAtomicRev.downDiff).toEqual([]);

    // 3) 早期 -> 晚期 时若有未改动的早期函数依赖 f，#185 在规划期抛 PlanError；传递性 晚期 -> 早期 闭环通过
    const mEarlyChain = await loadDdl(
      db,
      `CREATE TABLE public.t (id int);
       CREATE FUNCTION public.f(a int) RETURNS int LANGUAGE sql AS 'select a';
       CREATE FUNCTION public.caller() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT public.f(1); END`,
    );
    const mLateChain = reconcileIds(
      mEarlyChain,
      await loadDdl(
        db,
        `CREATE TABLE public.t (id int);
         CREATE FUNCTION public.f(b int) RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT count(*)::int + b FROM public.t; END;
         CREATE FUNCTION public.caller() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT public.f(1); END`,
      ),
    );
    // Early -> Late：caller（早期）未改动却依赖被删除的早期 f → #185 抛 PlanError
    expect(() => plan(mEarlyChain, mLateChain)).toThrow(PlanError);
    // Late -> Early：f 与 caller 在旧版均为晚期，P0 逆拓扑删、P8b 正拓扑重建（含传递性 late->early 的 caller）→ 零漂移通过
    const lateToEarlySteps = plan(mLateChain, mEarlyChain);
    expect(lateToEarlySteps.length).toBeGreaterThan(0);
    await build(db, mLateChain);
    await runSteps(db, lateToEarlySteps);
    const snapAfterLateToEarly = await readSnapshot(db);
    await build(db, mEarlyChain);
    const snapExpectedEarly = await readSnapshot(db);
    expect(diffSnapshots(snapExpectedEarly, snapAfterLateToEarly)).toEqual([]);
  });

  test('Review Finding 3：复合类型字段（pg_class.typrelid）与域 CHECK（pg_constraint）依赖读回与 #185 双向守门', async () => {
    const db = conn();

    // 1) 复合类型 ct(a d) 依赖域 d；域 d_fn CHECK (base(VALUE) > 0) 依赖函数 base
    await resetShadow(db);
    await db.exec(`
      CREATE SCHEMA public;
      CREATE DOMAIN public.d AS int;
      CREATE TYPE public.ct AS (a public.d);
      CREATE FUNCTION public.base(a int) RETURNS int LANGUAGE sql IMMUTABLE AS 'select a';
      CREATE DOMAIN public.d_fn AS int CHECK (public.base(VALUE) > 0);
    `);
    const snap1 = await readSnapshot(db);
    expect(snap1.opaques['type:public.ct']?.deps).toContain('opaque:domain:public.d');
    expect(snap1.opaques['domain:public.d_fn']?.deps).toContain('opaque:function:public.base(integer)');

    const m1 = importSnapshot(snap1);
    const opaqueByName = (m: Model, name: string) =>
      Object.values(m.objects).find((o): o is Opaque => o.kind === 'opaque' && o.name === name)!;
    expect(opaqueByName(m1, 'ct').deps).toContain(opaqueByName(m1, 'd').id);
    expect(opaqueByName(m1, 'd_fn').deps).toContain(opaqueByName(m1, 'base(integer)').id);

    // 2a) d 增加 CHECK 但 ct 未改动 → up 与 down 均在规划期抛 PlanError
    const m2Domain = reconcileIds(
      m1,
      await loadDdl(
        db,
        `CREATE DOMAIN public.d AS int CHECK (VALUE > 0);
         CREATE TYPE public.ct AS (a public.d);
         CREATE FUNCTION public.base(a int) RETURNS int LANGUAGE sql IMMUTABLE AS 'select a';
         CREATE DOMAIN public.d_fn AS int CHECK (public.base(VALUE) > 0)`,
      ),
    );
    expect(() => plan(m1, m2Domain)).toThrow(PlanError);
    expect(() => plan(m2Domain, m1)).toThrow(PlanError);

    // 2b) base 改参数名但 d_fn 未改动 → up 与 down 均在规划期抛 PlanError
    const m2Base = reconcileIds(
      m1,
      await loadDdl(
        db,
        `CREATE DOMAIN public.d AS int;
         CREATE TYPE public.ct AS (a public.d);
         CREATE FUNCTION public.base(b int) RETURNS int LANGUAGE sql IMMUTABLE AS 'select b';
         CREATE DOMAIN public.d_fn AS int CHECK (public.base(VALUE) > 0)`,
      ),
    );
    expect(() => plan(m1, m2Base)).toThrow(PlanError);
    expect(() => plan(m2Base, m1)).toThrow(PlanError);

    // 3) 分步迁移（先删 ct 与 d_fn → 改 d 与 base → 重建 ct 与 d_fn）闭环验证通过
    const mStep1 = reconcileIds(
      m1,
      await loadDdl(
        db,
        `CREATE DOMAIN public.d AS int;
         CREATE FUNCTION public.base(a int) RETURNS int LANGUAGE sql IMMUTABLE AS 'select a'`,
      ),
    );
    const mStep2 = reconcileIds(
      mStep1,
      await loadDdl(
        db,
        `CREATE DOMAIN public.d AS int CHECK (VALUE > 0);
         CREATE FUNCTION public.base(b int) RETURNS int LANGUAGE sql IMMUTABLE AS 'select b'`,
      ),
    );
    const mStep3 = reconcileIds(
      mStep2,
      await loadDdl(
        db,
        `CREATE DOMAIN public.d AS int CHECK (VALUE > 0);
         CREATE TYPE public.ct AS (a public.d);
         CREATE FUNCTION public.base(b int) RETURNS int LANGUAGE sql IMMUTABLE AS 'select b';
         CREATE DOMAIN public.d_fn AS int CHECK (public.base(VALUE) > 0)`,
      ),
    );
    for (const [a, b] of [
      [m1, mStep1],
      [mStep1, mStep2],
      [mStep2, mStep3],
    ] as const) {
      const r = await verify(db, a, b);
      expect(r.upDiff).toEqual([]);
      expect(r.downDiff).toEqual([]);
    }
  });
});

// #184：PG 17+ STORED 生成列原地 SET EXPRESSION AS，保留物理列位置 attnum、依赖对象与风险识别，并对不支持场景安全回退
describe.skipIf(!PG_URL)('PG 17+ STORED 生成列原地 SET EXPRESSION AS（#184）', () => {
  const colOrderOf = (snap: Awaited<ReturnType<typeof readSnapshot>>, tableKey: string): string[] =>
    Object.entries(snap.tables[tableKey]!.columns)
      .sort((a, b) => a[1].attnum - b[1].attnum)
      .map(([name]) => name);

  const attnumsOf = (
    snap: Awaited<ReturnType<typeof readSnapshot>>,
    tableKey: string,
  ): Record<string, number> =>
    Object.fromEntries(Object.entries(snap.tables[tableKey]!.columns).map(([name, c]) => [name, c.attnum]));

  const loadDdl = async (db: Db, ddl: string): Promise<Model> => {
    await resetShadow(db);
    await db.exec('CREATE SCHEMA public');
    await db.exec(ddl);
    return importSnapshot(await readSnapshot(db));
  };

  test('PG 17+ 原地 SET EXPRESSION AS 保留 attnum、索引/约束/视图/注释、重算数据、识别高危表重写并双向 verify 零漂移；PG 16 冻结脚本回退同样零漂移', async () => {
    const db = conn();
    const major = (await readTestPgMajor(db))!;
    const m1 = await loadDdl(
      db,
      `CREATE TABLE public.orders (
         a integer NOT NULL,
         g integer GENERATED ALWAYS AS (a * 2) STORED NOT NULL,
         tail text
       );
       COMMENT ON COLUMN public.orders.g IS 'computed total';
       ALTER TABLE public.orders ADD CONSTRAINT orders_g_chk CHECK (g > 0);
       ALTER TABLE public.orders ADD CONSTRAINT orders_g_uq UNIQUE (g);
       CREATE INDEX orders_g_idx ON public.orders (g);
       CREATE VIEW public.v_orders AS SELECT a, g, tail FROM public.orders`,
    );
    const gCol = Object.values(m1.objects).find((o): o is Column => o.kind === 'column' && o.name === 'g')!;
    const m2 = structuredClone(m1);
    (m2.objects[gCol.id] as Column).generated = { expr: '(a * 3)', stored: true };

    const r = await verify(db, m1, m2);
    expect(r.upDiff).toEqual([]);
    expect(r.downDiff).toEqual([]);

    if (major >= 17) {
      expect(r.up).toEqual([
        {
          kind: 'setGeneratedExpression',
          target: gCol.id,
          sql: 'ALTER TABLE public.orders ALTER COLUMN g SET EXPRESSION AS ((a * 3))',
        },
      ]);
      expect(r.down).toEqual([
        {
          kind: 'setGeneratedExpression',
          target: gCol.id,
          sql: 'ALTER TABLE public.orders ALTER COLUMN g SET EXPRESSION AS ((a * 2))',
        },
      ]);

      // 风险分析实测：SET EXPRESSION AS 会重写表，须报 high 风险且 rewrites 包含 orders
      const risks = await analyze(db, m1, r.up);
      expect(risks).toHaveLength(1);
      expect(risks[0]!.level).toBe('high');
      expect(risks[0]!.rewrites.some((name) => name === 'orders' || name === 'public.orders')).toBe(true);
    } else {
      expect(r.up.some((s) => s.kind === 'dropColumn')).toBe(true);
      expect(r.up.some((s) => s.kind === 'setGeneratedExpression')).toBe(false);
    }

    // 带数据执行 up / down 并核验 attnum 物理列位置与视图读数
    await build(db, m1);
    await db.exec(`INSERT INTO public.orders (a, tail) VALUES (10, 'ok')`);
    const beforeSnap = await readSnapshot(db);
    expect(colOrderOf(beforeSnap, 'public.orders')).toEqual(['a', 'g', 'tail']);
    const beforeAttnums = attnumsOf(beforeSnap, 'public.orders');

    await runSteps(db, r.up);
    const afterUpSnap = await readSnapshot(db);
    expect(await db.query(`SELECT a, g, tail FROM public.v_orders`)).toEqual([{ a: 10, g: 30, tail: 'ok' }]);
    if (major >= 17) {
      expect(attnumsOf(afterUpSnap, 'public.orders')).toEqual(beforeAttnums);
      expect(colOrderOf(afterUpSnap, 'public.orders')).toEqual(['a', 'g', 'tail']);
    }

    await runSteps(db, r.down);
    const afterDownSnap = await readSnapshot(db);
    expect(await db.query(`SELECT a, g, tail FROM public.v_orders`)).toEqual([{ a: 10, g: 20, tail: 'ok' }]);
    if (major >= 17) {
      expect(attnumsOf(afterDownSnap, 'public.orders')).toEqual(beforeAttnums);
      expect(colOrderOf(afterDownSnap, 'public.orders')).toEqual(['a', 'g', 'tail']);
    }

    // PG 16 冻结脚本在 PG 15–19 容器上也能双向验证零漂移
    const r16 = await verify(db, m1, m2, { pgMajor: 16 });
    expect(r16.up.some((s) => s.kind === 'setGeneratedExpression')).toBe(false);
    expect(r16.up.some((s) => s.kind === 'dropColumn')).toBe(true);
    expect(r16.upDiff).toEqual([]);
    expect(r16.downDiff).toEqual([]);
  });

  test('回退与组合场景实测：引用列改类型、引用列被删、新增 NOT NULL 配合 COALESCE、分区父表与子分区重挂均零漂移', async () => {
    const db = conn();
    const major = (await readTestPgMajor(db))!;

    // 1) 引用列 a 改类型（int -> bigint）同时 g 改为不再引用 a（b * 2）：旧表达式仍依赖 a，须回退 DROP+ADD
    const mRefType1 = await loadDdl(
      db,
      `CREATE TABLE public.t_reftype (
         a integer,
         b integer,
         g integer GENERATED ALWAYS AS (a * 2) STORED
       )`,
    );
    const mRefType2 = structuredClone(mRefType1);
    const colA = Object.values(mRefType2.objects).find(
      (o): o is Column => o.kind === 'column' && o.name === 'a',
    )!;
    const colG = Object.values(mRefType2.objects).find(
      (o): o is Column => o.kind === 'column' && o.name === 'g',
    )!;
    colA.type = 'bigint';
    colG.generated = { expr: '(b * 2)', stored: true };
    const rRefType = await verify(db, mRefType1, mRefType2);
    expect(rRefType.up.some((s) => s.kind === 'setGeneratedExpression')).toBe(false);
    expect(rRefType.upDiff).toEqual([]);
    expect(rRefType.downDiff).toEqual([]);

    // 2) 引用列 a 被删除同时 g 改为 b * 2：须回退 P3 DROP COLUMN g 再 P5 DROP COLUMN a
    const mRefDrop1 = await loadDdl(
      db,
      `CREATE TABLE public.t_refdrop (
         a integer,
         b integer,
         g integer GENERATED ALWAYS AS (a + b) STORED
       )`,
    );
    const mRefDrop2 = structuredClone(mRefDrop1);
    const dropA = Object.values(mRefDrop2.objects).find(
      (o): o is Column => o.kind === 'column' && o.name === 'a',
    )!;
    const dropG = Object.values(mRefDrop2.objects).find(
      (o): o is Column => o.kind === 'column' && o.name === 'g',
    )!;
    delete mRefDrop2.objects[dropA.id];
    dropG.generated = { expr: '(b * 2)', stored: true };
    const rRefDrop = await verify(db, mRefDrop1, mRefDrop2);
    expect(rRefDrop.up.some((s) => s.kind === 'setGeneratedExpression')).toBe(false);
    expect(rRefDrop.upDiff).toEqual([]);
    expect(rRefDrop.downDiff).toEqual([]);

    // 3) 可空列 g 同时改表达式为 COALESCE(a, 0) 并新增 NOT NULL：须先 SET EXPRESSION 再 SET NOT NULL，已有 NULL 行安全通过
    const mNn1 = await loadDdl(
      db,
      `CREATE TABLE public.t_nn (
         a integer,
         g integer GENERATED ALWAYS AS (a) STORED,
         tail text
       )`,
    );
    const mNn2 = structuredClone(mNn1);
    const nnG = Object.values(mNn2.objects).find((o): o is Column => o.kind === 'column' && o.name === 'g')!;
    nnG.generated = { expr: 'COALESCE(a, 0)', stored: true };
    setNotNull(mNn2, nnG.id, true);
    const rNn = await verify(db, mNn1, mNn2);
    expect(rNn.upDiff).toEqual([]);
    expect(rNn.downDiff).toEqual([]);
    await build(db, mNn1);
    await db.exec(`INSERT INTO public.t_nn (a, tail) VALUES (NULL, 'x')`);
    await runSteps(db, rNn.up);
    expect(await db.query(`SELECT a, g, tail FROM public.t_nn`)).toEqual([{ a: null, g: 0, tail: 'x' }]);
    if (major >= 17) {
      expect(colOrderOf(await readSnapshot(db), 'public.t_nn')).toEqual(['a', 'g', 'tail']);
    }

    // 4) 分区父表 + 已挂载子分区 + 重挂边界子分区（带本地索引）：PG 17+ 级联与重挂均原地 SET EXPRESSION 并保留 attnum
    const mPart1 = await loadDdl(
      db,
      `CREATE TABLE public.ev (
         k integer NOT NULL,
         a integer NOT NULL,
         g integer GENERATED ALWAYS AS (a * 2) STORED NOT NULL,
         tail text
       ) PARTITION BY RANGE (k);
       CREATE TABLE public.ev_1 PARTITION OF public.ev FOR VALUES FROM (0) TO (10);
       CREATE TABLE public.ev_2 PARTITION OF public.ev FOR VALUES FROM (10) TO (20);
       CREATE INDEX ev_2_g_local_idx ON public.ev_2 (g)`,
    );
    const mPart2 = structuredClone(mPart1);
    const partG = Object.values(mPart2.objects).find(
      (o): o is Column => o.kind === 'column' && o.name === 'g',
    )!;
    partG.generated = { expr: '(a * 4)', stored: true };
    const ev2 = Object.values(mPart2.objects).find(
      (o): o is Table => o.kind === 'table' && o.name === 'ev_2',
    )!;
    ev2.partitionOf = { parent: ev2.partitionOf!.parent, bound: 'FOR VALUES FROM (10) TO (30)' };

    const rPart = await verify(db, mPart1, mPart2);
    expect(rPart.upDiff).toEqual([]);
    expect(rPart.downDiff).toEqual([]);

    await build(db, mPart1);
    await db.exec(`INSERT INTO public.ev (k, a, tail) VALUES (1, 5, 'a'), (15, 6, 'b')`);
    await runSteps(db, rPart.up);
    expect(await db.query(`SELECT k, a, g, tail FROM public.ev ORDER BY k`)).toEqual([
      { k: 1, a: 5, g: 20, tail: 'a' },
      { k: 15, a: 6, g: 24, tail: 'b' },
    ]);
    if (major >= 17) {
      expect(rPart.up.some((s) => s.kind === 'dropColumn')).toBe(false);
      const partSnap = await readSnapshot(db);
      expect(colOrderOf(partSnap, 'public.ev')).toEqual(['k', 'a', 'g', 'tail']);
      expect(colOrderOf(partSnap, 'public.ev_1')).toEqual(['k', 'a', 'g', 'tail']);
      expect(colOrderOf(partSnap, 'public.ev_2')).toEqual(['k', 'a', 'g', 'tail']);
    }
  });

  test('回退场景实测：生成列旧/新表达式引用普通↔生成互转列（两种列序及 P12h 子分区重挂）与混合大小写函数/域重建均零漂移', async () => {
    const db = conn();

    // 1) 覆盖 Case (a)（旧表达式引用普通→生成列）、Case (b)（新表达式引用生成→普通列，双向 verify 即覆盖！）与 Case (c)（P12h 重挂子分区）
    //    在 g 在 x 之前 与 g 在 x 之后 两种物理列序下均执行零漂移
    for (const gBeforeX of [true, false]) {
      const colsDdl = gBeforeX
        ? `a integer NOT NULL,
           g integer GENERATED ALWAYS AS (x + 1) STORED,
           x integer`
        : `a integer NOT NULL,
           x integer,
           g integer GENERATED ALWAYS AS (x + 1) STORED`;

      // 普通表：m1 -> m2 为 Case (a)，m2 -> m1 为 Case (b)
      const m1 = await loadDdl(db, `CREATE TABLE public.t_regen_ref (${colsDdl})`);
      const m2 = structuredClone(m1);
      const xCol = Object.values(m2.objects).find((o): o is Column => o.kind === 'column' && o.name === 'x')!;
      const gCol = Object.values(m2.objects).find((o): o is Column => o.kind === 'column' && o.name === 'g')!;
      xCol.generated = { expr: '(a + 10)', stored: true };
      gCol.generated = { expr: '(a * 2)', stored: true };

      const rRegen = await verify(db, m1, m2);
      expect(rRegen.up.some((s) => s.kind === 'setGeneratedExpression')).toBe(false);
      expect(rRegen.down.some((s) => s.kind === 'setGeneratedExpression')).toBe(false);
      expect(rRegen.upDiff).toEqual([]);
      expect(rRegen.downDiff).toEqual([]);

      await build(db, m1);
      await db.exec(`INSERT INTO public.t_regen_ref (a, x) VALUES (5, 7)`);
      await runSteps(db, rRegen.up);
      expect(await db.query(`SELECT a, x, g FROM public.t_regen_ref`)).toEqual([{ a: 5, x: 15, g: 10 }]);
      await runSteps(db, rRegen.down);
      expect(await db.query(`SELECT a, x, g FROM public.t_regen_ref`)).toEqual([{ a: 5, x: null, g: null }]);

      // 分区表 + 重挂子分区：Case (c) 双向 verify 同时覆盖子分区普通→生成与生成→普通
      const mp1 = await loadDdl(
        db,
        `CREATE TABLE public.ev_regen (
           k integer NOT NULL,
           ${colsDdl}
         ) PARTITION BY RANGE (k);
         CREATE TABLE public.ev_regen_1 PARTITION OF public.ev_regen FOR VALUES FROM (0) TO (10)`,
      );
      const mp2 = structuredClone(mp1);
      const pxCol = Object.values(mp2.objects).find(
        (o): o is Column => o.kind === 'column' && o.name === 'x',
      )!;
      const pgCol = Object.values(mp2.objects).find(
        (o): o is Column => o.kind === 'column' && o.name === 'g',
      )!;
      const part1 = Object.values(mp2.objects).find(
        (o): o is Table => o.kind === 'table' && o.name === 'ev_regen_1',
      )!;
      pxCol.generated = { expr: '(a + 10)', stored: true };
      pgCol.generated = { expr: '(a * 2)', stored: true };
      part1.partitionOf = { parent: part1.partitionOf!.parent, bound: 'FOR VALUES FROM (0) TO (20)' };

      const rPartRegen = await verify(db, mp1, mp2);
      expect(rPartRegen.up.some((s) => s.kind === 'setGeneratedExpression')).toBe(false);
      expect(rPartRegen.down.some((s) => s.kind === 'setGeneratedExpression')).toBe(false);
      expect(rPartRegen.upDiff).toEqual([]);
      expect(rPartRegen.downDiff).toEqual([]);
    }

    // 2) 混合大小写双引号函数 "CalcTax" 参数改名（P8b 先删后建）+ 存储生成列改表达式
    const mFn1 = await loadDdl(
      db,
      `CREATE FUNCTION public."CalcTax"(x integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT x + 1 $$;
       CREATE TABLE public.t_mixed_fn (
         a integer NOT NULL,
         g integer GENERATED ALWAYS AS (public."CalcTax"(a)) STORED
       )`,
    );
    const mFn2 = reconcileIds(
      mFn1,
      await loadDdl(
        db,
        `CREATE FUNCTION public."CalcTax"(y integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT y + 2 $$;
         CREATE TABLE public.t_mixed_fn (
           a integer NOT NULL,
           g integer GENERATED ALWAYS AS (public."CalcTax"(a) * 2) STORED
         )`,
      ),
    );
    const rFn = await verify(db, mFn1, mFn2);
    expect(rFn.up.some((s) => s.kind === 'setGeneratedExpression')).toBe(false);
    expect(rFn.down.some((s) => s.kind === 'setGeneratedExpression')).toBe(false);
    expect(rFn.upDiff).toEqual([]);
    expect(rFn.downDiff).toEqual([]);
    await build(db, mFn1);
    await db.exec(`INSERT INTO public.t_mixed_fn (a) VALUES (5)`);
    await runSteps(db, rFn.up);
    expect(await db.query(`SELECT a, g FROM public.t_mixed_fn`)).toEqual([{ a: 5, g: 14 }]);

    // 3) 混合大小写双引号域 "Dom" 重建（P8b 先删后建）+ 存储生成列改表达式
    const mDom1 = await loadDdl(
      db,
      `CREATE DOMAIN public."Dom" AS integer CHECK (VALUE >= 0);
       CREATE TABLE public.t_mixed_dom (
         a integer NOT NULL,
         g integer GENERATED ALWAYS AS ((a)::public."Dom") STORED
       )`,
    );
    const mDom2 = reconcileIds(
      mDom1,
      await loadDdl(
        db,
        `CREATE DOMAIN public."Dom" AS integer CHECK (VALUE > 0);
         CREATE TABLE public.t_mixed_dom (
           a integer NOT NULL,
           g integer GENERATED ALWAYS AS (((a + 1))::public."Dom") STORED
         )`,
      ),
    );
    const rDom = await verify(db, mDom1, mDom2);
    expect(rDom.up.some((s) => s.kind === 'setGeneratedExpression')).toBe(false);
    expect(rDom.down.some((s) => s.kind === 'setGeneratedExpression')).toBe(false);
    expect(rDom.upDiff).toEqual([]);
    expect(rDom.downDiff).toEqual([]);
    await build(db, mDom1);
    await db.exec(`INSERT INTO public.t_mixed_dom (a) VALUES (5)`);
    await runSteps(db, rDom.up);
    expect(await db.query(`SELECT a, g FROM public.t_mixed_dom`)).toEqual([{ a: 5, g: 6 }]);
  });

  test('回退场景实测：解挂子分区并改生成列类型或按 PG 16 回退改表达式时，只发一次 ADD COLUMN 且执行与双向 verify 零漂移', async () => {
    const db = conn();
    const m1 = await loadDdl(
      db,
      `CREATE TABLE public.ev_detach (
         k integer NOT NULL,
         a integer NOT NULL,
         g integer GENERATED ALWAYS AS (a * 2) STORED
       ) PARTITION BY RANGE (k);
       CREATE TABLE public.ev_detach_1 PARTITION OF public.ev_detach FOR VALUES FROM (0) TO (10)`,
    );
    const ev1Id = Object.values(m1.objects).find(
      (o): o is Table => o.kind === 'table' && o.name === 'ev_detach_1',
    )!.id;

    // 1) 解挂子分区 + 修改生成列类型（integer -> bigint）：单次 ADD COLUMN，双向 verify 零漂移，真实数据执行通过
    const mType = structuredClone(m1);
    detachPartition(mType, ev1Id);
    const gType = Object.values(mType.objects).find(
      (o): o is Column => o.kind === 'column' && o.parent === ev1Id && o.name === 'g',
    )!;
    gType.type = 'bigint';
    gType.generated = { expr: '((a * 2))::bigint', stored: true };

    const rType = await verify(db, m1, mType);
    expect(rType.up.some((s) => s.kind === 'setGeneratedExpression')).toBe(false);
    expect(rType.up.filter((s) => s.kind === 'addColumn' && s.target === gType.id)).toHaveLength(1);
    expect(rType.upDiff).toEqual([]);
    expect(rType.downDiff).toEqual([]);

    await build(db, m1);
    await db.exec(`INSERT INTO public.ev_detach (k, a) VALUES (1, 5)`);
    await runSteps(db, rType.up);
    expect(await db.query(`SELECT k, a, g::text AS g FROM public.ev_detach_1`)).toEqual([
      { k: 1, a: 5, g: '10' },
    ]);

    // 2) 解挂子分区 + 修改生成列表达式并按 pgMajor: 16 回退：单次 ADD COLUMN，双向 verify 零漂移，真实数据执行通过
    const mExpr = structuredClone(m1);
    detachPartition(mExpr, ev1Id);
    const gExpr = Object.values(mExpr.objects).find(
      (o): o is Column => o.kind === 'column' && o.parent === ev1Id && o.name === 'g',
    )!;
    gExpr.generated = { expr: '(a * 3)', stored: true };

    const rExpr16 = await verify(db, m1, mExpr, { pgMajor: 16 });
    expect(rExpr16.up.some((s) => s.kind === 'setGeneratedExpression')).toBe(false);
    expect(rExpr16.up.filter((s) => s.kind === 'addColumn' && s.target === gExpr.id)).toHaveLength(1);
    expect(rExpr16.upDiff).toEqual([]);
    expect(rExpr16.downDiff).toEqual([]);

    await build(db, m1);
    await db.exec(`INSERT INTO public.ev_detach (k, a) VALUES (1, 5)`);
    await runSteps(db, rExpr16.up);
    expect(await db.query(`SELECT k, a, g FROM public.ev_detach_1`)).toEqual([{ k: 1, a: 5, g: 15 }]);
  });
});
