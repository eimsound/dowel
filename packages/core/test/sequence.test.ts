import fc from 'fast-check';
import { describe, expect, test } from 'vitest';

import {
  addColumn,
  all,
  analyzeSequenceMigrationGuard,
  createSchema,
  createSequence,
  createTable,
  type Dialect,
  EditError,
  effectiveSequenceBounds,
  emptyModel,
  normalizeSequenceOptions,
  parseSequenceInt,
  plan,
  PlanError,
  readsOf,
  runMutator,
  SEQUENCE_TYPE_LIMITS,
  type Sequence,
  type SequenceOptions,
  setColumnType,
  setSequenceOwnedBy,
  updateSequence,
  validate,
  validateSequenceOptions,
} from '../src/index.ts';

describe('序列参数解析与规范化', () => {
  test('parseSequenceInt 严格解析十进制整数并拒绝非十进制/空值', () => {
    expect(parseSequenceInt('1')).toBe(1n);
    expect(parseSequenceInt(' +0042 ')).toBe(42n);
    expect(parseSequenceInt('-5')).toBe(-5n);
    expect(parseSequenceInt('0')).toBe(0n);
    expect(parseSequenceInt('-9223372036854775808')).toBe(-9223372036854775808n);
    expect(parseSequenceInt('9223372036854775807')).toBe(9223372036854775807n);

    for (const bad of ['', '   ', '0x10', '1e5', '1.5', '1_000', 'abc', '+', '-']) {
      expect(parseSequenceInt(bad)).toBeNull();
    }
  });

  test('normalizeSequenceOptions 去掉前导零、+ 与空白并保留 null', () => {
    expect(
      normalizeSequenceOptions({
        type: 'bigint',
        increment: ' +005 ',
        min: ' -0010 ',
        max: '   ',
        start: null,
        cache: '0002',
        cycle: true,
      }),
    ).toEqual({
      type: 'bigint',
      increment: '5',
      min: '-10',
      max: null,
      start: null,
      cache: '2',
      cycle: true,
    });
  });
});

describe('序列静态校验（PG / MSSQL）', () => {
  test('不支持序列的方言返回 dialect_unsupported', () => {
    const errs = validateSequenceOptions('mysql', {
      type: 'bigint',
      increment: '1',
      min: null,
      max: null,
      start: null,
      cache: '1',
      cycle: false,
    });
    expect(errs.map((e) => e.code)).toEqual(['dialect_unsupported']);
  });

  test('校验 increment 的非零、PG int64 范围与 MSSQL 类型上下界及跨度约束', () => {
    const base = {
      type: 'smallint' as const,
      increment: '1',
      min: null,
      max: null,
      start: null,
      cache: '1',
      cycle: false,
    };

    expect(validateSequenceOptions('pg', { ...base, increment: '0' }).map((e) => e.code)).toContain(
      'increment_zero',
    );

    // PG 允许 int64 全范围（含 -9223372036854775808 与超出 smallint/integer 上下界的值）
    expect(validateSequenceOptions('pg', { ...base, increment: '100000' })).toEqual([]);
    expect(validateSequenceOptions('pg', { ...base, increment: '-9223372036854775808' })).toEqual([]);
    expect(
      validateSequenceOptions('pg', { ...base, type: 'bigint', increment: '-9223372036854775808' }),
    ).toEqual([]);
    expect(validateSequenceOptions('pg', { ...base, increment: '9223372036854775807' })).toEqual([]);
    expect(
      validateSequenceOptions('pg', { ...base, increment: '-9223372036854775809' }).map((e) => e.code),
    ).toEqual(['increment_out_of_range']);
    expect(
      validateSequenceOptions('pg', { ...base, increment: '9223372036854775808' }).map((e) => e.code),
    ).toEqual(['increment_out_of_range']);

    // MSSQL 要求 increment 在序列类型范围内（Msg 11708），但允许 bigint 的 -9223372036854775808（满足跨度时）
    expect(validateSequenceOptions('mssql', { ...base, increment: '32768' }).map((e) => e.code)).toEqual([
      'increment_out_of_range',
    ]);
    expect(validateSequenceOptions('mssql', { ...base, increment: '-32769' }).map((e) => e.code)).toEqual([
      'increment_out_of_range',
    ]);
    expect(
      validateSequenceOptions('mssql', { ...base, type: 'bigint', increment: '-9223372036854775808' }),
    ).toEqual([]);

    // MSSQL 要求 |increment| <= effMax - effMin（Msg 11701）
    expect(validateSequenceOptions('mssql', { ...base, min: '10', max: '20', increment: '10' })).toEqual([]);
    expect(validateSequenceOptions('mssql', { ...base, min: '10', max: '20', increment: '-10' })).toEqual([]);
    expect(
      validateSequenceOptions('mssql', { ...base, min: '10', max: '20', increment: '11' }).map((e) => e.code),
    ).toEqual(['increment_exceeds_span']);
    expect(
      validateSequenceOptions('mssql', { ...base, min: '10', max: '20', increment: '-11' }).map(
        (e) => e.code,
      ),
    ).toEqual(['increment_exceeds_span']);
    // bigint 极限跨度边界：|-9223372036854775808| === 9223372036854775807 - (-1) 通过，min=0 时差 1 失败
    expect(
      validateSequenceOptions('mssql', {
        ...base,
        type: 'bigint',
        min: '-1',
        max: '9223372036854775807',
        increment: '-9223372036854775808',
      }),
    ).toEqual([]);
    expect(
      validateSequenceOptions('mssql', {
        ...base,
        type: 'bigint',
        min: '0',
        max: '9223372036854775807',
        increment: '-9223372036854775808',
      }).map((e) => e.code),
    ).toEqual(['increment_exceeds_span']);

    expect(validateSequenceOptions('pg', { ...base, increment: '1.5' }).map((e) => e.code)).toContain(
      'invalid_int',
    );
  });

  test('PG 与 MSSQL 默认边界差异（升序 / 降序）与 start 有效区间校验', () => {
    const base = {
      type: 'smallint' as const,
      increment: '1',
      min: null,
      max: null,
      start: null,
      cache: '1',
      cycle: false,
    };

    // PG 升序默认 min=1，所以 max=-5 与 min >= max 冲突；MSSQL 升序默认 min=-32768，合法
    expect(validateSequenceOptions('pg', { ...base, max: '-5' }).map((e) => e.code)).toEqual(['min_gte_max']);
    expect(validateSequenceOptions('mssql', { ...base, max: '-5' })).toEqual([]);

    // PG 降序默认 max=-1，所以 min=5 冲突
    expect(validateSequenceOptions('pg', { ...base, increment: '-1', min: '5' }).map((e) => e.code)).toEqual([
      'min_gte_max',
    ]);

    // min >= max（相等也非法）
    expect(validateSequenceOptions('pg', { ...base, min: '10', max: '10' }).map((e) => e.code)).toEqual([
      'min_gte_max',
    ]);

    // start 必须在 [effMin, effMax] 内
    expect(
      validateSequenceOptions('pg', {
        ...base,
        min: '10',
        max: '100',
        start: '5',
      }).map((e) => e.code),
    ).toEqual(['start_out_of_range']);
    expect(
      validateSequenceOptions('mssql', {
        ...base,
        min: '10',
        max: '100',
        start: '101',
      }).map((e) => e.code),
    ).toEqual(['start_out_of_range']);
  });

  test('PG 与 MSSQL cache 上下限规则差异', () => {
    const base = {
      type: 'bigint' as const,
      increment: '1',
      min: null,
      max: null,
      start: null,
      cache: '0',
      cycle: false,
    };

    expect(validateSequenceOptions('pg', base).map((e) => e.code)).toEqual(['cache_min_pg']);
    expect(validateSequenceOptions('mssql', base)).toEqual([]);
    expect(validateSequenceOptions('mssql', { ...base, cache: '-1' }).map((e) => e.code)).toEqual([
      'cache_min_mssql',
    ]);
    // MSSQL cache 上限为 int32 最大值 2147483647（Msg 102）；PG 支持至 int64 最大值
    expect(validateSequenceOptions('mssql', { ...base, cache: '2147483647' })).toEqual([]);
    expect(validateSequenceOptions('mssql', { ...base, cache: '2147483648' }).map((e) => e.code)).toEqual([
      'cache_max_mssql',
    ]);
    expect(validateSequenceOptions('pg', { ...base, cache: '2147483648' })).toEqual([]);
    expect(validateSequenceOptions('pg', { ...base, cache: '9223372036854775807' })).toEqual([]);
    expect(
      validateSequenceOptions('pg', { ...base, cache: '9223372036854775808' }).map((e) => e.code),
    ).toEqual(['cache_max_pg']);
  });
});

describe('createSequence / updateSequence 与 validate 集成', () => {
  test('createSequence 会校验并规范化初始选项', () => {
    const m = emptyModel('pg');
    const s = createSchema(m, 'public', 's1');
    const q = createSequence(m, s, 'seq_norm', {
      type: 'integer',
      increment: ' +005 ',
      min: ' 010 ',
      cache: '003',
    });
    expect((m.objects[q] as Sequence).options).toEqual({
      type: 'integer',
      increment: '5',
      min: '10',
      max: null,
      start: null,
      cache: '3',
      cycle: false,
    });

    expect(() => createSequence(m, s, 'seq_bad', { increment: '0' })).toThrow(EditError);
    expect(() => createSequence(m, s, 'seq_bad_cache', { cache: '0' })).toThrow(EditError);
  });

  test('updateSequence 支持部分更新、清空可空边界、与 mutator / batch 联动', () => {
    const m = emptyModel('pg');
    const s = createSchema(m, 'public', 's1');
    const q = createSequence(m, s, 'orders_seq', {
      type: 'integer',
      increment: '2',
      min: '10',
      max: '100',
      start: '20',
      cache: '5',
      cycle: true,
    });

    // 只改 max，其他字段必须原样保留（不会被 Schema 默认值覆盖）
    runMutator(m, 'updateSequence', { id: q, options: { max: ' 0200 ' } });
    expect((m.objects[q] as Sequence).options).toEqual({
      type: 'integer',
      increment: '2',
      min: '10',
      max: '200',
      start: '20',
      cache: '5',
      cycle: true,
    });

    // 允许传入 undefined 字段而仅更新明确给出的键
    updateSequence(m, q, { start: null, cycle: undefined });
    expect((m.objects[q] as Sequence).options.start).toBeNull();
    expect((m.objects[q] as Sequence).options.cycle).toBe(true);

    // 校验 readsOf 与 batch 支持
    expect(readsOf(m, { id: q, options: { cache: '8' } }, 'updateSequence')).toEqual([q]);
    runMutator(m, 'batch', {
      ops: [{ name: 'updateSequence', args: { id: q, options: { cache: '8', cycle: false } } }],
    });
    expect((m.objects[q] as Sequence).options.cache).toBe('8');
    expect((m.objects[q] as Sequence).options.cycle).toBe(false);

    // 空 options / 非法字段 / 非法参数均抛 EditError
    expect(() => runMutator(m, 'updateSequence', { id: q, options: {} })).toThrow(EditError);
    expect(() => runMutator(m, 'updateSequence', { id: q, options: { cache: '0' } })).toThrow(EditError);
    expect(() => runMutator(m, 'updateSequence', { id: q, options: { unknown: '1' } })).toThrow(EditError);
  });

  test('MSSQL 序列允许 cache=0（NO CACHE）并通过 updateSequence 更新', () => {
    const m = emptyModel('mssql');
    const s = createSchema(m, 'dbo', 's1');
    const q = createSequence(m, s, 'seq_ms', { cache: '0' });
    expect((m.objects[q] as Sequence).options.cache).toBe('0');

    runMutator(m, 'updateSequence', { id: q, options: { type: 'integer', min: '-100', max: '100' } });
    expect((m.objects[q] as Sequence).options).toMatchObject({
      type: 'integer',
      min: '-100',
      max: '100',
      cache: '0',
    });
  });

  test('validate(m) 会捕获手工或历史模型中不合法的序列参数', () => {
    const pg = emptyModel('pg');
    const sp = createSchema(pg, 'public', 's1');
    const qp = createSequence(pg, sp, 'bad_pg');
    (pg.objects[qp] as Sequence).options.cache = '0';
    expect(validate(pg).some((msg) => msg.includes('sequence bad_pg：'))).toBe(true);

    const ms = emptyModel('mssql');
    const sm = createSchema(ms, 'dbo', 's1');
    const qm = createSequence(ms, sm, 'bad_ms');
    (ms.objects[qm] as Sequence).options.min = '50';
    (ms.objects[qm] as Sequence).options.max = '10';
    expect(validate(ms).some((msg) => msg.includes('sequence bad_ms：'))).toBe(true);
  });

  test('PG 将步长超过 smallint 范围的 bigserial 缩窄为 smallserial 后 validate() 与 updateSequence 均正常', () => {
    const m = emptyModel('pg');
    const s = createSchema(m, 'public', 's1');
    const t = createTable(m, s, 'items');
    const colId = addColumn(m, t, { name: 'id', type: 'bigserial' });
    const seq = all(m, 'sequence').find((o) => o.ownedBy === colId)!;
    expect(seq).toBeDefined();

    updateSequence(m, seq.id, { increment: '100000' });
    setColumnType(m, colId, 'smallserial');

    expect(seq.options.type).toBe('smallint');
    expect(seq.options.increment).toBe('100000');
    expect(validate(m)).toEqual([]);

    updateSequence(m, seq.id, { cycle: true });
    expect((m.objects[seq.id] as Sequence).options.cycle).toBe(true);
    expect(effectiveSequenceBounds('pg', (m.objects[seq.id] as Sequence).options)).toEqual({
      min: 1n,
      max: 32767n,
      start: 1n,
    });
  });

  test('MSSQL 禁止设置序列归属列（ownedBy），但允许清回 null，且 validate 捕获原始 IR 残留', () => {
    const m = emptyModel('mssql');
    const s = createSchema(m, 'dbo', 's1');
    const t = createTable(m, s, 'orders');
    const c = addColumn(m, t, { name: 'id', type: 'int', notNull: true });
    const q = createSequence(m, s, 'orders_seq');

    expect(() => setSequenceOwnedBy(m, q, c)).toThrow(EditError);
    expect(() => runMutator(m, 'setSequenceOwnedBy', { id: q, column: c })).toThrow(EditError);

    // 原始 IR 强行写入 ownedBy 时，validate() 必须报错；随后允许通过 setSequenceOwnedBy(m, q, null) 清空恢复合法
    (m.objects[q] as Sequence).ownedBy = c;
    expect(validate(m).some((msg) => msg.includes('sequence orders_seq') && msg.includes('OWNED BY'))).toBe(
      true,
    );

    setSequenceOwnedBy(m, q, null);
    expect((m.objects[q] as Sequence).ownedBy).toBeNull();
    expect(validate(m)).toEqual([]);
  });
});

describe('序列有效边界与迁移规划拦截分析（ADR 08 §3 / #173 / #217 / #224）', () => {
  test('effectiveSequenceBounds 计算 PG / MSSQL 默认 min / max / start（含 PG 大步长与 int64 极小步长）', () => {
    expect(
      effectiveSequenceBounds('pg', {
        type: 'integer',
        increment: '1',
        min: null,
        max: null,
        start: null,
        cache: '1',
        cycle: false,
      }),
    ).toEqual({ min: 1n, max: 2147483647n, start: 1n });

    expect(
      effectiveSequenceBounds('pg', {
        type: 'smallint',
        increment: '100000',
        min: null,
        max: null,
        start: null,
        cache: '1',
        cycle: false,
      }),
    ).toEqual({ min: 1n, max: 32767n, start: 1n });

    expect(
      effectiveSequenceBounds('pg', {
        type: 'smallint',
        increment: '-9223372036854775808',
        min: null,
        max: null,
        start: null,
        cache: '1',
        cycle: false,
      }),
    ).toEqual({ min: -32768n, max: -1n, start: -1n });

    expect(
      effectiveSequenceBounds('pg', {
        type: 'smallint',
        increment: '-2',
        min: null,
        max: null,
        start: null,
        cache: '1',
        cycle: false,
      }),
    ).toEqual({ min: -32768n, max: -1n, start: -1n });

    expect(
      effectiveSequenceBounds('mssql', {
        type: 'integer',
        increment: '1',
        min: null,
        max: null,
        start: null,
        cache: '0',
        cycle: false,
      }),
    ).toEqual({ min: -2147483648n, max: 2147483647n, start: -2147483648n });

    expect(
      effectiveSequenceBounds('mssql', {
        type: 'bigint',
        increment: '-9223372036854775808',
        min: null,
        max: null,
        start: null,
        cache: '0',
        cycle: false,
      }),
    ).toEqual({
      min: -9223372036854775808n,
      max: 9223372036854775807n,
      start: 9223372036854775807n,
    });
  });

  test('PG 边界收紧或回滚越界触发 blocked 守护，显式保留原起始值放宽范围不触发', () => {
    const from = {
      type: 'integer' as const,
      increment: '1',
      min: null,
      max: '100',
      start: null,
      cache: '1',
      cycle: false,
    };
    expect(analyzeSequenceMigrationGuard('pg', from, { ...from, min: '10' })).toEqual([
      { code: 'bounds_exclude_origin_start', severity: 'blocked' },
    ]);
    expect(analyzeSequenceMigrationGuard('pg', from, { ...from, max: '500' })).toEqual([]);

    const descFrom = {
      type: 'integer' as const,
      increment: '-1',
      min: null,
      max: null,
      start: null,
      cache: '1',
      cycle: false,
    };
    expect(analyzeSequenceMigrationGuard('pg', descFrom, { ...descFrom, max: '-10' })).toEqual([
      { code: 'bounds_exclude_origin_start', severity: 'blocked' },
    ]);

    const midStart = { ...from, start: '80' };
    expect(analyzeSequenceMigrationGuard('pg', midStart, { ...midStart, max: '50', start: null })).toEqual([
      { code: 'bounds_exclude_origin_start', severity: 'blocked' },
    ]);

    // 放宽下界但未显式保留原 start：回滚（down）对称校验会被 PlanError 拦截
    const narrowFrom = { ...from, min: '10', start: null };
    expect(analyzeSequenceMigrationGuard('pg', narrowFrom, { ...narrowFrom, min: '1' })).toEqual([
      { code: 'pg_rollback_excludes_target_start', severity: 'blocked' },
    ]);
    // 放宽下界并显式保留原 start='10'：双向均安全
    expect(analyzeSequenceMigrationGuard('pg', narrowFrom, { ...narrowFrom, min: '1', start: '10' })).toEqual(
      [],
    );
  });

  test('MSSQL 改类型（#224）、改起点、缩窄排除原起点均归类为 blocked 规划拦截', () => {
    const base = {
      type: 'integer' as const,
      increment: '1',
      min: '1',
      max: '1000',
      start: '1',
      cache: '0',
      cycle: false,
    };

    // #224: 修改数据类型在规划期直接抛 PlanError 拦截，且优先于起点/边界校验
    expect(analyzeSequenceMigrationGuard('mssql', base, { ...base, type: 'bigint' })).toEqual([
      { code: 'mssql_type_change', severity: 'blocked' },
    ]);
    expect(
      analyzeSequenceMigrationGuard('mssql', base, { ...base, type: 'bigint', min: '10', start: '10' }),
    ).toEqual([{ code: 'mssql_type_change', severity: 'blocked' }]);

    expect(analyzeSequenceMigrationGuard('mssql', base, { ...base, start: '10' })).toEqual([
      { code: 'mssql_start_change', severity: 'blocked' },
    ]);
    expect(analyzeSequenceMigrationGuard('mssql', base, { ...base, min: '10', start: '10' })).toEqual([
      { code: 'bounds_exclude_origin_start', severity: 'blocked' },
    ]);
    expect(analyzeSequenceMigrationGuard('mssql', base, { ...base, max: '5000' })).toEqual([]);
    expect(analyzeSequenceMigrationGuard('mysql', base, base)).toEqual([]);
  });

  test('fast-check 性质测试：analyzeSequenceMigrationGuard 与真实 plan()（up & down）在 PG / MSSQL 上完全等价', () => {
    const seqTypeArb = fc.constantFrom<SequenceOptions['type']>('smallint', 'integer', 'bigint');

    const validSeqOptionsArb = (dialect: 'pg' | 'mssql'): fc.Arbitrary<SequenceOptions> =>
      seqTypeArb.chain((type) => {
        const [typeMin, typeMax] = SEQUENCE_TYPE_LIMITS[type];
        const boundaryValues = [
          typeMin,
          typeMin + 1n,
          -100n,
          -10n,
          -1n,
          0n,
          1n,
          10n,
          100n,
          typeMax - 1n,
          typeMax,
        ].filter((v) => v >= typeMin && v <= typeMax);
        const boundArb = fc.oneof(
          fc.constant<bigint | null>(null),
          fc.constantFrom(...boundaryValues),
          fc.bigInt({ min: typeMin, max: typeMax }),
        );
        const incPool =
          dialect === 'pg'
            ? [-9223372036854775808n, -100000n, -5n, -1n, 1n, 5n, 100000n, 9223372036854775807n]
            : [typeMin, -10n, -1n, 1n, 10n, typeMax];
        const incArb = fc.oneof(
          fc.constantFrom(...incPool),
          fc.bigInt({ min: -1000n, max: 1000n }).filter((v) => v !== 0n),
        );
        return fc
          .record({
            rawMin: boundArb,
            rawMax: boundArb,
            rawInc: incArb,
            explicitStart: fc.boolean(),
            startRatio: fc.integer({ min: 0, max: 4 }),
            cache:
              dialect === 'pg'
                ? fc.constantFrom('1', '10', '9223372036854775807')
                : fc.constantFrom('0', '1', '2147483647'),
            cycle: fc.boolean(),
          })
          .map(({ rawMin, rawMax, rawInc, explicitStart, startRatio, cache, cycle }) => {
            const desc = rawInc < 0n;
            const defMin = dialect === 'pg' ? (desc ? typeMin : 1n) : typeMin;
            const defMax = dialect === 'pg' ? (desc ? -1n : typeMax) : typeMax;
            let min = rawMin;
            let max = rawMax;
            let effMin = min ?? defMin;
            let effMax = max ?? defMax;
            if (effMin >= effMax) {
              if (effMin < typeMax) {
                effMax = effMin + 1n;
                max = effMax;
              } else {
                effMin = effMax - 1n;
                min = effMin;
              }
            }
            const span = effMax - effMin;
            let inc = rawInc;
            if (dialect === 'mssql') {
              const absInc = inc < 0n ? -inc : inc;
              if (absInc > span || inc < typeMin || inc > typeMax) {
                const maxAllowed = span < typeMax ? span : typeMax;
                inc = desc ? -maxAllowed : maxAllowed;
              }
            }
            const start = explicitStart ? (effMin + (span * BigInt(startRatio)) / 4n).toString() : null;
            return {
              type,
              increment: inc.toString(),
              min: min === null ? null : min.toString(),
              max: max === null ? null : max.toString(),
              start,
              cache,
              cycle,
            };
          })
          .filter((opts) => validateSequenceOptions(dialect, opts).length === 0);
      });

    const makeSeqModel = (dialect: Dialect, opts: SequenceOptions) => {
      const m = emptyModel(dialect);
      const sch = createSchema(m, dialect === 'mssql' ? 'dbo' : 'public', 's1');
      createSequence(m, sch, 'seq_parity', opts, 'q1');
      return m;
    };

    const planThrows = (from: ReturnType<typeof makeSeqModel>, to: ReturnType<typeof makeSeqModel>) => {
      try {
        plan(from, to);
        return false;
      } catch (e) {
        if (e instanceof PlanError) return true;
        throw e;
      }
    };

    for (const dialect of ['pg', 'mssql'] as const) {
      fc.assert(
        fc.property(validSeqOptionsArb(dialect), validSeqOptionsArb(dialect), (fromOpts, toOpts) => {
          const fromModel = makeSeqModel(dialect, fromOpts);
          const toModel = makeSeqModel(dialect, toOpts);
          const upBlocked = planThrows(fromModel, toModel);
          const downBlocked = planThrows(toModel, fromModel);
          const issues = analyzeSequenceMigrationGuard(dialect, fromOpts, toOpts);

          expect(issues.length > 0).toBe(upBlocked || downBlocked);
          if (dialect === 'pg') {
            if (upBlocked) {
              expect(issues.map((i) => i.code)).toContain('bounds_exclude_origin_start');
            } else if (downBlocked) {
              expect(issues.map((i) => i.code)).toContain('pg_rollback_excludes_target_start');
            }
          } else {
            expect(upBlocked).toBe(downBlocked);
            if (fromOpts.type !== toOpts.type) {
              expect(issues.map((i) => i.code)).toEqual(['mssql_type_change']);
            }
          }
        }),
        { numRuns: 200 },
      );
    }
  });
});
