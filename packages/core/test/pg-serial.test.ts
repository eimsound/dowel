// PostgreSQL serial 家族（serial / bigserial / smallserial）写入展开、IR 派生、规划器、宏、剪贴板与校验单测。
import { describe, expect, test } from 'vitest';

import {
  addColumn,
  type Column,
  copyTables,
  createSchema,
  createSequence,
  createTable,
  dropColumn,
  dropSequence,
  dropTable,
  EditError,
  emptyModel,
  isPgSerialArrayType,
  MacroError,
  macros,
  type Model,
  normalizeType,
  parseClipboard,
  parsePgSerialType,
  PG_SERIAL_BASE,
  PG_SERIAL_KINDS,
  pgSerialOf,
  PlanError,
  plan,
  planPaste,
  renameColumn,
  renameSequence,
  renameTable,
  runMacro,
  runMutator,
  type Sequence,
  type SequenceOptions,
  serializeClipboard,
  setColumnType,
  setComment,
  setDefault,
  setGenerated,
  setIdentity,
  setNotNull,
  setSequenceOwnedBy,
  validate,
} from '../src/index.ts';

const col = (m: Model, id: string): Column => m.objects[id] as Column;
const seqsOf = (m: Model): Sequence[] =>
  Object.values(m.objects).filter((o): o is Sequence => o.kind === 'sequence');

const setupPg = (tableName = 't') => {
  const m = emptyModel('pg');
  const s = createSchema(m, 'public', 's1');
  const t = createTable(m, s, tableName, 't1');
  return { m, s, t };
};

const expandMacro = (m: Model, name: string, args: unknown, refs = new Map<string, string>()) => {
  const a = structuredClone(m);
  const b = structuredClone(m);
  const r = runMacro(a, name, args, refs);
  if (r.ops.length) runMutator(b, 'batch', { ops: r.ops });
  expect(a).toEqual(b);
  return { m: a, ops: r.ops, names: r.ops.map((o) => o.name), refs: r.refs };
};

const expectMacroErr = (
  m: Model,
  name: string,
  args: unknown,
  refs = new Map<string, string>(),
): MacroError => {
  try {
    runMacro(structuredClone(m), name, args, refs);
  } catch (e) {
    expect(e).toBeInstanceOf(MacroError);
    expect(e).toBeInstanceOf(EditError);
    return e as MacroError;
  }
  throw new Error('预期抛出 MacroError');
};

describe('pg/serial 纯函数契约', () => {
  test('PG_SERIAL_KINDS 与 PG_SERIAL_BASE 契约', () => {
    expect(PG_SERIAL_KINDS).toEqual(['serial', 'bigserial', 'smallserial']);
    expect(PG_SERIAL_BASE).toEqual({
      serial: 'integer',
      bigserial: 'bigint',
      smallserial: 'smallint',
    });
    expect(normalizeType('serial', 'pg')).toBe('serial');
    expect(normalizeType('BIGSERIAL', 'pg')).toBe('bigserial');
    expect(normalizeType('smallserial', 'pg')).toBe('smallserial');
  });

  test('parsePgSerialType 与 isPgSerialArrayType 正反例', () => {
    expect(parsePgSerialType('serial')).toBe('serial');
    expect(parsePgSerialType('SERIAL4')).toBe('serial');
    expect(parsePgSerialType('  SeRiAl  ')).toBe('serial');
    expect(parsePgSerialType('bigserial')).toBe('bigserial');
    expect(parsePgSerialType('  serial8\t')).toBe('bigserial');
    expect(parsePgSerialType('smallserial')).toBe('smallserial');
    expect(parsePgSerialType('Serial2')).toBe('smallserial');

    for (const neg of [
      '"serial"',
      '"BIGSERIAL"',
      'serial[]',
      'BIGSERIAL [ ]',
      'public.serial',
      'serial(4)',
      'integer',
      'bigint',
      'smallint',
      '',
      'constructor',
      '__proto__',
    ]) {
      expect(parsePgSerialType(neg), neg).toBeNull();
    }

    expect(isPgSerialArrayType('serial[]')).toBe(true);
    expect(isPgSerialArrayType('BIGSERIAL [ ]')).toBe(true);
    expect(isPgSerialArrayType('serial4[][]')).toBe(true);
    expect(isPgSerialArrayType('  smallserial [ ] [ ] ')).toBe(true);
    expect(isPgSerialArrayType('serial')).toBe(false);
    expect(isPgSerialArrayType('"serial"[]')).toBe(false);
    expect(isPgSerialArrayType('public.serial[]')).toBe(false);
    expect(isPgSerialArrayType('integer[]')).toBe(false);
  });

  test('pgSerialOf 三条件派生（正例、逐条反例与手建导入模型）', () => {
    const { m, s, t } = setupPg();
    const idCol = addColumn(m, t, { id: 'c_id', name: 'id', type: 'serial' });
    const bigCol = addColumn(m, t, { id: 'c_big', name: 'big', type: 'bigserial' });
    const smallCol = addColumn(m, t, { id: 'c_small', name: 'small', type: 'smallserial' });

    expect(pgSerialOf(m, col(m, idCol))?.kind).toBe('serial');
    expect(pgSerialOf(m, col(m, bigCol))?.kind).toBe('bigserial');
    expect(pgSerialOf(m, col(m, smallCol))?.kind).toBe('smallserial');

    // 不看 notNull
    setNotNull(m, idCol, false);
    expect(pgSerialOf(m, col(m, idCol))?.kind).toBe('serial');

    // kind 按列类型而非序列自己的 options.type
    const idSeq = pgSerialOf(m, col(m, idCol))!.sequence;
    idSeq.options.type = 'bigint';
    expect(pgSerialOf(m, col(m, idCol))?.kind).toBe('serial');

    // 非 pg 方言
    expect(pgSerialOf({ dialect: 'mysql', objects: m.objects }, col(m, idCol))).toBeNull();

    // 缺失任一条件均为 null
    expect(pgSerialOf(m, { ...col(m, idCol), type: 'text' })).toBeNull();
    expect(pgSerialOf(m, { ...col(m, idCol), typeRef: 'e1' })).toBeNull();
    expect(pgSerialOf(m, { ...col(m, idCol), default: null })).toBeNull();
    expect(pgSerialOf(m, { ...col(m, idCol), default: { expr: '0' } })).toBeNull();

    const otherCol = addColumn(m, t, { id: 'c_other', name: 'other', type: 'integer' });
    const unownedSeq = createSequence(m, s, 'free_seq', { type: 'integer' }, 'seq_free');
    expect(pgSerialOf(m, { ...col(m, idCol), default: { nextval: unownedSeq } })).toBeNull();
    setSequenceOwnedBy(m, unownedSeq, otherCol);
    expect(pgSerialOf(m, { ...col(m, idCol), default: { nextval: unownedSeq } })).toBeNull();

    // 手建“导入风格”模型：explicit 名序列 + ownedBy + nextval
    const imported = emptyModel('pg');
    const is = createSchema(imported, 'public', 'is1');
    const it = createTable(imported, is, 'legacy', 'it1');
    const ic = addColumn(imported, it, { id: 'ic1', name: 'lid', type: 'bigint' });
    const iSeq = createSequence(imported, is, 'custom_legacy_seq', { type: 'bigint' }, 'iseq1');
    setSequenceOwnedBy(imported, iSeq, ic);
    setDefault(imported, ic, { nextval: iSeq });
    const hit = pgSerialOf(imported, col(imported, ic));
    expect(hit?.kind).toBe('bigserial');
    expect(hit?.sequence.id).toBe(iSeq);
  });
});

describe('addColumn serial 展开与边界', () => {
  test.each([
    ['serial', 'integer'],
    ['serial4', 'integer'],
    ['BIGSERIAL', 'bigint'],
    ['serial8', 'bigint'],
    ['  smallserial  ', 'smallint'],
    ['Serial2', 'smallint'],
  ] as const)('%s 展开为 %s + NOT NULL + 推导序列', (raw, expectedBase) => {
    const { m, t } = setupPg();
    const cid = addColumn(m, t, { id: 'c1', name: 'id', type: raw });
    const c = col(m, cid);
    expect(c.type).toBe(expectedBase);
    expect(c.notNull).toBe(true);
    expect(c.typeRef).toBeNull();
    const seqs = seqsOf(m);
    expect(seqs).toHaveLength(1);
    const seq = seqs[0]!;
    expect(c.default).toEqual({ nextval: seq.id });
    expect(seq.name).toBe('t_id_seq');
    expect(seq.nameMode).toBe('derived');
    expect(seq.ownedBy).toBe(cid);
    expect(seq.options).toEqual({
      type: expectedBase,
      increment: '1',
      min: null,
      max: null,
      start: null,
      cache: '1',
      cycle: false,
    });
    expect(validate(m)).toEqual([]);
  });

  test('命名冲突与长多字节名截断 ≤ 63 字节', () => {
    const { m, s, t } = setupPg();
    createTable(m, s, 't_id_seq', 't_conflict');
    const cid = addColumn(m, t, { id: 'c1', name: 'id', type: 'serial' });
    expect(pgSerialOf(m, col(m, cid))?.sequence.name).toBe('t_id_seq1');

    const longTbl = createTable(m, s, '表'.repeat(15), 't_long');
    const longCol = addColumn(m, longTbl, { id: 'c_long', name: '列'.repeat(15), type: 'bigserial' });
    const longSeqName = pgSerialOf(m, col(m, longCol))!.sequence.name;
    expect(new TextEncoder().encode(longSeqName).length).toBeLessThanOrEqual(63);
    expect(validate(m)).toEqual([]);
  });

  test('确定性：相同操作在两份克隆上生成完全一致的模型与序列 ID', () => {
    const { m: m1, t: t1 } = setupPg();
    const m2 = structuredClone(m1);
    addColumn(m1, t1, { id: 'col_det', name: 'id', type: 'serial' });
    addColumn(m2, t1, { id: 'col_det', name: 'id', type: 'serial' });
    expect(m1).toEqual(m2);
  });

  test('写入前拒绝不合法组合，失败时模型保持不变', () => {
    const { m, t } = setupPg();
    const before = structuredClone(m);
    expect(() => addColumn(m, t, { name: 'a', type: 'serial', identity: { always: true } })).toThrow(
      'IDENTITY 列不能同时是 serial',
    );
    expect(m).toEqual(before);

    expect(() =>
      addColumn(m, t, { name: 'a', type: 'serial', generated: { expr: '1', stored: true } }),
    ).toThrow('生成列不能改成 serial');
    expect(m).toEqual(before);

    expect(() => addColumn(m, t, { name: 'a', type: 'serial', default: { expr: '0' } })).toThrow(
      '列已有默认值，不能改成 serial，请先清空默认值',
    );
    expect(m).toEqual(before);

    expect(() => addColumn(m, t, { name: 'a', type: 'BIGSERIAL [ ]' })).toThrow('serial 不能用作数组类型');
    expect(m).toEqual(before);
  });

  test('非 PG 方言不展开序列', () => {
    for (const dialect of ['sqlite', 'mysql', 'mssql'] as const) {
      const m = emptyModel(dialect);
      const s = createSchema(m, dialect === 'sqlite' ? 'main' : dialect === 'mysql' ? 'default' : 'dbo', 's');
      const t = createTable(m, s, 'items', 't');
      const cid = addColumn(m, t, { id: 'c1', name: 'id', type: 'serial' });
      expect(seqsOf(m)).toEqual([]);
      expect(col(m, cid).default).toBeNull();
    }
  });
});

describe('setColumnType serial 转换、复用、范围裁剪与生命周期', () => {
  test('普通列 → serial；变体切换复用同序列与 ID；切普通类型保留序列与默认值', () => {
    const { m, t } = setupPg();
    const cid = addColumn(m, t, { id: 'c1', name: 'id', type: 'integer' });
    setColumnType(m, cid, 'serial');
    const seq1 = pgSerialOf(m, col(m, cid))!.sequence;
    expect(col(m, cid).notNull).toBe(true);
    expect(seq1.options.type).toBe('integer');

    setColumnType(m, cid, 'bigserial');
    const seq2 = pgSerialOf(m, col(m, cid))!.sequence;
    expect(seq2.id).toBe(seq1.id);
    expect(col(m, cid).type).toBe('bigint');
    expect(seq2.options.type).toBe('bigint');

    setColumnType(m, cid, 'smallserial');
    expect(pgSerialOf(m, col(m, cid))!.sequence.id).toBe(seq1.id);
    expect(col(m, cid).type).toBe('smallint');
    expect(seq2.options.type).toBe('smallint');

    // 同种 serial 幂等：前后深度相等
    const snapBefore = structuredClone(m);
    setColumnType(m, cid, 'SERIAL2');
    expect(m).toEqual(snapBefore);

    // 切普通类型（包括 integer / bigint / text / "serial"）：仅改列类型，不动 default 和序列
    for (const plain of ['integer', 'bigint', 'text', '"serial"']) {
      setColumnType(m, cid, plain);
      expect(col(m, cid).type).toBe(plain);
      expect(col(m, cid).default).toEqual({ nextval: seq1.id });
      expect(seqsOf(m)).toHaveLength(1);
      expect(seqsOf(m)[0]!.options.type).toBe('smallint');
    }
  });

  test('序列缩窄时按 BigInt 裁剪超出新类型的 min/max/start', () => {
    const { m, t } = setupPg();
    const cid = addColumn(m, t, { id: 'c1', name: 'id', type: 'bigserial' });
    const seq = pgSerialOf(m, col(m, cid))!.sequence;

    // 升序：min/max 超出 smallint 范围归 null，且 start=-100 小于归 null 后的默认升序最小 1 → 也归 null
    seq.options.min = '-50000';
    seq.options.max = '9007199254740995'; // > Number.MAX_SAFE_INTEGER
    seq.options.start = '-100';
    setColumnType(m, cid, 'smallserial');
    expect(seq.options).toMatchObject({ type: 'smallint', min: null, max: null, start: null });

    // 降序：max 超范围归 null，start=100 大于归 null 后的默认降序最大 -1 → 归 null
    setColumnType(m, cid, 'bigserial');
    seq.options.increment = '-1';
    seq.options.min = '-30000';
    seq.options.max = '50000';
    seq.options.start = '100';
    setColumnType(m, cid, 'smallserial');
    expect(seq.options).toMatchObject({ type: 'smallint', min: '-30000', max: null, start: null });

    // 在新范围内且满足 [effectiveMin, effectiveMax] 的显式参数保留
    setColumnType(m, cid, 'serial');
    seq.options.increment = '1';
    seq.options.min = '10';
    seq.options.max = '1000';
    seq.options.start = '50';
    setColumnType(m, cid, 'smallserial');
    expect(seq.options).toMatchObject({ type: 'smallint', min: '10', max: '1000', start: '50' });
  });

  test('清空 default 后重新设 serial 复用孤儿归属序列（多序列时按最小 id 确定性选取）', () => {
    const { m, s, t } = setupPg();
    const cid = addColumn(m, t, { id: 'c1', name: 'id', type: 'serial' });
    const seqId = pgSerialOf(m, col(m, cid))!.sequence.id;
    setDefault(m, cid, null);
    expect(pgSerialOf(m, col(m, cid))).toBeNull();

    setColumnType(m, cid, 'bigserial');
    expect(seqsOf(m)).toHaveLength(1);
    expect(pgSerialOf(m, col(m, cid))?.sequence.id).toBe(seqId);
    expect(pgSerialOf(m, col(m, cid))?.sequence.name).toBe('t_id_seq');

    // 多个孤儿归属序列时选最小 id
    setDefault(m, cid, null);
    const zSeq = createSequence(m, s, 'z_extra', { type: 'integer' }, '00000000-0000-0000-0000-000000000001');
    setSequenceOwnedBy(m, zSeq, cid);
    setColumnType(m, cid, 'smallserial');
    expect(pgSerialOf(m, col(m, cid))?.sequence.id).toBe(zSeq);
  });

  test('setColumnType 拒绝已有非归属默认 / identity / generated / array', () => {
    const { m, s, t } = setupPg();
    const cExpr = addColumn(m, t, { id: 'c_expr', name: 'e', type: 'integer', default: { expr: '1' } });
    const sharedSeq = createSequence(m, s, 'shared_seq', { type: 'integer' }, 'shared');
    const cShared = addColumn(m, t, {
      id: 'c_sh',
      name: 'sh',
      type: 'integer',
      default: { nextval: sharedSeq },
    });
    const cId = addColumn(m, t, { id: 'c_id', name: 'id2', type: 'integer', identity: { always: true } });
    const cGen = addColumn(m, t, {
      id: 'c_gen',
      name: 'g',
      type: 'integer',
      generated: { expr: '1', stored: true },
    });

    const snap = structuredClone(m);
    expect(() => setColumnType(m, cExpr, 'serial')).toThrow('列已有默认值，不能改成 serial，请先清空默认值');
    expect(() => setColumnType(m, cShared, 'serial')).toThrow(
      '列已有默认值，不能改成 serial，请先清空默认值',
    );
    expect(() => setColumnType(m, cId, 'serial')).toThrow(
      'IDENTITY 列不能改成 serial，请先取消自增（IDENTITY）',
    );
    expect(() => setColumnType(m, cGen, 'serial')).toThrow('生成列不能改成 serial');
    expect(() => setColumnType(m, cExpr, 'serial[]')).toThrow('serial 不能用作数组类型');
    expect(m).toEqual(snap);
  });

  test('renameTable / renameColumn 同步重命名推导序列；dropColumn / dropTable 同步删序列', () => {
    const { m, t } = setupPg('users');
    const cid = addColumn(m, t, { id: 'c1', name: 'id', type: 'serial' });
    const seqId = pgSerialOf(m, col(m, cid))!.sequence.id;
    expect(col(m, cid)).toBeDefined();
    expect(m.objects[seqId]).toMatchObject({ name: 'users_id_seq' });

    renameColumn(m, cid, 'uid');
    expect(m.objects[seqId]).toMatchObject({ name: 'users_uid_seq' });

    renameTable(m, t, 'accounts');
    expect(m.objects[seqId]).toMatchObject({ name: 'accounts_uid_seq' });

    const mDropCol = structuredClone(m);
    dropColumn(mDropCol, cid);
    expect(mDropCol.objects[seqId]).toBeUndefined();

    dropTable(m, t);
    expect(m.objects[seqId]).toBeUndefined();
  });
});

describe('PG 规划器：serial DDL 与 alterSequence START WITH 修复', () => {
  test('从空 schema 建表与 serial → bigserial 迁移 SQL', () => {
    const empty = emptyModel('pg');
    createSchema(empty, 'public', 's1');

    const m1 = structuredClone(empty);
    const t = createTable(m1, 's1', 't', 't1');
    const cid = addColumn(m1, t, { id: 'c1', name: 'id', type: 'serial' });

    const createSteps = plan(empty, m1);
    const createSeqSql = createSteps.find((s) => s.kind === 'createSequence')?.sql;
    const createTblSql = createSteps.find((s) => s.kind === 'createTable')?.sql;
    const ownedSql = createSteps.find((s) => s.kind === 'sequenceOwnedBy')?.sql;
    expect(createSeqSql).toContain('CREATE SEQUENCE public.t_id_seq AS integer');
    expect(createTblSql).toContain("DEFAULT nextval('public.t_id_seq'::regclass)");
    expect(createTblSql).toContain('NOT NULL');
    expect(ownedSql).toContain('ALTER SEQUENCE public.t_id_seq OWNED BY public.t.id');

    const m2 = structuredClone(m1);
    setColumnType(m2, cid, 'bigserial');
    const migSteps = plan(m1, m2);
    expect(migSteps.find((s) => s.kind === 'alterSequence')?.sql).toContain(
      'ALTER SEQUENCE public.t_id_seq AS bigint',
    );
    expect(migSteps.find((s) => s.kind === 'alterType')?.sql).toContain('TYPE bigint');
  });

  test('alterSequence 当目标 start 为 null 且原 start 非空或类型变化时输出 START WITH（不发射 RESTART）', () => {
    const base = emptyModel('pg');
    const s = createSchema(base, 'public', 's1');
    createSequence(
      base,
      s,
      'big_s',
      { type: 'bigint', start: '100', increment: '1', min: null, max: null },
      'q1',
    );

    // 缩窄 bigint → integer（原 start 在 int32 内）且 start 归 null：必须发射 START WITH 1，绝不发射 RESTART
    const shrunk = structuredClone(base);
    const qs = shrunk.objects.q1 as Sequence;
    qs.options.type = 'integer';
    qs.options.start = null;
    const shrunkSteps = plan(base, shrunk).map((st) => st.sql);
    expect(shrunkSteps).toEqual([
      'ALTER SEQUENCE public.big_s AS integer INCREMENT BY 1 NO MINVALUE NO MAXVALUE START WITH 1 CACHE 1 NO CYCLE',
    ]);
    expect(shrunkSteps[0]).not.toContain('RESTART');

    // 同类型仅清空 start：有 min 时输出 START WITH <min>
    const sameTypeWithMin = emptyModel('pg');
    const s2 = createSchema(sameTypeWithMin, 'public', 's1');
    createSequence(sameTypeWithMin, s2, 'min_s', { type: 'integer', min: '10', start: '50' }, 'q2');
    const clearedStart = structuredClone(sameTypeWithMin);
    (clearedStart.objects.q2 as Sequence).options.start = null;
    const clearedSql = plan(sameTypeWithMin, clearedStart)[0]!.sql;
    // 同类型修改不输出冗余 AS <type>（避免触发 PG init_params 的 reset_min_value/reset_max_value）
    expect(clearedSql).toBe(
      'ALTER SEQUENCE public.min_s INCREMENT BY 1 MINVALUE 10 NO MAXVALUE START WITH 10 CACHE 1 NO CYCLE',
    );
    expect(clearedSql).not.toContain('RESTART');

    // 降序序列：输出 START WITH -1（或有 max 时 START WITH <max>）
    const descFrom = emptyModel('pg');
    const s3 = createSchema(descFrom, 'public', 's1');
    createSequence(descFrom, s3, 'desc_s', { type: 'bigint', increment: '-1', start: '-100' }, 'q3');
    const descTo = structuredClone(descFrom);
    (descTo.objects.q3 as Sequence).options.type = 'integer';
    (descTo.objects.q3 as Sequence).options.start = null;
    const descSql = plan(descFrom, descTo)[0]!.sql;
    expect(descSql).toContain('START WITH -1');
    expect(descSql).not.toContain('RESTART');

    const descMaxFrom = emptyModel('pg');
    const s3b = createSchema(descMaxFrom, 'public', 's1');
    createSequence(
      descMaxFrom,
      s3b,
      'desc_max_s',
      { type: 'integer', increment: '-1', max: '-10', start: '-100' },
      'q3b',
    );
    const descMaxTo = structuredClone(descMaxFrom);
    (descMaxTo.objects.q3b as Sequence).options.start = null;
    expect(plan(descMaxFrom, descMaxTo)[0]!.sql).toContain('MAXVALUE -10 START WITH -10');

    // 类型不变且前后 start 均为 null，只改 cache 时不额外输出 START WITH
    const cacheFrom = emptyModel('pg');
    const s4 = createSchema(cacheFrom, 'public', 's1');
    createSequence(cacheFrom, s4, 'cache_s', { type: 'integer', start: null, cache: '1' }, 'q4');
    const cacheTo = structuredClone(cacheFrom);
    (cacheTo.objects.q4 as Sequence).options.cache = '10';
    expect(plan(cacheFrom, cacheTo)[0]!.sql).not.toContain('START WITH');
  });

  // PG 省略 START WITH 会保留旧 seqstart：前后 start 都为 null 时，原有效起始值仍在新范围内的修改需按目标默认值补发 START WITH
  const alterSeqSql = (opts: Partial<SequenceOptions>, patch: Partial<SequenceOptions>): string => {
    const from = emptyModel('pg');
    createSequence(from, createSchema(from, 'public', 's1'), 'x', { type: 'integer', ...opts }, 'q');
    const to = structuredClone(from);
    Object.assign((to.objects.q as Sequence).options, patch);
    const steps = plan(from, to);
    expect(steps.map((st) => st.kind)).toEqual(['alterSequence']);
    return steps[0]!.sql;
  };

  test.each<[string, Partial<SequenceOptions>, Partial<SequenceOptions>, string | null]>([
    ['升序 min 10 → null', { min: '10' }, { min: null }, '1'],
    ['递增方向翻转且有显式 min/max', { min: '-100', max: '100' }, { increment: '-1' }, '100'],
    ['降序 max -5 → null', { increment: '-1', max: '-5' }, { max: null }, '-1'],
    ['显式 start 清空为 null', { min: '10', start: '50' }, { start: null }, '10'],
    ['显式 start 清空且恰好等于默认值', { start: '1' }, { start: null, cache: '5' }, null],
    [
      'bigint → integer 安全缩窄（start 在范围内）且显式 start 清空',
      { type: 'bigint', start: '500' },
      { type: 'integer', start: null },
      '1',
    ],
    ['仅类型缩窄，有效起始值不变', { type: 'bigint' }, { type: 'integer' }, null],
    ['升序 max 变化不影响默认起始值', {}, { max: '1000' }, null],
    ['降序 min 变化不影响默认起始值', { increment: '-1' }, { min: '-1000' }, null],
    ['同方向改步长', {}, { increment: '5' }, null],
    ['目标显式 start 原样输出（原起点仍在新范围内）', { start: '30' }, { min: '10', start: '20' }, '20'],
  ])('alterSequence START WITH：%s', (_, opts, patch, start) => {
    const sql = alterSeqSql(opts, patch);
    expect(sql).not.toContain('RESTART');
    if (start === null) expect(sql).not.toContain('START WITH');
    else expect(sql).toContain(` START WITH ${start} CACHE`);
  });

  test('identity 列改选项同样按有效起始值补发 SET START WITH（不发射 RESTART）', () => {
    const alterIdentity = (init: Partial<SequenceOptions>, patch: Partial<SequenceOptions>) => {
      const { m: from, t } = setupPg();
      const cid = addColumn(from, t, {
        id: 'c1',
        name: 'id',
        type: 'integer',
        notNull: true,
        identity: { always: false, options: init },
      });
      const to = structuredClone(from);
      Object.assign(col(to, cid).identity!.options, patch);
      const sql = plan(from, to).find((st) => st.kind === 'alterIdentity')!.sql;
      expect(sql).not.toContain('RESTART');
      return sql;
    };

    const sMin = alterIdentity({ min: '-100', max: '100', start: '50' }, { min: '10', start: null });
    expect(sMin).toContain('SET MINVALUE 10');
    expect(sMin).toContain('SET START WITH 10');

    const sKeepStart = alterIdentity({ min: '-100', max: '100', start: '50' }, { min: '10' });
    expect(sKeepStart).toContain('SET MINVALUE 10');
    expect(sKeepStart).toContain('SET START WITH 50');

    const sClearMin = alterIdentity({ min: '10' }, { min: null });
    expect(sClearMin).toContain('SET NO MINVALUE');
    expect(sClearMin).toContain('SET START WITH 1');

    const sFlip = alterIdentity({ min: '-100', max: '100' }, { increment: '-1' });
    expect(sFlip).toContain('SET START WITH 100');

    const sClearStart = alterIdentity({ min: '10', start: '50' }, { start: null });
    expect(sClearStart).toContain('SET START WITH 10');

    expect(alterIdentity({}, { cache: '10' })).not.toContain('START WITH');
  });

  test('alterSequence 同类型省略冗余 AS <type>，跨类型反转方向或重置极值时显式输出 MINVALUE 1 / MAXVALUE -1', () => {
    // 同类型降序（默认 min = -2147483648）→ 升序（默认 min = 1）：必须省略 AS integer
    const descToAsc = alterSeqSql(
      { type: 'integer', increment: '-2', min: null, max: '50000', start: null },
      { increment: '5', min: null, max: null, start: '100' },
    );
    expect(descToAsc).toBe(
      'ALTER SEQUENCE public.x INCREMENT BY 5 NO MINVALUE NO MAXVALUE START WITH 100 CACHE 1 NO CYCLE',
    );
    expect(descToAsc).not.toContain(' AS ');

    // 同类型升序（默认 max = 32767）→ 降序（默认 max = -1）：必须省略 AS smallint
    const ascToDesc = alterSeqSql(
      { type: 'smallint', increment: '10', min: '-10', max: null, start: null },
      { increment: '-1', min: '-100', max: null, start: '-10' },
    );
    expect(ascToDesc).toBe(
      'ALTER SEQUENCE public.x INCREMENT BY -1 MINVALUE -100 NO MAXVALUE START WITH -10 CACHE 1 NO CYCLE',
    );
    expect(ascToDesc).not.toContain(' AS ');

    // 跨类型升序（默认 max = 2147483647 == oldTypeMax）→ bigint 降序（max = null）：
    // 带 AS bigint 会触发 PG reset_max_value，必须显式输出 MAXVALUE -1
    const widenFlipDesc = alterSeqSql(
      { type: 'integer', increment: '10', min: '-50000', max: null, start: '-1' },
      { type: 'bigint', increment: '-10', min: '-100', max: null, start: null },
    );
    expect(widenFlipDesc).toBe(
      'ALTER SEQUENCE public.x AS bigint INCREMENT BY -10 MINVALUE -100 MAXVALUE -1 CACHE 1 NO CYCLE',
    );

    // 跨类型降序（默认 min = -9223372036854775808 == oldTypeMin）→ smallint 升序（min = null）：
    // 带 AS smallint 会触发 PG reset_min_value，必须显式输出 MINVALUE 1
    const narrowFlipAsc = alterSeqSql(
      { type: 'bigint', increment: '-1', min: null, max: '100', start: '50' },
      { type: 'smallint', increment: '1', min: null, max: null, start: '50' },
    );
    expect(narrowFlipAsc).toBe(
      'ALTER SEQUENCE public.x AS smallint INCREMENT BY 1 MINVALUE 1 NO MAXVALUE START WITH 50 CACHE 1 NO CYCLE',
    );

    // 同方向跨类型且旧显式 min 恰好等于 oldTypeMin → 归 null：同样需显式输出 MINVALUE 1
    const sameDirExtremeMin = alterSeqSql(
      { type: 'integer', increment: '1', min: '-2147483648', max: null, start: '10' },
      { type: 'bigint', increment: '1', min: null, max: null, start: '10' },
    );
    expect(sameDirExtremeMin).toBe(
      'ALTER SEQUENCE public.x AS bigint INCREMENT BY 1 MINVALUE 1 NO MAXVALUE START WITH 10 CACHE 1 NO CYCLE',
    );

    // 同方向跨类型且旧显式 max 恰好等于 oldTypeMax → 归 null：同样需显式输出 MAXVALUE -1
    const sameDirExtremeMax = alterSeqSql(
      { type: 'integer', increment: '-1', min: null, max: '2147483647', start: '-10' },
      { type: 'bigint', increment: '-1', min: null, max: null, start: '-10' },
    );
    expect(sameDirExtremeMax).toBe(
      'ALTER SEQUENCE public.x AS bigint INCREMENT BY -1 NO MINVALUE MAXVALUE -1 START WITH -10 CACHE 1 NO CYCLE',
    );
  });

  test('IDENTITY 缩窄先更新序列选项再改类型，放宽先改类型再更新序列选项（绝不发射 RESTART）', () => {
    const { m: mBig, t } = setupPg();
    const cid = addColumn(mBig, t, {
      id: 'c1',
      name: 'id',
      type: 'bigint',
      notNull: true,
      identity: {
        always: false,
        options: { type: 'bigint', min: '-5000000000', max: '5000000000', start: '100' },
      },
    });
    const mInt = structuredClone(mBig);
    setColumnType(mInt, cid, 'integer');
    col(mInt, cid).identity!.options.min = '-100';
    col(mInt, cid).identity!.options.max = '1000';

    // 缩窄：必须先 SET MINVALUE/MAXVALUE，再 ALTER COLUMN ... TYPE integer
    const narrowSteps = plan(mBig, mInt);
    expect(narrowSteps.map((s) => s.kind)).toEqual(['alterIdentity', 'alterType']);
    expect(narrowSteps[0]!.sql).toContain('SET MINVALUE -100 SET MAXVALUE 1000');
    expect(narrowSteps[1]!.sql).toContain('TYPE integer');
    expect(narrowSteps.map((s) => s.sql).join('\n')).not.toContain('RESTART');

    // 放宽：必须先 ALTER COLUMN ... TYPE bigint，再 SET MINVALUE/MAXVALUE
    const widenSteps = plan(mInt, mBig);
    expect(widenSteps.map((s) => s.kind)).toEqual(['alterType', 'alterIdentity']);
    expect(widenSteps[0]!.sql).toContain('TYPE bigint');
    expect(widenSteps[1]!.sql).toContain('SET MINVALUE -5000000000 SET MAXVALUE 5000000000');
    expect(widenSteps.map((s) => s.sql).join('\n')).not.toContain('RESTART');
  });
});

describe('PG 规划器：ALTER SEQUENCE 范围收紧越界拦截（#173）', () => {
  const planErr = (fn: () => unknown): PlanError => {
    try {
      fn();
    } catch (e) {
      expect(e).toBeInstanceOf(PlanError);
      return e as PlanError;
    }
    throw new Error('预期抛出 PlanError');
  };

  const seqPair = (fromOpts: Partial<SequenceOptions>, toOpts: Partial<SequenceOptions>) => {
    const from = emptyModel('pg');
    createSequence(from, createSchema(from, 'public', 's1'), 'x', { type: 'integer', ...fromOpts }, 'q');
    const to = structuredClone(from);
    Object.assign((to.objects.q as Sequence).options, toOpts);
    return { from, to };
  };

  test.each<[string, Partial<SequenceOptions>, Partial<SequenceOptions>, string, string]>([
    ['#1 升序收紧下界：min null → 10', {}, { min: '10' }, '1', '[10, 2147483647]'],
    ['#1b 升序收紧下界即使目标显式指定 start', {}, { min: '10', start: '20' }, '1', '[10, 2147483647]'],
    [
      '#2 降序收紧上界：max -5 → -20',
      { increment: '-1', max: '-5' },
      { max: '-20' },
      '-5',
      '[-2147483648, -20]',
    ],
    ['#3a 改变递增方向：1 → -1（默认 min/max）', {}, { increment: '-1' }, '1', '[-2147483648, -1]'],
    [
      '#3b 改变递增方向：-1 → 1（默认 min/max）',
      { increment: '-1' },
      { increment: '1' },
      '-1',
      '[1, 2147483647]',
    ],
    [
      '#4a 缩窄 bigint → integer（正值超 int32 上限）',
      { type: 'bigint', start: '5000000000' },
      { type: 'integer', start: null },
      '5000000000',
      '[1, 2147483647]',
    ],
    [
      '#4b 缩窄 bigint → integer（负值超 int32 下限）',
      { type: 'bigint', increment: '-1', start: '-5000000000' },
      { type: 'integer', start: null },
      '-5000000000',
      '[-2147483648, -1]',
    ],
    [
      '#4c 缩窄 integer → smallint（正值超 int16 上限）',
      { type: 'integer', start: '32768' },
      { type: 'smallint', start: null },
      '32768',
      '[1, 32767]',
    ],
    [
      '#4d 缩窄 integer → smallint（负值超 int16 下限）',
      { type: 'integer', increment: '-1', start: '-32769' },
      { type: 'smallint', start: null },
      '-32769',
      '[-32768, -1]',
    ],
    ['升序收紧上界越过原显式 start', { start: '100' }, { max: '50', start: '10' }, '100', '[1, 50]'],
    [
      '降序收紧下界越过原显式 start',
      { increment: '-1', start: '-100' },
      { min: '-50', start: '-10' },
      '-100',
      '[-50, -1]',
    ],
  ])('独立序列越界抛出 PlanError：%s', (_, fromOpts, toOpts, expectedStart, expectedRange) => {
    const { from, to } = seqPair(fromOpts, toOpts);
    const err = planErr(() => plan(from, to));
    expect(err.message).toContain('public.x');
    expect(err.message).toContain(expectedStart);
    expect(err.message).toContain(expectedRange);
    expect(err.message).toContain('RESTART');
    expect(err.message).toContain('last_value');
    expect(err.message).toContain(
      '若只是放宽范围（回滚脚本会反向收紧），请在新版本中显式保留旧版本的有效起始值',
    );
    expect(err.message).toContain('删除并重建该序列');
  });

  test('serial 归属序列同样拦截 4 类越界（含 setColumnType 缩窄与直接改归属序列选项）', () => {
    // 4a: bigserial (start: 5000000000) → serial
    const { m: mBig, t: tBig } = setupPg();
    const idBig = addColumn(mBig, tBig, { id: 'c1', name: 'id', type: 'bigserial' });
    pgSerialOf(mBig, col(mBig, idBig))!.sequence.options.start = '5000000000';
    const mBigToSerial = structuredClone(mBig);
    setColumnType(mBigToSerial, idBig, 'serial');
    const errBig = planErr(() => plan(mBig, mBigToSerial));
    expect(errBig.message).toContain('public.t_id_seq');
    expect(errBig.message).toContain('5000000000');
    expect(errBig.message).toContain('[1, 2147483647]');

    // 4b: serial (start: 50000) → smallserial
    const { m: mInt, t: tInt } = setupPg();
    const idInt = addColumn(mInt, tInt, { id: 'c1', name: 'id', type: 'serial' });
    pgSerialOf(mInt, col(mInt, idInt))!.sequence.options.start = '50000';
    const mIntToSmall = structuredClone(mInt);
    setColumnType(mIntToSmall, idInt, 'smallserial');
    expect(planErr(() => plan(mInt, mIntToSmall)).message).toContain('[1, 32767]');

    // 4c: bigserial (min: -50000, start: -100) → smallserial（裁剪后 min 归 null → 默认 [1, 32767]，排除 -100）
    const { m: mNeg, t: tNeg } = setupPg();
    const idNeg = addColumn(mNeg, tNeg, { id: 'c1', name: 'id', type: 'bigserial' });
    const negSeq = pgSerialOf(mNeg, col(mNeg, idNeg))!.sequence;
    negSeq.options.min = '-50000';
    negSeq.options.start = '-100';
    const mNegToSmall = structuredClone(mNeg);
    setColumnType(mNegToSmall, idNeg, 'smallserial');
    const errNeg = planErr(() => plan(mNeg, mNegToSmall));
    expect(errNeg.message).toContain('-100');
    expect(errNeg.message).toContain('[1, 32767]');

    // 安全对比 1: bigserial (start: 100) → serial（在 int32 范围内，setColumnType 保留原 start=100）正常生成 START WITH 100，不发射 RESTART
    const { m: mSafe, t: tSafe } = setupPg();
    const idSafe = addColumn(mSafe, tSafe, { id: 'c1', name: 'id', type: 'bigserial' });
    pgSerialOf(mSafe, col(mSafe, idSafe))!.sequence.options.start = '100';
    const mSafeToSerial = structuredClone(mSafe);
    setColumnType(mSafeToSerial, idSafe, 'serial');
    expect(pgSerialOf(mSafeToSerial, col(mSafeToSerial, idSafe))!.sequence.options.start).toBe('100');
    const safeSteps = plan(mSafe, mSafeToSerial);
    expect(safeSteps.find((s) => s.kind === 'alterSequence')?.sql).toContain(' START WITH 100 CACHE');
    expect(safeSteps.map((s) => s.sql).join('\n')).not.toContain('RESTART');

    // 安全对比 2: bigserial (start: 5000000000) 改为普通 integer（不动归属序列本身）正常规划
    const mPlain = structuredClone(mBig);
    setColumnType(mPlain, idBig, 'integer');
    expect(plan(mBig, mPlain).map((s) => s.kind)).toEqual(['dropDefault', 'alterType', 'setDefault']);

    // 归属序列直接收紧 min / max / 反转方向均抛 PlanError
    const { m: mOpts, t: tOpts } = setupPg();
    const idOpts = addColumn(mOpts, tOpts, { id: 'c1', name: 'id', type: 'serial' });
    const ownedSeqId = pgSerialOf(mOpts, col(mOpts, idOpts))!.sequence.id;
    const mMin = structuredClone(mOpts);
    (mMin.objects[ownedSeqId] as Sequence).options.min = '10';
    expect(() => plan(mOpts, mMin)).toThrow(PlanError);

    const mFlip = structuredClone(mOpts);
    (mFlip.objects[ownedSeqId] as Sequence).options.increment = '-1';
    expect(() => plan(mOpts, mFlip)).toThrow(PlanError);

    const mDesc = structuredClone(mOpts);
    (mDesc.objects[ownedSeqId] as Sequence).options.increment = '-1';
    (mDesc.objects[ownedSeqId] as Sequence).options.max = '-5';
    const mDescTight = structuredClone(mDesc);
    (mDescTight.objects[ownedSeqId] as Sequence).options.max = '-20';
    expect(() => plan(mDesc, mDescTight)).toThrow(PlanError);
  });

  test('IDENTITY 列同样拦截 4 类越界（含手工/编辑器未同步 options.type 的缩窄）', () => {
    const makeIdModel = (colType: 'bigint' | 'integer', opts: Partial<SequenceOptions> = {}) => {
      const { m, t } = setupPg();
      const cid = addColumn(m, t, {
        id: 'c1',
        name: 'id',
        type: colType,
        notNull: true,
        identity: { always: false, options: opts },
      });
      return { m, cid };
    };

    // #1 升序 min null → 10
    const { m: m1, cid: c1 } = makeIdModel('integer');
    const m1Min = structuredClone(m1);
    col(m1Min, c1).identity!.options.min = '10';
    const errId = planErr(() => plan(m1, m1Min));
    expect(errId.message).toContain('IDENTITY');
    expect(errId.message).toContain('t_id_seq');
    expect(errId.message).toContain('先移除并重建该列的 IDENTITY 定义');
    expect(errId.message).toContain('RESTART');

    // #2 降序 max -5 → -20
    const { m: m2, cid: c2 } = makeIdModel('integer', { increment: '-1', max: '-5' });
    const m2Tight = structuredClone(m2);
    col(m2Tight, c2).identity!.options.max = '-20';
    expect(planErr(() => plan(m2, m2Tight)).message).toContain('[-2147483648, -20]');

    // #3 递增方向 1 → -1 与 -1 → 1
    const m1Flip = structuredClone(m1);
    col(m1Flip, c1).identity!.options.increment = '-1';
    expect(() => plan(m1, m1Flip)).toThrow(PlanError);
    const { m: m3, cid: c3 } = makeIdModel('integer', { increment: '-1' });
    const m3Flip = structuredClone(m3);
    col(m3Flip, c3).identity!.options.increment = '1';
    expect(() => plan(m3, m3Flip)).toThrow(PlanError);

    // #4a bigint IDENTITY (start: 5000000000) → setColumnType(..., 'integer')（无论目标 start 是否清空）
    const { m: m4, cid: c4 } = makeIdModel('bigint', { start: '5000000000' });
    const m4KeepStart = structuredClone(m4);
    setColumnType(m4KeepStart, c4, 'integer');
    expect(planErr(() => plan(m4, m4KeepStart)).message).toContain('[1, 2147483647]');

    const m4ClearStart = structuredClone(m4KeepStart);
    col(m4ClearStart, c4).identity!.options.start = null;
    expect(planErr(() => plan(m4, m4ClearStart)).message).toContain('5000000000');

    // #4b 即使目标列的 identity.options.type 未同步改写（仍留 'bigint'），按目标列类型也必须拦截
    const m4StaleType = structuredClone(m4);
    col(m4StaleType, c4).type = 'integer';
    expect(planErr(() => plan(m4, m4StaleType)).message).toContain('[1, 2147483647]');

    // 安全缩窄对比：bigint IDENTITY (start: 100) → integer (start: null) 正常规划且不发射 RESTART
    const { m: mSafe, cid: cSafe } = makeIdModel('bigint', { start: '100' });
    const mSafeTo = structuredClone(mSafe);
    setColumnType(mSafeTo, cSafe, 'integer');
    col(mSafeTo, cSafe).identity!.options.start = null;
    const safeSteps = plan(mSafe, mSafeTo);
    expect(safeSteps.find((s) => s.kind === 'alterType')?.sql).toContain('TYPE integer');
    expect(safeSteps.find((s) => s.kind === 'alterIdentity')?.sql).toContain('SET START WITH 1');
    expect(safeSteps.map((s) => s.sql).join('\n')).not.toContain('RESTART');
  });

  test('64 位 BigInt 精度与精确闭区间边界判定', () => {
    // 64 位精度：Number 下 9223372036854775807 与 9223372036854775806 会丢失精度而相等
    const maxBig = seqPair(
      { type: 'bigint', start: '9223372036854775807' },
      { max: '9223372036854775806', start: null },
    );
    expect(() => plan(maxBig.from, maxBig.to)).toThrow(PlanError);

    const maxBigExact = seqPair(
      { type: 'bigint', start: '9223372036854775806' },
      { max: '9223372036854775806', start: null },
    );
    expect(() => plan(maxBigExact.from, maxBigExact.to)).not.toThrow();

    const minBigDesc = seqPair(
      { type: 'bigint', increment: '-1', start: '-9223372036854775808' },
      { min: '-9223372036854775807', start: null },
    );
    expect(() => plan(minBigDesc.from, minBigDesc.to)).toThrow(PlanError);

    const minBigDescExact = seqPair(
      { type: 'bigint', increment: '-1', start: '-9223372036854775807' },
      { min: '-9223372036854775807', start: null },
    );
    expect(() => plan(minBigDescExact.from, minBigDescExact.to)).not.toThrow();

    // 闭区间边界包含与差 1 越界：start === min / typeMax / typeMin
    expect(() =>
      plan(
        seqPair({ start: '10' }, { min: '10', start: null }).from,
        seqPair({ start: '10' }, { min: '10', start: null }).to,
      ),
    ).not.toThrow();
    expect(() =>
      plan(
        seqPair({ start: '9' }, { min: '10', start: null }).from,
        seqPair({ start: '9' }, { min: '10', start: null }).to,
      ),
    ).toThrow(PlanError);

    const smallMaxExact = seqPair({ type: 'integer', start: '32767' }, { type: 'smallint', start: null });
    expect(() => plan(smallMaxExact.from, smallMaxExact.to)).not.toThrow();
    const smallMaxOver = seqPair({ type: 'integer', start: '32768' }, { type: 'smallint', start: null });
    expect(() => plan(smallMaxOver.from, smallMaxOver.to)).toThrow(PlanError);

    const smallMinExact = seqPair(
      { type: 'integer', increment: '-1', start: '-32768' },
      { type: 'smallint', start: null },
    );
    expect(() => plan(smallMinExact.from, smallMinExact.to)).not.toThrow();
    const smallMinOver = seqPair(
      { type: 'integer', increment: '-1', start: '-32769' },
      { type: 'smallint', start: null },
    );
    expect(() => plan(smallMinOver.from, smallMinOver.to)).toThrow(PlanError);
  });

  test('up / down 对称性与非边界编辑豁免', () => {
    // 双向均安全
    for (const [a, b] of [
      [{ min: '-100', max: '100' }, { increment: '-1' }],
      [{ min: '10', start: '50' }, { start: null }],
      [{ min: '10' }, { min: null, start: '20' }],
    ] as const) {
      const { from, to } = seqPair(a, b);
      expect(() => plan(from, to)).not.toThrow();
      expect(() => plan(to, from)).not.toThrow();
    }

    // 单向放宽可规划，反向收紧报错并提示在新版本显式保留旧版本的有效起始值（使回滚脚本也合法）
    for (const [looseFrom, looseTo, expectedKeepStart] of [
      [{ min: '10' }, { min: null }, '10'],
      [{ increment: '-1', max: '-5' }, { max: null }, '-5'],
      [{ type: 'integer' }, { type: 'bigint', start: '5000000000' }, '1'],
    ] as const) {
      const { from, to } = seqPair(looseFrom, looseTo);
      expect(() => plan(from, to)).not.toThrow();
      const downErr = planErr(() => plan(to, from));
      expect(downErr.message).toContain(
        `若只是放宽范围（回滚脚本会反向收紧），请在新版本中显式保留旧版本的有效起始值（例如 start = ${expectedKeepStart}）`,
      );
    }

    // 默认边界下方向反转：正反两个方向均报错
    const flip = seqPair({}, { increment: '-1' });
    expect(() => plan(flip.from, flip.to)).toThrow(PlanError);
    expect(() => plan(flip.to, flip.from)).toThrow(PlanError);

    // 改名、注释、切换 ALWAYS / BY DEFAULT、删除后按新 ID 重建序列 / 重建 IDENTITY 不误报
    const from = emptyModel('pg');
    const s = createSchema(from, 'public', 's1');
    const q = createSequence(from, s, 'seq_a', { type: 'integer' }, 'q1');
    const tbl = createTable(from, s, 'items', 't1');
    const idCol = addColumn(from, tbl, {
      id: 'c1',
      name: 'id',
      type: 'integer',
      notNull: true,
      identity: { always: false },
    });

    const metaChanged = structuredClone(from);
    renameSequence(metaChanged, q, 'seq_b');
    setComment(metaChanged, q, 'note');
    setIdentity(metaChanged, idCol, { always: true });
    expect(() => plan(from, metaChanged)).not.toThrow();

    // 删旧建新（新 ID）允许新起点/收紧范围
    const recreated = structuredClone(from);
    delete recreated.objects[q];
    createSequence(recreated, s, 'seq_a', { type: 'integer', min: '10' }, 'q_new');
    expect(() => plan(from, recreated)).not.toThrow();

    // DROP IDENTITY + 同一列在目标中改为新表重建或先移除后重建：删除再建（不同列 ID）不拦截
    const dropIdentity = structuredClone(from);
    setIdentity(dropIdentity, idCol, null);
    expect(() => plan(from, dropIdentity)).not.toThrow();
  });
});

describe('全部写入入口：runMutator / paste / batch / 剪贴板 / MCP 宏', () => {
  test('runMutator / paste / batch 均正确展开 serial', () => {
    const { m, t } = setupPg();
    runMutator(m, 'addColumn', { table: t, column: { id: 'c1', name: 'id', type: 'serial' } });
    expect(pgSerialOf(m, col(m, 'c1'))?.kind).toBe('serial');
    runMutator(m, 'setColumnType', { id: 'c1', type: 'bigserial', typeRef: null });
    expect(pgSerialOf(m, col(m, 'c1'))?.kind).toBe('bigserial');

    const mPaste = emptyModel('pg');
    createSchema(mPaste, 'public', 's1');
    runMutator(mPaste, 'paste', {
      ops: [
        { name: 'createTable', args: { id: 't_p', schema: 's1', name: 'orders' } },
        { name: 'addColumn', args: { table: 't_p', column: { id: 'c_p', name: 'id', type: 'smallserial' } } },
      ],
    });
    expect(pgSerialOf(mPaste, col(mPaste, 'c_p'))?.kind).toBe('smallserial');

    const mBatch = emptyModel('pg');
    createSchema(mBatch, 'public', 's1');
    runMutator(mBatch, 'batch', {
      ops: [
        { name: 'createTable', args: { id: 't_b', schema: 's1', name: 'logs' } },
        { name: 'addColumn', args: { table: 't_b', column: { id: 'c_b', name: 'id', type: 'serial4' } } },
      ],
    });
    expect(pgSerialOf(mBatch, col(mBatch, 'c_b'))?.kind).toBe('serial');
  });

  test('剪贴板载荷手造 type: serial 时预占 <table>_<col>_seq，避免与同批表重名冲突', () => {
    const src = emptyModel('pg');
    const s = createSchema(src, 'public', 's');
    const t = createTable(src, s, 'items', 't');
    addColumn(src, t, { id: 'c1', name: 'id', type: 'integer' });
    const conflictTbl = createTable(src, s, 'items_id_seq', 't_seq_name');
    addColumn(src, conflictTbl, { id: 'c2', name: 'v', type: 'text' });

    const payload = parseClipboard(
      serializeClipboard(
        copyTables(src, [t, conflictTbl], {
          source: { projectId: null, projectName: null, origin: 'canvas', seq: null },
        }),
      ),
    )!;
    // 模拟外部/手写载荷中携带 serial 原文
    for (const o of Object.values(payload.fragment)) {
      if (o.kind === 'column' && o.name === 'id') o.type = 'serial';
    }

    const target = emptyModel('pg');
    createSchema(target, 'public', 's_tgt');
    const planRes = planPaste(target, payload);
    runMutator(target, 'paste', { ops: planRes.ops });
    expect(validate(target)).toEqual([]);
    const names = Object.values(target.objects)
      .filter((o) => o.kind === 'table' || o.kind === 'sequence')
      .map((o) => `${o.kind}:${o.name}`)
      .sort();
    expect(names).toEqual(['sequence:items_id_seq', 'table:items', 'table:items_id_seq_copy']);
  });

  test('MCP defineTable 与 serial 主键列、与 batch 等价及校验错误', () => {
    const { m } = setupPg('existing');
    const res = expandMacro(m, 'defineTable', {
      name: 'users',
      columns: [
        { id: '$ref:uid', name: 'id', type: 'SERIAL4' },
        { name: 'email', type: 'text' },
      ],
      primaryKey: { columns: ['id'] },
    });
    const uid = res.refs.get('uid')!;
    expect(pgSerialOf(res.m, col(res.m, uid))?.kind).toBe('serial');
    expect(pgSerialOf(res.m, col(res.m, uid))?.sequence.name).toBe('users_id_seq');
    expect(validate(res.m)).toEqual([]);

    expect(
      expectMacroErr(m, 'defineTable', {
        name: 'bad',
        columns: [{ name: 'id', type: 'serial', default: { expr: '1' } }],
      }),
    ).toMatchObject({ path: 'columns[0]', rawMessage: 'serial 列不能有默认值' });
    expect(
      expectMacroErr(m, 'defineTable', {
        name: 'bad',
        columns: [{ name: 'id', type: 'serial', notNull: false }],
      }),
    ).toMatchObject({ path: 'columns[0]', rawMessage: 'serial 列必须 NOT NULL' });
    expect(
      expectMacroErr(m, 'defineTable', {
        name: 'bad',
        columns: [{ name: 'id', type: 'serial', identity: { always: true } }],
      }),
    ).toMatchObject({ path: 'columns[0]', rawMessage: 'serial 列不能同时是 identity' });
    expect(
      expectMacroErr(m, 'defineTable', {
        name: 'bad',
        columns: [{ name: 'id', type: 'serial', generated: { expr: '1', stored: true } }],
      }),
    ).toMatchObject({ path: 'columns[0]', rawMessage: 'serial 列不能同时是生成列' });
    expect(
      expectMacroErr(m, 'defineTable', {
        name: 'bad',
        columns: [{ name: 'id', type: 'serial[]' }],
      }),
    ).toMatchObject({ path: 'columns[0].type', rawMessage: 'serial 不能用作数组类型' });
  });

  test('MCP alterColumn：幂等跳过、变体切换、清除 identity/default 后转 serial 及错误拦截', () => {
    const { m, t } = setupPg();
    const cPlain = addColumn(m, t, { id: 'c_plain', name: 'p', type: 'integer' });
    const cId = addColumn(m, t, { id: 'c_id', name: 'ident', type: 'integer', identity: { always: true } });

    // 普通列 → serial
    const r1 = expandMacro(m, 'alterColumn', { id: cPlain, type: 'serial' });
    expect(r1.names).toEqual(['setColumnType']);
    expect(pgSerialOf(r1.m, col(r1.m, cPlain))?.kind).toBe('serial');

    // 同种 serial 幂等跳过（0 展开）
    expect(expandMacro(r1.m, 'alterColumn', { id: cPlain, type: 'SERIAL4' }).ops).toEqual([]);

    // 非完全一致的 serial（如 notNull 为 false）仍需发射 setColumnType 修复
    const needsFix = structuredClone(r1.m);
    setNotNull(needsFix, cPlain, false);
    const fixed = expandMacro(needsFix, 'alterColumn', { id: cPlain, type: 'serial' });
    expect(fixed.names).toEqual(['setColumnType']);
    expect(col(fixed.m, cPlain).notNull).toBe(true);

    // 切换变体 → bigserial，再切回普通 integer（只改列类型，不动 default 和 sequence）
    const r2 = expandMacro(r1.m, 'alterColumn', { id: cPlain, type: 'bigserial' });
    expect(r2.names).toEqual(['setColumnType']);
    expect(pgSerialOf(r2.m, col(r2.m, cPlain))?.kind).toBe('bigserial');

    const r3 = expandMacro(r2.m, 'alterColumn', { id: cPlain, type: 'integer' });
    expect(r3.names).toEqual(['setColumnType']);
    expect(col(r3.m, cPlain).type).toBe('integer');
    expect(col(r3.m, cPlain).default).not.toBeNull();

    // { identity: null, type: 'serial' } 在单次调用内先清 identity 再转 serial
    const rId = expandMacro(r1.m, 'alterColumn', { id: cId, identity: null, type: 'serial' });
    expect(rId.names).toEqual(['setIdentity', 'setColumnType']);
    expect(pgSerialOf(rId.m, col(rId.m, cId))?.kind).toBe('serial');

    // { default: null, type: 'bigserial' } 先清 default 再复用归属序列
    const seqBefore = pgSerialOf(r1.m, col(r1.m, cPlain))!.sequence.id;
    const rDef = expandMacro(r1.m, 'alterColumn', { id: cPlain, default: null, type: 'bigserial' });
    expect(rDef.names).toEqual(['setDefault', 'setColumnType']);
    expect(pgSerialOf(rDef.m, col(rDef.m, cPlain))?.sequence.id).toBe(seqBefore);

    // 枚举列名为 serial 且仅调整数组维度时不被误判
    const s = Object.values(m.objects).find((o) => o.kind === 'schema')!.id;
    m.objects.enum_ser = {
      id: 'enum_ser',
      kind: 'enum',
      parent: s,
      name: 'serial',
      values: ['a'],
      comment: null,
    };
    const cEnum = addColumn(m, t, { id: 'c_enum', name: 'en', type: '', typeRef: 'enum_ser' });
    const rEnum = expandMacro(m, 'alterColumn', { id: cEnum, type: 'serial[]' });
    expect(col(rEnum.m, cEnum)).toMatchObject({ type: '[]', typeRef: 'enum_ser' });

    // MacroErrors
    expect(
      expectMacroErr(m, 'alterColumn', { id: cPlain, type: 'serial', default: { expr: '1' } }),
    ).toMatchObject({ rawMessage: 'serial 列不能有默认值' });
    expect(
      expectMacroErr(m, 'alterColumn', { id: cPlain, type: 'serial', identity: { always: true } }),
    ).toMatchObject({ rawMessage: 'serial 列不能同时是 identity' });
    expect(expectMacroErr(m, 'alterColumn', { id: cPlain, type: 'serial', notNull: false })).toMatchObject({
      rawMessage: 'serial 列必须 NOT NULL',
    });
    expect(expectMacroErr(m, 'alterColumn', { id: cPlain, type: 'serial[]' })).toMatchObject({
      path: 'type',
      rawMessage: 'serial 不能用作数组类型',
    });
  });

  test('defineTable 与 alterColumn 的 description 包含 PG serial 说明与原有关键字', () => {
    expect(macros.defineTable.description).toContain('addForeignKey');
    expect(macros.defineTable.description).toContain('serial4 / serial8 / serial2');
    expect(macros.alterColumn.description).toContain('serial4 / serial8 / serial2');
    expect(macros.alterColumn.description).toContain('setColumnType');
  });
});

describe('pg/plan 存活序列在删列/删表/serial→生成列前解绑', () => {
  test('单步 serial → generated（setGenerated）：先 OWNED BY NONE 再 DROP COLUMN，且回滚恢复归属', () => {
    const { m: from, t } = setupPg('orders');
    addColumn(from, t, { id: 'c_a', name: 'a', type: 'integer', notNull: true });
    const idCol = addColumn(from, t, { id: 'c_id', name: 'id', type: 'serial' });
    const seq = pgSerialOf(from, col(from, idCol))!.sequence;

    const to = structuredClone(from);
    setDefault(to, idCol, null);
    setGenerated(to, idCol, { expr: '(a + 1)', stored: true });
    expect(validate(to)).toEqual([]);
    expect((to.objects[seq.id] as Sequence).ownedBy).toBeNull();

    const up = plan(from, to, { pgMajor: 18 });
    const unbindIdx = up.findIndex(
      (s) => s.kind === 'sequenceOwnedBy' && s.target === seq.id && s.sql.endsWith('OWNED BY NONE'),
    );
    const dropIdx = up.findIndex((s) => s.kind === 'dropColumn' && s.target === idCol);
    const addIdx = up.findIndex((s) => s.kind === 'addColumn' && s.target === idCol);
    expect(unbindIdx).toBeGreaterThanOrEqual(0);
    expect(dropIdx).toBeGreaterThan(unbindIdx);
    expect(addIdx).toBeGreaterThan(dropIdx);
    // 不得重复发射 OWNED BY NONE，且不得误删序列
    expect(up.filter((s) => s.kind === 'sequenceOwnedBy' && s.target === seq.id)).toHaveLength(1);
    expect(up.some((s) => s.kind === 'dropSequence' && s.target === seq.id)).toBe(false);

    // 回滚：重新恢复普通列 + DEFAULT nextval + OWNED BY
    const down = plan(to, from, { pgMajor: 18 });
    expect(down.some((s) => s.kind === 'dropColumn' && s.target === idCol)).toBe(true);
    expect(down.some((s) => s.kind === 'addColumn' && s.target === idCol)).toBe(true);
    expect(
      down.some(
        (s) =>
          s.kind === 'sequenceOwnedBy' && s.target === seq.id && s.sql.includes(`OWNED BY public.orders.id`),
      ),
    ).toBe(true);
  });

  test('alterColumn({ default: null, generated }) 将 serial 列转为生成列，以及 PG 17+ 原地 SET EXPRESSION AS', () => {
    const { m: from, t } = setupPg('items');
    addColumn(from, t, { id: 'c_a', name: 'a', type: 'integer', notNull: true });
    const idCol = addColumn(from, t, { id: 'c_id', name: 'id', type: 'serial' });
    const seqId = pgSerialOf(from, col(from, idCol))!.sequence.id;

    const r1 = expandMacro(from, 'alterColumn', {
      id: idCol,
      default: null,
      generated: { expr: '(a * 2)', stored: true },
    });
    expect(r1.names).toEqual(['setDefault', 'setGenerated']);
    expect(validate(r1.m)).toEqual([]);
    expect((r1.m.objects[seqId] as Sequence).ownedBy).toBeNull();

    const up1 = plan(from, r1.m, { pgMajor: 18 });
    const unbindIdx = up1.findIndex((s) => s.kind === 'sequenceOwnedBy' && s.target === seqId);
    const dropIdx = up1.findIndex((s) => s.kind === 'dropColumn' && s.target === idCol);
    expect(unbindIdx).toBeGreaterThanOrEqual(0);
    expect(dropIdx).toBeGreaterThan(unbindIdx);

    // PG 17+ 对已是 STORED 的生成列仅修改表达式时，应继续走原地 SET EXPRESSION AS
    const r2 = expandMacro(r1.m, 'alterColumn', {
      id: idCol,
      generated: { expr: '(a * 3)', stored: true },
    });
    expect(r2.names).toEqual(['setGenerated']);
    const up2 = plan(r1.m, r2.m, { pgMajor: 18 });
    expect(up2.some((s) => s.kind === 'setGeneratedExpression' && s.target === idCol)).toBe(true);
    expect(up2.some((s) => s.kind === 'dropColumn' && s.target === idCol)).toBe(false);
  });

  test('删列或删表时序列在目标模型保留（OWNED BY NONE 或改绑他列）：删前解绑且 P13 正确改绑', () => {
    // 1. dropColumn + 序列解绑保留
    {
      const { m: from, t } = setupPg('t1');
      addColumn(from, t, { id: 'c_keep', name: 'keep', type: 'integer', notNull: true });
      const cDrop = addColumn(from, t, { id: 'c_drop', name: 'old_id', type: 'serial' });
      const seqId = pgSerialOf(from, col(from, cDrop))!.sequence.id;

      const to = structuredClone(from);
      setSequenceOwnedBy(to, seqId, null);
      dropColumn(to, cDrop);
      expect(validate(to)).toEqual([]);

      const steps = plan(from, to, { pgMajor: 18 });
      const unbindIdx = steps.findIndex(
        (s) => s.kind === 'sequenceOwnedBy' && s.target === seqId && s.sql.endsWith('OWNED BY NONE'),
      );
      const dropIdx = steps.findIndex((s) => s.kind === 'dropColumn' && s.target === cDrop);
      expect(unbindIdx).toBeGreaterThanOrEqual(0);
      expect(dropIdx).toBeGreaterThan(unbindIdx);
      expect(steps.filter((s) => s.kind === 'sequenceOwnedBy' && s.target === seqId)).toHaveLength(1);
    }

    // 2. dropColumn + 序列改绑到新建列（升降级均正常）
    {
      const { m: from, t } = setupPg('t2');
      const cDrop = addColumn(from, t, { id: 'c_old', name: 'old_id', type: 'serial' });
      const seqId = pgSerialOf(from, col(from, cDrop))!.sequence.id;

      const to = structuredClone(from);
      const cNew = addColumn(to, t, { id: 'c_new', name: 'new_id', type: 'integer', notNull: true });
      setSequenceOwnedBy(to, seqId, cNew);
      dropColumn(to, cDrop);
      expect(validate(to)).toEqual([]);

      const up = plan(from, to, { pgMajor: 18 });
      const unbindIdx = up.findIndex(
        (s) => s.kind === 'sequenceOwnedBy' && s.target === seqId && s.sql.endsWith('OWNED BY NONE'),
      );
      const dropIdx = up.findIndex((s) => s.kind === 'dropColumn' && s.target === cDrop);
      const rebindIdx = up.findIndex(
        (s) =>
          s.kind === 'sequenceOwnedBy' && s.target === seqId && s.sql.includes('OWNED BY public.t2.new_id'),
      );
      expect(unbindIdx).toBeGreaterThanOrEqual(0);
      expect(dropIdx).toBeGreaterThan(unbindIdx);
      expect(rebindIdx).toBeGreaterThan(dropIdx);

      // 回滚时 c_new 被删，序列同样先解绑再删 c_new，最后重绑回 c_old
      const down = plan(to, from, { pgMajor: 18 });
      const dUnbindIdx = down.findIndex(
        (s) => s.kind === 'sequenceOwnedBy' && s.target === seqId && s.sql.endsWith('OWNED BY NONE'),
      );
      const dDropIdx = down.findIndex((s) => s.kind === 'dropColumn' && s.target === cNew);
      const dRebindIdx = down.findIndex(
        (s) =>
          s.kind === 'sequenceOwnedBy' && s.target === seqId && s.sql.includes('OWNED BY public.t2.old_id'),
      );
      expect(dUnbindIdx).toBeGreaterThanOrEqual(0);
      expect(dDropIdx).toBeGreaterThan(dUnbindIdx);
      expect(dRebindIdx).toBeGreaterThan(dDropIdx);
    }

    // 3. dropTable + 序列改绑到另一张表
    {
      const { m: from, s, t } = setupPg('old_tbl');
      const cOld = addColumn(from, t, { id: 'c_old', name: 'id', type: 'serial' });
      const seqId = pgSerialOf(from, col(from, cOld))!.sequence.id;
      const t2 = createTable(from, s, 'new_tbl', 't2');
      const cTarget = addColumn(from, t2, { id: 'c_target', name: 'id', type: 'integer', notNull: true });

      const to = structuredClone(from);
      setSequenceOwnedBy(to, seqId, cTarget);
      dropTable(to, t);
      expect(validate(to)).toEqual([]);

      const up = plan(from, to, { pgMajor: 18 });
      const unbindIdx = up.findIndex(
        (s) => s.kind === 'sequenceOwnedBy' && s.target === seqId && s.sql.endsWith('OWNED BY NONE'),
      );
      const dropTblIdx = up.findIndex((s) => s.kind === 'dropTable' && s.target === t);
      const rebindIdx = up.findIndex(
        (s) =>
          s.kind === 'sequenceOwnedBy' && s.target === seqId && s.sql.includes('OWNED BY public.new_tbl.id'),
      );
      expect(unbindIdx).toBeGreaterThanOrEqual(0);
      expect(dropTblIdx).toBeGreaterThan(unbindIdx);
      expect(rebindIdx).toBeGreaterThan(dropTblIdx);
    }
  });

  test('随列/表一并删除的序列不发射多余 OWNED BY NONE 与 DROP SEQUENCE', () => {
    // 1. dropColumn 自动带走归属序列
    {
      const { m: from, t } = setupPg('t_drop_col');
      addColumn(from, t, { id: 'c_keep', name: 'keep', type: 'integer' });
      const cDrop = addColumn(from, t, { id: 'c_drop', name: 'id', type: 'serial' });
      const seqId = pgSerialOf(from, col(from, cDrop))!.sequence.id;

      const to = structuredClone(from);
      dropColumn(to, cDrop);
      expect(to.objects[seqId]).toBeUndefined();

      const steps = plan(from, to, { pgMajor: 18 });
      expect(steps.some((s) => s.kind === 'sequenceOwnedBy' && s.target === seqId)).toBe(false);
      expect(steps.some((s) => s.kind === 'dropSequence' && s.target === seqId)).toBe(false);
    }

    // 2. dropTable 自动带走归属序列
    {
      const { m: from, t } = setupPg('t_drop_tbl');
      const cDrop = addColumn(from, t, { id: 'c_drop', name: 'id', type: 'serial' });
      const seqId = pgSerialOf(from, col(from, cDrop))!.sequence.id;

      const to = structuredClone(from);
      dropTable(to, t);
      expect(to.objects[seqId]).toBeUndefined();

      const steps = plan(from, to, { pgMajor: 18 });
      expect(steps.some((s) => s.kind === 'sequenceOwnedBy' && s.target === seqId)).toBe(false);
      expect(steps.some((s) => s.kind === 'dropSequence' && s.target === seqId)).toBe(false);
    }

    // 3. serial → generated 且显式删除该序列：交给 DROP COLUMN 级联删掉，不发多余 OWNED BY NONE
    {
      const { m: from, t } = setupPg('t_gen_drop_seq');
      addColumn(from, t, { id: 'c_a', name: 'a', type: 'integer', notNull: true });
      const idCol = addColumn(from, t, { id: 'c_id', name: 'id', type: 'serial' });
      const seqId = pgSerialOf(from, col(from, idCol))!.sequence.id;

      const to = structuredClone(from);
      setDefault(to, idCol, null);
      setGenerated(to, idCol, { expr: '(a + 1)', stored: true });
      dropSequence(to, seqId);
      expect(validate(to)).toEqual([]);

      const steps = plan(from, to, { pgMajor: 18 });
      expect(steps.some((s) => s.kind === 'sequenceOwnedBy' && s.target === seqId)).toBe(false);
      expect(steps.some((s) => s.kind === 'dropSequence' && s.target === seqId)).toBe(false);
    }
  });
});
