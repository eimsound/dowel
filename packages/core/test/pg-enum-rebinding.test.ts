// PG 规划器：表达式里引用的枚举换了绑定（对调名字、轮换、schema 对调、删后重建、枚举重建）时，
// 引用它的 CHECK / 默认值 / 部分索引 / 表达式索引 / 生成列 / 视图要重建，分区键明确报错（#160）。
import { describe, expect, test } from 'vitest';

import {
  addCheck,
  addColumn,
  addIndex,
  createEnum,
  createPartition,
  createSchema,
  createTable,
  detachPartition,
  emptyModel,
  type Enum,
  type Model,
  type Opaque,
  PlanError,
  plan,
  renameEnum,
  renameSchema,
  type Schema,
  setPartitionBy,
} from '../src/index.ts';
import { remapQualifiedInExpr } from '../src/pg/expr.ts';

const K = `('ok'::public.mood IS NOT NULL)`;
const D = `('ok'::public.mood)::text`;
const G = `('ok'::public.mood < 'sad'::public.mood)`;

/** public.mood('ok','sad') 与 public.tone('ok','sad','meh')，表 t 的 CHECK / 默认值 / 部分索引 / 表达式索引 / 生成列都引用 public.mood */
const base = () => {
  const m = emptyModel();
  const pub = createSchema(m, 'public', 'pub');
  createEnum(m, pub, 'mood', ['ok', 'sad'], 'e1');
  createEnum(m, pub, 'tone', ['ok', 'sad', 'meh'], 'e2');
  const t = createTable(m, pub, 't', 't');
  const id = addColumn(m, t, { name: 'id', type: 'integer', id: 'id' });
  addColumn(m, t, { name: 'k', type: 'text', default: { expr: D }, id: 'k' });
  addColumn(m, t, { name: 'g', type: 'boolean', generated: { expr: G, stored: true }, id: 'g' });
  addCheck(m, t, K, 'st');
  addIndex(m, t, [{ column: id }], { where: K }, 'ix');
  addIndex(m, t, [{ expr: G }], {}, 'ixe');
  return m;
};

/** 直接改名字（不改写表达式）：模型里的表达式文本不变，意思是“绑定到新版本里叫这个名字的那个类型” */
const setName = (m: Model, id: string, name: string) => {
  (m.objects[id] as Enum | Schema).name = name;
};

const sqls = (a: Model, b: Model) => plan(a, b).map((s) => s.sql);
const at = (s: string[], sql: string): number => {
  const i = s.indexOf(sql);
  expect(i, `期望生成语句：${sql}`).toBeGreaterThanOrEqual(0);
  return i;
};

describe('remapQualifiedInExpr', () => {
  const swap = {
    schemas: new Map<string, string>(),
    types: new Map([
      [
        'public',
        new Map([
          ['mood', { schema: 'public', name: 'tone' }],
          ['tone', { schema: 'public', name: 'mood' }],
        ]),
      ],
    ]),
  };

  test('对调两个名字时一趟替换，不会互相抵消', () => {
    expect(remapQualifiedInExpr(`'a'::public.mood = 'b'::public.tone`, swap)).toBe(
      `'a'::public.tone = 'b'::public.mood`,
    );
  });

  test('三方轮换、带引号名字、字符串字面量里的同名文本不受影响', () => {
    const r = {
      schemas: new Map<string, string>(),
      types: new Map([
        [
          'public',
          new Map([
            ['a', { schema: 'public', name: 'b' }],
            ['b', { schema: 'public', name: 'C' }],
            ['C', { schema: 'public', name: 'a' }],
          ]),
        ],
      ]),
    };
    expect(remapQualifiedInExpr(`f('public.a', 'x'::public.a, 'y'::public.b, 'z'::"public"."C")`, r)).toBe(
      `f('public.a', 'x'::public.b, 'y'::public."C", 'z'::public.a)`,
    );
  });

  test('schema 对调：限定名的 schema 部分一趟替换', () => {
    const r = {
      schemas: new Map([
        ['a', 'b'],
        ['b', 'a'],
      ]),
      types: new Map<string, Map<string, { schema: string; name: string }>>(),
    };
    expect(remapQualifiedInExpr(`a.f(x) + b.g(y)`, r)).toBe(`b.f(x) + a.g(y)`);
    // 限定名的后半段（复合类型字段访问）不是 schema
    expect(remapQualifiedInExpr(`(rec).a.b + t.a.b`, r)).toBe(`(rec).a.b + t.a.b`);
  });
});

describe('PG 规划器：枚举换绑定时重建引用它的表达式对象（#160）', () => {
  test('两个枚举对调名字：重建 CHECK、默认值、部分索引、表达式索引、生成列，按新名字绑定', () => {
    const a = base();
    const b = structuredClone(a);
    setName(b, 'e1', 'tone');
    setName(b, 'e2', 'mood');
    const s = sqls(a, b);
    expect(s).toEqual(
      expect.arrayContaining([
        'ALTER TABLE public.t DROP CONSTRAINT t_check',
        'DROP INDEX public.t_id_idx',
        'DROP INDEX public.t_expr_idx',
        'ALTER TABLE public.t ALTER COLUMN k DROP DEFAULT',
        `ALTER TABLE public.t ALTER COLUMN k SET DEFAULT ${D}`,
        `ALTER TABLE public.t ALTER COLUMN g SET EXPRESSION AS (${G})`,
        `ALTER TABLE public.t ADD CONSTRAINT t_check CHECK (${K})`,
        `CREATE INDEX t_id_idx ON public.t USING btree (id) WHERE ${K}`,
        `CREATE INDEX t_expr_idx ON public.t USING btree ((${G}))`,
      ]),
    );
    // PG 17+ 原地 SET EXPRESSION AS 重绑生成列，不删列；先拆其他依赖、再改名、再按新名字重建/重绑
    const renameAt = s.findIndex((x) => x.startsWith('ALTER TYPE'));
    const lastRename = s.findLastIndex((x) => x.startsWith('ALTER TYPE'));
    expect(renameAt).toBeGreaterThanOrEqual(0);
    expect(lastRename).toBeGreaterThanOrEqual(renameAt);
    expect(at(s, 'ALTER TABLE public.t DROP CONSTRAINT t_check')).toBeLessThan(renameAt);
    expect(at(s, 'DROP INDEX public.t_id_idx')).toBeLessThan(renameAt);
    expect(at(s, 'DROP INDEX public.t_expr_idx')).toBeLessThan(renameAt);
    expect(s).not.toContain('ALTER TABLE public.t DROP COLUMN g');
    expect(at(s, `ALTER TABLE public.t ALTER COLUMN k SET DEFAULT ${D}`)).toBeGreaterThan(lastRename);
    expect(at(s, `ALTER TABLE public.t ALTER COLUMN g SET EXPRESSION AS (${G})`)).toBeGreaterThan(lastRename);
    expect(at(s, `ALTER TABLE public.t ADD CONSTRAINT t_check CHECK (${K})`)).toBeGreaterThan(lastRename);
    expect(at(s, `CREATE INDEX t_id_idx ON public.t USING btree (id) WHERE ${K}`)).toBeGreaterThan(
      lastRename,
    );
    expect(at(s, `CREATE INDEX t_expr_idx ON public.t USING btree ((${G}))`)).toBeGreaterThan(lastRename);
    // PG 15/16 回退为 DROP COLUMN + ADD COLUMN
    const s16 = plan(a, b, { pgMajor: 16 }).map((x) => x.sql);
    const renameAt16 = s16.findIndex((x) => x.startsWith('ALTER TYPE'));
    const lastRename16 = s16.findLastIndex((x) => x.startsWith('ALTER TYPE'));
    expect(at(s16, 'ALTER TABLE public.t DROP COLUMN g')).toBeLessThan(renameAt16);
    expect(
      at(s16, `ALTER TABLE public.t ADD COLUMN g boolean GENERATED ALWAYS AS (${G}) STORED`),
    ).toBeGreaterThan(lastRename16);
    // 反向迁移同样重建
    expect(sqls(b, a)).toEqual(
      expect.arrayContaining([`ALTER TABLE public.t ADD CONSTRAINT t_check CHECK (${K})`]),
    );
  });

  test('三个枚举轮换名字同样重建', () => {
    const a = base();
    createEnum(a, 'pub', 'hue', ['ok', 'sad'], 'e3');
    const b = structuredClone(a);
    setName(b, 'e1', 'tone');
    setName(b, 'e2', 'hue');
    setName(b, 'e3', 'mood');
    const s = sqls(a, b);
    expect(s).toEqual(expect.arrayContaining([`ALTER TABLE public.t ADD CONSTRAINT t_check CHECK (${K})`]));
    expect(s).toEqual(expect.arrayContaining([`ALTER TABLE public.t ALTER COLUMN k SET DEFAULT ${D}`]));
  });

  test('只是改名（表达式跟着改写）：绑定没变，不重建', () => {
    const a = base();
    const b = structuredClone(a);
    renameEnum(b, 'e1', 'feeling');
    expect(sqls(a, b)).toEqual(['ALTER TYPE public.mood RENAME TO feeling']);
  });

  test('用改名操作对调两个枚举（表达式跟着旧类型走）：绑定没变，只改名', () => {
    const a = base();
    const b = structuredClone(a);
    renameEnum(b, 'e1', 'x');
    renameEnum(b, 'e2', 'mood');
    renameEnum(b, 'e1', 'tone');
    const s = sqls(a, b);
    expect(s.every((x) => x.startsWith('ALTER TYPE'))).toBe(true);
  });

  test('两个 schema 对调名字：引用 schema 限定枚举的表达式重建', () => {
    const m = emptyModel();
    const sa = createSchema(m, 'a', 'sa');
    const sb = createSchema(m, 'b', 'sb');
    createEnum(m, sa, 'mood', ['ok'], 'ea');
    createEnum(m, sb, 'mood', ['ok'], 'eb');
    const t = createTable(m, sa, 't', 't');
    addColumn(m, t, { name: 'id', type: 'integer', id: 'id' });
    addCheck(m, t, `('ok'::a.mood IS NOT NULL)`, 'st');
    const b = structuredClone(m);
    setName(b, 'sa', 'b');
    setName(b, 'sb', 'a');
    const s = sqls(m, b);
    expect(s).toContain(`ALTER TABLE b.t ADD CONSTRAINT t_check CHECK (('ok'::a.mood IS NOT NULL))`);
    // 用 renameSchema 对调（表达式跟着改写）：不重建
    const c = structuredClone(m);
    renameSchema(c, 'sa', 'x');
    renameSchema(c, 'sb', 'a');
    renameSchema(c, 'sa', 'b');
    expect(sqls(m, c).every((x) => x.startsWith('ALTER SCHEMA'))).toBe(true);
  });

  test('删掉枚举再建同名枚举（只被表达式引用）：删旧类型之前先拆依赖，之后按新类型重建', () => {
    const a = base();
    const b = structuredClone(a);
    delete b.objects.e1;
    createEnum(b, 'pub', 'mood', ['ok', 'sad', 'new'], 'e9');
    const s = sqls(a, b);
    const dropType = at(s, 'DROP TYPE public._dowel_tmp_1');
    const createType = at(s, `CREATE TYPE public.mood AS ENUM ('ok', 'sad', 'new')`);
    for (const x of [
      'ALTER TABLE public.t DROP CONSTRAINT t_check',
      'DROP INDEX public.t_id_idx',
      'DROP INDEX public.t_expr_idx',
      'ALTER TABLE public.t ALTER COLUMN k DROP DEFAULT',
    ])
      expect(at(s, x), x).toBeLessThan(dropType);
    // PG 17+ 在新类型建好之后、删旧临时类型之前原地 SET EXPRESSION AS，解除对旧类型的依赖并重绑到新类型
    const setExpr = at(s, `ALTER TABLE public.t ALTER COLUMN g SET EXPRESSION AS (${G})`);
    expect(setExpr).toBeGreaterThan(createType);
    expect(setExpr).toBeLessThan(dropType);
    expect(createType).toBeLessThan(at(s, `ALTER TABLE public.t ALTER COLUMN k SET DEFAULT ${D}`));
    expect(s).toContain(`ALTER TABLE public.t ADD CONSTRAINT t_check CHECK (${K})`);
    // PG 16 回退为删旧类型前先 DROP COLUMN g
    const s16 = plan(a, b, { pgMajor: 16 }).map((x) => x.sql);
    expect(at(s16, 'ALTER TABLE public.t DROP COLUMN g')).toBeLessThan(
      at(s16, 'DROP TYPE public._dowel_tmp_1'),
    );
  });

  test('枚举重建（删值）时，非枚举列上引用它的默认值与全部依赖表达式在删旧类型之前拆掉、之后按新类型重建', () => {
    const a = base();
    const b = structuredClone(a);
    (b.objects.e1 as Enum).values = ['sad', 'ok'];
    const s = sqls(a, b);
    const dropType = s.findIndex((x) => /^DROP TYPE public\._dowel_tmp_\d+$/.test(x));
    expect(dropType).toBeGreaterThanOrEqual(0);
    for (const x of [
      'ALTER TABLE public.t DROP CONSTRAINT t_check',
      'DROP INDEX public.t_id_idx',
      'DROP INDEX public.t_expr_idx',
      'ALTER TABLE public.t DROP COLUMN g',
      'ALTER TABLE public.t ALTER COLUMN k DROP DEFAULT',
    ])
      expect(at(s, x), x).toBeLessThan(dropType);
    for (const x of [
      `ALTER TABLE public.t ALTER COLUMN k SET DEFAULT ${D}`,
      `ALTER TABLE public.t ADD COLUMN g boolean GENERATED ALWAYS AS (${G}) STORED`,
      `ALTER TABLE public.t ADD CONSTRAINT t_check CHECK (${K})`,
      `CREATE INDEX t_id_idx ON public.t USING btree (id) WHERE ${K}`,
      `CREATE INDEX t_expr_idx ON public.t USING btree ((${G}))`,
    ])
      expect(at(s, x), x).toBeGreaterThan(dropType);
  });

  test('分区键表达式引用了换绑定的枚举：明确报错', () => {
    const m = emptyModel();
    const pub = createSchema(m, 'public', 'pub');
    createEnum(m, pub, 'mood', ['ok', 'sad'], 'e1');
    createEnum(m, pub, 'tone', ['ok', 'sad'], 'e2');
    const p = createTable(m, pub, 'p', 'p');
    addColumn(m, p, { name: 'id', type: 'integer', id: 'id' });
    setPartitionBy(m, p, {
      strategy: 'list',
      keys: [{ column: null, expr: `(id > 0) = ${G}`, opclass: null, collation: null }],
    });
    const b = structuredClone(m);
    setName(b, 'e1', 'tone');
    setName(b, 'e2', 'mood');
    expect(() => plan(m, b)).toThrow(PlanError);
    expect(() => plan(m, b)).toThrow(/分区键表达式引用了枚举 public\.mood/);
    // 只改名不报错
    const c = structuredClone(m);
    renameEnum(c, 'e1', 'feeling');
    expect(sqls(m, c)).toEqual(['ALTER TYPE public.mood RENAME TO feeling']);
  });

  test('视图：依赖的枚举换成另一个（按 ID）时删掉重建；依赖不变只改名时不动', () => {
    const a = base();
    const view: Opaque = {
      id: 'v',
      kind: 'opaque',
      objType: 'view',
      parent: 'pub',
      name: 'v',
      ddl: [`CREATE VIEW public.v AS SELECT 'ok'::public.mood AS x`],
      drop: 'DROP VIEW public.v',
      deps: ['e1'],
      order: 1,
      comment: null,
    };
    a.objects.v = view;
    const b = structuredClone(a);
    setName(b, 'e1', 'tone');
    setName(b, 'e2', 'mood');
    (b.objects.v as Opaque).deps = ['e2'];
    const s = sqls(a, b);
    const firstRename = s.findIndex((x) => x.startsWith('ALTER TYPE'));
    const lastRename = s.findLastIndex((x) => x.startsWith('ALTER TYPE'));
    expect(firstRename).toBeGreaterThanOrEqual(0);
    expect(lastRename).toBeGreaterThanOrEqual(firstRename);
    expect(at(s, 'DROP VIEW public.v')).toBeLessThan(firstRename);
    expect(at(s, `CREATE VIEW public.v AS SELECT 'ok'::public.mood AS x`)).toBeGreaterThan(lastRename);
    const c = structuredClone(a);
    renameEnum(c, 'e1', 'feeling');
    expect(sqls(a, c)).toEqual(['ALTER TYPE public.mood RENAME TO feeling']);
  });

  describe('枚举重建（删值 / 重排值）时，类型是该枚举的列', () => {
    const enumColModel = () => {
      const m = emptyModel();
      const pub = createSchema(m, 'public', 'pub');
      createEnum(m, pub, 'mood', ['ok', 'sad'], 'e1');
      const t = createTable(m, pub, 't', 't');
      addColumn(m, t, { name: 'id', type: 'integer', id: 'id' });
      addColumn(m, t, { name: 'm', type: '', typeRef: 'e1', id: 'm' });
      return m;
    };
    const reorder = (m: Model) => {
      const b = structuredClone(m);
      (b.objects.e1 as Enum).values = ['sad', 'ok'];
      return b;
    };

    test('引用它的生成列先删、改完类型再加回', () => {
      const m = enumColModel();
      addColumn(m, 't', {
        name: 'g',
        type: 'boolean',
        generated: { expr: '(m IS NULL)', stored: true },
        id: 'g',
      });
      const s = sqls(m, reorder(m));
      const alter = s.findIndex((x) => x.includes('ALTER COLUMN m TYPE'));
      expect(alter).toBeGreaterThanOrEqual(0);
      expect(at(s, 'ALTER TABLE public.t DROP COLUMN g')).toBeLessThan(alter);
      expect(
        at(s, 'ALTER TABLE public.t ADD COLUMN g boolean GENERATED ALWAYS AS ((m IS NULL)) STORED'),
      ).toBeGreaterThan(alter);
    });

    test('依赖它的视图删掉重建', () => {
      const m = enumColModel();
      m.objects.v = {
        id: 'v',
        kind: 'opaque',
        objType: 'view',
        parent: 'pub',
        name: 'v',
        ddl: ['CREATE VIEW public.v AS SELECT m FROM public.t'],
        drop: 'DROP VIEW public.v',
        deps: ['t', 'm'],
        order: 1,
        comment: null,
      };
      const s = sqls(m, reorder(m));
      const alter = s.findIndex((x) => x.includes('ALTER COLUMN m TYPE'));
      expect(alter).toBeGreaterThanOrEqual(0);
      expect(at(s, 'DROP VIEW public.v')).toBeLessThan(alter);
      expect(at(s, 'CREATE VIEW public.v AS SELECT m FROM public.t')).toBeGreaterThan(alter);
    });

    test('它是分区键列：明确报错', () => {
      const m = enumColModel();
      setPartitionBy(m, 't', {
        strategy: 'list',
        keys: [{ column: 'm', expr: null, opclass: null, collation: null }],
      });
      expect(() => plan(m, reorder(m))).toThrow(/分区键引用，它的枚举类型要删值或重排值/);
    });
  });

  test('枚举同时改名并删值时，P8 按旧名字匹配并先去掉引用它的文本列默认值（防 M13）', () => {
    const a = emptyModel();
    const pub = createSchema(a, 'public', 'pub');
    createEnum(a, pub, 'mood', ['ok', 'sad', 'extra'], 'e1');
    const t = createTable(a, pub, 't', 't');
    const id = addColumn(a, t, { name: 'id', type: 'integer', id: 'id' });
    addColumn(a, t, { name: 'k', type: 'text', default: { expr: D }, id: 'k' });
    addColumn(a, t, { name: 'g', type: 'boolean', generated: { expr: G, stored: true }, id: 'g' });
    addCheck(a, t, K, 'st');
    addIndex(a, t, [{ column: id }], { where: K }, 'ix');
    addIndex(a, t, [{ expr: G }], {}, 'ixe');

    const b = structuredClone(a);
    renameEnum(b, 'e1', 'feeling');
    (b.objects.e1 as Enum).values = ['ok', 'sad'];

    const s = sqls(a, b);
    const dropType = s.findIndex((x) => /^DROP TYPE public\._dowel_tmp_\d+$/.test(x));
    expect(dropType).toBeGreaterThanOrEqual(0);
    expect(at(s, 'ALTER TABLE public.t ALTER COLUMN k DROP DEFAULT')).toBeLessThan(dropType);
    expect(at(s, 'ALTER TABLE public.t DROP COLUMN g')).toBeLessThan(dropType);
    expect(
      at(s, "ALTER TABLE public.t ALTER COLUMN k SET DEFAULT ('ok'::public.feeling)::text"),
    ).toBeGreaterThan(dropType);
  });

  test('对调枚举名字的同时把子分区脱离成独立表：子分区上的默认值也必须重设（防 M12）', () => {
    const a = emptyModel();
    const pub = createSchema(a, 'public', 'pub');
    createEnum(a, pub, 'mood', ['ok', 'sad'], 'e1');
    createEnum(a, pub, 'tone', ['ok', 'sad', 'meh'], 'e2');
    const p = createTable(a, pub, 'p', 'p');
    const id = addColumn(a, p, { name: 'id', type: 'integer', id: 'id' });
    addColumn(a, p, { name: 'k', type: 'text', default: { expr: D }, id: 'k' });
    setPartitionBy(a, p, {
      strategy: 'range',
      keys: [{ column: id, expr: null, opclass: null, collation: null }],
    });
    createPartition(a, p, 'p1', 'FOR VALUES FROM (0) TO (100)', 'p1');

    const b = structuredClone(a);
    detachPartition(b, 'p1');
    setName(b, 'e1', 'tone');
    setName(b, 'e2', 'mood');

    const s = sqls(a, b);
    const detachAt = at(s, 'ALTER TABLE public.p DETACH PARTITION public.p1');
    const lastRename = s.findLastIndex((x) => x.startsWith('ALTER TYPE'));
    expect(lastRename).toBeGreaterThanOrEqual(0);
    const dropDef = at(s, 'ALTER TABLE public.p1 ALTER COLUMN k DROP DEFAULT');
    const setDef = at(s, `ALTER TABLE public.p1 ALTER COLUMN k SET DEFAULT ${D}`);
    expect(detachAt).toBeLessThan(dropDef);
    expect(lastRename).toBeLessThan(dropDef);
    expect(dropDef).toBeLessThan(setDef);
  });

  test('早期不透明对象（函数签名）依赖的枚举被删掉重建：明确报错，不在执行时才失败', () => {
    const a = base();
    a.objects.f = {
      id: 'f',
      kind: 'opaque',
      objType: 'function',
      parent: 'pub',
      name: 'f(public.mood)',
      ddl: [
        'CREATE OR REPLACE FUNCTION public.f(x public.mood) RETURNS integer LANGUAGE sql IMMUTABLE AS $$select 1$$',
      ],
      drop: 'DROP FUNCTION public.f(public.mood)',
      deps: ['e1'],
      order: 1,
      comment: null,
    };
    const b = structuredClone(a);
    delete b.objects.e1;
    createEnum(b, 'pub', 'mood', ['ok', 'sad'], 'e9');
    (b.objects.f as Opaque).deps = ['e9'];
    expect(() => plan(a, b)).toThrow(/函数 f\(public\.mood\) 依赖的枚举 public\.mood/);
    // 只改名不受影响
    const c = structuredClone(a);
    renameEnum(c, 'e1', 'feeling');
    expect(sqls(a, c)).toEqual(['ALTER TYPE public.mood RENAME TO feeling']);
  });
});

describe('早期不透明对象依赖被删或重建枚举时的规划规则', () => {
  const withEnumAndOpaque = (opaque: Opaque) => {
    const m = emptyModel();
    const pub = createSchema(m, 'public', 'pub');
    createEnum(m, pub, 'gone', ['x', 'y'], 'e_gone');
    m.objects[opaque.id] = opaque;
    return m;
  };

  test('domain 依赖被删枚举：改成不依赖该枚举或一并删除时允许，未改仍依赖时报错', () => {
    const domainObj: Opaque = {
      id: 'd1',
      kind: 'opaque',
      objType: 'domain',
      parent: 'pub',
      name: 'd',
      ddl: ['CREATE DOMAIN public.d AS public.gone'],
      drop: 'DROP DOMAIN public.d',
      deps: ['e_gone'],
      order: 1,
      comment: null,
    };
    const m1 = withEnumAndOpaque(domainObj);

    // 1) 域重定义为不再依赖该枚举（AS text）+ 同版本删除枚举：允许，P8b 删建域早于 P14 删枚举
    const redefinedAway = structuredClone(m1);
    delete redefinedAway.objects.e_gone;
    (redefinedAway.objects.d1 as Opaque).ddl = ['CREATE DOMAIN public.d AS text'];
    (redefinedAway.objects.d1 as Opaque).deps = [];
    const up = sqls(m1, redefinedAway);
    expect(at(up, 'DROP DOMAIN public.d')).toBeLessThan(at(up, 'CREATE DOMAIN public.d AS text'));
    expect(at(up, 'CREATE DOMAIN public.d AS text')).toBeLessThan(at(up, 'DROP TYPE public.gone'));
    const down = sqls(redefinedAway, m1);
    expect(at(down, "CREATE TYPE public.gone AS ENUM ('x', 'y')")).toBeLessThan(
      at(down, 'DROP DOMAIN public.d'),
    );
    expect(at(down, 'DROP DOMAIN public.d')).toBeLessThan(at(down, 'CREATE DOMAIN public.d AS public.gone'));

    // 2) 域与枚举同版本一并删除：允许，先删域再删枚举
    const bothDropped = structuredClone(m1);
    delete bothDropped.objects.e_gone;
    delete bothDropped.objects.d1;
    const dropSqls = sqls(m1, bothDropped);
    expect(at(dropSqls, 'DROP DOMAIN public.d')).toBeLessThan(at(dropSqls, 'DROP TYPE public.gone'));

    // 3) 域未改动（仍依赖被删枚举）：报错
    const unchanged = structuredClone(m1);
    delete unchanged.objects.e_gone;
    expect(() => plan(m1, unchanged)).toThrow(PlanError);
    expect(() => plan(m1, unchanged)).toThrow(/域 d 依赖的枚举 public\.gone/);

    // 4) 枚举被删后重建同名枚举，域也改写为继续依赖新枚举：报错
    const recreatedStillDep = structuredClone(m1);
    delete recreatedStillDep.objects.e_gone;
    createEnum(recreatedStillDep, 'pub', 'gone', ['x', 'y'], 'e_new');
    (recreatedStillDep.objects.d1 as Opaque).ddl = ['CREATE DOMAIN public.d AS public.gone NOT NULL'];
    (recreatedStillDep.objects.d1 as Opaque).deps = ['e_new'];
    expect(() => plan(m1, recreatedStillDep)).toThrow(PlanError);
    expect(() => plan(m1, recreatedStillDep)).toThrow(/域 d 依赖的枚举 public\.gone/);

    // 5) 枚举被删后重建同名枚举，但域改为不再依赖它（AS text）：允许
    const recreatedRedefinedAway = structuredClone(recreatedStillDep);
    (recreatedRedefinedAway.objects.d1 as Opaque).ddl = ['CREATE DOMAIN public.d AS text'];
    (recreatedRedefinedAway.objects.d1 as Opaque).deps = [];
    const upRec = sqls(m1, recreatedRedefinedAway);
    expect(at(upRec, 'DROP DOMAIN public.d')).toBeLessThan(at(upRec, 'CREATE DOMAIN public.d AS text'));
    expect(at(upRec, 'CREATE DOMAIN public.d AS text')).toBeLessThan(
      at(upRec, 'DROP TYPE public._dowel_tmp_1'),
    );

    // 6) 枚举原地重建（重排值）：即使域重定义或删除，仍报错（P8 在 P8b / P14 之前删旧类型）
    const rebuiltAway = structuredClone(m1);
    (rebuiltAway.objects.e_gone as Enum).values = ['y', 'x'];
    (rebuiltAway.objects.d1 as Opaque).ddl = ['CREATE DOMAIN public.d AS text'];
    (rebuiltAway.objects.d1 as Opaque).deps = [];
    expect(() => plan(m1, rebuiltAway)).toThrow(PlanError);
    const rebuiltDropped = structuredClone(m1);
    (rebuiltDropped.objects.e_gone as Enum).values = ['y', 'x'];
    delete rebuiltDropped.objects.d1;
    expect(() => plan(m1, rebuiltDropped)).toThrow(PlanError);
  });

  test('复合类型（type）依赖被删枚举：改成不依赖该枚举或一并删除时允许，未改仍依赖时报错', () => {
    const compObj: Opaque = {
      id: 't1',
      kind: 'opaque',
      objType: 'type',
      parent: 'pub',
      name: 'c',
      ddl: ['CREATE TYPE public.c AS (a public.gone, b integer)'],
      drop: 'DROP TYPE public.c',
      deps: ['e_gone'],
      order: 1,
      comment: null,
    };
    const m1 = withEnumAndOpaque(compObj);

    const redefinedAway = structuredClone(m1);
    delete redefinedAway.objects.e_gone;
    (redefinedAway.objects.t1 as Opaque).ddl = ['CREATE TYPE public.c AS (a text, b integer)'];
    (redefinedAway.objects.t1 as Opaque).deps = [];
    const up = sqls(m1, redefinedAway);
    expect(at(up, 'DROP TYPE public.c')).toBeLessThan(at(up, 'CREATE TYPE public.c AS (a text, b integer)'));
    expect(at(up, 'CREATE TYPE public.c AS (a text, b integer)')).toBeLessThan(
      at(up, 'DROP TYPE public.gone'),
    );

    const bothDropped = structuredClone(m1);
    delete bothDropped.objects.e_gone;
    delete bothDropped.objects.t1;
    const dropSqls = sqls(m1, bothDropped);
    expect(at(dropSqls, 'DROP TYPE public.c')).toBeLessThan(at(dropSqls, 'DROP TYPE public.gone'));

    const unchanged = structuredClone(m1);
    delete unchanged.objects.e_gone;
    expect(() => plan(m1, unchanged)).toThrow(PlanError);
    expect(() => plan(m1, unchanged)).toThrow(/复合类型 c 依赖的枚举 public\.gone/);
  });

  test('函数签名依赖被删枚举：改成不依赖、拆删建或一并删除时允许，未改或枚举同名重建时报错', () => {
    const fnParam: Opaque = {
      id: 'f1',
      kind: 'opaque',
      objType: 'function',
      parent: 'pub',
      name: 'f(public.gone)',
      ddl: [
        'CREATE OR REPLACE FUNCTION public.f(x public.gone) RETURNS integer LANGUAGE sql IMMUTABLE AS $$select 1$$',
      ],
      drop: 'DROP FUNCTION public.f(public.gone)',
      deps: ['e_gone'],
      order: 1,
      comment: null,
    };
    const mParam = withEnumAndOpaque(fnParam);

    // 1) 同 ID 改参数签名（并更新 name / drop）：先 DROP 旧函数，再 CREATE 新函数，最后 DROP TYPE
    const paramAway = structuredClone(mParam);
    delete paramAway.objects.e_gone;
    (paramAway.objects.f1 as Opaque).name = 'f(text)';
    (paramAway.objects.f1 as Opaque).ddl = [
      'CREATE OR REPLACE FUNCTION public.f(x text) RETURNS integer LANGUAGE sql IMMUTABLE AS $$select 1$$',
    ];
    (paramAway.objects.f1 as Opaque).drop = 'DROP FUNCTION public.f(text)';
    (paramAway.objects.f1 as Opaque).deps = [];
    const upParam = sqls(mParam, paramAway);
    expect(at(upParam, 'DROP FUNCTION public.f(public.gone)')).toBeLessThan(
      at(
        upParam,
        'CREATE OR REPLACE FUNCTION public.f(x text) RETURNS integer LANGUAGE sql IMMUTABLE AS $$select 1$$',
      ),
    );
    expect(
      at(
        upParam,
        'CREATE OR REPLACE FUNCTION public.f(x text) RETURNS integer LANGUAGE sql IMMUTABLE AS $$select 1$$',
      ),
    ).toBeLessThan(at(upParam, 'DROP TYPE public.gone'));
    const downParam = sqls(paramAway, mParam);
    expect(at(downParam, "CREATE TYPE public.gone AS ENUM ('x', 'y')")).toBeLessThan(
      at(downParam, 'DROP FUNCTION public.f(text)'),
    );
    expect(at(downParam, 'DROP FUNCTION public.f(text)')).toBeLessThan(
      at(
        downParam,
        'CREATE OR REPLACE FUNCTION public.f(x public.gone) RETURNS integer LANGUAGE sql IMMUTABLE AS $$select 1$$',
      ),
    );

    // 2) 同 ID 改返回类型（name / drop 不变，RETURNS 从 public.gone 改为 text）
    const fnRet: Opaque = {
      id: 'f_ret',
      kind: 'opaque',
      objType: 'function',
      parent: 'pub',
      name: 'f_ret(integer)',
      ddl: [
        "CREATE OR REPLACE FUNCTION public.f_ret(x integer) RETURNS public.gone LANGUAGE sql IMMUTABLE AS $$select 'x'::public.gone$$",
      ],
      drop: 'DROP FUNCTION public.f_ret(integer)',
      deps: ['e_gone'],
      order: 1,
      comment: null,
    };
    const mRet = withEnumAndOpaque(fnRet);
    const retAway = structuredClone(mRet);
    delete retAway.objects.e_gone;
    (retAway.objects.f_ret as Opaque).ddl = [
      "CREATE OR REPLACE FUNCTION public.f_ret(x integer) RETURNS text LANGUAGE sql IMMUTABLE AS $$select 'x'::text$$",
    ];
    (retAway.objects.f_ret as Opaque).deps = [];
    const upRet = sqls(mRet, retAway);
    expect(at(upRet, 'DROP FUNCTION public.f_ret(integer)')).toBeLessThan(
      at(
        upRet,
        "CREATE OR REPLACE FUNCTION public.f_ret(x integer) RETURNS text LANGUAGE sql IMMUTABLE AS $$select 'x'::text$$",
      ),
    );
    expect(
      at(
        upRet,
        "CREATE OR REPLACE FUNCTION public.f_ret(x integer) RETURNS text LANGUAGE sql IMMUTABLE AS $$select 'x'::text$$",
      ),
    ).toBeLessThan(at(upRet, 'DROP TYPE public.gone'));

    // 3) 仅改函数体、签名不变时不发 DROP FUNCTION
    const bodyOnly = structuredClone(mParam);
    delete bodyOnly.objects.e_gone;
    const mBody0 = structuredClone(mParam);
    (mBody0.objects.f1 as Opaque).deps = [];
    const mBody1 = structuredClone(mBody0);
    (mBody1.objects.f1 as Opaque).ddl = [
      'CREATE OR REPLACE FUNCTION public.f(x public.gone) RETURNS integer LANGUAGE sql IMMUTABLE AS $$select 2$$',
    ];
    expect(sqls(mBody0, mBody1)).toEqual([
      'CREATE OR REPLACE FUNCTION public.f(x public.gone) RETURNS integer LANGUAGE sql IMMUTABLE AS $$select 2$$',
    ]);

    // 4) 不同 ID（删 f(public.gone) + 新建 f(text)）：允许，先 DROP FUNCTION 再 DROP TYPE
    const diffIds = structuredClone(mParam);
    delete diffIds.objects.e_gone;
    delete diffIds.objects.f1;
    diffIds.objects.f2 = {
      id: 'f2',
      kind: 'opaque',
      objType: 'function',
      parent: 'pub',
      name: 'f(text)',
      ddl: [
        'CREATE OR REPLACE FUNCTION public.f(x text) RETURNS integer LANGUAGE sql IMMUTABLE AS $$select 1$$',
      ],
      drop: 'DROP FUNCTION public.f(text)',
      deps: [],
      order: 1,
      comment: null,
    };
    const upDiffIds = sqls(mParam, diffIds);
    expect(at(upDiffIds, 'DROP FUNCTION public.f(public.gone)')).toBeLessThan(
      at(upDiffIds, 'DROP TYPE public.gone'),
    );

    // 5) 函数与枚举一并删除：允许，先 DROP FUNCTION 再 DROP TYPE
    const bothDropped = structuredClone(mParam);
    delete bothDropped.objects.e_gone;
    delete bothDropped.objects.f1;
    const dropSqls = sqls(mParam, bothDropped);
    expect(at(dropSqls, 'DROP FUNCTION public.f(public.gone)')).toBeLessThan(
      at(dropSqls, 'DROP TYPE public.gone'),
    );

    // 6) 函数未改动（仍依赖被删枚举）：报错
    const unchanged = structuredClone(mParam);
    delete unchanged.objects.e_gone;
    expect(() => plan(mParam, unchanged)).toThrow(PlanError);
    expect(() => plan(mParam, unchanged)).toThrow(/函数 f\(public\.gone\) 依赖的枚举 public\.gone/);

    // 7) 枚举被删并重建同名枚举时，即使函数被删或改走，仍报错（P6 改临时名会破坏静态 DROP FUNCTION 签名）
    const recreatedDropFn = structuredClone(mParam);
    delete recreatedDropFn.objects.e_gone;
    delete recreatedDropFn.objects.f1;
    createEnum(recreatedDropFn, 'pub', 'gone', ['x', 'y'], 'e_new');
    expect(() => plan(mParam, recreatedDropFn)).toThrow(PlanError);

    const recreatedRedefFn = structuredClone(mParam);
    delete recreatedRedefFn.objects.e_gone;
    createEnum(recreatedRedefFn, 'pub', 'gone', ['x', 'y'], 'e_new');
    (recreatedRedefFn.objects.f1 as Opaque).name = 'f(text)';
    (recreatedRedefFn.objects.f1 as Opaque).ddl = [
      'CREATE OR REPLACE FUNCTION public.f(x text) RETURNS integer LANGUAGE sql IMMUTABLE AS $$select 1$$',
    ];
    (recreatedRedefFn.objects.f1 as Opaque).drop = 'DROP FUNCTION public.f(text)';
    (recreatedRedefFn.objects.f1 as Opaque).deps = [];
    expect(() => plan(mParam, recreatedRedefFn)).toThrow(PlanError);
  });
});

describe('P8b 早期不透明对象原地替换与先删后建规则', () => {
  const withOpaque = (objs: Omit<Opaque, 'kind' | 'parent' | 'comment'>[]) => {
    const m = emptyModel();
    createSchema(m, 'public', 'pub');
    for (const o of objs) {
      m.objects[o.id] = { ...o, kind: 'opaque', parent: 'pub', comment: null };
    }
    return m;
  };

  test('函数 / 存储过程仅新增或修改参数默认值、或只改函数体 / 属性时原地 CREATE OR REPLACE，不发 DROP', () => {
    // 1) 修改参数默认值
    const fnBase = withOpaque([
      {
        id: 'f1',
        objType: 'function',
        name: 'f(a integer)',
        ddl: [
          'CREATE OR REPLACE FUNCTION public.f(a integer DEFAULT 5) RETURNS integer LANGUAGE sql IMMUTABLE AS $function$select a$function$',
        ],
        drop: 'DROP FUNCTION public.f(a integer)',
        deps: [],
        order: 1,
      },
    ]);
    const fnChangedDef = structuredClone(fnBase);
    const changedDefDdl =
      'CREATE OR REPLACE FUNCTION public.f(a integer DEFAULT 7) RETURNS integer LANGUAGE sql IMMUTABLE AS $function$select a$function$';
    (fnChangedDef.objects.f1 as Opaque).ddl = [changedDefDdl];
    expect(sqls(fnBase, fnChangedDef)).toEqual([changedDefDdl]);

    // 2) 新增参数默认值（无默认 → 有默认）
    const fnNoDef = structuredClone(fnBase);
    (fnNoDef.objects.f1 as Opaque).ddl = [
      'CREATE OR REPLACE FUNCTION public.f(a integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $function$select a$function$',
    ];
    const fnAddedDef = structuredClone(fnBase);
    const addedDefDdl =
      'CREATE OR REPLACE FUNCTION public.f(a integer DEFAULT 5) RETURNS integer LANGUAGE sql IMMUTABLE AS $function$select a$function$';
    (fnAddedDef.objects.f1 as Opaque).ddl = [addedDefDdl];
    expect(sqls(fnNoDef, fnAddedDef)).toEqual([addedDefDdl]);

    // 3) 复杂默认值（= 与 DEFAULT 混用、逗号、嵌套括号、数组方括号、字符串字面量、类型强转、VARIADIC、RETURNS TABLE）
    const complex1 = withOpaque([
      {
        id: 'f1',
        objType: 'function',
        name: 'f(a integer, b text, c integer, VARIADIC d integer[])',
        ddl: [
          "CREATE OR REPLACE FUNCTION public.f(a integer = 5, b text DEFAULT 'a, b) = ''c'''::text, c integer DEFAULT coalesce(1, (2 + 3)), VARIADIC d integer[] DEFAULT ARRAY[1, 2]) RETURNS TABLE(x integer, y text) LANGUAGE sql AS $$select a, b$$",
        ],
        drop: 'DROP FUNCTION public.f(a integer, b text, c integer, VARIADIC d integer[])',
        deps: [],
        order: 1,
      },
    ]);
    const complex2 = structuredClone(complex1);
    const complex2Ddl =
      'CREATE OR REPLACE FUNCTION public.f(a integer DEFAULT 9, b text DEFAULT $$x, y)$$, c integer DEFAULT 0, VARIADIC d integer[] DEFAULT ARRAY[3, 4]) RETURNS TABLE(x integer, y text) LANGUAGE sql AS $$select a, b$$';
    (complex2.objects.f1 as Opaque).ddl = [complex2Ddl];
    expect(sqls(complex1, complex2)).toEqual([complex2Ddl]);

    // 4) INOUT / OUT 参数上的默认值变更
    const inout1 = withOpaque([
      {
        id: 'f1',
        objType: 'function',
        name: 'f(INOUT a integer, OUT b text)',
        ddl: [
          "CREATE OR REPLACE FUNCTION public.f(INOUT a integer DEFAULT 1, OUT b text) RETURNS record LANGUAGE sql AS $$select a, 'ok'::text$$",
        ],
        drop: 'DROP FUNCTION public.f(INOUT a integer, OUT b text)',
        deps: [],
        order: 1,
      },
    ]);
    const inout2 = structuredClone(inout1);
    const inout2Ddl =
      "CREATE OR REPLACE FUNCTION public.f(INOUT a integer DEFAULT 2, OUT b text) RETURNS record LANGUAGE sql AS $$select a, 'ok'::text$$";
    (inout2.objects.f1 as Opaque).ddl = [inout2Ddl];
    expect(sqls(inout1, inout2)).toEqual([inout2Ddl]);

    // 5) 存储过程参数默认值变更
    const proc1 = withOpaque([
      {
        id: 'p1',
        objType: 'procedure',
        name: 'p(IN a integer)',
        ddl: ['CREATE OR REPLACE PROCEDURE public.p(IN a integer DEFAULT 5) LANGUAGE sql AS $$select 1$$'],
        drop: 'DROP PROCEDURE public.p(IN a integer)',
        deps: [],
        order: 1,
      },
    ]);
    const proc2 = structuredClone(proc1);
    const proc2Ddl =
      'CREATE OR REPLACE PROCEDURE public.p(IN a integer DEFAULT 7) LANGUAGE sql AS $$select 1$$';
    (proc2.objects.p1 as Opaque).ddl = [proc2Ddl];
    expect(sqls(proc1, proc2)).toEqual([proc2Ddl]);

    // 6) 仅改函数体或属性（VOLATILE → IMMUTABLE STRICT）
    const opt1 = withOpaque([
      {
        id: 'f1',
        objType: 'function',
        name: 'f(a integer)',
        ddl: [
          'CREATE OR REPLACE FUNCTION public.f(a integer DEFAULT 5) RETURNS integer LANGUAGE sql VOLATILE AS $$select a$$',
        ],
        drop: 'DROP FUNCTION public.f(a integer)',
        deps: [],
        order: 1,
      },
    ]);
    const opt2 = structuredClone(opt1);
    const opt2Ddl =
      'CREATE OR REPLACE FUNCTION public.f(a integer DEFAULT 5) RETURNS integer LANGUAGE sql IMMUTABLE STRICT AS $$select a + 1$$';
    (opt2.objects.f1 as Opaque).ddl = [opt2Ddl];
    expect(sqls(opt1, opt2)).toEqual([opt2Ddl]);
  });

  test('函数 / 存储过程移除参数默认值，或变更参数名 / 模式 / 类型 / 返回类型时先 DROP 再 CREATE OR REPLACE', () => {
    // 1) 函数移除参数默认值
    const fnWithDef = withOpaque([
      {
        id: 'f1',
        objType: 'function',
        name: 'f(a integer)',
        ddl: [
          'CREATE OR REPLACE FUNCTION public.f(a integer DEFAULT 5) RETURNS integer LANGUAGE sql IMMUTABLE AS $function$select a$function$',
        ],
        drop: 'DROP FUNCTION public.f(a integer)',
        deps: [],
        order: 1,
      },
    ]);
    const fnRemovedDef = structuredClone(fnWithDef);
    const fnRemovedDefDdl =
      'CREATE OR REPLACE FUNCTION public.f(a integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $function$select a$function$';
    (fnRemovedDef.objects.f1 as Opaque).ddl = [fnRemovedDefDdl];
    const fnRemSql = sqls(fnWithDef, fnRemovedDef);
    expect(at(fnRemSql, 'DROP FUNCTION public.f(a integer)')).toBeLessThan(at(fnRemSql, fnRemovedDefDdl));

    // 2) 存储过程移除参数默认值
    const procWithDef = withOpaque([
      {
        id: 'p1',
        objType: 'procedure',
        name: 'p(IN a integer)',
        ddl: ['CREATE OR REPLACE PROCEDURE public.p(IN a integer DEFAULT 5) LANGUAGE sql AS $$select 1$$'],
        drop: 'DROP PROCEDURE public.p(IN a integer)',
        deps: [],
        order: 1,
      },
    ]);
    const procRemovedDef = structuredClone(procWithDef);
    const procRemovedDefDdl =
      'CREATE OR REPLACE PROCEDURE public.p(IN a integer) LANGUAGE sql AS $$select 1$$';
    (procRemovedDef.objects.p1 as Opaque).ddl = [procRemovedDefDdl];
    const procRemSql = sqls(procWithDef, procRemovedDef);
    expect(at(procRemSql, 'DROP PROCEDURE public.p(IN a integer)')).toBeLessThan(
      at(procRemSql, procRemovedDefDdl),
    );

    // 3) 同 ID 修改参数名
    const fnRenamedParam = structuredClone(fnWithDef);
    const fnRenamedParamDdl =
      'CREATE OR REPLACE FUNCTION public.f(b integer DEFAULT 5) RETURNS integer LANGUAGE sql IMMUTABLE AS $function$select b$function$';
    (fnRenamedParam.objects.f1 as Opaque).name = 'f(b integer)';
    (fnRenamedParam.objects.f1 as Opaque).ddl = [fnRenamedParamDdl];
    (fnRenamedParam.objects.f1 as Opaque).drop = 'DROP FUNCTION public.f(b integer)';
    const renameParamSql = sqls(fnWithDef, fnRenamedParam);
    expect(at(renameParamSql, 'DROP FUNCTION public.f(a integer)')).toBeLessThan(
      at(renameParamSql, fnRenamedParamDdl),
    );

    // 4) 修改参数模式（INOUT → OUT）
    const mode1 = withOpaque([
      {
        id: 'f1',
        objType: 'function',
        name: 'f(INOUT a integer, OUT b text)',
        ddl: [
          "CREATE OR REPLACE FUNCTION public.f(INOUT a integer, OUT b text) RETURNS record LANGUAGE sql AS $$select a, 'ok'::text$$",
        ],
        drop: 'DROP FUNCTION public.f(INOUT a integer, OUT b text)',
        deps: [],
        order: 1,
      },
    ]);
    const mode2 = structuredClone(mode1);
    const mode2Ddl =
      "CREATE OR REPLACE FUNCTION public.f(OUT a integer, OUT b text) RETURNS record LANGUAGE sql AS $$select 1, 'ok'::text$$";
    (mode2.objects.f1 as Opaque).name = 'f(OUT a integer, OUT b text)';
    (mode2.objects.f1 as Opaque).ddl = [mode2Ddl];
    (mode2.objects.f1 as Opaque).drop = 'DROP FUNCTION public.f(OUT a integer, OUT b text)';
    const modeSql = sqls(mode1, mode2);
    expect(at(modeSql, 'DROP FUNCTION public.f(INOUT a integer, OUT b text)')).toBeLessThan(
      at(modeSql, mode2Ddl),
    );

    // 5) 修改参数类型
    const fnTypeChanged = structuredClone(fnRemovedDef);
    const fnTypeChangedDdl =
      'CREATE OR REPLACE FUNCTION public.f(a text) RETURNS integer LANGUAGE sql IMMUTABLE AS $function$select 1$function$';
    (fnTypeChanged.objects.f1 as Opaque).name = 'f(a text)';
    (fnTypeChanged.objects.f1 as Opaque).ddl = [fnTypeChangedDdl];
    (fnTypeChanged.objects.f1 as Opaque).drop = 'DROP FUNCTION public.f(a text)';
    const typeSql = sqls(fnRemovedDef, fnTypeChanged);
    expect(at(typeSql, 'DROP FUNCTION public.f(a integer)')).toBeLessThan(at(typeSql, fnTypeChangedDdl));

    // 6) 修改返回类型（普通类型与 RETURNS TABLE 列名变化）
    const fnRetChanged = structuredClone(fnRemovedDef);
    const fnRetChangedDdl =
      'CREATE OR REPLACE FUNCTION public.f(a integer) RETURNS text LANGUAGE sql IMMUTABLE AS $function$select a::text$function$';
    (fnRetChanged.objects.f1 as Opaque).ddl = [fnRetChangedDdl];
    const retSql = sqls(fnRemovedDef, fnRetChanged);
    expect(at(retSql, 'DROP FUNCTION public.f(a integer)')).toBeLessThan(at(retSql, fnRetChangedDdl));

    const tab1 = withOpaque([
      {
        id: 'f1',
        objType: 'function',
        name: 'f(a integer)',
        ddl: [
          "CREATE OR REPLACE FUNCTION public.f(a integer) RETURNS TABLE(x integer, y text) LANGUAGE sql AS $$select a, 'hi'::text$$",
        ],
        drop: 'DROP FUNCTION public.f(a integer)',
        deps: [],
        order: 1,
      },
    ]);
    const tab2 = structuredClone(tab1);
    const tab2Ddl =
      "CREATE OR REPLACE FUNCTION public.f(a integer) RETURNS TABLE(x integer, z text) LANGUAGE sql AS $$select a, 'hi'::text$$";
    (tab2.objects.f1 as Opaque).ddl = [tab2Ddl];
    const tabSql = sqls(tab1, tab2);
    expect(at(tabSql, 'DROP FUNCTION public.f(a integer)')).toBeLessThan(at(tabSql, tab2Ddl));
  });

  test('嵌套域同时修改时按逆拓扑顺序删除、按正拓扑顺序重建', () => {
    const m1 = withOpaque([
      {
        id: 'd1',
        objType: 'domain',
        name: 'd1',
        ddl: ['CREATE DOMAIN public.d1 AS integer'],
        drop: 'DROP DOMAIN public.d1',
        deps: [],
        order: 1,
      },
      {
        id: 'd2',
        objType: 'domain',
        name: 'd2',
        ddl: ['CREATE DOMAIN public.d2 AS public.d1'],
        drop: 'DROP DOMAIN public.d2',
        deps: ['d1'],
        order: 2,
      },
    ]);
    const m2 = structuredClone(m1);
    const d1NewDdl = 'CREATE DOMAIN public.d1 AS integer CHECK (VALUE > 0)';
    const d2NewDdl = 'CREATE DOMAIN public.d2 AS public.d1 CHECK (VALUE < 100)';
    (m2.objects.d1 as Opaque).ddl = [d1NewDdl];
    (m2.objects.d2 as Opaque).ddl = [d2NewDdl];

    const up = sqls(m1, m2);
    expect(at(up, 'DROP DOMAIN public.d2')).toBeLessThan(at(up, 'DROP DOMAIN public.d1'));
    expect(at(up, 'DROP DOMAIN public.d1')).toBeLessThan(at(up, d1NewDdl));
    expect(at(up, d1NewDdl)).toBeLessThan(at(up, d2NewDdl));

    const down = sqls(m2, m1);
    expect(at(down, 'DROP DOMAIN public.d2')).toBeLessThan(at(down, 'DROP DOMAIN public.d1'));
    expect(at(down, 'DROP DOMAIN public.d1')).toBeLessThan(at(down, 'CREATE DOMAIN public.d1 AS integer'));
    expect(at(down, 'CREATE DOMAIN public.d1 AS integer')).toBeLessThan(
      at(down, 'CREATE DOMAIN public.d2 AS public.d1'),
    );
  });

  test('聚合函数 STYPE 变化时先 DROP 再 CREATE OR REPLACE；仅改 INITCOND 时原地替换', () => {
    const m1 = withOpaque([
      {
        id: 'agg1',
        objType: 'aggregate',
        name: 'my_agg(integer)',
        ddl: ['CREATE OR REPLACE AGGREGATE public.my_agg(integer) (SFUNC = int4pl, STYPE = integer)'],
        drop: 'DROP AGGREGATE public.my_agg(integer)',
        deps: [],
        order: 1,
      },
    ]);
    const m2 = structuredClone(m1);
    const m2Ddl = 'CREATE OR REPLACE AGGREGATE public.my_agg(integer) (SFUNC = int8_sum, STYPE = bigint)';
    (m2.objects.agg1 as Opaque).ddl = [m2Ddl];
    const s = sqls(m1, m2);
    expect(at(s, 'DROP AGGREGATE public.my_agg(integer)')).toBeLessThan(at(s, m2Ddl));

    const m3 = structuredClone(m1);
    const m3Ddl =
      "CREATE OR REPLACE AGGREGATE public.my_agg(integer) (SFUNC = int4pl, STYPE = integer, INITCOND = '0')";
    (m3.objects.agg1 as Opaque).ddl = [m3Ddl];
    expect(sqls(m1, m3)).toEqual([m3Ddl]);
  });
});

describe('Issue #183：视图同时引用两个对调 / 轮换枚举或 schema 时的重建与改名跟随', () => {
  test('视图同时引用两个对调枚举（deps 集合不变）：直接对调重建视图及下游视图；3 步 renameEnum 对调仅改名不重建', () => {
    const a = base();
    a.objects.v = {
      id: 'v',
      kind: 'opaque',
      objType: 'view',
      parent: 'pub',
      name: 'v',
      ddl: [`CREATE VIEW public.v AS SELECT 'ok'::public.mood AS x, 'ok'::public.tone AS y`],
      drop: 'DROP VIEW public.v',
      deps: ['e1', 'e2'],
      order: 1,
      comment: null,
    };
    a.objects.v2 = {
      id: 'v2',
      kind: 'opaque',
      objType: 'view',
      parent: 'pub',
      name: 'v2',
      ddl: [`CREATE VIEW public.v2 AS SELECT x, y FROM public.v`],
      drop: 'DROP VIEW public.v2',
      deps: ['v'],
      order: 2,
      comment: null,
    };

    // 1) 直接对调枚举名（v.ddl 与 v.deps 集合均不变）：必须按逆拓扑先删 v2/v，对调枚举后再重建 v/v2
    const directSwap = structuredClone(a);
    setName(directSwap, 'e1', 'tone');
    setName(directSwap, 'e2', 'mood');
    const up = sqls(a, directSwap);
    const firstRename = up.findIndex((x) => x.startsWith('ALTER TYPE'));
    const lastRename = up.findLastIndex((x) => x.startsWith('ALTER TYPE'));
    expect(firstRename).toBeGreaterThanOrEqual(0);
    expect(at(up, 'DROP VIEW public.v2')).toBeLessThan(at(up, 'DROP VIEW public.v'));
    expect(at(up, 'DROP VIEW public.v')).toBeLessThan(firstRename);
    expect(
      at(up, `CREATE VIEW public.v AS SELECT 'ok'::public.mood AS x, 'ok'::public.tone AS y`),
    ).toBeGreaterThan(lastRename);
    expect(at(up, `CREATE VIEW public.v2 AS SELECT x, y FROM public.v`)).toBeGreaterThan(
      at(up, `CREATE VIEW public.v AS SELECT 'ok'::public.mood AS x, 'ok'::public.tone AS y`),
    );
    // 反向迁移同样重建
    const down = sqls(directSwap, a);
    expect(at(down, 'DROP VIEW public.v')).toBeLessThan(down.findIndex((x) => x.startsWith('ALTER TYPE')));
    expect(
      at(down, `CREATE VIEW public.v AS SELECT 'ok'::public.mood AS x, 'ok'::public.tone AS y`),
    ).toBeGreaterThan(down.findLastIndex((x) => x.startsWith('ALTER TYPE')));

    // 2) 通过 3 步 renameEnum 对调（视图跟随原枚举 OID）：DDL 自动改写，规划器仅发 ALTER TYPE，绝不重建视图
    const renameSwap = structuredClone(a);
    renameEnum(renameSwap, 'e1', 'tmp_enum');
    renameEnum(renameSwap, 'e2', 'mood');
    renameEnum(renameSwap, 'e1', 'tone');
    expect((renameSwap.objects.v as Opaque).ddl).toEqual([
      `CREATE VIEW public.v AS SELECT 'ok'::public.tone AS x, 'ok'::public.mood AS y`,
    ]);
    const followUp = sqls(a, renameSwap);
    expect(followUp.length).toBeGreaterThan(0);
    expect(followUp.every((x) => x.startsWith('ALTER TYPE'))).toBe(true);
    const followDown = sqls(renameSwap, a);
    expect(followDown.length).toBeGreaterThan(0);
    expect(followDown.every((x) => x.startsWith('ALTER TYPE'))).toBe(true);

    // 3) 单次 renameEnum：视图 DDL 改写且规划器仅发单条 ALTER TYPE
    const singleRename = structuredClone(a);
    renameEnum(singleRename, 'e1', 'feeling');
    expect((singleRename.objects.v as Opaque).ddl).toEqual([
      `CREATE VIEW public.v AS SELECT 'ok'::public.feeling AS x, 'ok'::public.tone AS y`,
    ]);
    expect(sqls(a, singleRename)).toEqual(['ALTER TYPE public.mood RENAME TO feeling']);
    expect(sqls(singleRename, a)).toEqual(['ALTER TYPE public.feeling RENAME TO mood']);
  });

  test('三方枚举轮换与双 schema 对调（含表别名防误伤）：直接对调/轮换重建视图，renameEnum/renameSchema 跟随仅改名', () => {
    // 1) 三方枚举轮换
    const m = emptyModel();
    const pub = createSchema(m, 'public', 'pub');
    createEnum(m, pub, 'mood', ['ok'], 'e1');
    createEnum(m, pub, 'tone', ['ok'], 'e2');
    createEnum(m, pub, 'hue', ['ok'], 'e3');
    m.objects.v = {
      id: 'v',
      kind: 'opaque',
      objType: 'view',
      parent: 'pub',
      name: 'v',
      ddl: [
        `CREATE VIEW public.v AS SELECT 'ok'::public.mood AS x, 'ok'::public.tone AS y, 'ok'::public.hue AS z`,
      ],
      drop: 'DROP VIEW public.v',
      deps: ['e1', 'e2', 'e3'],
      order: 1,
      comment: null,
    };
    const directRot = structuredClone(m);
    setName(directRot, 'e1', 'tone');
    setName(directRot, 'e2', 'hue');
    setName(directRot, 'e3', 'mood');
    const rotSql = sqls(m, directRot);
    expect(at(rotSql, 'DROP VIEW public.v')).toBeLessThan(
      rotSql.findIndex((x) => x.startsWith('ALTER TYPE')),
    );
    expect(at(rotSql, (m.objects.v as Opaque).ddl[0]!)).toBeGreaterThan(
      rotSql.findLastIndex((x) => x.startsWith('ALTER TYPE')),
    );

    const renameRot = structuredClone(m);
    renameEnum(renameRot, 'e1', 'tmp_e');
    renameEnum(renameRot, 'e3', 'mood');
    renameEnum(renameRot, 'e2', 'hue');
    renameEnum(renameRot, 'e1', 'tone');
    expect(sqls(m, renameRot).every((x) => x.startsWith('ALTER TYPE'))).toBe(true);

    // 2) 双 schema 对调（视图在 public 下引用 a.mood 与 b.mood，且包含表别名 a.id）
    const sm = emptyModel();
    const sPub = createSchema(sm, 'public', 'pub');
    const sa = createSchema(sm, 'a', 'sa');
    const sb = createSchema(sm, 'b', 'sb');
    createEnum(sm, sa, 'mood', ['ok'], 'ea');
    createEnum(sm, sb, 'mood', ['ok'], 'eb');
    const t = createTable(sm, sPub, 'users', 't');
    addColumn(sm, t, { name: 'id', type: 'integer', id: 'id' });
    sm.objects.v = {
      id: 'v',
      kind: 'opaque',
      objType: 'view',
      parent: 'pub',
      name: 'v',
      ddl: [`CREATE VIEW public.v AS SELECT a.id, 'ok'::a.mood AS x, 'ok'::b.mood AS y FROM public.users a`],
      drop: 'DROP VIEW public.v',
      deps: ['t', 'id', 'ea', 'eb'],
      order: 1,
      comment: null,
    };

    const directSchemaSwap = structuredClone(sm);
    setName(directSchemaSwap, 'sa', 'b');
    setName(directSchemaSwap, 'sb', 'a');
    const dsSql = sqls(sm, directSchemaSwap);
    expect(at(dsSql, 'DROP VIEW public.v')).toBeLessThan(
      dsSql.findIndex((x) => x.startsWith('ALTER SCHEMA')),
    );
    expect(at(dsSql, (sm.objects.v as Opaque).ddl[0]!)).toBeGreaterThan(
      dsSql.findLastIndex((x) => x.startsWith('ALTER SCHEMA')),
    );

    const renameSchemaSwap = structuredClone(sm);
    renameSchema(renameSchemaSwap, 'sa', 'tmp_s');
    renameSchema(renameSchemaSwap, 'sb', 'a');
    renameSchema(renameSchemaSwap, 'sa', 'b');
    // 表别名 a.id 保持不变，只有枚举限定名跟着 schema 改写
    expect((renameSchemaSwap.objects.v as Opaque).ddl).toEqual([
      `CREATE VIEW public.v AS SELECT a.id, 'ok'::b.mood AS x, 'ok'::a.mood AS y FROM public.users a`,
    ]);
    expect(sqls(sm, renameSchemaSwap).every((x) => x.startsWith('ALTER SCHEMA'))).toBe(true);
    expect(sqls(renameSchemaSwap, sm).every((x) => x.startsWith('ALTER SCHEMA'))).toBe(true);
  });
});

describe('Issue #185（Option A）：早期不透明对象依赖被删/重建早期对象时规划期抛 PlanError', () => {
  const withEarly = (objs: Omit<Opaque, 'kind' | 'parent' | 'comment'>[]) => {
    const m = emptyModel();
    createSchema(m, 'public', 'pub');
    for (const o of objs) m.objects[o.id] = { ...o, kind: 'opaque', parent: 'pub', comment: null };
    return m;
  };

  test('未改动的 function 依赖修改的 domain：up 与 down 均抛明确 PlanError', () => {
    const m1 = withEarly([
      {
        id: 'd1',
        objType: 'domain',
        name: 'd1',
        ddl: ['CREATE DOMAIN public.d1 AS integer'],
        drop: 'DROP DOMAIN public.d1',
        deps: [],
        order: 1,
      },
      {
        id: 'f1',
        objType: 'function',
        name: 'f(public.d1)',
        ddl: [
          'CREATE OR REPLACE FUNCTION public.f(x public.d1) RETURNS integer LANGUAGE sql AS $$select x::int$$',
        ],
        drop: 'DROP FUNCTION public.f(x public.d1)',
        deps: ['d1'],
        order: 2,
      },
    ]);
    const m2 = structuredClone(m1);
    (m2.objects.d1 as Opaque).ddl = ['CREATE DOMAIN public.d1 AS integer CHECK (VALUE > 0)'];

    expect(() => plan(m1, m2)).toThrow(PlanError);
    expect(() => plan(m1, m2)).toThrow(/函数 f\(public\.d1\) 依赖的域 d1.*分两步迁移/);
    expect(() => plan(m2, m1)).toThrow(PlanError);
    expect(() => plan(m2, m1)).toThrow(/函数 f\(public\.d1\) 依赖的域 d1.*分两步迁移/);

    // 两步迁移（先删 f → 改 d1 → 再建 f）均规划成功
    const mid1 = structuredClone(m1);
    delete mid1.objects.f1;
    const mid2 = structuredClone(m2);
    delete mid2.objects.f1;
    expect(sqls(m1, mid1)).toEqual(['DROP FUNCTION public.f(x public.d1)']);
    expect(sqls(mid1, mid2)).toEqual([
      'DROP DOMAIN public.d1',
      'CREATE DOMAIN public.d1 AS integer CHECK (VALUE > 0)',
    ]);
    expect(sqls(mid2, m2)).toEqual([
      'CREATE OR REPLACE FUNCTION public.f(x public.d1) RETURNS integer LANGUAGE sql AS $$select x::int$$',
    ]);
  });

  test('未改动的嵌套域 d2 与传递链 d1 <- d2 <- f：未同步重建任一环即抛 PlanError', () => {
    const m1 = withEarly([
      {
        id: 'd1',
        objType: 'domain',
        name: 'd1',
        ddl: ['CREATE DOMAIN public.d1 AS integer'],
        drop: 'DROP DOMAIN public.d1',
        deps: [],
        order: 1,
      },
      {
        id: 'd2',
        objType: 'domain',
        name: 'd2',
        ddl: ['CREATE DOMAIN public.d2 AS public.d1'],
        drop: 'DROP DOMAIN public.d2',
        deps: ['d1'],
        order: 2,
      },
      {
        id: 'f1',
        objType: 'function',
        name: 'f(public.d2)',
        ddl: [
          'CREATE OR REPLACE FUNCTION public.f(x public.d2) RETURNS integer LANGUAGE sql AS $$select x::int$$',
        ],
        drop: 'DROP FUNCTION public.f(x public.d2)',
        deps: ['d2'],
        order: 3,
      },
    ]);

    // 只改 d1（d2 与 f1 未改）
    const onlyD1 = structuredClone(m1);
    (onlyD1.objects.d1 as Opaque).ddl = ['CREATE DOMAIN public.d1 AS integer CHECK (VALUE > 0)'];
    expect(() => plan(m1, onlyD1)).toThrow(/域 d2 依赖的域 d1/);
    expect(() => plan(onlyD1, m1)).toThrow(/域 d2 依赖的域 d1/);

    // 改 d1 与 d2，但 f1 未改
    const d1AndD2 = structuredClone(onlyD1);
    (d1AndD2.objects.d2 as Opaque).ddl = ['CREATE DOMAIN public.d2 AS public.d1 CHECK (VALUE < 100)'];
    expect(() => plan(m1, d1AndD2)).toThrow(/函数 f\(public\.d2\) 依赖的域 d2/);
    expect(() => plan(d1AndD2, m1)).toThrow(/函数 f\(public\.d2\) 依赖的域 d2/);

    // 删除 d1 且 d2 未改
    const dropD1 = structuredClone(m1);
    delete dropD1.objects.d1;
    expect(() => plan(m1, dropD1)).toThrow(/域 d2 依赖的域 d1/);
  });

  test('未改动的 BEGIN ATOMIC 函数依赖被重建的函数（改返回类型或改参数名）：up 与 down 均抛 PlanError；仅改函数体/默认值原地替换时放行', () => {
    const m1 = withEarly([
      {
        id: 'f1',
        objType: 'function',
        name: 'f(integer)',
        ddl: [
          'CREATE OR REPLACE FUNCTION public.f(a integer DEFAULT 1) RETURNS integer LANGUAGE sql IMMUTABLE AS $$select a$$',
        ],
        drop: 'DROP FUNCTION public.f(a integer)',
        deps: [],
        order: 1,
      },
      {
        id: 'g1',
        objType: 'function',
        name: 'g()',
        ddl: [
          'CREATE OR REPLACE FUNCTION public.g() RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT public.f(2); END',
        ],
        drop: 'DROP FUNCTION public.g()',
        deps: ['f1'],
        order: 2,
      },
    ]);

    // 1) 改参数名（同 ID）→ f1 需先删后建 → g1 未改动应抛 PlanError
    const paramRenamed = structuredClone(m1);
    (paramRenamed.objects.f1 as Opaque).ddl = [
      'CREATE OR REPLACE FUNCTION public.f(b integer DEFAULT 1) RETURNS integer LANGUAGE sql IMMUTABLE AS $$select b$$',
    ];
    (paramRenamed.objects.f1 as Opaque).drop = 'DROP FUNCTION public.f(b integer)';
    expect(() => plan(m1, paramRenamed)).toThrow(/函数 g\(\) 依赖的函数 f\(integer\)/);
    expect(() => plan(paramRenamed, m1)).toThrow(/函数 g\(\) 依赖的函数 f\(integer\)/);

    // 2) 改参数名（不同 ID，命中 #191 P8b 签名匹配先删后建）→ 同样应抛 PlanError
    const diffIdRenamed = structuredClone(m1);
    delete diffIdRenamed.objects.f1;
    diffIdRenamed.objects.f2 = {
      id: 'f2',
      kind: 'opaque',
      objType: 'function',
      parent: 'pub',
      name: 'f(b integer)',
      ddl: [
        'CREATE OR REPLACE FUNCTION public.f(b integer DEFAULT 1) RETURNS integer LANGUAGE sql IMMUTABLE AS $$select b$$',
      ],
      drop: 'DROP FUNCTION public.f(b integer)',
      deps: [],
      order: 1,
      comment: null,
    };
    expect(() => plan(m1, diffIdRenamed)).toThrow(/函数 g\(\) 依赖的函数 f\(integer\)/);

    // 3) 仅改默认值（原地 CREATE OR REPLACE，无需 DROP）→ 正常放行
    const defaultOnly = structuredClone(m1);
    (defaultOnly.objects.f1 as Opaque).ddl = [
      'CREATE OR REPLACE FUNCTION public.f(a integer DEFAULT 9) RETURNS integer LANGUAGE sql IMMUTABLE AS $$select a$$',
    ];
    expect(sqls(m1, defaultOnly)).toEqual([(defaultOnly.objects.f1 as Opaque).ddl[0]!]);

    // 4) 同版本删除 f1 并把 g1 改为不再调用 f1 → 放行（P8b 先替换 g1，P14 再删 f1）
    const detachAndDrop = structuredClone(m1);
    delete detachAndDrop.objects.f1;
    (detachAndDrop.objects.g1 as Opaque).ddl = [
      'CREATE OR REPLACE FUNCTION public.g() RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT 1; END',
    ];
    (detachAndDrop.objects.g1 as Opaque).deps = [];
    const s = sqls(m1, detachAndDrop);
    expect(at(s, (detachAndDrop.objects.g1 as Opaque).ddl[0]!)).toBeLessThan(
      at(s, 'DROP FUNCTION public.f(a integer)'),
    );
  });
});

describe('Issue #191：函数 / 存储过程参数名变更（含不同 ID 与重载）在 P8b 先删后建且 P14 不重复删', () => {
  const withRoutines = (objs: Omit<Opaque, 'kind' | 'parent' | 'comment'>[]) => {
    const m = emptyModel();
    createSchema(m, 'public', 'pub');
    for (const o of objs) m.objects[o.id] = { ...o, kind: 'opaque', parent: 'pub', comment: null };
    return m;
  };

  test('不同 ID 仅改参数名（FUNCTION / PROCEDURE / OUT / INOUT / VARIADIC）：P8b 先删旧例程再建新例程，P14 不再重复 DROP', () => {
    const m1 = withRoutines([
      {
        id: 'f_old',
        objType: 'function',
        name: 'f(a integer)',
        ddl: ['CREATE OR REPLACE FUNCTION public.f(a integer) RETURNS integer LANGUAGE sql AS $$select a$$'],
        drop: 'DROP FUNCTION public.f(a integer)',
        deps: [],
        order: 1,
      },
      {
        id: 'f_text',
        objType: 'function',
        name: 'f(a text)',
        ddl: ['CREATE OR REPLACE FUNCTION public.f(a text) RETURNS text LANGUAGE sql AS $$select a$$'],
        drop: 'DROP FUNCTION public.f(a text)',
        deps: [],
        order: 2,
      },
      {
        id: 'p_old',
        objType: 'procedure',
        name: 'p(IN a integer, OUT b text, INOUT c numeric)',
        ddl: [
          'CREATE OR REPLACE PROCEDURE public.p(IN a integer, OUT b text, INOUT c numeric) LANGUAGE plpgsql AS $$BEGIN END$$',
        ],
        drop: 'DROP PROCEDURE public.p(IN a integer, OUT b text, INOUT c numeric)',
        deps: [],
        order: 3,
      },
    ]);
    const m2 = withRoutines([
      {
        id: 'f_new',
        objType: 'function',
        name: 'f(b integer)',
        ddl: ['CREATE OR REPLACE FUNCTION public.f(b integer) RETURNS integer LANGUAGE sql AS $$select b$$'],
        drop: 'DROP FUNCTION public.f(b integer)',
        deps: [],
        order: 1,
      },
      {
        id: 'f_text',
        objType: 'function',
        name: 'f(a text)',
        ddl: ['CREATE OR REPLACE FUNCTION public.f(a text) RETURNS text LANGUAGE sql AS $$select a$$'],
        drop: 'DROP FUNCTION public.f(a text)',
        deps: [],
        order: 2,
      },
      {
        id: 'p_new',
        objType: 'procedure',
        name: 'p(IN x integer, OUT y text, INOUT z numeric)',
        ddl: [
          'CREATE OR REPLACE PROCEDURE public.p(IN x integer, OUT y text, INOUT z numeric) LANGUAGE plpgsql AS $$BEGIN END$$',
        ],
        drop: 'DROP PROCEDURE public.p(IN x integer, OUT y text, INOUT z numeric)',
        deps: [],
        order: 3,
      },
    ]);

    const up = sqls(m1, m2);
    expect(up.filter((s) => s.startsWith('DROP FUNCTION'))).toEqual(['DROP FUNCTION public.f(a integer)']);
    expect(up.filter((s) => s.startsWith('DROP PROCEDURE'))).toEqual([
      'DROP PROCEDURE public.p(IN a integer, OUT b text, INOUT c numeric)',
    ]);
    expect(at(up, 'DROP FUNCTION public.f(a integer)')).toBeLessThan(
      at(up, 'CREATE OR REPLACE FUNCTION public.f(b integer) RETURNS integer LANGUAGE sql AS $$select b$$'),
    );
    expect(at(up, 'DROP PROCEDURE public.p(IN a integer, OUT b text, INOUT c numeric)')).toBeLessThan(
      at(
        up,
        'CREATE OR REPLACE PROCEDURE public.p(IN x integer, OUT y text, INOUT z numeric) LANGUAGE plpgsql AS $$BEGIN END$$',
      ),
    );
    // 重载 f(text) 完全不受影响
    expect(up.some((s) => s.includes('a text'))).toBe(false);

    const down = sqls(m2, m1);
    expect(down.filter((s) => s.startsWith('DROP FUNCTION'))).toEqual(['DROP FUNCTION public.f(b integer)']);
    expect(at(down, 'DROP FUNCTION public.f(b integer)')).toBeLessThan(
      at(down, 'CREATE OR REPLACE FUNCTION public.f(a integer) RETURNS integer LANGUAGE sql AS $$select a$$'),
    );
  });

  test('不同 ID 仅改函数体（签名不变）：P8b 原地 CREATE OR REPLACE 且 P14 不误删新函数', () => {
    const m1 = withRoutines([
      {
        id: 'f_old',
        objType: 'function',
        name: 'f(a integer)',
        ddl: ['CREATE OR REPLACE FUNCTION public.f(a integer) RETURNS integer LANGUAGE sql AS $$select a$$'],
        drop: 'DROP FUNCTION public.f(a integer)',
        deps: [],
        order: 1,
      },
    ]);
    const m2 = withRoutines([
      {
        id: 'f_new',
        objType: 'function',
        name: 'f(a integer)',
        ddl: [
          'CREATE OR REPLACE FUNCTION public.f(a integer) RETURNS integer LANGUAGE sql AS $$select a + 1$$',
        ],
        drop: 'DROP FUNCTION public.f(a integer)',
        deps: [],
        order: 1,
      },
    ]);
    expect(sqls(m1, m2)).toEqual([
      'CREATE OR REPLACE FUNCTION public.f(a integer) RETURNS integer LANGUAGE sql AS $$select a + 1$$',
    ]);
  });

  test('renameEnum / renameSchema 不破坏同名列引用与同名函数定义/DROP', () => {
    const m = emptyModel();
    const pub = createSchema(m, 'public', 'pub');
    const orders = createSchema(m, 'orders', 'sch_orders');
    createEnum(m, orders, 'status', ['a', 'b'], 'e_status');
    createEnum(m, pub, 'mood', ['ok', 'sad'], 'e_mood');
    const tOrders = createTable(m, orders, 'orders', 't_orders');
    addColumn(m, tOrders, { name: 'id', type: 'integer', id: 'c_id' });
    addColumn(m, tOrders, { name: 'status', type: '', typeRef: 'e_status', id: 'c_status' });
    m.objects.v = {
      id: 'v',
      kind: 'opaque',
      objType: 'view',
      parent: 'pub',
      name: 'v',
      ddl: ["CREATE VIEW public.v AS SELECT orders.status, 'a'::orders.status AS s FROM orders.orders"],
      drop: 'DROP VIEW public.v',
      deps: ['t_orders', 'c_status', 'e_status'],
      order: 1,
      comment: null,
    };
    m.objects.fn_same = {
      id: 'fn_same',
      kind: 'opaque',
      objType: 'function',
      parent: 'pub',
      name: 'mood(integer)',
      ddl: ["CREATE OR REPLACE FUNCTION public.mood(x integer) RETURNS integer LANGUAGE sql AS 'select x'"],
      drop: 'DROP FUNCTION public.mood(x integer)',
      deps: [],
      order: 2,
      comment: null,
    };
    m.objects.fn_enum = {
      id: 'fn_enum',
      kind: 'opaque',
      objType: 'function',
      parent: 'pub',
      name: 'mood(public.mood)',
      ddl: [
        "CREATE OR REPLACE FUNCTION public.mood(x public.mood) RETURNS public.mood LANGUAGE sql AS 'select x'",
      ],
      drop: 'DROP FUNCTION public.mood(x public.mood)',
      deps: ['e_mood'],
      order: 3,
      comment: null,
    };

    const renamed = structuredClone(m);
    renameEnum(renamed, 'e_status', 'order_status');
    renameEnum(renamed, 'e_mood', 'feeling');
    expect((renamed.objects.v as Opaque).ddl).toEqual([
      "CREATE VIEW public.v AS SELECT orders.status, 'a'::orders.order_status AS s FROM orders.orders",
    ]);
    expect(renamed.objects.fn_same).toEqual(m.objects.fn_same);
    expect((renamed.objects.fn_enum as Opaque).name).toBe('mood(public.feeling)');
    expect((renamed.objects.fn_enum as Opaque).drop).toBe('DROP FUNCTION public.mood(x public.feeling)');
    expect((renamed.objects.fn_enum as Opaque).ddl).toEqual([
      "CREATE OR REPLACE FUNCTION public.mood(x public.feeling) RETURNS public.feeling LANGUAGE sql AS 'select x'",
    ]);
    expect(sqls(m, renamed).every((s) => s.startsWith('ALTER TYPE'))).toBe(true);
    expect(sqls(renamed, m).every((s) => s.startsWith('ALTER TYPE'))).toBe(true);

    // renameSchema(orders -> sales) 同样绝不把表别名列引用 orders.status 改坏成 sales.status
    const schemaRenamed = structuredClone(m);
    renameSchema(schemaRenamed, 'sch_orders', 'sales');
    expect((schemaRenamed.objects.v as Opaque).ddl).toEqual([
      "CREATE VIEW public.v AS SELECT orders.status, 'a'::sales.status AS s FROM orders.orders",
    ]);
  });

  test('同 ID 例程在早期 ↔ 晚期之间切换（含改参数名与 #185 守门）双向规划正确', () => {
    const makeBase = () => {
      const m = emptyModel();
      const pub = createSchema(m, 'public', 'pub');
      const t = createTable(m, pub, 't', 't');
      addColumn(m, t, { name: 'id', type: 'integer', id: 'c_id' });
      return m;
    };
    const mEarly = makeBase();
    mEarly.objects.fn = {
      id: 'fn',
      kind: 'opaque',
      objType: 'function',
      parent: 'pub',
      name: 'f(integer)',
      ddl: ["CREATE OR REPLACE FUNCTION public.f(a integer) RETURNS integer LANGUAGE sql AS 'select 1'"],
      drop: 'DROP FUNCTION public.f(a integer)',
      deps: [],
      order: 1,
      comment: null,
    };
    const mLate = makeBase();
    mLate.objects.fn = {
      id: 'fn',
      kind: 'opaque',
      objType: 'function',
      parent: 'pub',
      name: 'f(integer)',
      ddl: [
        "CREATE OR REPLACE FUNCTION public.f(b integer) RETURNS public.t LANGUAGE sql AS 'select row(1)::public.t'",
      ],
      drop: 'DROP FUNCTION public.f(b integer)',
      deps: ['t'],
      order: 1,
      comment: null,
    };

    // Early -> Late：P14 删旧早期函数，P16b 建新晚期函数
    const up = sqls(mEarly, mLate);
    expect(up).toEqual([
      'DROP FUNCTION public.f(a integer)',
      "CREATE OR REPLACE FUNCTION public.f(b integer) RETURNS public.t LANGUAGE sql AS 'select row(1)::public.t'",
    ]);

    // Late -> Early：P0 删旧晚期函数，P8b 仅重建（绝不重复 DROP）
    const down = sqls(mLate, mEarly);
    expect(down).toEqual([
      'DROP FUNCTION public.f(b integer)',
      "CREATE OR REPLACE FUNCTION public.f(a integer) RETURNS integer LANGUAGE sql AS 'select 1'",
    ]);

    // Early -> Late 时若有未改动的早期函数依赖 fn，#185 必须拦截并抛 PlanError
    const mEarlyWithCaller = structuredClone(mEarly);
    mEarlyWithCaller.objects.caller = {
      id: 'caller',
      kind: 'opaque',
      objType: 'function',
      parent: 'pub',
      name: 'caller()',
      ddl: [
        'CREATE OR REPLACE FUNCTION public.caller() RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT public.f(1); END',
      ],
      drop: 'DROP FUNCTION public.caller()',
      deps: ['fn'],
      order: 2,
      comment: null,
    };
    const mLateWithCaller = structuredClone(mLate);
    mLateWithCaller.objects.caller = structuredClone(mEarlyWithCaller.objects.caller);
    expect(() => plan(mEarlyWithCaller, mLateWithCaller)).toThrow(PlanError);

    // 传递性 Late -> Early：fn 从依赖表 t 变为不依赖表，caller 未改动但由晚转早，P0 逆拓扑删、P8b 正拓扑建
    const mTransLate = makeBase();
    mTransLate.objects.fn = {
      id: 'fn',
      kind: 'opaque',
      objType: 'function',
      parent: 'pub',
      name: 'f()',
      ddl: [
        'CREATE OR REPLACE FUNCTION public.f() RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT count(*)::integer FROM public.t; END',
      ],
      drop: 'DROP FUNCTION public.f()',
      deps: ['t'],
      order: 1,
      comment: null,
    };
    mTransLate.objects.caller = {
      id: 'caller',
      kind: 'opaque',
      objType: 'function',
      parent: 'pub',
      name: 'caller()',
      ddl: [
        'CREATE OR REPLACE FUNCTION public.caller() RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT public.f(); END',
      ],
      drop: 'DROP FUNCTION public.caller()',
      deps: ['fn'],
      order: 2,
      comment: null,
    };
    const mTransEarly = structuredClone(mTransLate);
    mTransEarly.objects.fn = {
      ...(mTransEarly.objects.fn as Opaque),
      ddl: ["CREATE OR REPLACE FUNCTION public.f() RETURNS integer LANGUAGE sql AS 'select 1'"],
      deps: [],
    };
    const transDown = sqls(mTransLate, mTransEarly);
    expect(at(transDown, 'DROP FUNCTION public.caller()')).toBeLessThan(
      at(transDown, 'DROP FUNCTION public.f()'),
    );
    expect(
      at(transDown, "CREATE OR REPLACE FUNCTION public.f() RETURNS integer LANGUAGE sql AS 'select 1'"),
    ).toBeLessThan(
      at(
        transDown,
        'CREATE OR REPLACE FUNCTION public.caller() RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT public.f(); END',
      ),
    );
  });
});
