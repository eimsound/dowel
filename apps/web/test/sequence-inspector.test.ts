import {
  addColumn,
  analyzeSequenceMigrationGuard,
  createSchema,
  createSequence,
  createTable,
  emptyModel,
  type Sequence,
  type SequenceOptionError,
} from '@dowel/core';
import { afterEach, describe, expect, test } from 'vitest';

import i18n from '../src/i18n.ts';
import {
  eligibleSequenceOwnerColumns,
  formatSequenceGuardIssue,
  formatSequenceOptionError,
  sequenceOptionPlaceholders,
  sequenceTypeLabel,
  validateSequenceOptionField,
  validateSequenceTypeChange,
} from '../src/sequence-inspector.ts';

afterEach(async () => {
  await i18n.changeLanguage('zh');
});

describe('序列检查器辅助逻辑', () => {
  test('sequenceOptionPlaceholders 按方言与步长方向推导默认 min/max/start', () => {
    expect(
      sequenceOptionPlaceholders('pg', {
        type: 'integer',
        increment: '1',
        min: null,
        max: null,
        start: null,
        cache: '1',
        cycle: false,
      }),
    ).toEqual({ min: '1', max: '2147483647', start: '1' });

    expect(
      sequenceOptionPlaceholders('pg', {
        type: 'smallint',
        increment: '-1',
        min: null,
        max: null,
        start: null,
        cache: '1',
        cycle: false,
      }),
    ).toEqual({ min: '-32768', max: '-1', start: '-1' });

    // PG 升序显式填写 min=100 后，start 默认占位同步变为 100
    expect(
      sequenceOptionPlaceholders('pg', {
        type: 'integer',
        increment: '1',
        min: '100',
        max: null,
        start: null,
        cache: '1',
        cycle: false,
      }),
    ).toEqual({ min: '1', max: '2147483647', start: '100' });

    expect(
      sequenceOptionPlaceholders('mssql', {
        type: 'smallint',
        increment: '1',
        min: null,
        max: null,
        start: null,
        cache: '0',
        cycle: false,
      }),
    ).toEqual({ min: '-32768', max: '32767', start: '-32768' });
  });

  test('validateSequenceOptionField 处理清空默认与跨字段冲突', () => {
    const base = {
      type: 'integer' as const,
      increment: '1',
      min: '10',
      max: '100',
      start: '20',
      cache: '1',
      cycle: false,
    };

    // min / max / start 留空会恢复为 null 并校验通过
    const clearedMin = validateSequenceOptionField('pg', base, 'min', '   ');
    expect(clearedMin.error).toBeNull();
    expect(clearedMin.nextOptions.min).toBeNull();

    // increment / cache 留空报错
    expect(validateSequenceOptionField('pg', base, 'increment', '').error?.code).toBe('invalid_int');
    expect(validateSequenceOptionField('pg', base, 'cache', '').error?.code).toBe('invalid_int');

    // 将 min='10', max=null 的 PG 升序序列改为降序 -1 会触发跨字段冲突（min 10 >= 默认降序 max -1）
    const flipErr = validateSequenceOptionField('pg', { ...base, max: null, start: null }, 'increment', '-1');
    expect(flipErr.error?.code).toBe('min_gte_max');

    // MSSQL 允许 cache=0，PG 不允许
    expect(validateSequenceOptionField('mssql', base, 'cache', '0').error).toBeNull();
    expect(validateSequenceOptionField('pg', base, 'cache', '0').error?.code).toBe('cache_min_pg');
  });

  test('validateSequenceTypeChange 拦截与当前边界/起始值冲突的类型缩窄', () => {
    const opts = {
      type: 'bigint' as const,
      increment: '1',
      min: null,
      max: '100000',
      start: '50000',
      cache: '1',
      cycle: false,
    };

    expect(validateSequenceTypeChange('pg', opts, 'smallint')?.code).toBe('max_out_of_range');
    expect(validateSequenceTypeChange('pg', opts, 'integer')).toBeNull();
  });

  test('eligibleSequenceOwnerColumns 仅列出同 schema 的表列并按表名、列名排序', () => {
    const m = emptyModel('pg');
    const pub = createSchema(m, 'public', 'public');
    const billing = createSchema(m, 'billing', 'billing');
    const tUsers = createTable(m, pub, 'users');
    const tOrders = createTable(m, pub, 'orders');
    const tInvoices = createTable(m, billing, 'invoices');

    const cUserId = addColumn(m, tUsers, { name: 'id', type: 'integer' });
    const cOrderSeq = addColumn(m, tOrders, { name: 'seq_no', type: 'integer' });
    const cOrderId = addColumn(m, tOrders, { name: 'id', type: 'integer' });
    addColumn(m, tInvoices, { name: 'id', type: 'integer' });

    const seqId = createSequence(m, pub, 'shared_seq');
    const seq = m.objects[seqId] as Sequence;

    expect(eligibleSequenceOwnerColumns(m, seq)).toEqual([
      { id: cOrderId, tableName: 'orders', columnName: 'id', label: 'orders.id' },
      { id: cOrderSeq, tableName: 'orders', columnName: 'seq_no', label: 'orders.seq_no' },
      { id: cUserId, tableName: 'users', columnName: 'id', label: 'users.id' },
    ]);
  });

  test('sequenceTypeLabel 在 MSSQL 下将 integer 显示为 int，且错误/规划拦截守护文案覆盖 zh/en（对齐 #224）', async () => {
    expect(sequenceTypeLabel('integer', 'mssql')).toBe('int');
    expect(sequenceTypeLabel('integer', 'pg')).toBe('integer');

    const opts = {
      type: 'integer' as const,
      increment: '1',
      min: '10',
      max: '100',
      start: '5',
      cache: '1',
      cycle: false,
    };
    const sampleErr: SequenceOptionError = {
      field: 'start',
      code: 'start_out_of_range',
      message: 'raw',
    };
    const mssqlTypeGuards = analyzeSequenceMigrationGuard(
      'mssql',
      { ...opts, start: '10' },
      { ...opts, type: 'bigint', start: '10' },
    );
    const pgRollbackGuards = analyzeSequenceMigrationGuard(
      'pg',
      { ...opts, min: '10', start: null },
      { ...opts, min: '1', start: null },
    );

    const t = (key: string, params?: Record<string, string>) =>
      String(params ? i18n.t(key, params) : i18n.t(key));
    expect(formatSequenceOptionError(sampleErr, opts, 'pg', t)).toContain('[10, 100]');

    // #224：SQL Server 修改数据类型必须是规划期直接拦截，而非"通过 DROP + CREATE 重建"
    const zhTypeMsg = formatSequenceGuardIssue(mssqlTypeGuards[0]!, t);
    expect(zhTypeMsg).toContain('SQL Server');
    expect(zhTypeMsg).toContain('迁移规划将直接拦截');
    expect(zhTypeMsg).not.toContain('迁移时会通过 DROP + CREATE 重建');
    expect(formatSequenceGuardIssue(pgRollbackGuards[0]!, t)).toContain('回滚');

    await i18n.changeLanguage('en');
    expect(formatSequenceOptionError(sampleErr, opts, 'pg', t)).toContain('[10, 100]');
    const enTypeMsg = formatSequenceGuardIssue(mssqlTypeGuards[0]!, t);
    expect(enTypeMsg).toContain('SQL Server');
    expect(enTypeMsg).toContain('will reject the change');
    expect(enTypeMsg).not.toContain('rebuilds it via DROP + CREATE');
    expect(formatSequenceGuardIssue(pgRollbackGuards[0]!, t)).toContain('rollback');
  });
});
