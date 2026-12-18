import { describe, expect, test } from 'vitest';

import {
  diagnoseModel,
  createSchema,
  addCheck,
  addColumn,
  addIndex,
  addUnique,
  checkPgCompatibility,
  createAll,
  createTable,
  deriveTargetPgMajor,
  detachPartition,
  dropColumn,
  EditError,
  emptyModel,
  FORMAT,
  isNontransactionalSql,
  LATEST_PG_MAJOR,
  MIN_PG_MAJOR,
  Model,
  PartitionKey,
  PartitionSpec,
  PartitionStrategy,
  partitionBySql,
  PlanError,
  pgCapabilities,
  pgMajorOf,
  plan,
  renameColumn,
  renameKey,
  renameSchema,
  SUPPORTED_PG_MAJORS,
  setDefault,
  setNotNull,
  Table,
  validate,
  type Column,
  type Opaque,
  type Schema,
  type Table as TableType,
} from '../src/index.ts';

const baseModel = () => {
  const m = emptyModel();
  const s: Schema = { id: 's1', kind: 'schema', name: 'public', comment: null };
  m.objects[s.id] = s;
  return m;
};

const makeCol = (overrides: Partial<Column> & Pick<Column, 'id' | 'parent' | 'name'>): Column => ({
  kind: 'column',
  pos: 'a0',
  type: 'integer',
  typeRef: null,
  notNull: false,
  notNullName: null,
  notNullNameMode: 'derived',
  default: null,
  identity: null,
  generated: null,
  collation: null,
  comment: null,
  ...overrides,
});

const makeTable = (overrides: Partial<TableType> & Pick<TableType, 'id' | 'parent' | 'name'>): TableType => ({
  kind: 'table',
  partitionBy: null,
  partitionOf: null,
  comment: null,
  ...overrides,
});

describe('PG version constants & helpers', () => {
  test('constants', () => {
    expect(MIN_PG_MAJOR).toBe(15);
    expect(LATEST_PG_MAJOR).toBe(19);
    expect(SUPPORTED_PG_MAJORS).toEqual([15, 16, 17, 18, 19]);
  });

  test('pgMajorOf parses server_version_num and rejects invalid values', () => {
    expect(pgMajorOf(150000)).toBe(15);
    expect(pgMajorOf(160004)).toBe(16);
    expect(pgMajorOf(170002)).toBe(17);
    expect(pgMajorOf(180000)).toBe(18);
    expect(pgMajorOf(190001)).toBe(19);
    expect(pgMajorOf(140012)).toBe(14);
    expect(pgMajorOf(160004.5)).toBeNull();
    expect(pgMajorOf(null)).toBeNull();
    expect(pgMajorOf(undefined)).toBeNull();
    expect(pgMajorOf(0)).toBeNull();
    expect(pgMajorOf(-160000)).toBeNull();
    expect(pgMajorOf(Number.NaN)).toBeNull();
    expect(pgMajorOf(Number.POSITIVE_INFINITY)).toBeNull();
    expect(pgMajorOf(16)).toBeNull();
  });

  test('deriveTargetPgMajor picks minimum valid major or null', () => {
    expect(deriveTargetPgMajor([])).toBeNull();
    expect(deriveTargetPgMajor([null, undefined])).toBeNull();
    expect(deriveTargetPgMajor([0, -1, 16.5, Number.NaN])).toBeNull();
    expect(deriveTargetPgMajor([18, null, 15, undefined, 17])).toBe(15);
    expect(deriveTargetPgMajor([19, 18])).toBe(18);
    expect(deriveTargetPgMajor([16])).toBe(16);
  });

  test('pgCapabilities matrix across PG 15–19', () => {
    expect(pgCapabilities(15)).toEqual({
      major: 15,
      nullsNotDistinct: true,
      partitionedIdentity: false,
      partitionedExclusion: false,
      domainNotNullInConstraint: false,
      setGeneratedExpression: false,
      virtualGenerated: false,
      namedNotNull: false,
      notNullNotValid: false,
      partitionedNotValidConstraint: false,
      uuidv7: false,
      repack: false,
    });

    expect(pgCapabilities(16)).toEqual({
      major: 16,
      nullsNotDistinct: true,
      partitionedIdentity: false,
      partitionedExclusion: false,
      domainNotNullInConstraint: false,
      setGeneratedExpression: false,
      virtualGenerated: false,
      namedNotNull: false,
      notNullNotValid: false,
      partitionedNotValidConstraint: false,
      uuidv7: false,
      repack: false,
    });

    expect(pgCapabilities(17)).toEqual({
      major: 17,
      nullsNotDistinct: true,
      partitionedIdentity: true,
      partitionedExclusion: true,
      domainNotNullInConstraint: true,
      setGeneratedExpression: true,
      virtualGenerated: false,
      namedNotNull: false,
      notNullNotValid: false,
      partitionedNotValidConstraint: false,
      uuidv7: false,
      repack: false,
    });

    expect(pgCapabilities(18)).toEqual({
      major: 18,
      nullsNotDistinct: true,
      partitionedIdentity: true,
      partitionedExclusion: true,
      domainNotNullInConstraint: true,
      setGeneratedExpression: true,
      virtualGenerated: true,
      namedNotNull: true,
      notNullNotValid: true,
      partitionedNotValidConstraint: true,
      uuidv7: true,
      repack: false,
    });

    expect(pgCapabilities(19)).toEqual({
      major: 19,
      nullsNotDistinct: true,
      partitionedIdentity: true,
      partitionedExclusion: true,
      domainNotNullInConstraint: true,
      setGeneratedExpression: true,
      virtualGenerated: true,
      namedNotNull: true,
      notNullNotValid: true,
      partitionedNotValidConstraint: true,
      uuidv7: true,
      repack: true,
    });
  });
});

describe('checkPgCompatibility', () => {
  test('detects virtual generated, explicit named not null, partitioned identity/exclusion, and uuidv7()', () => {
    const m = baseModel();
    const tPart = makeTable({
      id: 't1',
      parent: 's1',
      name: 'events',
      partitionBy: {
        strategy: 'range',
        keys: [{ column: 'c1', expr: null, opclass: null, collation: null }],
      },
    });
    m.objects[tPart.id] = tPart;
    m.objects.c1 = makeCol({
      id: 'c1',
      parent: 't1',
      name: 'id',
      notNull: true,
      notNullName: 'events_id_not_null',
      notNullNameMode: 'derived',
      identity: {
        always: false,
        sequenceName: 'events_id_seq',
        sequenceNameMode: 'derived',
        options: {
          type: 'bigint',
          increment: '1',
          min: null,
          max: null,
          start: null,
          cache: '1',
          cycle: false,
        },
      },
    });
    m.objects.c2 = makeCol({
      id: 'c2',
      parent: 't1',
      name: 'v',
      generated: { expr: 'id + 1', stored: false },
    });
    m.objects.c3 = makeCol({
      id: 'c3',
      parent: 't1',
      name: 'code',
      type: 'text',
      notNull: true,
      notNullName: 'my_nn_constraint',
      notNullNameMode: 'explicit',
    });
    m.objects.c4 = makeCol({
      id: 'c4',
      parent: 't1',
      name: 'uid',
      type: 'uuid',
      default: { expr: 'uuidv7()' },
    });
    const excl: Opaque = {
      id: 'o1',
      kind: 'opaque',
      objType: 'exclusion',
      parent: 't1',
      name: 'events_excl',
      ddl: ['ALTER TABLE public.events ADD CONSTRAINT events_excl EXCLUDE USING gist (id WITH =)'],
      drop: 'ALTER TABLE public.events DROP CONSTRAINT events_excl',
      deps: ['t1', 'c1'],
      order: 1,
      comment: null,
    };
    m.objects[excl.id] = excl;

    // PG 15 & 16: all 5 issues reported
    for (const major of [15, 16]) {
      const issues = checkPgCompatibility(m, major);
      expect(issues.map((i) => [i.code, i.severity, i.minMajor])).toEqual([
        ['partitioned_identity', 'error', 17],
        ['virtual_generated', 'error', 18],
        ['named_not_null', 'error', 18],
        ['uuidv7_expr', 'warning', 18],
        ['partitioned_exclusion', 'error', 17],
      ]);
    }

    // PG 17: partitioned identity & exclusion are allowed; virtual/named_not_null/uuidv7 still reported
    const issues17 = checkPgCompatibility(m, 17);
    expect(issues17.map((i) => [i.code, i.severity, i.minMajor])).toEqual([
      ['virtual_generated', 'error', 18],
      ['named_not_null', 'error', 18],
      ['uuidv7_expr', 'warning', 18],
    ]);

    // PG 18 & 19: zero issues (no false positives)
    expect(checkPgCompatibility(m, 18)).toEqual([]);
    expect(checkPgCompatibility(m, 19)).toEqual([]);
  });

  test('does not false-positive on leaf partition exclusion/identity or similar uuidv7 identifiers', () => {
    const m = baseModel();
    m.objects.tParent = makeTable({ id: 'tParent', parent: 's1', name: 'p', partitionBy: 'RANGE (k)' });
    m.objects.tLeaf = makeTable({
      id: 'tLeaf',
      parent: 's1',
      name: 'p_1',
      partitionOf: { parent: 'tParent', bound: 'FOR VALUES FROM (0) TO (10)' },
    });
    m.objects.cLeaf = makeCol({
      id: 'cLeaf',
      parent: 'tLeaf',
      name: 'id',
      notNull: true,
      identity: {
        always: false,
        sequenceName: 'p_1_id_seq',
        sequenceNameMode: 'derived',
        options: {
          type: 'bigint',
          increment: '1',
          min: null,
          max: null,
          start: null,
          cache: '1',
          cycle: false,
        },
      },
    });
    m.objects.exclLeaf = {
      id: 'exclLeaf',
      kind: 'opaque',
      objType: 'exclusion',
      parent: 'tLeaf',
      name: 'leaf_excl',
      ddl: ['ALTER TABLE public.p_1 ADD CONSTRAINT leaf_excl EXCLUDE USING gist (id WITH =)'],
      drop: 'ALTER TABLE public.p_1 DROP CONSTRAINT leaf_excl',
      deps: ['tLeaf'],
      order: 1,
      comment: null,
    };
    m.objects.tNorm = makeTable({ id: 'tNorm', parent: 's1', name: 'norm' });
    m.objects.cSafe1 = makeCol({
      id: 'cSafe1',
      parent: 'tNorm',
      name: 'a',
      type: 'text',
      default: { expr: "'uuidv7()'" },
    });
    m.objects.cSafe2 = makeCol({
      id: 'cSafe2',
      parent: 'tNorm',
      name: 'b',
      type: 'uuid',
      default: { expr: 'my_uuidv7()' },
    });
    m.objects.cSafe3 = makeCol({
      id: 'cSafe3',
      parent: 'tNorm',
      name: 'c',
      type: 'uuid',
      default: { expr: 'uuidv7_ext()' },
    });
    m.objects.cSafe4 = makeCol({
      id: 'cSafe4',
      parent: 'tNorm',
      name: 'd',
      type: 'uuid',
      default: { expr: 'public.uuidv7()' },
    });
    m.objects.cHitPgCatalog = makeCol({
      id: 'cHitPgCatalog',
      parent: 'tNorm',
      name: 'e',
      type: 'uuid',
      default: { expr: "pg_catalog.uuidv7('1 hour'::interval)" },
    });

    const issues = checkPgCompatibility(m, 15);
    expect(issues).toHaveLength(1);
    expect(issues[0]!.code).toBe('uuidv7_expr');
    expect(issues[0]!.objectId).toBe('cHitPgCatalog');
  });
});

describe('plan & createAll across PG 15–19', () => {
  test('PG < 18 degrades derived NOT NULL to plain NOT NULL, SET NOT NULL, and skips RENAME CONSTRAINT', () => {
    const from = baseModel();
    const t1 = createTable(from, 's1', 'users', 't1');
    const c1 = addColumn(from, t1, { id: 'c1', name: 'email', type: 'text', notNull: true });
    const c2 = addColumn(from, t1, { id: 'c2', name: 'bio', type: 'text', notNull: false });

    // createAll on PG 16 omits CONSTRAINT "..." NOT NULL
    const create16 = createAll(from, { pgMajor: 16 });
    const createSql16 = create16.find((s) => s.kind === 'createTable')!.sql;
    expect(createSql16).toContain('email text NOT NULL');
    expect(createSql16).not.toContain('CONSTRAINT');

    // createAll on PG 18 & default keeps CONSTRAINT "..." NOT NULL
    const create18 = createAll(from, { pgMajor: 18 });
    const createDefault = createAll(from);
    expect(create18.find((s) => s.kind === 'createTable')!.sql).toContain(
      'email text CONSTRAINT users_email_not_null NOT NULL',
    );
    expect(createDefault).toEqual(create18);

    // Adding NOT NULL + renaming existing NOT NULL column
    const to = structuredClone(from);
    setNotNull(to, c2, true);
    renameColumn(to, c1, 'mail');

    const steps16 = plan(from, to, { pgMajor: 16 });
    expect(steps16.map((s) => s.sql)).toContain('ALTER TABLE public.users ALTER COLUMN bio SET NOT NULL');
    expect(steps16.some((s) => s.sql.includes('ADD CONSTRAINT'))).toBe(false);
    expect(steps16.some((s) => s.sql.includes('RENAME CONSTRAINT'))).toBe(false);

    const steps18 = plan(from, to, { pgMajor: 18 });
    expect(steps18.map((s) => s.sql)).toContain(
      'ALTER TABLE public.users ADD CONSTRAINT users_bio_not_null NOT NULL bio',
    );
    expect(
      steps18.some((s) => s.sql.includes('RENAME CONSTRAINT users_email_not_null TO users_mail_not_null')),
    ).toBe(true);

    // Renaming a check constraint to the old derived notNullName does not hit phantom conflict on PG < 18
    const fromWithCk = structuredClone(from);
    const ck = addCheck(fromWithCk, t1, 'length(email) > 0', 'ck1');
    const toConflict = structuredClone(fromWithCk);
    renameColumn(toConflict, c1, 'mail');
    renameKey(toConflict, ck, 'users_email_not_null');
    const conflictSteps16 = plan(fromWithCk, toConflict, { pgMajor: 16 });
    expect(conflictSteps16.some((s) => s.sql.includes('TO users_email_not_null'))).toBe(true);
    expect(conflictSteps16.some((s) => s.sql.includes('users_mail_not_null'))).toBe(false);
  });

  test('generated columns always emit explicit STORED or VIRTUAL', () => {
    const m = baseModel();
    const t1 = createTable(m, 's1', 'items', 't1');
    addColumn(m, t1, { id: 'c1', name: 'price', type: 'integer' });
    addColumn(m, t1, {
      id: 'c2',
      name: 'total',
      type: 'integer',
      generated: { expr: 'price * 2', stored: true },
    });

    for (const major of SUPPORTED_PG_MAJORS) {
      const sql = createAll(m, { pgMajor: major }).find((s) => s.kind === 'createTable')!.sql;
      expect(sql).toContain('GENERATED ALWAYS AS (price * 2) STORED');
    }

    const mVirt = structuredClone(m);
    (mVirt.objects.c2 as Column).generated = { expr: 'price * 2', stored: false };
    expect(() => createAll(mVirt, { pgMajor: 15 })).toThrow(PlanError);
    expect(() => createAll(mVirt, { pgMajor: 17 })).toThrow(PlanError);
    expect(createAll(mVirt, { pgMajor: 18 }).find((s) => s.kind === 'createTable')!.sql).toContain(
      'GENERATED ALWAYS AS (price * 2) VIRTUAL',
    );
    expect(createAll(mVirt).find((s) => s.kind === 'createTable')!.sql).toContain(
      'GENERATED ALWAYS AS (price * 2) VIRTUAL',
    );
  });

  test('blocks hard-incompatible features with PlanError but allows uuidv7() warning', () => {
    const m = baseModel();
    m.objects.t1 = makeTable({
      id: 't1',
      parent: 's1',
      name: 'orders',
      partitionBy: {
        strategy: 'range',
        keys: [{ column: 'c1', expr: null, opclass: null, collation: null }],
      },
    });
    m.objects.c1 = makeCol({
      id: 'c1',
      parent: 't1',
      name: 'id',
      notNull: true,
      identity: {
        always: false,
        sequenceName: 'orders_id_seq',
        sequenceNameMode: 'derived',
        options: {
          type: 'bigint',
          increment: '1',
          min: null,
          max: null,
          start: null,
          cache: '1',
          cycle: false,
        },
      },
    });
    expect(() => createAll(m, { pgMajor: 16 })).toThrow(PlanError);
    expect(() => createAll(m, { pgMajor: 17 })).not.toThrow();

    // Explicit named NOT NULL throws on PG < 18
    const mNamed = baseModel();
    mNamed.objects.t1 = makeTable({ id: 't1', parent: 's1', name: 't' });
    mNamed.objects.c1 = makeCol({
      id: 'c1',
      parent: 't1',
      name: 'x',
      notNull: true,
      notNullName: 'custom_x_nn',
      notNullNameMode: 'explicit',
    });
    expect(() => createAll(mNamed, { pgMajor: 17 })).toThrow(PlanError);
    expect(() => createAll(mNamed, { pgMajor: 18 })).not.toThrow();

    // uuidv7() warning does NOT block plan / createAll
    const mUuid = baseModel();
    const tu = createTable(mUuid, 's1', 'docs', 't1');
    const cu = addColumn(mUuid, tu, { id: 'c1', name: 'id', type: 'uuid' });
    setDefault(mUuid, cu, { expr: 'uuidv7()' });
    expect(() => createAll(mUuid, { pgMajor: 16 })).not.toThrow();
    expect(checkPgCompatibility(mUuid, 16)[0]?.severity).toBe('warning');
  });
});

describe('PartitionSpec IR backwards compatibility & SQL rendering', () => {
  test('parses legacy string, null, and structured PartitionSpec in format 1 Model', () => {
    expect(PartitionStrategy.parse('range')).toBe('range');
    expect(PartitionStrategy.parse('list')).toBe('list');
    expect(PartitionStrategy.parse('hash')).toBe('hash');
    expect(PartitionKey.parse({ column: 'c1' })).toEqual({
      column: 'c1',
      expr: null,
      opclass: null,
      collation: null,
    });
    expect(() => PartitionSpec.parse({ strategy: 'range', keys: [] })).toThrow();

    const legacyTable = Table.parse({
      id: 't1',
      kind: 'table',
      parent: 's1',
      name: 'payment',
      partitionBy: 'RANGE (payment_date)',
    });
    expect(legacyTable.partitionBy).toBe('RANGE (payment_date)');

    const nullTable = Table.parse({ id: 't2', kind: 'table', parent: 's1', name: 'plain' });
    expect(nullTable.partitionBy).toBeNull();

    const structuredModel = Model.parse({
      format: FORMAT,
      dialect: 'pg',
      objects: {
        s1: { id: 's1', kind: 'schema', name: 'public' },
        t1: {
          id: 't1',
          kind: 'table',
          parent: 's1',
          name: 'logs',
          partitionBy: {
            strategy: 'range',
            keys: [
              { column: 'c1', collation: '"C"', opclass: 'text_pattern_ops' },
              { expr: "date_trunc('day', created_at)" },
            ],
          },
        },
        c1: { id: 'c1', kind: 'column', parent: 't1', name: 'OrderCode', pos: 'a0', type: 'text' },
      },
    });

    const t1 = structuredModel.objects.t1 as TableType;
    expect(partitionBySql(structuredModel, t1)).toBe(
      `RANGE ("OrderCode" COLLATE "C" text_pattern_ops, (date_trunc('day', created_at)))`,
    );
    expect(partitionBySql(structuredModel, legacyTable)).toBe('RANGE (payment_date)');
    expect(partitionBySql(structuredModel, nullTable)).toBeNull();

    const createSql = createAll(structuredModel, { pgMajor: 18 }).find((s) => s.kind === 'createTable')!.sql;
    expect(createSql).toContain(
      `PARTITION BY RANGE ("OrderCode" COLLATE "C" text_pattern_ops, (date_trunc('day', created_at)))`,
    );
  });
});

describe('PG 19 REPACK nontransactional detection', () => {
  test.each([
    'REPACK',
    'repack',
    'REPACK (VERBOSE)',
    'REPACK (ANALYZE, VERBOSE)',
    'REPACK USING INDEX',
    'REPACK (VERBOSE) USING INDEX',
    'REPACK (ANALYZE) public.t',
    'REPACK (VERBOSE, ANALYZE) public.t',
    'REPACK (ANALYSE true) public.t (col)',
    'REPACK (ANALYZE on) public.t',
    'REPACK (ANALYZE 1) public.t',
    'REPACK (CONCURRENTLY) public.t',
    'REPACK (CONCURRENTLY, VERBOSE) public.t USING INDEX t_pkey',
    'UPDATE t SET a = 1; REPACK',
  ])('%s → 非事务', (sql) => {
    expect(isNontransactionalSql(sql)).toBe(true);
  });

  test.each([
    'REPACK public.t',
    'REPACK public.t USING INDEX t_pkey',
    'REPACK (VERBOSE) public.t',
    'REPACK (ANALYZE false) public.t',
    'REPACK (ANALYSE off) public.t',
    'REPACK (ANALYZE 0) public.t',
    "COMMENT ON TABLE t IS 'REPACK'",
    'CREATE TABLE "repack" (id int)',
  ])('%s → 事务内可执行', (sql) => {
    expect(isNontransactionalSql(sql)).toBe(false);
  });
});

describe('Stage 0 review regressions', () => {
  test('notNullName === null with explicit mode (PG 15-17 import) does not false-positive named_not_null', () => {
    const m = baseModel();
    m.objects.t1 = makeTable({ id: 't1', parent: 's1', name: 'users' });
    m.objects.c1 = makeCol({
      id: 'c1',
      parent: 't1',
      name: 'id',
      notNull: true,
      notNullName: null,
      notNullNameMode: 'explicit',
    });
    expect(checkPgCompatibility(m, 15)).toEqual([]);
    expect(checkPgCompatibility(m, 16)).toEqual([]);
    expect(() => createAll(m, { pgMajor: 16 })).not.toThrow();
  });

  test('dollar-quoted strings, quoted identifiers, and comments do not trigger uuidv7_expr warning', () => {
    const m = baseModel();
    m.objects.t1 = makeTable({ id: 't1', parent: 's1', name: 'notes' });
    m.objects.c1 = makeCol({
      id: 'c1',
      parent: 't1',
      name: 'a',
      type: 'text',
      default: { expr: '$$uuidv7()$$' },
    });
    m.objects.c2 = makeCol({
      id: 'c2',
      parent: 't1',
      name: 'b',
      type: 'text',
      default: { expr: '$tag$uuidv7()$tag$' },
    });
    m.objects.c3 = makeCol({
      id: 'c3',
      parent: 't1',
      name: 'c',
      type: 'text',
      default: { expr: '/* uuidv7() */ lower("col uuidv7()")' },
    });
    expect(checkPgCompatibility(m, 16)).toEqual([]);
  });

  test('pgMajor < 15 detects NULLS NOT DISTINCT and plan rejects invalid pgMajor', () => {
    const m = baseModel();
    const t = createTable(m, 's1', 't', 't1');
    const c = addColumn(m, t, { id: 'c1', name: 'code', type: 'text' });
    addUnique(m, t, [c], true, 'u1');
    addIndex(m, t, [{ column: c }], { unique: true, nullsNotDistinct: true }, 'x1');

    const issues14 = checkPgCompatibility(m, 14);
    expect(issues14.filter((i) => i.code === 'nulls_not_distinct')).toHaveLength(2);
    expect(() => createAll(m, { pgMajor: 14 })).toThrow(PlanError);
    expect(() => createAll(m, { pgMajor: 15 })).not.toThrow();

    for (const bad of [0, -1, 16.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => createAll(m, { pgMajor: bad })).toThrow(PlanError);
    }
  });

  test('PartitionKey enforces column xor expr and validate(m) checks column ownership', () => {
    expect(() => PartitionKey.parse({})).toThrow();
    expect(() => PartitionKey.parse({ column: null, expr: null })).toThrow();
    expect(() => PartitionKey.parse({ column: null, expr: '' })).toThrow();
    expect(() => PartitionKey.parse({ column: 'c1', expr: 'lower(x)' })).toThrow();
    expect(() =>
      Table.parse({ id: 't1', kind: 'table', parent: 's1', name: 't', partitionBy: '' }),
    ).toThrow();

    const m = baseModel();
    m.objects.t1 = makeTable({
      id: 't1',
      parent: 's1',
      name: 't1',
      partitionBy: {
        strategy: 'range',
        keys: [{ column: 'cOther', expr: null, opclass: null, collation: null }],
      },
    });
    m.objects.t2 = makeTable({ id: 't2', parent: 's1', name: 't2' });
    m.objects.cOther = makeCol({ id: 'cOther', parent: 't2', name: 'x' });
    expect(validate(m).some((e) => e.includes('partitionBy'))).toBe(true);
  });

  test('legacy string partitionBy equals equivalent PartitionSpec in plan(), and renames/dropColumn stay consistent', () => {
    const from = baseModel();
    from.objects.t1 = makeTable({
      id: 't1',
      parent: 's1',
      name: 'payment',
      partitionBy: 'RANGE (payment_date)',
    });
    from.objects.c1 = makeCol({ id: 'c1', parent: 't1', name: 'payment_date', type: 'date' });

    const to = structuredClone(from);
    (to.objects.t1 as TableType).partitionBy = {
      strategy: 'range',
      keys: [{ column: 'c1', expr: null, opclass: null, collation: null }],
    };
    expect(plan(from, to, { pgMajor: 16 })).toEqual([]);

    // Schema rename + column rename rewrite PartitionSpec expr and converge in plan()
    const mExpr = baseModel();
    mExpr.objects.t1 = makeTable({
      id: 't1',
      parent: 's1',
      name: 'logs',
      partitionBy: {
        strategy: 'range',
        keys: [
          { column: 'c1', expr: null, opclass: null, collation: null },
          { column: null, expr: 'public.norm_key(code)', opclass: null, collation: null },
        ],
      },
    });
    mExpr.objects.c1 = makeCol({ id: 'c1', parent: 't1', name: 'k', type: 'integer' });
    mExpr.objects.c2 = makeCol({ id: 'c2', parent: 't1', name: 'code', type: 'text' });

    expect(() => dropColumn(structuredClone(mExpr), 'c1')).toThrow(EditError);
    expect(() => dropColumn(structuredClone(mExpr), 'c2')).toThrow(EditError);

    const mRenamedSchema = structuredClone(mExpr);
    renameSchema(mRenamedSchema, 's1', 'app');
    expect((mRenamedSchema.objects.t1 as TableType).partitionBy).toEqual({
      strategy: 'range',
      keys: [
        { column: 'c1', expr: null, opclass: null, collation: null },
        { column: null, expr: 'app.norm_key(code)', opclass: null, collation: null },
      ],
    });
    expect(plan(mExpr, mRenamedSchema, { pgMajor: 18 }).map((s) => s.sql)).toEqual([
      'ALTER SCHEMA public RENAME TO app',
    ]);

    const mRenamedCol = structuredClone(mExpr);
    renameColumn(mRenamedCol, 'c2', 'tag');
    expect((mRenamedCol.objects.t1 as TableType).partitionBy).toEqual({
      strategy: 'range',
      keys: [
        { column: 'c1', expr: null, opclass: null, collation: null },
        { column: null, expr: 'public.norm_key(tag)', opclass: null, collation: null },
      ],
    });
  });
});

describe('diagnoseModel（PG）', () => {
  test('按环境最低大版本检查，error / warning 分开，附带对象与最低版本', () => {
    const m = emptyModel('pg');
    createSchema(m, 'public', 's1');
    createTable(m, 's1', 'items', 't1');
    addColumn(m, 't1', { id: 'c1', name: 'v', type: 'integer', generated: { expr: '1 + 1', stored: false } });
    addColumn(m, 't1', { id: 'c2', name: 'u', type: 'uuid', default: { expr: 'uuidv7()' } });
    const d = diagnoseModel(m, [170002, 150004, null]);
    expect(d.target).toBe('PG 15');
    expect(d.compatibility.errors.total).toBe(1);
    expect(d.compatibility.errors.items[0]).toMatchObject({
      code: 'virtual_generated',
      severity: 'error',
      objectId: 'c1',
      objectName: 'public.items.v',
      minVersion: 'PG 18',
    });
    expect(d.compatibility.warnings.items).toEqual([
      expect.objectContaining({ code: 'uuidv7_expr', severity: 'warning', objectId: 'c2' }),
    ]);
    expect(d.blocksPublish).toBe(false);

    const d18 = diagnoseModel(m, [180000]);
    expect(d18.target).toBe('PG 18');
    expect(d18.compatibility.errors.total).toBe(0);
    expect(d18.compatibility.warnings.total).toBe(0);
  });
});

describe('PG 17+ SET EXPRESSION AS for STORED generated columns (#184)', () => {
  const makeGeneratedModel = () => {
    const m = baseModel();
    const t = createTable(m, 's1', 'orders', 't1');
    addColumn(m, t, { id: 'c_a', name: 'a', type: 'integer', notNull: true });
    addColumn(m, t, {
      id: 'c_g',
      name: 'g',
      type: 'integer',
      generated: { expr: 'a * 2', stored: true },
    });
    (m.objects.c_g as Column).comment = 'computed total';
    addColumn(m, t, { id: 'c_b', name: 'b', type: 'text' });
    addCheck(m, t, 'g > 0', 'ck_g');
    addIndex(m, t, [{ column: 'c_g' }], {}, 'ix_g');
    addUnique(m, t, ['c_g'], false, 'uq_g');
    m.objects.v1 = {
      id: 'v1',
      kind: 'opaque',
      objType: 'view',
      parent: 's1',
      name: 'v_orders',
      ddl: ['CREATE VIEW public.v_orders AS SELECT a, g FROM public.orders'],
      drop: 'DROP VIEW public.v_orders',
      deps: ['t1', 'c_a', 'c_g'],
      order: 1,
      comment: null,
    };
    return m;
  };

  test('PG 17/18/19 emits SET EXPRESSION AS in-place without dropping dependent index/check/unique/view or re-commenting; PG 15/16 falls back to DROP+ADD', () => {
    const from = makeGeneratedModel();
    const to = structuredClone(from);
    (to.objects.c_g as Column).generated = { expr: 'a * 3', stored: true };

    for (const major of [17, 18, 19]) {
      const up = plan(from, to, { pgMajor: major });
      expect(up).toEqual([
        {
          kind: 'setGeneratedExpression',
          target: 'c_g',
          sql: 'ALTER TABLE public.orders ALTER COLUMN g SET EXPRESSION AS (a * 3)',
        },
      ]);
      const down = plan(to, from, { pgMajor: major });
      expect(down).toEqual([
        {
          kind: 'setGeneratedExpression',
          target: 'c_g',
          sql: 'ALTER TABLE public.orders ALTER COLUMN g SET EXPRESSION AS (a * 2)',
        },
      ]);
    }

    for (const major of [15, 16]) {
      const up = plan(from, to, { pgMajor: major });
      expect(up.some((s) => s.kind === 'setGeneratedExpression')).toBe(false);
      expect(up.map((s) => s.sql)).toContain('ALTER TABLE public.orders DROP COLUMN g');
      expect(up.map((s) => s.sql)).toContain(
        'ALTER TABLE public.orders ADD COLUMN g integer GENERATED ALWAYS AS (a * 3) STORED',
      );
      expect(up.map((s) => s.sql)).toContain('DROP VIEW public.v_orders');
      expect(up.map((s) => s.sql)).toContain("COMMENT ON COLUMN public.orders.g IS 'computed total'");
    }
  });

  test('ordering: RENAME COLUMN and DROP NOT NULL run before SET EXPRESSION AS; SET NOT NULL runs after', () => {
    const from = baseModel();
    const t = createTable(from, 's1', 't', 't1');
    addColumn(from, t, { id: 'c_a', name: 'a', type: 'integer' });
    addColumn(from, t, {
      id: 'c_g1',
      name: 'g1',
      type: 'integer',
      notNull: true,
      generated: { expr: 'a + 1', stored: true },
    });
    addColumn(from, t, {
      id: 'c_g2',
      name: 'g2',
      type: 'integer',
      notNull: false,
      generated: { expr: 'a', stored: true },
    });

    const to = structuredClone(from);
    renameColumn(to, 'c_g1', 'g1_new');
    setNotNull(to, 'c_g1', false);
    (to.objects.c_g1 as Column).generated = { expr: 'nullif(a, 0)', stored: true };
    setNotNull(to, 'c_g2', true);
    (to.objects.c_g2 as Column).generated = { expr: 'coalesce(a, 0)', stored: true };

    const steps18 = plan(from, to, { pgMajor: 18 });
    const sqls = steps18.map((s) => s.sql);
    const dropNnIdx = sqls.indexOf('ALTER TABLE public.t ALTER COLUMN g1 DROP NOT NULL');
    const renameIdx = sqls.indexOf('ALTER TABLE public.t RENAME COLUMN g1 TO g1_new');
    const setExpr1Idx = sqls.indexOf(
      'ALTER TABLE public.t ALTER COLUMN g1_new SET EXPRESSION AS (nullif(a, 0))',
    );
    const setExpr2Idx = sqls.indexOf(
      'ALTER TABLE public.t ALTER COLUMN g2 SET EXPRESSION AS (coalesce(a, 0))',
    );
    const setNnIdx = sqls.findIndex((s) => s.includes('NOT NULL g2'));

    expect(dropNnIdx).toBeGreaterThanOrEqual(0);
    expect(renameIdx).toBeGreaterThan(dropNnIdx);
    expect(setExpr1Idx).toBeGreaterThan(renameIdx);
    expect(setExpr2Idx).toBeGreaterThanOrEqual(0);
    expect(setNnIdx).toBeGreaterThan(setExpr2Idx);
  });

  test('falls back to DROP+ADD on PG 17+ for type/collation change, STORED<->VIRTUAL, regular<->generated, ref col type change/drop, and P8b early opaque drop', () => {
    const base = baseModel();
    const t = createTable(base, 's1', 't', 't1');
    addColumn(base, t, { id: 'c_a', name: 'a', type: 'integer' });
    addColumn(base, t, { id: 'c_b', name: 'b', type: 'integer' });
    addColumn(base, t, {
      id: 'c_g',
      name: 'g',
      type: 'integer',
      generated: { expr: 'a + b', stored: true },
    });

    const assertFallback = (from: Model, to: Model, major = 18) => {
      const steps = plan(from, to, { pgMajor: major });
      expect(steps.some((s) => s.kind === 'setGeneratedExpression')).toBe(false);
      expect(steps.some((s) => s.kind === 'dropColumn' && s.target === 'c_g')).toBe(true);
      expect(steps.some((s) => s.kind === 'addColumn' && s.target === 'c_g')).toBe(true);
    };

    // 1. Column type changed
    const typeChg = structuredClone(base);
    (typeChg.objects.c_g as Column).type = 'bigint';
    (typeChg.objects.c_g as Column).generated = { expr: '(a + b)::bigint', stored: true };
    assertFallback(base, typeChg);

    // 2. Column collation changed
    const textFrom = baseModel();
    const tt = createTable(textFrom, 's1', 'tt', 't1');
    addColumn(textFrom, tt, { id: 'c_s', name: 's', type: 'text' });
    addColumn(textFrom, tt, {
      id: 'c_g',
      name: 'g',
      type: 'text',
      generated: { expr: 'lower(s)', stored: true },
    });
    const textTo = structuredClone(textFrom);
    (textTo.objects.c_g as Column).collation = '"C"';
    (textTo.objects.c_g as Column).generated = { expr: 'upper(s)', stored: true };
    assertFallback(textFrom, textTo);

    // 3. STORED -> VIRTUAL and VIRTUAL -> STORED and VIRTUAL -> VIRTUAL
    const toVirt = structuredClone(base);
    (toVirt.objects.c_g as Column).generated = { expr: 'a + b', stored: false };
    assertFallback(base, toVirt);
    assertFallback(toVirt, base);
    const toVirt2 = structuredClone(toVirt);
    (toVirt2.objects.c_g as Column).generated = { expr: 'a * 2', stored: false };
    assertFallback(toVirt, toVirt2);

    // 4. STORED generated -> regular and regular -> STORED generated
    const toReg = structuredClone(base);
    (toReg.objects.c_g as Column).generated = null;
    assertFallback(base, toReg);
    assertFallback(toReg, base);

    // 5. Referenced column changes type (even if new expr stops referencing it!)
    const refTypeBoth = structuredClone(base);
    (refTypeBoth.objects.c_a as Column).type = 'bigint';
    (refTypeBoth.objects.c_g as Column).generated = { expr: 'b * 2', stored: true };
    assertFallback(base, refTypeBoth);

    // 6. Referenced column in OLD expr is dropped while new expr stops referencing it
    const refDrop = structuredClone(base);
    delete refDrop.objects.c_a;
    (refDrop.objects.c_g as Column).generated = { expr: 'b * 2', stored: true };
    assertFallback(base, refDrop);

    // 7. Early opaque function referenced in OLD expr is dropped & recreated in P8b (signature change)
    const fnFrom = baseModel();
    const ft = createTable(fnFrom, 's1', 'ft', 't1');
    addColumn(fnFrom, ft, { id: 'c_a', name: 'a', type: 'integer' });
    addColumn(fnFrom, ft, {
      id: 'c_g',
      name: 'g',
      type: 'integer',
      generated: { expr: 'public.f_imm(a)', stored: true },
    });
    fnFrom.objects.fn1 = {
      id: 'fn1',
      kind: 'opaque',
      objType: 'function',
      parent: 's1',
      name: 'f_imm(integer)',
      ddl: [
        'CREATE FUNCTION public.f_imm(x integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT x + 1 $$',
      ],
      drop: 'DROP FUNCTION public.f_imm(integer)',
      deps: [],
      order: 1,
      comment: null,
    };
    const fnTo = structuredClone(fnFrom);
    (fnTo.objects.fn1 as Opaque).ddl = [
      'CREATE FUNCTION public.f_imm(y integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT y + 2 $$',
    ];
    (fnTo.objects.c_g as Column).generated = { expr: 'public.f_imm(a) * 2', stored: true };
    const fnSteps = plan(fnFrom, fnTo, { pgMajor: 18 });
    expect(fnSteps.some((s) => s.kind === 'setGeneratedExpression')).toBe(false);
    expect(fnSteps.findIndex((s) => s.kind === 'dropColumn' && s.target === 'c_g')).toBeLessThan(
      fnSteps.findIndex((s) => s.kind === 'dropOpaque' && s.target === 'fn1'),
    );
  });

  test('partitioned parent + rebinding child uses SET EXPRESSION AS on PG 17+ and falls back on PG 16', () => {
    const from = baseModel();
    from.objects.p = makeTable({
      id: 'p',
      parent: 's1',
      name: 'events',
      partitionBy: {
        strategy: 'range',
        keys: [{ column: 'c_k', expr: null, opclass: null, collation: null }],
      },
    });
    from.objects.c_k = makeCol({ id: 'c_k', parent: 'p', name: 'k', pos: 'a0', notNull: true });
    from.objects.c_a = makeCol({ id: 'c_a', parent: 'p', name: 'a', pos: 'a1' });
    from.objects.c_g = makeCol({
      id: 'c_g',
      parent: 'p',
      name: 'g',
      pos: 'a2',
      generated: { expr: 'a * 2', stored: true },
    });
    from.objects.p1 = makeTable({
      id: 'p1',
      parent: 's1',
      name: 'events_1',
      partitionOf: { parent: 'p', bound: 'FOR VALUES FROM (0) TO (10)' },
    });
    from.objects.p2 = makeTable({
      id: 'p2',
      parent: 's1',
      name: 'events_2',
      partitionOf: { parent: 'p', bound: 'FOR VALUES FROM (10) TO (20)' },
    });
    addIndex(from, 'p2', [{ column: 'c_g' }], {}, 'ix_p2_local');

    // Simple parent expression update (attached children inherit via PG cascade)
    const toSimple = structuredClone(from);
    (toSimple.objects.c_g as Column).generated = { expr: 'a * 4', stored: true };
    expect(plan(from, toSimple, { pgMajor: 17 })).toEqual([
      {
        kind: 'setGeneratedExpression',
        target: 'c_g',
        sql: 'ALTER TABLE public.events ALTER COLUMN g SET EXPRESSION AS (a * 4)',
      },
    ]);

    // Rebinding p2 (bound changed) + parent generated expression changed
    const toRebind = structuredClone(toSimple);
    (toRebind.objects.p2 as TableType).partitionOf = { parent: 'p', bound: 'FOR VALUES FROM (10) TO (30)' };

    const steps17 = plan(from, toRebind, { pgMajor: 17 });
    expect(steps17.map((s) => s.sql)).toContain(
      'ALTER TABLE public.events ALTER COLUMN g SET EXPRESSION AS (a * 4)',
    );
    expect(steps17.map((s) => s.sql)).toContain(
      'ALTER TABLE public.events_2 ALTER COLUMN g SET EXPRESSION AS (a * 4)',
    );
    expect(steps17.some((s) => s.kind === 'dropColumn')).toBe(false);
    expect(steps17.some((s) => s.kind === 'dropIndex' && s.target === 'ix_p2_local')).toBe(false);

    const steps16 = plan(from, toRebind, { pgMajor: 16 });
    expect(steps16.some((s) => s.kind === 'setGeneratedExpression')).toBe(false);
    expect(steps16.some((s) => s.kind === 'dropColumn')).toBe(true);
  });

  test('falls back and orders drops/adds safely when old or new expr references a regen column (both g-before-x and g-after-x, plus P12h child rebind)', () => {
    for (const order of ['g-before-x', 'g-after-x'] as const) {
      // Case (a): old expr of g references x while x converts regular -> generated
      const mA1 = baseModel();
      const tA = createTable(mA1, 's1', 't_a', 't1');
      addColumn(mA1, tA, { id: 'c_a', name: 'a', type: 'integer' });
      if (order === 'g-before-x') {
        addColumn(mA1, tA, {
          id: 'c_g',
          name: 'g',
          type: 'integer',
          generated: { expr: 'x + 1', stored: true },
        });
        addColumn(mA1, tA, { id: 'c_x', name: 'x', type: 'integer' });
      } else {
        addColumn(mA1, tA, { id: 'c_x', name: 'x', type: 'integer' });
        addColumn(mA1, tA, {
          id: 'c_g',
          name: 'g',
          type: 'integer',
          generated: { expr: 'x + 1', stored: true },
        });
      }
      const mA2 = structuredClone(mA1);
      (mA2.objects.c_x as Column).generated = { expr: 'a + 10', stored: true };
      (mA2.objects.c_g as Column).generated = { expr: 'a * 2', stored: true };

      const stepsA = plan(mA1, mA2, { pgMajor: 18 });
      expect(stepsA.some((s) => s.kind === 'setGeneratedExpression')).toBe(false);
      const dropGIdxA = stepsA.findIndex((s) => s.kind === 'dropColumn' && s.target === 'c_g');
      const dropXIdxA = stepsA.findIndex((s) => s.kind === 'dropColumn' && s.target === 'c_x');
      expect(dropGIdxA).toBeGreaterThanOrEqual(0);
      expect(dropXIdxA).toBeGreaterThan(dropGIdxA);

      // Case (b): new expr of g references x while x converts generated -> regular (reverse of Case a!)
      const stepsB = plan(mA2, mA1, { pgMajor: 18 });
      expect(stepsB.some((s) => s.kind === 'setGeneratedExpression')).toBe(false);
      const addXIdxB = stepsB.findIndex((s) => s.kind === 'addColumn' && s.target === 'c_x');
      const addGIdxB = stepsB.findIndex((s) => s.kind === 'addColumn' && s.target === 'c_g');
      expect(addXIdxB).toBeGreaterThanOrEqual(0);
      expect(addGIdxB).toBeGreaterThan(addXIdxB);

      // Case (c): P12h rebinding child partition with parent regular<->generated + g expr change
      const mC1 = baseModel();
      mC1.objects.p = makeTable({
        id: 'p',
        parent: 's1',
        name: 'ev',
        partitionBy: {
          strategy: 'range',
          keys: [{ column: 'c_k', expr: null, opclass: null, collation: null }],
        },
      });
      mC1.objects.c_k = makeCol({ id: 'c_k', parent: 'p', name: 'k', pos: 'a0', notNull: true });
      mC1.objects.c_a = makeCol({ id: 'c_a', parent: 'p', name: 'a', pos: 'a1' });
      if (order === 'g-before-x') {
        mC1.objects.c_g = makeCol({
          id: 'c_g',
          parent: 'p',
          name: 'g',
          pos: 'a2',
          generated: { expr: 'x + 1', stored: true },
        });
        mC1.objects.c_x = makeCol({ id: 'c_x', parent: 'p', name: 'x', pos: 'a3' });
      } else {
        mC1.objects.c_x = makeCol({ id: 'c_x', parent: 'p', name: 'x', pos: 'a2' });
        mC1.objects.c_g = makeCol({
          id: 'c_g',
          parent: 'p',
          name: 'g',
          pos: 'a3',
          generated: { expr: 'x + 1', stored: true },
        });
      }
      mC1.objects.p1 = makeTable({
        id: 'p1',
        parent: 's1',
        name: 'ev_1',
        partitionOf: { parent: 'p', bound: 'FOR VALUES FROM (0) TO (10)' },
      });
      const mC2 = structuredClone(mC1);
      (mC2.objects.c_x as Column).generated = { expr: 'a + 10', stored: true };
      (mC2.objects.c_g as Column).generated = { expr: 'a * 2', stored: true };
      (mC2.objects.p1 as TableType).partitionOf = { parent: 'p', bound: 'FOR VALUES FROM (0) TO (20)' };

      const upC = plan(mC1, mC2, { pgMajor: 18 }).map((s) => s.sql);
      expect(upC.some((s) => s.includes('SET EXPRESSION AS'))).toBe(false);
      expect(upC.indexOf('ALTER TABLE public.ev_1 DROP COLUMN g')).toBeGreaterThanOrEqual(0);
      expect(upC.indexOf('ALTER TABLE public.ev_1 DROP COLUMN g')).toBeLessThan(
        upC.indexOf('ALTER TABLE public.ev_1 DROP COLUMN x'),
      );

      const downC = plan(mC2, mC1, { pgMajor: 18 }).map((s) => s.sql);
      expect(downC.some((s) => s.includes('SET EXPRESSION AS'))).toBe(false);
      expect(downC.indexOf('ALTER TABLE public.ev_1 ADD COLUMN x integer')).toBeGreaterThanOrEqual(0);
      expect(downC.indexOf('ALTER TABLE public.ev_1 ADD COLUMN x integer')).toBeLessThan(
        downC.indexOf('ALTER TABLE public.ev_1 ADD COLUMN g integer GENERATED ALWAYS AS (x + 1) STORED'),
      );
    }
  });

  test('falls back to DROP+ADD when old expr references mixed-case / quoted early opaque function or domain dropped in P8b', () => {
    // 1. Mixed-case function CalcTax(integer) parameter rename + g expr change
    const fnFrom = baseModel();
    const ft = createTable(fnFrom, 's1', 'ft', 't1');
    addColumn(fnFrom, ft, { id: 'c_a', name: 'a', type: 'integer' });
    addColumn(fnFrom, ft, {
      id: 'c_g',
      name: 'g',
      type: 'integer',
      generated: { expr: 'public."CalcTax"(a)', stored: true },
    });
    fnFrom.objects.fn1 = {
      id: 'fn1',
      kind: 'opaque',
      objType: 'function',
      parent: 's1',
      name: 'CalcTax(integer)',
      ddl: [
        'CREATE FUNCTION public."CalcTax"(x integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT x + 1 $$',
      ],
      drop: 'DROP FUNCTION public."CalcTax"(integer)',
      deps: [],
      order: 1,
      comment: null,
    };
    const fnTo = structuredClone(fnFrom);
    (fnTo.objects.fn1 as Opaque).ddl = [
      'CREATE FUNCTION public."CalcTax"(y integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT y + 2 $$',
    ];
    (fnTo.objects.c_g as Column).generated = { expr: 'public."CalcTax"(a) * 2', stored: true };
    const fnSteps = plan(fnFrom, fnTo, { pgMajor: 18 });
    expect(fnSteps.some((s) => s.kind === 'setGeneratedExpression')).toBe(false);
    expect(fnSteps.findIndex((s) => s.kind === 'dropColumn' && s.target === 'c_g')).toBeLessThan(
      fnSteps.findIndex((s) => s.kind === 'dropOpaque' && s.target === 'fn1'),
    );

    // 2. Mixed-case domain Dom rebuild + g expr change
    const domFrom = baseModel();
    const dt = createTable(domFrom, 's1', 'dt', 't1');
    addColumn(domFrom, dt, { id: 'c_a', name: 'a', type: 'integer' });
    addColumn(domFrom, dt, {
      id: 'c_g',
      name: 'g',
      type: 'integer',
      generated: { expr: '(a)::public."Dom"', stored: true },
    });
    domFrom.objects.dom1 = {
      id: 'dom1',
      kind: 'opaque',
      objType: 'domain',
      parent: 's1',
      name: 'Dom',
      ddl: ['CREATE DOMAIN public."Dom" AS integer CHECK (VALUE >= 0)'],
      drop: 'DROP DOMAIN public."Dom"',
      deps: [],
      order: 1,
      comment: null,
    };
    const domTo = structuredClone(domFrom);
    (domTo.objects.dom1 as Opaque).ddl = ['CREATE DOMAIN public."Dom" AS integer CHECK (VALUE > 0)'];
    (domTo.objects.c_g as Column).generated = { expr: '((a + 1))::public."Dom"', stored: true };
    const domSteps = plan(domFrom, domTo, { pgMajor: 18 });
    expect(domSteps.some((s) => s.kind === 'setGeneratedExpression')).toBe(false);
    expect(domSteps.findIndex((s) => s.kind === 'dropColumn' && s.target === 'c_g')).toBeLessThan(
      domSteps.findIndex((s) => s.kind === 'dropOpaque' && s.target === 'dom1'),
    );
  });

  test('detached partition generated column regen emits single ADD COLUMN (type change and PG 16 expr fallback)', () => {
    const from = baseModel();
    from.objects.p = makeTable({
      id: 'p',
      parent: 's1',
      name: 'ev',
      partitionBy: {
        strategy: 'range',
        keys: [{ column: 'c_k', expr: null, opclass: null, collation: null }],
      },
    });
    from.objects.c_k = makeCol({ id: 'c_k', parent: 'p', name: 'k', pos: 'a0', notNull: true });
    from.objects.c_a = makeCol({ id: 'c_a', parent: 'p', name: 'a', pos: 'a1' });
    from.objects.c_g = makeCol({
      id: 'c_g',
      parent: 'p',
      name: 'g',
      pos: 'a2',
      generated: { expr: 'a * 2', stored: true },
    });
    from.objects.p1 = makeTable({
      id: 'p1',
      parent: 's1',
      name: 'ev_1',
      partitionOf: { parent: 'p', bound: 'FOR VALUES FROM (0) TO (10)' },
    });

    // 1. Detach partition + change generated column type (appears in both added and regen)
    const toTypeChange = structuredClone(from);
    detachPartition(toTypeChange, 'p1');
    const detachedG1 = Object.values(toTypeChange.objects).find(
      (o): o is Column => o.kind === 'column' && o.parent === 'p1' && o.name === 'g',
    )!;
    detachedG1.type = 'bigint';
    detachedG1.generated = { expr: '(a * 2)::bigint', stored: true };

    const typeSteps = plan(from, toTypeChange, { pgMajor: 18 });
    expect(typeSteps.some((s) => s.kind === 'setGeneratedExpression')).toBe(false);
    const typeDrops = typeSteps.filter((s) => s.kind === 'dropColumn' && s.target === detachedG1.id);
    const typeAdds = typeSteps.filter((s) => s.kind === 'addColumn' && s.target === detachedG1.id);
    expect(typeDrops).toHaveLength(1);
    expect(typeAdds).toHaveLength(1);
    expect(typeAdds[0]!.sql).toBe(
      'ALTER TABLE public.ev_1 ADD COLUMN g bigint GENERATED ALWAYS AS ((a * 2)::bigint) STORED',
    );

    // 2. Detach partition + change generated column expression with pgMajor: 16 fallback
    const toExprChange = structuredClone(from);
    detachPartition(toExprChange, 'p1');
    const detachedG2 = Object.values(toExprChange.objects).find(
      (o): o is Column => o.kind === 'column' && o.parent === 'p1' && o.name === 'g',
    )!;
    detachedG2.generated = { expr: 'a * 3', stored: true };

    const exprSteps16 = plan(from, toExprChange, { pgMajor: 16 });
    expect(exprSteps16.some((s) => s.kind === 'setGeneratedExpression')).toBe(false);
    const exprDrops16 = exprSteps16.filter((s) => s.kind === 'dropColumn' && s.target === detachedG2.id);
    const exprAdds16 = exprSteps16.filter((s) => s.kind === 'addColumn' && s.target === detachedG2.id);
    expect(exprDrops16).toHaveLength(1);
    expect(exprAdds16).toHaveLength(1);
    expect(exprAdds16[0]!.sql).toBe(
      'ALTER TABLE public.ev_1 ADD COLUMN g integer GENERATED ALWAYS AS (a * 3) STORED',
    );
  });
});
