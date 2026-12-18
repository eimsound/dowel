import {
  addColumn,
  addPrimaryKey,
  type Column,
  createAll,
  createSchema,
  createSequence,
  createTable,
  emptyModel,
  type Model,
  normalizeType,
  pgSerialOf,
  PlanError,
  plan,
  renameTable,
  type Sequence,
  type SequenceOptions,
  setColumnType,
  setDefault,
  validate,
} from '@dowel/core';
import { describe, expect, test } from 'vitest';

import { PG_URL, useTestDb } from '../../../test/pg.ts';
import { diffAgainst } from '../../executor/src/index.ts';
import { build, resetShadow, runSteps, verify } from '../../verifier/src/index.ts';
import { diffSnapshots, importSnapshot, readSnapshot } from '../src/index.ts';

const db = useTestDb('roundtrip');

/** 执行一段 DDL → 读快照 → 导入成 IR → 从 IR 重新建库 → 读快照，两份快照必须相同 */
const roundtrip = async (ddl: string) => {
  await resetShadow(db());
  await db().exec('CREATE SCHEMA public');
  await db().exec(`SET search_path = public; ${ddl}`);
  const s1 = await readSnapshot(db());
  const m = importSnapshot(s1);
  expect(validate(m)).toEqual([]);
  expect(plan(m, m)).toEqual([]); // 同一个模型和自己比较，没有任何迁移
  const s2 = await build(db(), m);
  expect(diffSnapshots(s1, s2)).toEqual([]);
  return { m, s1 };
};

describe.skipIf(!PG_URL)('导入 → 重建 往返一致', () => {
  test('基础对象', async () => {
    await roundtrip(`
      create type mood as enum ('ok', 'sad');
      create table users (
        id serial primary key,
        email varchar(255) not null unique,
        name text default 'anon',
        age int check (age > 0),
        m mood default 'ok',
        tags text[],
        created timestamptz not null default now()
      );
      comment on table users is '用户';
      comment on column users.email is '邮箱';
      create table posts (
        id bigint generated always as identity primary key,
        uid int not null references users on delete cascade,
        title text not null,
        body text,
        slug text generated always as (lower(title)) stored,
        unique nulls not distinct (uid, title),
        check (length(title) < 200 and title <> '')
      );
      create index on posts (uid, id desc nulls last);
      create index posts_lower on posts (lower(title)) include (body) where body is not null;
      create sequence counter as integer increment by 5 start with 100 cycle;
    `);
  });

  test('多 schema、引号名字、关键字名字', async () => {
    await roundtrip(`
      create schema "My App";
      create table "My App"."Order" ("select" int, "Group" text, primary key ("select"));
      create table "My App".items (id int primary key, ord int references "My App"."Order" ("select") deferrable initially deferred);
    `);
  });

  test('域与 NOT NULL（PG 15/16 typnotnull 与 PG 17+ pg_constraint 跨版本往返）', async () => {
    await roundtrip(`
      create domain pos_int as int not null check (value > 0);
      create domain non_empty_email as text not null default 'a@b.c' check (length(value) > 0);
      create table accounts (
        id int primary key,
        score pos_int,
        email non_empty_email
      );
    `);
  });

  test('复合类型字段（pg_class.typrelid）与域 CHECK 约束（pg_constraint）依赖读回完整', async () => {
    const { s1 } = await roundtrip(`
      create domain d as int;
      create type ct as (a d);
      create function base(a int) returns int language sql immutable as 'select a';
      create domain d_fn as int check (public.base(value) > 0);
    `);
    expect(s1.opaques['type:public.ct']?.deps).toContain('opaque:domain:public.d');
    expect(s1.opaques['domain:public.d_fn']?.deps).toContain('opaque:function:public.base(integer)');
  });

  test('PG normalizeType 与真实 PG format_type 读回一致', async () => {
    await resetShadow(db());
    await db().exec('CREATE SCHEMA public');
    await db().exec(`
      SET search_path = public;
      CREATE DOMAIN "MyDomain" AS integer;
      CREATE DOMAIN "My  Domain" AS text;
    `);
    const hasVector =
      (await db().query<{ ok: number }>("SELECT 1 AS ok FROM pg_available_extensions WHERE name = 'vector'"))
        .length > 0;
    if (hasVector) {
      await db().exec('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
    }

    // CI 镜像为 pgvector/pgvector:pg15..19（不含 PostGIS），因此 geometry(Point,4326) 的保留逻辑由 packages/core/test/column-normalization.test.ts 覆盖
    const cases: string[] = [
      'int',
      'INT4',
      'int2',
      'int8',
      'bool',
      'varchar',
      'varchar(255)',
      'CHARACTER   VARYING ( 64 )',
      'char',
      'character',
      'char(4)',
      '"char"',
      'decimal',
      'decimal(10, 2)',
      'numeric(12, 4)',
      'bit',
      'bit(8)',
      'bit[]',
      'varbit',
      'varbit(16)',
      'bit varying(16)',
      'float',
      'float(1)',
      'float(10)',
      'float(24)',
      'float(25)',
      'float(53)',
      'float(10)[]',
      'float4',
      'float8',
      'double   precision',
      'timestamp',
      'timestamptz',
      'timestamp(3)',
      'TIMESTAMP(3) WITH TIME ZONE',
      'TIMESTAMPTZ(3)[]',
      'time',
      'timetz',
      'time(3)',
      'TIME(3) WITH TIME ZONE',
      'interval',
      'interval(3)',
      'interval year to month',
      'INTERVAL YEAR TO MONTH',
      'INTERVAL DAY TO SECOND(3)',
      '  Text  ',
      'text [ ]',
      'public."MyDomain"',
      'PUBLIC."My  Domain"[]',
    ];
    if (hasVector) cases.push('PUBLIC.VECTOR( 3 )');

    const cols = cases.map((t, i) => `c${i} ${t}`).join(', ');
    await db().exec(`SET search_path = public; CREATE TABLE norm_check (${cols})`);
    const snap = await readSnapshot(db());
    const table = snap.tables['public.norm_check']!;
    for (const [i, raw] of cases.entries()) {
      expect(table.columns[`c${i}`]!.type, raw).toBe(normalizeType(raw, 'pg'));
    }
  });

  test('PG serial 写入展开与原生 DDL 往返一致、导入识别及迁移闭环验证', async () => {
    const m = emptyModel('pg');
    const pub = createSchema(m, 'public', 's_pub');
    const app = createSchema(m, 'My App', 's_app');
    const items = createTable(m, pub, 'items', 't_items');
    const idCol = addColumn(m, items, { id: 'c_id', name: 'id', type: 'serial' });
    addPrimaryKey(m, items, [idCol], 'pk_items');
    const bigCol = addColumn(m, items, { id: 'c_big', name: 'big', type: 'bigserial' });
    const smallCol = addColumn(m, items, { id: 'c_small', name: 'small', type: 'smallserial' });

    const order = createTable(m, app, 'Order', 't_order');
    addColumn(m, order, { id: 'c_ord_id', name: 'Id', type: 'SERIAL4' });

    expect(validate(m)).toEqual([]);
    const s2 = await build(db(), m);

    await resetShadow(db());
    await db().exec(`
      CREATE SCHEMA public;
      CREATE SCHEMA "My App";
      CREATE TABLE public.items (
        id serial PRIMARY KEY,
        big bigserial,
        small smallserial
      );
      CREATE TABLE "My App"."Order" (
        "Id" SERIAL4
      );
    `);
    const s1 = await readSnapshot(db());
    expect(diffSnapshots(s1, s2)).toEqual([]);
    expect(diffAgainst(s1, m).total).toBe(0);

    // 2. 导入原生快照后 pgSerialOf 识别全部 3 种 serial
    const imported = importSnapshot(s1);
    const importedCols = Object.values(imported.objects).filter(
      (o): o is Extract<typeof o, { kind: 'column' }> => o.kind === 'column',
    );
    expect(
      pgSerialOf(
        imported,
        importedCols.find((c) => c.name === 'id')!,
      )?.kind,
    ).toBe('serial');
    expect(
      pgSerialOf(
        imported,
        importedCols.find((c) => c.name === 'big')!,
      )?.kind,
    ).toBe('bigserial');
    expect(
      pgSerialOf(
        imported,
        importedCols.find((c) => c.name === 'small')!,
      )?.kind,
    ).toBe('smallserial');
    expect(
      pgSerialOf(
        imported,
        importedCols.find((c) => c.name === 'Id')!,
      )?.kind,
    ).toBe('serial');

    // 3. 迁移 m → m2 → m3 闭环验证
    const m2 = structuredClone(m);
    setColumnType(m2, idCol, 'bigserial');
    addColumn(m2, items, { id: 'c_extra', name: 'extra', type: 'smallserial' });
    expect(validate(m2)).toEqual([]);
    const r1 = await verify(db(), m, m2);
    expect(r1.upDiff).toEqual([]);
    expect(r1.downDiff).toEqual([]);
    await runSteps(db(), r1.up);
    expect(diffAgainst(await readSnapshot(db()), m2).total).toBe(0);

    const m3 = structuredClone(m2);
    renameTable(m3, items, 'renamed_items');
    setColumnType(m3, bigCol, 'integer');
    setDefault(m3, smallCol, null);
    expect(validate(m3)).toEqual([]);
    const r2 = await verify(db(), m2, m3);
    expect(r2.upDiff).toEqual([]);
    expect(r2.downDiff).toEqual([]);
    await runSteps(db(), r2.up);
    expect(diffAgainst(await readSnapshot(db()), m3).total).toBe(0);
  });

  // PG 省略 START WITH 会保留旧 seqstart；前后 start 都为 null 时 min/max/递增方向改变默认起始值也要补发
  const seqModel = (opts: Partial<SequenceOptions>) => {
    const m = emptyModel('pg');
    createSequence(m, createSchema(m, 'public', 's_pub'), 'x', { type: 'integer', ...opts }, 'q_x');
    return m;
  };
  const withSeqOpts = (m: Model, patch: Partial<SequenceOptions>) => {
    const m2 = structuredClone(m);
    Object.assign((m2.objects.q_x as Sequence).options, patch);
    expect(validate(m2)).toEqual([]);
    return m2;
  };

  test.each<[string, Partial<SequenceOptions>, Partial<SequenceOptions>]>([
    ['递增方向 1 → -1（显式 min/max）', { min: '-100', max: '100' }, { increment: '-1' }],
    ['升序显式 start 清空为 null（有 min）', { min: '10', start: '50' }, { start: null }],
    ['降序显式 start 清空为 null（有 max）', { increment: '-1', max: '-10', start: '-100' }, { start: null }],
    ['升序 min 10 → null 且目标显式 start 仍在原下界内', { min: '10' }, { min: null, start: '20' }],
  ])('ALTER SEQUENCE 双向安全迁移：%s（verify 双向零差异且无 RESTART）', async (_, opts, patch) => {
    const from = seqModel(opts);
    const to = withSeqOpts(from, patch);
    const r = await verify(db(), from, to);
    const upSql = r.up.map((s) => s.sql).join('\n');
    const downSql = r.down.map((s) => s.sql).join('\n');
    expect(upSql).toContain('START WITH');
    expect(upSql).not.toContain('RESTART');
    expect(downSql).not.toContain('RESTART');
    expect(r.upDiff).toEqual([]);
    expect(r.downDiff).toEqual([]);
  });

  // 放宽边界（原有效起始值仍在新区间内）正向无需 RESTART 可在空序列上直接执行，反向收紧则在规划期抛出 PlanError
  test.each<[string, Partial<SequenceOptions>, Partial<SequenceOptions>]>([
    ['升序 min 10 → null', { min: '10' }, { min: null }],
    ['降序 max -5 → null', { increment: '-1', max: '-5' }, { max: null }],
  ])('ALTER SEQUENCE 单向放宽真实执行通过、反向收紧抛 PlanError：%s', async (_, opts, patch) => {
    const from = seqModel(opts);
    const to = withSeqOpts(from, patch);
    const up = plan(from, to);
    const upSql = up.map((s) => s.sql).join('\n');
    expect(upSql).toContain('START WITH');
    expect(upSql).not.toContain('RESTART');
    await build(db(), from);
    await runSteps(db(), up);
    expect(diffAgainst(await readSnapshot(db()), to).total).toBe(0);
    expect(() => plan(to, from)).toThrow(PlanError);
  });

  test('bigserial 安全缩窄为 serial（原 start 在 integer 范围内）双向验证通过', async () => {
    const m = emptyModel('pg');
    const t = createTable(m, createSchema(m, 'public', 's_pub'), 'items', 't_items');
    const id = addColumn(m, t, { id: 'c_id', name: 'id', type: 'bigserial' });
    pgSerialOf(m, m.objects[id] as Column)!.sequence.options.start = '100';
    expect(validate(m)).toEqual([]);
    const m2 = structuredClone(m);
    setColumnType(m2, id, 'serial');
    expect(validate(m2)).toEqual([]);
    expect(pgSerialOf(m2, m2.objects[id] as Column)!.sequence.options.start).toBe('100');
    const r = await verify(db(), m, m2);
    expect(r.up.map((s) => s.sql).join('\n')).not.toContain('RESTART');
    expect(r.down.map((s) => s.sql).join('\n')).not.toContain('RESTART');
    expect(r.upDiff).toEqual([]);
    expect(r.downDiff).toEqual([]);
  });

  test('收紧范围或缩窄超出原有效起始值时在规划期直接抛 PlanError（#173）', () => {
    const ascTight = seqModel({});
    expect(() => plan(ascTight, withSeqOpts(ascTight, { min: '10' }))).toThrow(PlanError);

    const descTight = seqModel({ increment: '-1', max: '-5' });
    expect(() => plan(descTight, withSeqOpts(descTight, { max: '-20' }))).toThrow(PlanError);

    const flipDir = seqModel({});
    expect(() => plan(flipDir, withSeqOpts(flipDir, { increment: '-1' }))).toThrow(PlanError);

    const m = emptyModel('pg');
    const t = createTable(m, createSchema(m, 'public', 's_pub'), 'items', 't_items');
    const id = addColumn(m, t, { id: 'c_id', name: 'id', type: 'bigserial' });
    pgSerialOf(m, m.objects[id] as Column)!.sequence.options.start = '5000000000';
    const m2 = structuredClone(m);
    setColumnType(m2, id, 'serial');
    expect(() => plan(m, m2)).toThrow(PlanError);
  });

  test('IDENTITY 缩窄（旧 min/max 超出目标类型范围）与放宽双向实测通过且无 RESTART', async () => {
    const makeIdModel = (colType: SequenceOptions['type'], opts: Partial<SequenceOptions>) => {
      const m = emptyModel('pg');
      const t = createTable(m, createSchema(m, 'public', 's_pub'), 'items', 't_items');
      const cid = addColumn(m, t, {
        id: 'c_id',
        name: 'id',
        type: colType,
        notNull: true,
        identity: { always: false, options: { type: colType, ...opts } },
      });
      expect(validate(m)).toEqual([]);
      return { m, cid };
    };

    // Case 1: bigint (max=5000000000, start=100) ↔ integer (max=1000, start=100)
    const { m: bigExplicit, cid } = makeIdModel('bigint', { max: '5000000000', start: '100' });
    const intExplicit = structuredClone(bigExplicit);
    setColumnType(intExplicit, cid, 'integer');
    (intExplicit.objects[cid] as Column).identity!.options.max = '1000';
    const r1 = await verify(db(), bigExplicit, intExplicit);
    expect(r1.up.map((s) => s.kind)).toEqual(['alterIdentity', 'alterType']);
    expect(r1.down.map((s) => s.kind)).toEqual(['alterType', 'alterIdentity']);
    expect(r1.up.map((s) => s.sql).join('\n')).not.toContain('RESTART');
    expect(r1.down.map((s) => s.sql).join('\n')).not.toContain('RESTART');
    expect(r1.upDiff).toEqual([]);
    expect(r1.downDiff).toEqual([]);

    // Case 2: bigint (min=-5000000000, max=5000000000, start=100) ↔ integer (min=null, max=null, start=100)
    const { m: bigWide, cid: cid2 } = makeIdModel('bigint', {
      min: '-5000000000',
      max: '5000000000',
      start: '100',
    });
    const intDefault = structuredClone(bigWide);
    setColumnType(intDefault, cid2, 'integer');
    (intDefault.objects[cid2] as Column).identity!.options.min = null;
    (intDefault.objects[cid2] as Column).identity!.options.max = null;
    const r2 = await verify(db(), bigWide, intDefault);
    expect(r2.up.map((s) => s.sql).join('\n')).not.toContain('RESTART');
    expect(r2.down.map((s) => s.sql).join('\n')).not.toContain('RESTART');
    expect(r2.upDiff).toEqual([]);
    expect(r2.downDiff).toEqual([]);

    // Case 3: bigint (min=-5000000000, max=5000000000, start=10) ↔ smallint (min=-100, max=100, start=10)
    const { m: bigForSmall, cid: cid3 } = makeIdModel('bigint', {
      min: '-5000000000',
      max: '5000000000',
      start: '10',
    });
    const smallBound = structuredClone(bigForSmall);
    setColumnType(smallBound, cid3, 'smallint');
    (smallBound.objects[cid3] as Column).identity!.options.min = '-100';
    (smallBound.objects[cid3] as Column).identity!.options.max = '100';
    const r3 = await verify(db(), bigForSmall, smallBound);
    expect(r3.up.map((s) => s.sql).join('\n')).not.toContain('RESTART');
    expect(r3.down.map((s) => s.sql).join('\n')).not.toContain('RESTART');
    expect(r3.upDiff).toEqual([]);
    expect(r3.downDiff).toEqual([]);
  });

  test.each<[string, Partial<SequenceOptions>, Partial<SequenceOptions>]>([
    [
      '同类型降序(min=null) → 升序(min=null, max=null)',
      { type: 'integer', increment: '-2', min: null, max: '50000', start: null },
      { type: 'integer', increment: '5', min: null, max: null, start: '100', cycle: true },
    ],
    [
      '同类型升序(max=null) → 降序(max=null)',
      { type: 'smallint', increment: '10', min: '-10', max: null, start: null },
      { type: 'smallint', increment: '-1', min: '-100', max: null, start: '-10', cache: '5' },
    ],
    [
      '跨类型升序(integer, max=null) → 降序(bigint, max=null)',
      { type: 'integer', increment: '10', min: '-50000', max: null, start: '-1', cache: '5' },
      { type: 'bigint', increment: '-10', min: '-100', max: null, start: null, cache: '1' },
    ],
    [
      '跨类型降序(bigint, min=null) → 升序(smallint, min=null, max=null)',
      { type: 'bigint', increment: '-1', min: null, max: '100', start: '50' },
      { type: 'smallint', increment: '1', min: null, max: null, start: '50' },
    ],
    [
      '同方向跨类型且显式 min==oldTypeMin → null',
      { type: 'integer', increment: '1', min: '-2147483648', max: null, start: '10' },
      { type: 'bigint', increment: '1', min: null, max: null, start: '10' },
    ],
    [
      '同方向跨类型且显式 max==oldTypeMax → null',
      { type: 'integer', increment: '-1', min: null, max: '2147483647', start: '-10' },
      { type: 'bigint', increment: '-1', min: null, max: null, start: '-10' },
    ],
  ])(
    '序列与 IDENTITY 方向翻转 / 极值跨类型变更严格读回零差异且无 RESTART：%s',
    async (_, fromOpts, toOpts) => {
      // 1. 独立序列
      const sFrom = seqModel(fromOpts);
      const sTo = seqModel(toOpts);
      const sSteps = plan(sFrom, sTo);
      expect(sSteps.map((s) => s.sql).join('\n')).not.toContain('RESTART');
      await build(db(), sFrom);
      await runSteps(db(), sSteps);
      expect(diffAgainst(await readSnapshot(db()), sTo).total).toBe(0);

      // 2. IDENTITY 列
      const makeId = (o: Partial<SequenceOptions>) => {
        const m = emptyModel('pg');
        const colType = o.type ?? 'integer';
        const t = createTable(m, createSchema(m, 'public', 's_pub'), 'items', 't_items');
        addColumn(m, t, {
          id: 'c_id',
          name: 'id',
          type: colType,
          notNull: true,
          identity: { always: false, options: { type: colType, ...o } },
        });
        expect(validate(m)).toEqual([]);
        return m;
      };
      const iFrom = makeId(fromOpts);
      const iTo = makeId(toOpts);
      const iSteps = plan(iFrom, iTo);
      expect(iSteps.map((s) => s.sql).join('\n')).not.toContain('RESTART');
      await build(db(), iFrom);
      await runSteps(db(), iSteps);
      expect(diffAgainst(await readSnapshot(db()), iTo).total).toBe(0);
    },
  );
});

test.skipIf(!PG_URL)('从空模型建库再删光', async () => {
  const { m, s1 } = await roundtrip(`create table t (a int primary key, b text unique)`);
  const pgMajor = Math.floor(s1.version / 10000);
  await resetShadow(db());
  await runSteps(db(), createAll(m, { pgMajor }));
  const empty = { ...m, objects: {} };
  await runSteps(db(), plan(m, empty, { pgMajor }));
  const s = await readSnapshot(db());
  expect(Object.keys(s.tables)).toEqual([]);
  expect(Object.keys(s.schemas)).toEqual([]);
});
