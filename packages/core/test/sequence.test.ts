import { describe, expect, test } from 'vitest';

import {
  analyzeSequenceMigrationGuard,
  createSchema,
  createSequence,
  EditError,
  effectiveSequenceBounds,
  emptyModel,
  normalizeSequenceOptions,
  parseSequenceInt,
  readsOf,
  runMutator,
  type Sequence,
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

  test('校验 increment 的非零、int64 最小负值及类型上下界约束', () => {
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
    expect(
      validateSequenceOptions('pg', {
        ...base,
        type: 'bigint',
        increment: '-9223372036854775808',
      }).map((e) => e.code),
    ).toEqual(['increment_min_bigint']);
    expect(validateSequenceOptions('pg', { ...base, increment: '32768' }).map((e) => e.code)).toContain(
      'increment_out_of_range',
    );
    expect(validateSequenceOptions('mssql', { ...base, increment: '-32769' }).map((e) => e.code)).toContain(
      'increment_out_of_range',
    );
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

  test('PG 与 MSSQL cache 最小值规则差异', () => {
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
    expect(
      validateSequenceOptions('pg', { ...base, cache: '9223372036854775808' }).map((e) => e.code),
    ).toEqual(['cache_max']);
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
});

describe('序列有效边界与迁移规划拦截分析（ADR 08 §3 / #173 / #217 / #224）', () => {
  test('effectiveSequenceBounds 计算 PG / MSSQL 默认 min / max / start', () => {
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
});
