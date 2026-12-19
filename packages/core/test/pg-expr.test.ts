// PG 表达式词法分析与限定名改写边界测试（Issue #186）：
// 1. SQL 注释（单行 -- 与嵌套 /* ... /* ... */ ... */）
// 2. 限定名 `.` 两侧空白与注释
// 3. 复合表达式中的显式 `::regclass` 字符串字面量（仅跟随 schema 改名，不套用枚举类型映射）
// 4. `OPERATOR(schema.op)` 限定运算符（仅跟随 schema 改名）
import { describe, expect, test } from 'vitest';

import {
  addCheck,
  addColumn,
  addIndex,
  copyTables,
  createEnum,
  createSchema,
  createSequence,
  createTable,
  dropEnum,
  emptyModel,
  type Enum,
  type Model,
  plan,
  planPaste,
  renameEnum,
  renameSchema,
  runMutator,
  type Schema,
} from '../src/index.ts';
import {
  canonicalPgRoutineName,
  columnRefs,
  qualifiedRefs,
  type QualifiedRemap,
  type QualifiedTypeRemap,
  remapOpaqueEnumTypeRefs,
  remapOpaqueObjectEnumRefs,
  remapQualifiedInExpr,
  renameInExpr,
  renameQualifiedInExpr,
  splitRoutineName,
  tokenize,
} from '../src/pg/expr.ts';

const refPairs = (expr: string) => qualifiedRefs(expr).map((r) => `${r.schema.text}.${r.name.text}`);

const remapSchemas = (entries: [string, string][]): QualifiedRemap => ({
  schemas: new Map(entries),
  types: new Map(),
});

const remapTypes = (entries: [string, [string, { schema: string; name: string }][]][]): QualifiedRemap => ({
  schemas: new Map(),
  types: new Map(entries.map(([s, list]) => [s, new Map(list)])),
});

describe('PG 表达式词法分析：SQL 注释（-- 与嵌套 /* ... */）', () => {
  test('tokenize 正确识别单行注释、嵌套块注释与易混淆边界', () => {
    const lineToks = tokenize('-- public.mood\ncol > 0 -- public.tone');
    expect(lineToks[0]?.text).toBe('-- public.mood');
    expect(lineToks[0]?.kind).toBe('other');
    expect(lineToks.at(-1)?.text).toBe('-- public.tone');
    expect(lineToks.at(-1)?.kind).toBe('other');

    const crlfToks = tokenize('-- public.mood\r\ncol');
    expect(crlfToks[0]?.text).toBe('-- public.mood');
    expect(crlfToks.at(-1)).toMatchObject({ text: 'col', kind: 'ident' });

    const nestedToks = tokenize('/* outer /* inner public.mood */ still comment */ col');
    expect(nestedToks[0]).toMatchObject({
      text: '/* outer /* inner public.mood */ still comment */',
      kind: 'other',
    });
    expect(nestedToks.at(-1)).toMatchObject({ text: 'col', kind: 'ident' });

    // `/*/` 是未闭合块注释，不能提前闭合
    const unclosedSlashStar = tokenize('/*/ col');
    expect(unclosedSlashStar).toEqual([{ text: '/*/ col', kind: 'other', start: 0, end: 7 }]);

    // 空块注释与紧贴嵌套块注释
    const compactNested = tokenize('/*/**/*/col');
    expect(compactNested[0]?.text).toBe('/*/**/*/');
    expect(compactNested[1]).toMatchObject({ text: 'col', kind: 'ident' });

    // 块注释里的单引号不能吞掉 */
    const quoteInComment = tokenize("/* 'unclosed */ col");
    expect(quoteInComment[0]?.text).toBe("/* 'unclosed */");
    expect(quoteInComment.at(-1)).toMatchObject({ text: 'col', kind: 'ident' });

    // 字符串、美元引号与双引号标识符内的注释符号按字面处理
    expect(tokenize("'/* not comment */'")[0]).toMatchObject({
      text: "'/* not comment */'",
      kind: 'other',
    });
    expect(tokenize("'-- not comment'")[0]).toMatchObject({
      text: "'-- not comment'",
      kind: 'other',
    });
    expect(tokenize('$$/* not comment */$$')[0]).toMatchObject({
      text: '$$/* not comment */$$',
      kind: 'other',
    });
    expect(
      tokenize('"--a"."/*b*/"')
        .filter((t) => t.kind === 'qident')
        .map((t) => t.text),
    ).toEqual(['--a', '/*b*/']);
  });

  test('单行注释与嵌套块注释中的标识符/限定名被所有分析与改写函数完全忽略', () => {
    const expr = [
      '-- public.mood col_in_line',
      '/* outer public.mood /* nested public.mood col_in_block */ still public.mood */',
      "col > 0 AND 'ok'::public.mood IS NOT NULL -- trailing public.mood col_end",
    ].join('\n');

    expect(refPairs(expr)).toEqual(['public.mood']);
    expect(columnRefs(expr).map((t) => t.text)).toEqual(['col']);

    const renamedCol = renameInExpr(expr, 'col_in_line', 'x');
    expect(renamedCol).toBe(expr);
    expect(renameInExpr(expr, 'col_in_block', 'x')).toBe(expr);
    expect(renameInExpr(expr, 'col', 'val')).toBe(
      [
        '-- public.mood col_in_line',
        '/* outer public.mood /* nested public.mood col_in_block */ still public.mood */',
        "val > 0 AND 'ok'::public.mood IS NOT NULL -- trailing public.mood col_end",
      ].join('\n'),
    );

    const expectedTypeRenamed = [
      '-- public.mood col_in_line',
      '/* outer public.mood /* nested public.mood col_in_block */ still public.mood */',
      "col > 0 AND 'ok'::public.tone IS NOT NULL -- trailing public.mood col_end",
    ].join('\n');
    expect(renameQualifiedInExpr(expr, 'public', 'mood', { schema: 'public', name: 'tone' })).toBe(
      expectedTypeRenamed,
    );
    expect(
      remapQualifiedInExpr(expr, remapTypes([['public', [['mood', { schema: 'public', name: 'tone' }]]]])),
    ).toBe(expectedTypeRenamed);

    const expectedSchemaRenamed = [
      '-- public.mood col_in_line',
      '/* outer public.mood /* nested public.mood col_in_block */ still public.mood */',
      "col > 0 AND 'ok'::app.mood IS NOT NULL -- trailing public.mood col_end",
    ].join('\n');
    expect(renameQualifiedInExpr(expr, 'public', null, { schema: 'app', name: null })).toBe(
      expectedSchemaRenamed,
    );
    expect(remapQualifiedInExpr(expr, remapSchemas([['public', 'app']]))).toBe(expectedSchemaRenamed);
  });

  test('仅在注释里出现目标名时，改写原样返回', () => {
    const expr = "/* a.s nextval('a.s'::regclass) */ col > 0 -- a.s";
    expect(qualifiedRefs(expr)).toEqual([]);
    expect(renameQualifiedInExpr(expr, 'a', null, { schema: 'b', name: null })).toBe(expr);
    expect(remapQualifiedInExpr(expr, remapSchemas([['a', 'b']]))).toBe(expr);
    expect(columnRefs(expr).map((t) => t.text)).toEqual(['col']);
  });
});

describe('PG 表达式词法分析：限定名 `.` 两侧的空白与注释', () => {
  test('空白与注释围绕 `.` 时，qualifiedRefs / renameQualifiedInExpr / remapQualifiedInExpr / columnRefs 一致处理', () => {
    const spaced = "('ok'::public . mood IS NOT NULL)";
    expect(refPairs(spaced)).toEqual(['public.mood']);
    expect(columnRefs(spaced)).toEqual([]);
    expect(renameQualifiedInExpr(spaced, 'public', 'mood', { schema: 'public', name: 'tone' })).toBe(
      "('ok'::public . tone IS NOT NULL)",
    );
    expect(renameQualifiedInExpr(spaced, 'public', null, { schema: 'app', name: null })).toBe(
      "('ok'::app . mood IS NOT NULL)",
    );
    expect(
      remapQualifiedInExpr(spaced, remapTypes([['public', [['mood', { schema: 'app', name: 'tone' }]]]])),
    ).toBe("('ok'::app . tone IS NOT NULL)");

    const quotedSpaced = `('ok'::"public" . "mood" = 'sad'::"public" /* c1 */ . /* c2 */ "Tone")`;
    expect(refPairs(quotedSpaced)).toEqual(['public.mood', 'public.Tone']);
    expect(columnRefs(quotedSpaced)).toEqual([]);
    expect(
      remapQualifiedInExpr(
        quotedSpaced,
        remapTypes([
          [
            'public',
            [
              ['mood', { schema: 'app', name: 'tone' }],
              ['Tone', { schema: 'app', name: 'mood' }],
            ],
          ],
        ]),
      ),
    ).toBe(`('ok'::app . tone = 'sad'::app /* c1 */ . /* c2 */ mood)`);

    // 跨行注释围绕 `.` 改写后保持合法 SQL 且保留注释
    const multilineComment = "'ok'::public -- schema comment\n  . /* dot comment */ mood";
    expect(refPairs(multilineComment)).toEqual(['public.mood']);
    expect(renameQualifiedInExpr(multilineComment, 'public', 'mood', { schema: 's2', name: 'tone' })).toBe(
      "'ok'::s2 -- schema comment\n  . /* dot comment */ tone",
    );
    expect(renameQualifiedInExpr(multilineComment, 'public', null, { schema: 's2', name: null })).toBe(
      "'ok'::s2 -- schema comment\n  . /* dot comment */ mood",
    );
  });

  test('带空白的链式成员访问 `(rec) . a . b` 与 `t . a . b` 不会误改后半段', () => {
    const expr = '(rec) . a . b + t . a . b';
    expect(refPairs(expr)).toEqual(['t.a']);
    expect(
      remapQualifiedInExpr(
        expr,
        remapSchemas([
          ['a', 'b'],
          ['b', 'a'],
        ]),
      ),
    ).toBe(expr);
    expect(renameQualifiedInExpr(expr, 'a', null, { schema: 'b', name: null })).toBe(expr);
  });

  test('双引号标识符 `"."` 不被当成限定分隔符', () => {
    const expr = 'a "." b';
    expect(qualifiedRefs(expr)).toEqual([]);
    expect(renameQualifiedInExpr(expr, 'a', null, { schema: 'x', name: null })).toBe(expr);
  });

  test('columnRefs 跳过带注释的限定前缀、函数名与类型强转', () => {
    expect(
      columnRefs("fn /* c */ (t /* c */ . col) + 'ok' /* c */ :: /* c */ public /* c */ . /* c */ mood").map(
        (t) => t.text,
      ),
    ).toEqual(['col']);
  });
});

describe('PG 表达式词法分析：复合表达式中的显式 `::regclass` 字面量', () => {
  test('schema 改名与对调正确改写 `::regclass` 的 schema，但枚举类型映射与 qualifiedRefs 不误触 `::regclass`', () => {
    const expr = "(nextval('a.s'::regclass) + 100)";
    // `::regclass` 引用关系而非枚举类型：qualifiedRefs 不返回它，类型改名不改它
    expect(qualifiedRefs(expr)).toEqual([]);
    expect(renameQualifiedInExpr(expr, 'a', 's', { schema: 'b', name: 's2' })).toBe(expr);
    expect(remapQualifiedInExpr(expr, remapTypes([['a', [['s', { schema: 'b', name: 's2' }]]]]))).toBe(expr);

    // schema 改名正确改写 schema 部分
    expect(renameQualifiedInExpr(expr, 'a', null, { schema: 'b', name: null })).toBe(
      "(nextval('b.s'::regclass) + 100)",
    );
    expect(remapQualifiedInExpr(expr, remapSchemas([['a', 'b']]))).toBe("(nextval('b.s'::regclass) + 100)");

    // 同时存在 schema 改名和同名枚举改名时：`::regclass` 只跟 schema 走，枚举引用跟 types 走
    const mixed = "(nextval('a.mood'::regclass) + CASE WHEN 'ok'::a.mood IS NOT NULL THEN 1 ELSE 0 END)";
    expect(
      remapQualifiedInExpr(mixed, {
        schemas: new Map([['a', 'b']]),
        types: new Map([['a', new Map([['mood', { schema: 'b', name: 'feeling' }]])]]),
      }),
    ).toBe("(nextval('b.mood'::regclass) + CASE WHEN 'ok'::b.feeling IS NOT NULL THEN 1 ELSE 0 END)");

    // schema 对调（一趟替换，不互相抵消）
    const swapExpr = "(nextval('a.s'::regclass) + nextval('b.t'::regclass))";
    expect(
      remapQualifiedInExpr(
        swapExpr,
        remapSchemas([
          ['a', 'b'],
          ['b', 'a'],
        ]),
      ),
    ).toBe("(nextval('b.s'::regclass) + nextval('a.t'::regclass))");
  });

  test("支持字面量内的带引号标识符、大小写、点号、双引号转义与单引号转义 `''`", () => {
    // 大写带引号标识符
    expect(remapQualifiedInExpr(`nextval('"A"."MySeq"'::regclass) + 1`, remapSchemas([['A', 'B']]))).toBe(
      `nextval('"B"."MySeq"'::regclass) + 1`,
    );
    // 不带引号的大写折叠为小写（符合 PG 语义）
    expect(remapQualifiedInExpr(`nextval('A.S'::regclass) + 1`, remapSchemas([['a', 'b']]))).toBe(
      `nextval('b.S'::regclass) + 1`,
    );
    expect(remapQualifiedInExpr(`nextval('A.S'::regclass) + 1`, remapSchemas([['A', 'B']]))).toBe(
      `nextval('A.S'::regclass) + 1`,
    );

    // 标识符内含点号
    const withDot = `nextval('"a.1"."s.2"'::regclass) + 1`;
    expect(qualifiedRefs(withDot)).toEqual([]);
    expect(remapQualifiedInExpr(withDot, remapSchemas([['a.1', 'b.1']]))).toBe(
      `nextval('"b.1"."s.2"'::regclass) + 1`,
    );

    // 标识符内含单引号（在 SQL 字符串字面量里转义为 ''）
    const withSq = `nextval('"a''b"."s''1"'::regclass) + 1`;
    expect(qualifiedRefs(withSq)).toEqual([]);
    expect(remapQualifiedInExpr(withSq, remapSchemas([["a'b", "c'd"]]))).toBe(
      `nextval('"c''d"."s''1"'::regclass) + 1`,
    );
    expect(renameQualifiedInExpr(withSq, "a'b", null, { schema: 'plain', name: null })).toBe(
      `nextval('plain."s''1"'::regclass) + 1`,
    );

    // 同时包含单引号和双引号
    const withBoth = `nextval('"a''""b".s'::regclass) + 1`;
    expect(remapQualifiedInExpr(withBoth, remapSchemas([['a\'"b', 'x\'"y']]))).toBe(
      `nextval('"x''""y".s'::regclass) + 1`,
    );

    // 改名为保留字或含空格名字时自动加引号
    expect(remapQualifiedInExpr(`nextval('a.s'::regclass)`, remapSchemas([['a', 'user']]))).toBe(
      `nextval('"user".s'::regclass)`,
    );
    expect(remapQualifiedInExpr(`nextval('a.s'::regclass)`, remapSchemas([['a', 'My Schema']]))).toBe(
      `nextval('"My Schema".s'::regclass)`,
    );

    // 字面量内部 `.` 两侧允许空白
    expect(remapQualifiedInExpr(`nextval(' a . "MySeq" '::regclass)`, remapSchemas([['a', 'b']]))).toBe(
      `nextval(' b . "MySeq" '::regclass)`,
    );
  });

  test('支持 `::` 前后空白/注释、`pg_catalog.regclass`、大小写、链式强转与 `CAST(... AS regclass)`', () => {
    const r = remapSchemas([['a', 'b']]);
    expect(remapQualifiedInExpr(`nextval('a.s' :: regclass) + 1`, r)).toBe(`nextval('b.s' :: regclass) + 1`);
    expect(remapQualifiedInExpr(`nextval('a.s' /* c1 */ :: /* c2 */ regclass) + 1`, r)).toBe(
      `nextval('b.s' /* c1 */ :: /* c2 */ regclass) + 1`,
    );
    expect(remapQualifiedInExpr(`nextval('a.s' -- c\n :: REGCLASS) + 1`, r)).toBe(
      `nextval('b.s' -- c\n :: REGCLASS) + 1`,
    );
    expect(remapQualifiedInExpr(`nextval('a.s'::pg_catalog.regclass) + 1`, r)).toBe(
      `nextval('b.s'::pg_catalog.regclass) + 1`,
    );
    expect(
      remapQualifiedInExpr(`nextval('a.s' /* c */ :: /* d */ "pg_catalog" /* e */ . /* f */ "regclass")`, r),
    ).toBe(`nextval('b.s' /* c */ :: /* d */ "pg_catalog" /* e */ . /* f */ "regclass")`);
    expect(remapQualifiedInExpr(`'a.s'::regclass::text`, r)).toBe(`'b.s'::regclass::text`);
    expect(remapQualifiedInExpr(`nextval(CAST('a.s' AS regclass)) + 1`, r)).toBe(
      `nextval(CAST('b.s' AS regclass)) + 1`,
    );
    expect(remapQualifiedInExpr(`nextval(CAST('a.s' AS pg_catalog . regclass)) + 1`, r)).toBe(
      `nextval(CAST('b.s' AS pg_catalog . regclass)) + 1`,
    );
    expect(refPairs(`nextval('a.s'::pg_catalog.regclass) + 1`)).toEqual(['pg_catalog.regclass']);
  });

  test('非 regclass 字面量、未限定名、错误强转与函数调用强转一律原样保留', () => {
    const r = remapSchemas([
      ['a', 'b'],
      ['s', 't'],
    ]);
    const untouched = [
      `f('a.s')`,
      `'a.s'::text`,
      `'a.s'::myschema.regclass`,
      `'a.s'::"REGCLASS"`,
      `'a.s'::"PG_CATALOG"."regclass"`,
      `'a.s'::regclass[]`,
      `'a.s'::text::regclass`,
      `f('a.s')::regclass`,
      `nextval('s'::regclass)`,
      `nextval('"a.s"'::regclass)`,
      `nextval('db.a.s'::regclass)`,
      `nextval('a.s' : : regclass)`,
      `nextval('a."s'::regclass)`,
      `'a.s''`,
    ];
    for (const expr of untouched) {
      expect(remapQualifiedInExpr(expr, r), expr).toBe(expr);
      expect(renameQualifiedInExpr(expr, 'a', null, { schema: 'b', name: null }), expr).toBe(expr);
    }

    // 混合：普通字符串不动，真正的 `::regclass` 与枚举强转被改写
    expect(
      remapQualifiedInExpr(
        `coalesce('a.s', nextval('a.s'::regclass)::text, 'a.s'::a.mood::text)`,
        remapSchemas([['a', 'b']]),
      ),
    ).toBe(`coalesce('a.s', nextval('b.s'::regclass)::text, 'a.s'::b.mood::text)`);
  });
});

describe('PG 规划器端到端：Issue #186 词法边界与复合 nextval 默认值', () => {
  const setName = (m: Model, id: string, name: string) => {
    (m.objects[id] as Enum | Schema).name = name;
  };
  const sqls = (a: Model, b: Model) => plan(a, b).map((s) => s.sql);

  test('`.` 两侧带空白或注释的枚举引用：改名不误重建，对调名字时正确重建 CHECK', () => {
    const a = emptyModel();
    const pub = createSchema(a, 'public', 'pub');
    createEnum(a, pub, 'mood', ['ok', 'sad'], 'e1');
    createEnum(a, pub, 'tone', ['ok', 'sad', 'meh'], 'e2');
    const t = createTable(a, pub, 't', 't');
    addColumn(a, t, { name: 'id', type: 'integer', id: 'id' });
    addCheck(a, t, `('ok'::public /* c */ . mood IS NOT NULL)`, 'ck');

    // 仅改名（renameEnum 改写表达式，规划器也识别同一引用）→ 只发 ALTER TYPE
    const renamed = structuredClone(a);
    renameEnum(renamed, 'e1', 'feeling');
    expect(sqls(a, renamed)).toEqual(['ALTER TYPE public.mood RENAME TO feeling']);

    // 对调名字（表达式文本不变 → 换绑定）→ 正确拆建 CHECK
    const swapped = structuredClone(a);
    setName(swapped, 'e1', 'tone');
    setName(swapped, 'e2', 'mood');
    const s = sqls(a, swapped);
    expect(s).toContain('ALTER TABLE public.t DROP CONSTRAINT t_check');
    expect(s).toContain(
      `ALTER TABLE public.t ADD CONSTRAINT t_check CHECK (('ok'::public /* c */ . mood IS NOT NULL))`,
    );
  });

  test('仅在注释里出现枚举名时，枚举改名或对调都不会误触 CHECK', () => {
    const a = emptyModel();
    const pub = createSchema(a, 'public', 'pub');
    createEnum(a, pub, 'mood', ['ok', 'sad'], 'e1');
    createEnum(a, pub, 'tone', ['ok', 'sad', 'meh'], 'e2');
    const t = createTable(a, pub, 't', 't');
    addColumn(a, t, { name: 'id', type: 'integer', id: 'id' });
    const commentCheck = '(/* outer /* public.mood */ public.mood */ id > 0 -- public.mood\n)';
    addCheck(a, t, commentCheck, 'ck');

    const swapped = structuredClone(a);
    setName(swapped, 'e1', 'tone');
    setName(swapped, 'e2', 'mood');
    expect(sqls(a, swapped).every((x) => x.startsWith('ALTER TYPE'))).toBe(true);

    const renamed = structuredClone(a);
    renameEnum(renamed, 'e1', 'feeling');
    expect((renamed.objects.ck as { expr: string }).expr).toBe(commentCheck);
    expect(sqls(a, renamed)).toEqual(['ALTER TYPE public.mood RENAME TO feeling']);
  });

  test("复合 DEFAULT `(nextval('a.s'::regclass) + 100)` 与独立 `{ nextval: seqId }` 在 schema 改名/对调下均正确", () => {
    const a = emptyModel();
    const sa = createSchema(a, 'a', 'sa');
    const sb = createSchema(a, 'b', 'sb');
    const s1 = createSequence(a, sa, 's', {}, 's1');
    createSequence(a, sb, 's', {}, 's2');
    const t = createTable(a, sa, 't', 't');
    addColumn(a, t, { name: 'id', type: 'integer', default: { nextval: s1 }, id: 'id' });
    addColumn(a, t, {
      name: 'code',
      type: 'integer',
      default: { expr: `(nextval('a.s'::regclass) + 100)` },
      id: 'code',
    });

    // 1) renameSchema：复合表达式改写，独立 { nextval: s1 } 结构不变，规划器只发 ALTER SCHEMA
    const renamed = structuredClone(a);
    renameSchema(renamed, 'sa', 'c');
    expect((renamed.objects.id as { default: unknown }).default).toEqual({ nextval: 's1' });
    expect((renamed.objects.code as { default: unknown }).default).toEqual({
      expr: `(nextval('c.s'::regclass) + 100)`,
    });
    expect(sqls(a, renamed)).toEqual(['ALTER SCHEMA a RENAME TO c']);

    // 2) 通过 renameSchema 对调 schema（表达式跟着原 schema 走）：只发 ALTER SCHEMA，不重设默认值
    const swappedFollow = structuredClone(a);
    renameSchema(swappedFollow, 'sa', 'tmp_x');
    renameSchema(swappedFollow, 'sb', 'a');
    renameSchema(swappedFollow, 'sa', 'b');
    expect((swappedFollow.objects.id as { default: unknown }).default).toEqual({ nextval: 's1' });
    expect((swappedFollow.objects.code as { default: unknown }).default).toEqual({
      expr: `(nextval('b.s'::regclass) + 100)`,
    });
    expect(sqls(a, swappedFollow).every((x) => x.startsWith('ALTER SCHEMA'))).toBe(true);

    // 3) 直接对调 schema 名字（复合表达式文本仍为 'a.s'::regclass → 换绑定到 sb 的序列）：
    //    规划器在 schema 对调后重设 code 的默认值，独立 { nextval: s1 } 不受影响
    const swappedRebind = structuredClone(a);
    setName(swappedRebind, 'sa', 'b');
    setName(swappedRebind, 'sb', 'a');
    const s = sqls(a, swappedRebind);
    const lastSchemaRename = s.findLastIndex((x) => x.startsWith('ALTER SCHEMA'));
    const setDefaultIdx = s.indexOf(
      `ALTER TABLE b.t ALTER COLUMN code SET DEFAULT (nextval('a.s'::regclass) + 100)`,
    );
    expect(lastSchemaRename).toBeGreaterThanOrEqual(0);
    expect(setDefaultIdx).toBeGreaterThan(lastSchemaRename);
    expect(s.some((x) => x.includes('ALTER COLUMN id'))).toBe(false);
  });

  test('同名枚举与序列并存：`renameEnum`、枚举重建、枚举删除与剪贴板粘贴改名均不误伤 `::regclass`，schema 改名/对调仍正常改写', () => {
    const a = emptyModel();
    const pub = createSchema(a, 'public', 'pub');
    const other = createSchema(a, 'other', 'other');
    createSequence(a, pub, 'mood', {}, 'seq1');
    const e1 = createEnum(a, pub, 'mood', ['ok', 'sad'], 'e1');
    const t = createTable(a, pub, 't', 't');
    addColumn(a, t, {
      name: 'code',
      type: 'integer',
      default: { expr: `(nextval('public.mood'::regclass) + 100)` },
      id: 'code',
    });
    addColumn(a, t, { name: 'status', type: '', typeRef: e1, id: 'status' });
    addCheck(a, t, `('ok'::public.mood IS NOT NULL)`, 'ck');

    // 1) renameEnum：枚举改名只改 `'ok'::public.mood`，不动 `'public.mood'::regclass`，且规划器不重设默认值
    const renamed = structuredClone(a);
    renameEnum(renamed, 'e1', 'feeling');
    expect((renamed.objects.code as { default: unknown }).default).toEqual({
      expr: `(nextval('public.mood'::regclass) + 100)`,
    });
    expect((renamed.objects.ck as { expr: string }).expr).toBe(`('ok'::public.feeling IS NOT NULL)`);
    expect(sqls(a, renamed)).toEqual(['ALTER TYPE public.mood RENAME TO feeling']);

    // 2) 枚举重建（删值）：不应对引用同名序列的 code 列发射 DROP DEFAULT / SET DEFAULT
    const rebuilt = structuredClone(a);
    (rebuilt.objects.e1 as Enum).values = ['ok'];
    const rebuiltSql = sqls(a, rebuilt);
    expect(rebuiltSql.some((x) => x.includes('DROP TYPE public._dowel_tmp_'))).toBe(true);
    expect(rebuiltSql.some((x) => x.includes('ALTER COLUMN code'))).toBe(false);

    // 3) 枚举删除：移除依赖枚举的 status 列和 check 后删枚举，不应误触 code 列的 `::regclass` 默认值
    const baseForDrop = emptyModel();
    const pubDrop = createSchema(baseForDrop, 'public', 'pub');
    createSequence(baseForDrop, pubDrop, 'mood', {}, 'seq1');
    createEnum(baseForDrop, pubDrop, 'mood', ['ok', 'sad'], 'e1');
    const tDrop = createTable(baseForDrop, pubDrop, 't', 't');
    addColumn(baseForDrop, tDrop, {
      name: 'code',
      type: 'integer',
      default: { expr: `(nextval('public.mood'::regclass) + 100)` },
      id: 'code',
    });
    const dropped = structuredClone(baseForDrop);
    dropEnum(dropped, 'e1');
    const droppedSql = sqls(baseForDrop, dropped);
    expect(droppedSql).toEqual(['DROP TYPE public.mood']);
    expect(droppedSql.some((x) => x.includes('ALTER COLUMN code'))).toBe(false);

    // 4) 剪贴板粘贴枚举冲突改名：粘贴到已有不同枚举 `public.mood` 的目标库，
    //    枚举引用改为 `public.mood_copy`，但 `'public.mood'::regclass` 原样保留
    const payload = copyTables(a, [t], {
      source: { projectId: 'p1', projectName: 'src', origin: 'canvas', seq: null },
    });
    const target = emptyModel('pg');
    const targetPub = createSchema(target, 'public', 'tpub');
    createEnum(target, targetPub, 'mood', ['different'], 'te1');
    const pastePlan = planPaste(target, payload);
    runMutator(target, 'paste', { ops: pastePlan.ops });
    const pastedCols = Object.values(target.objects).filter(
      (o): o is Extract<Model['objects'][string], { kind: 'column' }> => o.kind === 'column',
    );
    const pastedCode = pastedCols.find((c) => c.name === 'code');
    expect(pastedCode?.default).toEqual({ expr: `(nextval('public.mood'::regclass) + 100)` });
    const pastedChecks = Object.values(target.objects).filter(
      (o): o is Extract<Model['objects'][string], { kind: 'check' }> => o.kind === 'check',
    );
    expect(pastedChecks).toHaveLength(1);
    expect(pastedChecks[0]!.expr).toBe(`('ok'::public.mood_copy IS NOT NULL)`);

    // 5) schema 改名与对调仍正确改写 `'public.mood'::regclass` 的 schema 部分
    const renamedSchema = structuredClone(a);
    renameSchema(renamedSchema, pub, 'app');
    expect((renamedSchema.objects.code as { default: unknown }).default).toEqual({
      expr: `(nextval('app.mood'::regclass) + 100)`,
    });
    expect(sqls(a, renamedSchema)).toEqual(['ALTER SCHEMA public RENAME TO app']);

    const swappedSchema = structuredClone(a);
    renameSchema(swappedSchema, pub, 'tmp_s');
    renameSchema(swappedSchema, other, 'public');
    renameSchema(swappedSchema, pub, 'other');
    expect((swappedSchema.objects.code as { default: unknown }).default).toEqual({
      expr: `(nextval('other.mood'::regclass) + 100)`,
    });
    expect(sqls(a, swappedSchema).every((x) => x.startsWith('ALTER SCHEMA'))).toBe(true);
  });
});

describe('PG 表达式词法分析：`OPERATOR(schema.op)` 限定运算符', () => {
  test('unit：支持 `OPERATOR(ext.%)`、多字符运算符、空白与注释、大小写与带引号 schema，且不进入 qualifiedRefs 或受 remap.types 影响', () => {
    const simple = `name OPERATOR(ext.%) 'abc'::text`;
    expect(qualifiedRefs(simple)).toEqual([]);
    expect(renameQualifiedInExpr(simple, 'ext', null, { schema: 'app', name: null })).toBe(
      `name OPERATOR(app.%) 'abc'::text`,
    );
    expect(remapQualifiedInExpr(simple, remapSchemas([['ext', 'app']]))).toBe(
      `name OPERATOR(app.%) 'abc'::text`,
    );
    // remap.types 不影响 OPERATOR(schema.op)
    expect(remapQualifiedInExpr(simple, remapTypes([['ext', [['%', { schema: 'app', name: 'x' }]]]]))).toBe(
      simple,
    );

    // 空白与注释围绕 `.`、括号与运算符
    expect(
      renameQualifiedInExpr(`name OPERATOR(ext . %) 'abc'::text`, 'ext', null, { schema: 'app', name: null }),
    ).toBe(`name OPERATOR(app . %) 'abc'::text`);
    expect(
      renameQualifiedInExpr(`name OPERATOR(/* c */ ext . %) 'abc'::text`, 'ext', null, {
        schema: 'app',
        name: null,
      }),
    ).toBe(`name OPERATOR(/* c */ app . %) 'abc'::text`);
    expect(
      remapQualifiedInExpr(
        `name operator /* c0 */ ( /* c1 */ ext -- c2\n . /* c3 */ <-> /* c4 */ ) 'abc'::text`,
        remapSchemas([['ext', 'app']]),
      ),
    ).toBe(`name operator /* c0 */ ( /* c1 */ app -- c2\n . /* c3 */ <-> /* c4 */ ) 'abc'::text`);

    // 带引号 schema、多字符运算符（&&, @>, ->>, !~*）与改名为保留字/含空格
    expect(
      remapQualifiedInExpr(`a OPERATOR("Ext".&&) b AND c OPERATOR("my schema".->>) d`, {
        schemas: new Map([
          ['Ext', 'user'],
          ['my schema', 'New Schema'],
        ]),
        types: new Map(),
      }),
    ).toBe(`a OPERATOR("user".&&) b AND c OPERATOR("New Schema".->>) d`);

    // schema 对调（一趟替换）
    expect(
      remapQualifiedInExpr(
        `a OPERATOR(s1.%) b AND c OPERATOR(s2.<->) d`,
        remapSchemas([
          ['s1', 's2'],
          ['s2', 's1'],
        ]),
      ),
    ).toBe(`a OPERATOR(s2.%) b AND c OPERATOR(s1.<->) d`);

    // 非法或非 OPERATOR 语法不误匹配
    const untouched = [
      `a "OPERATOR"(ext.%) b`,
      `a OPERATOR(ext.< ->) b`,
      `a OPERATOR(%) b`,
      `a s.operator(ext.%) b`,
    ];
    for (const expr of untouched) {
      expect(remapQualifiedInExpr(expr, remapSchemas([['ext', 'app']])), expr).toBe(expr);
    }

    // 普通函数名 `operator(ext.fn)` 里的 `ext.fn` 仍按普通限定名处理
    expect(refPairs(`operator(ext.fn)`)).toEqual(['ext.fn']);
    expect(remapQualifiedInExpr(`operator(ext.fn)`, remapSchemas([['ext', 'app']]))).toBe(`operator(app.fn)`);
  });

  test('端到端：`renameSchema` 与 schema 对调在 CHECK / 部分索引 WHERE 中的 `OPERATOR(ext.%)` 均正确改写且规划器不误重建', () => {
    const sqls = (a: Model, b: Model) => plan(a, b).map((s) => s.sql);
    const setName = (m: Model, id: string, name: string) => {
      (m.objects[id] as Schema).name = name;
    };

    const a = emptyModel();
    const pub = createSchema(a, 'public', 'pub');
    const ext = createSchema(a, 'ext', 'ext');
    const alt = createSchema(a, 'alt', 'alt');
    const t = createTable(a, pub, 'items', 't');
    const nameCol = addColumn(a, t, { name: 'name', type: 'text', id: 'name' });
    addCheck(a, t, `(name OPERATOR(ext.%) 'abc'::text)`, 'ck1');
    addCheck(a, t, `(name OPERATOR(/* c */ ext . %) 'def'::text)`, 'ck2');
    addIndex(a, t, [{ column: nameCol }], { where: `name OPERATOR(ext . <->) 'xyz'::text` }, 'idx1');

    // 1) renameSchema：改写 CHECK 与部分索引 WHERE，规划器只发 ALTER SCHEMA
    const renamed = structuredClone(a);
    renameSchema(renamed, ext, 'trgm');
    expect((renamed.objects.ck1 as { expr: string }).expr).toBe(`(name OPERATOR(trgm.%) 'abc'::text)`);
    expect((renamed.objects.ck2 as { expr: string }).expr).toBe(
      `(name OPERATOR(/* c */ trgm . %) 'def'::text)`,
    );
    expect((renamed.objects.idx1 as { where: string }).where).toBe(`name OPERATOR(trgm . <->) 'xyz'::text`);
    expect(sqls(a, renamed)).toEqual(['ALTER SCHEMA ext RENAME TO trgm']);

    // 2) 通过 renameSchema 对调 ext <-> alt：只发 ALTER SCHEMA，不重建约束与索引
    const swappedFollow = structuredClone(a);
    renameSchema(swappedFollow, ext, 'tmp_ext');
    renameSchema(swappedFollow, alt, 'ext');
    renameSchema(swappedFollow, ext, 'alt');
    expect((swappedFollow.objects.ck1 as { expr: string }).expr).toBe(`(name OPERATOR(alt.%) 'abc'::text)`);
    expect((swappedFollow.objects.idx1 as { where: string }).where).toBe(
      `name OPERATOR(alt . <->) 'xyz'::text`,
    );
    expect(sqls(a, swappedFollow).every((x) => x.startsWith('ALTER SCHEMA'))).toBe(true);

    // 3) 直接对调 schema 名字（表达式文本未变 → 换绑定到新 ext 的运算符）：规划器正确重建 CHECK 与索引
    const swappedRebind = structuredClone(a);
    setName(swappedRebind, ext, 'alt');
    setName(swappedRebind, alt, 'ext');
    const s = sqls(a, swappedRebind);
    expect(s).toContain('ALTER TABLE public.items DROP CONSTRAINT items_name_check');
    expect(s).toContain(
      `ALTER TABLE public.items ADD CONSTRAINT items_name_check CHECK ((name OPERATOR(ext.%) 'abc'::text))`,
    );
    expect(s).toContain('ALTER TABLE public.items DROP CONSTRAINT items_name_check1');
    expect(s).toContain(
      `ALTER TABLE public.items ADD CONSTRAINT items_name_check1 CHECK ((name OPERATOR(/* c */ ext . %) 'def'::text))`,
    );
    expect(s).toContain('DROP INDEX public.items_name_idx');
    expect(s).toContain(
      `CREATE INDEX items_name_idx ON public.items USING btree (name) WHERE name OPERATOR(ext . <->) 'xyz'::text`,
    );
  });
});

describe('PG 例程规范身份签名 canonicalPgRoutineName（#191）', () => {
  test('剥离参数名、默认值与 OUT 参数，保留输入参数类型顺序与重载区分度', () => {
    expect(canonicalPgRoutineName('f(a integer)')).toBe('f(integer)');
    expect(canonicalPgRoutineName('f(b integer)')).toBe('f(integer)');
    expect(canonicalPgRoutineName('f(integer)')).toBe('f(integer)');
    expect(canonicalPgRoutineName("f(a integer DEFAULT 5, b text = 'x, y)')")).toBe('f(integer, text)');
    expect(canonicalPgRoutineName('f(IN a int, INOUT b text, OUT c boolean, VARIADIC d int[])')).toBe(
      'f(integer, text, integer[])',
    );
    expect(canonicalPgRoutineName('p(IN a integer, OUT b text, INOUT c numeric)')).toBe(
      'p(integer, numeric)',
    );
    expect(canonicalPgRoutineName('f(a IN integer, b OUT text, c INOUT numeric)')).toBe(
      'f(integer, numeric)',
    );
    expect(canonicalPgRoutineName('f(OUT a integer, OUT b text)')).toBe('f()');
    expect(canonicalPgRoutineName('f()')).toBe('f()');
    expect(canonicalPgRoutineName('my_agg(*)')).toBe('my_agg()');
    // 重载函数保持独立签名
    expect(
      new Set([
        canonicalPgRoutineName('f(a integer)'),
        canonicalPgRoutineName('f(a text)'),
        canonicalPgRoutineName('f(a integer, b text)'),
      ]).size,
    ).toBe(3);
  });

  test('正确区分多词 SQL 类型、带引号参数名/类型名、类型别名、数组与修饰符', () => {
    expect(
      canonicalPgRoutineName(
        'f(double precision, timestamp with time zone, character varying, public.mood[])',
      ),
    ).toBe('f(double precision, timestamp with time zone, character varying, public.mood[])');
    expect(
      canonicalPgRoutineName('f("select" double precision, "My Param" timestamp with time zone[])'),
    ).toBe('f(double precision, timestamp with time zone[])');
    expect(
      canonicalPgRoutineName('f(time integer, double bigint, character text, bit boolean, interval text)'),
    ).toBe('f(integer, bigint, text, boolean, text)');
    expect(
      canonicalPgRoutineName('f(a int, b varchar(20), c timestamptz, d char(5), e int[][], f text ARRAY)'),
    ).toBe('f(integer, character varying, timestamp with time zone, character, integer[], text[])');
    expect(canonicalPgRoutineName('f("My Schema"."My Type"[], a "My Schema"."Other")')).toBe(
      'f("My Schema"."My Type"[], "My Schema"."Other")',
    );
    expect(splitRoutineName('my(fn)(a integer, b text)')).toEqual(['my(fn)', '(a integer, b text)']);
    expect(canonicalPgRoutineName('my(fn)(a integer, b text)')).toBe('my(fn)(integer, text)');
    // 双引号类型名内部包含 `(数字)` 时绝不误删，保持不同类型名签名区分度
    expect(canonicalPgRoutineName('f("t(1)")')).toBe('f("t(1)")');
    expect(canonicalPgRoutineName('f("t(2)")')).toBe('f("t(2)")');
    expect(canonicalPgRoutineName('f("t(1)")')).not.toBe(canonicalPgRoutineName('f("t(2)")'));
    expect(canonicalPgRoutineName('f(a "s(1)"."t(2)"[], b "a""(1)b")')).toBe('f("s(1)"."t(2)"[], "a""(1)b")');
  });
});

describe('PG 不透明对象类型位置枚举改写 remapOpaqueEnumTypeRefs', () => {
  const mkTypes = (entries: [string, string, string, string][]): QualifiedTypeRemap => {
    const map = new Map<string, Map<string, { schema: string; name: string }>>();
    for (const [fs, fn, ts, tn] of entries) {
      let inner = map.get(fs);
      if (!inner) map.set(fs, (inner = new Map()));
      inner.set(fn, { schema: ts, name: tn });
    }
    return map;
  };

  test('仅改写 :: 与 CAST(... AS ...) 类型位置，绝不误改同名列引用、表名或函数调用', () => {
    const types = mkTypes([['orders', 'status', 'orders', 'order_status']]);
    const viewSql =
      "CREATE VIEW public.v AS SELECT orders.status, c.n, 'a'::orders.status AS s1, " +
      "CAST(orders.status AS text) AS s2, CAST('b' AS orders.status[]) AS s3, " +
      'CAST(CAST(orders.status AS text) AS orders.status) AS s4, orders.status(1) AS fn ' +
      'FROM orders.orders JOIN orders.c ON orders.c.id = orders.orders.id';
    expect(remapOpaqueEnumTypeRefs(viewSql, types)).toBe(
      "CREATE VIEW public.v AS SELECT orders.status, c.n, 'a'::orders.order_status AS s1, " +
        "CAST(orders.status AS text) AS s2, CAST('b' AS orders.order_status[]) AS s3, " +
        'CAST(CAST(orders.status AS text) AS orders.order_status) AS s4, orders.status(1) AS fn ' +
        'FROM orders.orders JOIN orders.c ON orders.c.id = orders.orders.id',
    );

    // schema 改名场景：orders.status 映射到 sales.status，但表别名 orders.status 不受影响
    const schemaTypes = mkTypes([['orders', 'status', 'sales', 'status']]);
    expect(
      remapOpaqueEnumTypeRefs(
        "CREATE VIEW public.v AS SELECT orders.status, 'a'::orders.status AS s FROM orders.orders",
        schemaTypes,
      ),
    ).toBe("CREATE VIEW public.v AS SELECT orders.status, 'a'::sales.status AS s FROM orders.orders");
  });

  test('例程（函数 / 过程 / 聚合）仅改写参数类型、RETURNS、STYPE，绝不误改同名例程自身名与函数调用', () => {
    const types = mkTypes([['public', 'mood', 'public', 'feeling']]);

    // 1) 与枚举同名的普通函数：DDL 与 DROP 均完全不变
    const sameNameFn = {
      objType: 'function',
      name: 'mood(integer)',
      ddl: [
        "CREATE OR REPLACE FUNCTION public.mood(x integer) RETURNS integer LANGUAGE sql AS 'select x'",
        "COMMENT ON FUNCTION public.mood(x integer) IS 'same name'",
      ],
      drop: 'DROP FUNCTION public.mood(x integer)',
    };
    expect(remapOpaqueObjectEnumRefs(sameNameFn, types)).toBe(sameNameFn);

    // 2) 与枚举同名且参数/返回值/默认值使用该枚举的函数：自身名保留 public.mood，类型位置全部改为 public.feeling
    const enumFn = {
      objType: 'function',
      name: 'mood(public.mood, public.mood[])',
      ddl: [
        "CREATE OR REPLACE FUNCTION public.mood(x public.mood DEFAULT 'ok'::public.mood, y public.mood[]) RETURNS SETOF public.mood LANGUAGE sql BEGIN ATOMIC SELECT public.mood(1), 'ok'::public.mood; END",
        "COMMENT ON FUNCTION public.mood(x public.mood, y public.mood[]) IS 'fn'",
      ],
      drop: 'DROP FUNCTION public.mood(x public.mood, y public.mood[])',
    };
    expect(remapOpaqueObjectEnumRefs(enumFn, types)).toEqual({
      objType: 'function',
      name: 'mood(public.feeling, public.feeling[])',
      ddl: [
        "CREATE OR REPLACE FUNCTION public.mood(x public.feeling DEFAULT 'ok'::public.feeling, y public.feeling[]) RETURNS SETOF public.feeling LANGUAGE sql BEGIN ATOMIC SELECT public.mood(1), 'ok'::public.feeling; END",
        "COMMENT ON FUNCTION public.mood(x public.feeling, y public.feeling[]) IS 'fn'",
      ],
      drop: 'DROP FUNCTION public.mood(x public.feeling, y public.feeling[])',
    });

    // 3) RETURNS TABLE / PROCEDURE (IN/OUT/INOUT) / AGGREGATE (SFUNC 不改、STYPE 改)
    expect(
      remapOpaqueEnumTypeRefs(
        "CREATE OR REPLACE FUNCTION public.mood(IN a public.mood, OUT mood public.mood) RETURNS TABLE(mood public.mood, arr public.mood[]) LANGUAGE sql AS 'select a, a'",
        types,
      ),
    ).toBe(
      "CREATE OR REPLACE FUNCTION public.mood(IN a public.feeling, OUT mood public.feeling) RETURNS TABLE(mood public.feeling, arr public.feeling[]) LANGUAGE sql AS 'select a, a'",
    );
    expect(
      remapOpaqueEnumTypeRefs(
        'CREATE OR REPLACE PROCEDURE public.mood(IN a public.mood, OUT b public.mood, INOUT c public.mood) LANGUAGE plpgsql AS $$BEGIN END$$',
        types,
      ),
    ).toBe(
      'CREATE OR REPLACE PROCEDURE public.mood(IN a public.feeling, OUT b public.feeling, INOUT c public.feeling) LANGUAGE plpgsql AS $$BEGIN END$$',
    );
    expect(
      remapOpaqueEnumTypeRefs(
        'CREATE OR REPLACE AGGREGATE public.mood(public.mood) (SFUNC = public.mood, STYPE = public.mood, FINALFUNC = public.mood)',
        types,
      ),
    ).toBe(
      'CREATE OR REPLACE AGGREGATE public.mood(public.feeling) (SFUNC = public.mood, STYPE = public.feeling, FINALFUNC = public.mood)',
    );
  });

  test('域基类型、复合类型字段类型与枚举对调/轮换一趟改写', () => {
    const swap = mkTypes([
      ['public', 'a', 'public', 'b'],
      ['public', 'b', 'public', 'a'],
    ]);
    expect(
      remapOpaqueEnumTypeRefs(
        "CREATE DOMAIN public.d AS public.a DEFAULT 'ok'::public.b CONSTRAINT ck CHECK (VALUE <> 'x'::public.a)",
        swap,
      ),
    ).toBe(
      "CREATE DOMAIN public.d AS public.b DEFAULT 'ok'::public.a CONSTRAINT ck CHECK (VALUE <> 'x'::public.b)",
    );
    expect(remapOpaqueEnumTypeRefs('DROP DOMAIN public.a', swap)).toBe('DROP DOMAIN public.a');
    expect(remapOpaqueEnumTypeRefs('CREATE TYPE public.ct AS (a public.a, b public.b[])', swap)).toBe(
      'CREATE TYPE public.ct AS (a public.b, b public.a[])',
    );
    expect(remapOpaqueEnumTypeRefs('DROP TYPE public.a', swap)).toBe('DROP TYPE public.a');
  });
});

describe('PG 表达式列引用提取：保留字、EXTRACT、AT TIME ZONE 与多词类型强转（B1）', () => {
  test('跳过 EXTRACT 字段、AT TIME ZONE、多词 :: / CAST 类型名与未加引号保留字，但保留真实列引用与带引号同名列', () => {
    expect(columnRefs('extract(year from d)').map((t) => t.text)).toEqual(['d']);
    expect(columnRefs("((ts at time zone 'UTC'))::time").map((t) => t.text)).toEqual(['ts']);
    expect(columnRefs("((ts AT TIME ZONE 'UTC'::text))::time without time zone").map((t) => t.text)).toEqual([
      'ts',
    ]);
    expect(
      columnRefs('a::double precision + b::character varying(20) + c::bit varying').map((t) => t.text),
    ).toEqual(['a', 'b', 'c']);
    expect(
      columnRefs(
        'CAST(a AS double precision) + CAST(b AS timestamp(6) with time zone) + CAST(c AS national character varying(10))',
      ).map((t) => t.text),
    ).toEqual(['a', 'b', 'c']);
    expect(
      columnRefs("d + INTERVAL '1 day' + INTERVAL '1' DAY + DATE '2020-01-01'").map((t) => t.text),
    ).toEqual(['d']);
    expect(columnRefs('CASE WHEN a > 0 THEN 1 ELSE 0 END').map((t) => t.text)).toEqual(['a']);
    expect(columnRefs('CASE WHEN a > 0 THEN "end" ELSE 0 END').map((t) => t.text)).toEqual(['a', 'end']);
    expect(columnRefs('a COLLATE "C" = b COLLATE pg_catalog."default"').map((t) => t.text)).toEqual([
      'a',
      'b',
    ]);

    // 正向：非保留词作为真实列引用仍必须被识别
    expect(columnRefs('year + 1').map((t) => t.text)).toEqual(['year']);
    expect(columnRefs('precision + time + zone').map((t) => t.text)).toEqual(['precision', 'time', 'zone']);
    expect(columnRefs('extract(year from year)').map((t) => t.text)).toEqual(['year']);
    expect(columnRefs('a BETWEEN 1 AND 10').map((t) => t.text)).toEqual(['a']);
    expect(columnRefs('between + 1').map((t) => t.text)).toEqual(['between']);

    // renameInExpr 不破坏关键字/日期单位/多词类型，同时准确改写同名真实列
    expect(renameInExpr('extract(year from d) + year', 'year', 'yr')).toBe('extract(year from d) + yr');
    expect(renameInExpr('extract(year from year)', 'year', 'dt')).toBe('extract(year from dt)');
    expect(renameInExpr('((ts at time zone \'UTC\')::time) + "time"', 'time', 'tm')).toBe(
      "((ts at time zone 'UTC')::time) + tm",
    );
    expect(renameInExpr('a::double precision + precision', 'precision', 'prec')).toBe(
      'a::double precision + prec',
    );
    expect(renameInExpr('CASE WHEN a > 0 THEN "end" ELSE 0 END', 'end', 'end_at')).toBe(
      'CASE WHEN a > 0 THEN end_at ELSE 0 END',
    );
  });

  test('上下文跳过 IS [NOT] JSON / DOCUMENT / NORMALIZED 谓词关键字，同时保留同名真实列引用', () => {
    expect(columnRefs('s IS JSON').map((t) => t.text)).toEqual(['s']);
    expect(columnRefs('s IS NOT JSON').map((t) => t.text)).toEqual(['s']);
    expect(columnRefs('s IS JSON VALUE').map((t) => t.text)).toEqual(['s']);
    expect(columnRefs('s IS JSON ARRAY').map((t) => t.text)).toEqual(['s']);
    expect(columnRefs('s IS JSON SCALAR').map((t) => t.text)).toEqual(['s']);
    expect(columnRefs('s IS JSON OBJECT WITH UNIQUE KEYS').map((t) => t.text)).toEqual(['s']);
    expect(columnRefs('s IS NOT JSON OBJECT WITHOUT UNIQUE KEYS').map((t) => t.text)).toEqual(['s']);
    expect(columnRefs('s IS JSON WITH UNIQUE').map((t) => t.text)).toEqual(['s']);
    expect(columnRefs('x IS DOCUMENT').map((t) => t.text)).toEqual(['x']);
    expect(columnRefs('x IS NOT DOCUMENT').map((t) => t.text)).toEqual(['x']);
    expect(columnRefs('s IS NORMALIZED').map((t) => t.text)).toEqual(['s']);
    expect(columnRefs('s IS NOT NORMALIZED').map((t) => t.text)).toEqual(['s']);
    expect(columnRefs('s IS NFC NORMALIZED').map((t) => t.text)).toEqual(['s']);
    expect(columnRefs('s IS NOT NFKD NORMALIZED').map((t) => t.text)).toEqual(['s']);

    // 正向：非谓词位置的 json / document / normalized / nfc / object / keys 仍是真实列引用
    expect(columnRefs('json + document + normalized + nfc + object + keys').map((t) => t.text)).toEqual([
      'json',
      'document',
      'normalized',
      'nfc',
      'object',
      'keys',
    ]);
    expect(columnRefs('json IS JSON OBJECT WITH UNIQUE KEYS').map((t) => t.text)).toEqual(['json']);
    expect(columnRefs('document IS DOCUMENT').map((t) => t.text)).toEqual(['document']);
    expect(columnRefs('normalized IS NFC NORMALIZED').map((t) => t.text)).toEqual(['normalized']);

    expect(renameInExpr('json IS JSON OBJECT WITH UNIQUE KEYS', 'json', 'payload')).toBe(
      'payload IS JSON OBJECT WITH UNIQUE KEYS',
    );
    expect(renameInExpr('s IS JSON OBJECT WITH UNIQUE KEYS', 'object', 'obj')).toBe(
      's IS JSON OBJECT WITH UNIQUE KEYS',
    );
    expect(renameInExpr('document IS DOCUMENT', 'document', 'doc')).toBe('doc IS DOCUMENT');
    expect(renameInExpr('normalized IS NFC NORMALIZED', 'normalized', 'norm_txt')).toBe(
      'norm_txt IS NFC NORMALIZED',
    );

    // JSON_VALUE / JSON_QUERY / JSON_EXISTS / JSON_OBJECT SQL/JSON 子句
    expect(columnRefs("JSON_VALUE(doc, '$.date' RETURNING date)").map((t) => t.text)).toEqual(['doc']);
    expect(
      columnRefs(
        "JSON_VALUE(doc, '$.ts' RETURNING timestamp(6) with time zone DEFAULT fallback ON EMPTY)",
      ).map((t) => t.text),
    ).toEqual(['doc', 'fallback']);
    expect(columnRefs("JSON_QUERY(doc, '$.tags' RETURNING text[])").map((t) => t.text)).toEqual(['doc']);
    expect(
      columnRefs('JSON_QUERY(doc, \'$."quotes"\' RETURNING jsonb WITHOUT WRAPPER KEEP QUOTES)').map(
        (t) => t.text,
      ),
    ).toEqual(['doc']);
    expect(
      columnRefs(
        "JSON_QUERY(doc, '$.a' RETURNING jsonb WITH CONDITIONAL ARRAY WRAPPER OMIT QUOTES ON SCALAR STRING EMPTY ARRAY ON EMPTY EMPTY OBJECT ON ERROR)",
      ).map((t) => t.text),
    ).toEqual(['doc']);
    expect(
      columnRefs(
        "JSON_QUERY(doc, '$ ? (@.x == $y)' PASSING id AS y, other AS z RETURNING jsonb WITHOUT WRAPPER KEEP QUOTES)",
      ).map((t) => t.text),
    ).toEqual(['doc', 'id', 'other']);
    expect(
      columnRefs("JSON_OBJECT('k' VALUE absent ABSENT ON NULL WITH UNIQUE KEYS RETURNING jsonb)").map(
        (t) => t.text,
      ),
    ).toEqual(['absent']);
    expect(
      columnRefs("JSON_EXISTS(passing, '$.a' PASSING empty AS y UNKNOWN ON ERROR)").map((t) => t.text),
    ).toEqual(['passing', 'empty']);
    // R7-B1 / R7-B2 / 非阻塞: passing / key / value 作为真实列引用不被误吞
    expect(columnRefs("JSON_OBJECT('k' : passing RETURNING jsonb)").map((t) => t.text)).toEqual(['passing']);
    expect(
      columnRefs(
        "JSON_QUERY(doc, '$ ? (@.a == $x)' PASSING passing AS x RETURNING jsonb WITHOUT WRAPPER KEEP QUOTES)",
      ).map((t) => t.text),
    ).toEqual(['doc', 'passing']);
    expect(columnRefs('JSON_OBJECT(key : value RETURNING jsonb)').map((t) => t.text)).toEqual([
      'key',
      'value',
    ]);
    expect(columnRefs('JSON_OBJECT(key VALUE value, k2 : v2 RETURNING jsonb)').map((t) => t.text)).toEqual([
      'key',
      'value',
      'k2',
      'v2',
    ]);
    expect(columnRefs("JSON_OBJECT('k' VALUE value FORMAT JSON)").map((t) => t.text)).toEqual(['value']);
    expect(columnRefs("JSON_OBJECT('k' VALUE value::text)").map((t) => t.text)).toEqual(['value']);
    expect(columnRefs("JSON_OBJECT('k' VALUE value || 'a')").map((t) => t.text)).toEqual(['value']);
    expect(renameInExpr("JSON_VALUE(doc, '$.date' RETURNING date)", 'date', 'dt')).toBe(
      "JSON_VALUE(doc, '$.date' RETURNING date)",
    );
    expect(
      renameInExpr(
        'JSON_QUERY(doc, \'$."quotes"\' RETURNING jsonb WITHOUT WRAPPER KEEP QUOTES)',
        'quotes',
        'dt',
      ),
    ).toBe('JSON_QUERY(doc, \'$."quotes"\' RETURNING jsonb WITHOUT WRAPPER KEEP QUOTES)');
  });
});
