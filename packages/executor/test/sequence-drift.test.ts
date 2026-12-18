// PG / SQL Server 序列越界收紧、起始值与类型漂移守门测试（ADR 08 第 3 节，Issue #173 / #217 / #224）。零数据库。
// 验证规划期 PlanError 在漂移检查（diffAgainst / planDiff / readbackDiff）中统一落为 unresolvable（total: 1），
// 不被隐藏为 0 差异，从而同时拦住自动修复脚本与 markApplied。
import {
  createSchema,
  createSequence,
  emptyModel,
  type Model,
  type Sequence,
  type SequenceOptions,
  validate,
} from '@dowel/core';
import type { MssqlSeqSnap, MssqlSnapshot, SeqSnap, Snapshot, TargetSnapshot } from '@dowel/engines';
import { describe, expect, test } from 'vitest';

import { diffAgainst, planDiff, readbackDiff } from '../src/index.ts';

const pgSeqModel = (opts: Partial<SequenceOptions>): Model => {
  const m = emptyModel('pg');
  const s = createSchema(m, 'public', 's_pub');
  createSequence(m, s, 'order_seq', { type: 'integer', ...opts }, 'q_order');
  expect(validate(m)).toEqual([]);
  return m;
};

const pgSeqSnapshot = (seq: Partial<SeqSnap>): Snapshot => ({
  version: 170004,
  schemas: { public: { comment: null } },
  extensions: {},
  opaques: {},
  enums: {},
  sequences: {
    'public.order_seq': {
      schema: 'public',
      name: 'order_seq',
      type: 'integer',
      start: '1',
      increment: '1',
      min: '1',
      max: '2147483647',
      cache: '1',
      cycle: false,
      ownedBy: null,
      comment: null,
      ...seq,
    },
  },
  tables: {},
});

const mssqlSeqModel = (opts: Partial<SequenceOptions>): Model => {
  const m = emptyModel('mssql');
  const s = createSchema(m, 'dbo', 's_dbo');
  createSequence(m, s, 'order_seq', { type: 'integer', ...opts }, 'q_order');
  expect(validate(m)).toEqual([]);
  return m;
};

const mssqlSeqSnapshot = (seq: Partial<MssqlSeqSnap>): TargetSnapshot<MssqlSnapshot> => {
  const payload: MssqlSnapshot = {
    version: '16.0.4135.4',
    versionNum: 160000,
    major: 16,
    schemas: { dbo: { comment: null } },
    sequences: {
      'dbo.order_seq': {
        schema: 'dbo',
        name: 'order_seq',
        type: 'integer',
        start: '-2147483648',
        increment: '1',
        min: '-2147483648',
        max: '2147483647',
        cache: '1',
        cycle: false,
        comment: null,
        ...seq,
      },
    },
    opaques: {},
    tables: {},
  };
  return { dialect: 'mssql', version: payload.version, versionNum: payload.versionNum, payload };
};

describe('PG 序列越界收紧漂移守门（planDiff / diffAgainst / readbackDiff）', () => {
  test('线上序列有效起始值落在版本模型收紧范围外：diffAgainst / planDiff / readbackDiff 均返回 unresolvable（total: 1）', () => {
    // 线上 min=1 (null), start=1；版本模型收紧为 min=10
    const liveSnap = pgSeqSnapshot({});
    const versionModel = pgSeqModel({ min: '10' });

    const drift = diffAgainst(liveSnap, versionModel);
    expect(drift.total).toBe(1);
    expect(drift.items).toHaveLength(1);
    expect(drift.items[0]!.kind).toBe('unresolvable');
    expect(drift.items[0]!.sql).toContain('public.order_seq');
    expect(drift.items[0]!.sql).toContain('RESTART');
    expect(drift.items[0]!.sql).toContain('[10, 2147483647]');

    // planDiff 直接比较模型对（模拟漂移修复与对比路径）
    const liveModel = pgSeqModel({});
    const pd = planDiff(liveModel, versionModel);
    expect(pd.total).toBe(1);
    expect(pd.items[0]!.kind).toBe('unresolvable');
    expect(pd.items[0]!.sql).toContain('RESTART');

    // readbackDiff 同样不隐藏差异（total: 1 且附带属性明细）
    const rb = readbackDiff(liveSnap, versionModel);
    expect(rb.total).toBe(1);
    expect(rb.items[0]!.kind).toBe('unresolvable');
    expect(rb.details.length).toBeGreaterThan(0);
  });

  test('反向：线上被放宽边界且起点变为 1（min=null）vs 版本模型 min=10，同样拦住 mark 与修复脚本', () => {
    const versionModel = pgSeqModel({ min: '10' });
    const liveWidened = pgSeqSnapshot({ min: '1', start: '1' });

    const drift = diffAgainst(liveWidened, versionModel);
    expect(drift.total).toBe(1);
    expect(drift.items[0]!.kind).toBe('unresolvable');
    expect(drift.items[0]!.sql).toContain('若只是放宽范围（回滚脚本会反向收紧）');
    expect(drift.items[0]!.sql).toContain('start = 10');

    // 若版本模型是放宽态（min=null, start=null）而线上是 min=10, start=10：
    // 线上 → 版本模型合法（生成不含 RESTART 的 alterSequence），但版本模型 → 线上（反向收紧）为 unresolvable
    const looseVersion = pgSeqModel({ min: null });
    const liveTight = pgSeqSnapshot({ min: '10', start: '10' });
    const forward = diffAgainst(liveTight, looseVersion);
    expect(forward.total).toBe(1);
    expect(forward.items[0]!.kind).toBe('alterSequence');
    expect(forward.items[0]!.sql).not.toContain('RESTART');

    const reverse = planDiff(looseVersion, versionModel);
    expect(reverse.total).toBe(1);
    expect(reverse.items[0]!.kind).toBe('unresolvable');
    expect(reverse.items[0]!.sql).toContain('start = 10');
  });

  test('线上 bigint 序列（start=5000000000）vs 版本模型 integer 序列：diffAgainst 返回 unresolvable', () => {
    const liveBig = pgSeqSnapshot({
      type: 'bigint',
      min: '1',
      max: '9223372036854775807',
      start: '5000000000',
    });
    const versionInt = pgSeqModel({ type: 'integer' });

    const drift = diffAgainst(liveBig, versionInt);
    expect(drift.total).toBe(1);
    expect(drift.items[0]!.kind).toBe('unresolvable');
    expect(drift.items[0]!.sql).toContain('5000000000');
    expect(drift.items[0]!.sql).toContain('[1, 2147483647]');
  });
});

describe('SQL Server 序列起点、数据类型漂移与越界收紧守门（planDiff / diffAgainst / readbackDiff）', () => {
  test('线上绕过 Dowel 执行 RESTART WITH 改写 start_value：两个漂移出口与 mark 均被 unresolvable 拦截', () => {
    const versionModel = mssqlSeqModel({ start: '100', min: '10', max: '10000' });
    const liveRestarted = mssqlSeqSnapshot({ start: '500', min: '10', max: '10000' });

    // 出口 2（放弃修改 → 漂移修复）& markApplied 核对：diffAgainst(live, version)
    const drift = diffAgainst(liveRestarted, versionModel);
    expect(drift.total).toBe(1);
    expect(drift.items).toHaveLength(1);
    expect(drift.items[0]!.kind).toBe('unresolvable');
    expect(drift.items[0]!.sql).toContain('RESTART WITH');
    expect(drift.items[0]!.sql).toContain('500');
    expect(drift.items[0]!.sql).toContain('100');

    // 出口 1（保留修改 → 拉取后发布）：planDiff(version, live)
    const pulled = structuredClone(versionModel);
    (pulled.objects.q_order as Sequence).options.start = '500';
    const publishDiff = planDiff(versionModel, pulled);
    expect(publishDiff.total).toBe(1);
    expect(publishDiff.items[0]!.kind).toBe('unresolvable');
    expect(publishDiff.items[0]!.sql).toContain('RESTART WITH');
  });

  test('非 start 选项漂移可正常生成不含 RESTART 的修复步骤', () => {
    const versionModel = mssqlSeqModel({ start: '100', min: '10', max: '10000', cache: '1' });
    const liveCacheDrift = mssqlSeqSnapshot({ start: '100', min: '10', max: '10000', cache: '20' });

    const drift = diffAgainst(liveCacheDrift, versionModel);
    expect(drift.total).toBe(1);
    expect(drift.items[0]!.kind).toBe('alterSequence');
    expect(drift.items[0]!.sql).not.toMatch(/\bRESTART\b/i);
  });

  test('线上绕过 Dowel 将同名序列重建为不同数据类型：diffAgainst / planDiff / readbackDiff 均返回 unresolvable（total: 1）', () => {
    const versionModel = mssqlSeqModel({ type: 'integer', start: '100', min: '10', max: '10000' });
    const liveBigint = mssqlSeqSnapshot({
      type: 'bigint',
      start: '100',
      min: '10',
      max: '10000',
    });

    // 出口 2（漂移修复）& markApplied 核对：diffAgainst(live, version)
    const drift = diffAgainst(liveBigint, versionModel);
    expect(drift.total).toBe(1);
    expect(drift.items).toHaveLength(1);
    expect(drift.items[0]!.kind).toBe('unresolvable');
    expect(drift.items[0]!.sql).toContain('dbo.order_seq');
    expect(drift.items[0]!.sql).toContain('bigint -> int');
    expect(drift.items[0]!.sql).toContain('DROP SEQUENCE + CREATE SEQUENCE');

    // readbackDiff 同样返回 unresolvable 且附带属性级明细，不隐藏差异
    const rb = readbackDiff(liveBigint, versionModel);
    expect(rb.total).toBe(1);
    expect(rb.items[0]!.kind).toBe('unresolvable');
    expect(rb.details.length).toBeGreaterThan(0);

    // 出口 1（保留修改 → 拉取后发布）：planDiff(version, pulled) 同样对称拦截
    const pulled = structuredClone(versionModel);
    (pulled.objects.q_order as Sequence).options.type = 'bigint';
    const publishDiff = planDiff(versionModel, pulled);
    expect(publishDiff.total).toBe(1);
    expect(publishDiff.items[0]!.kind).toBe('unresolvable');
    expect(publishDiff.items[0]!.sql).toContain('int -> bigint');
  });
});
