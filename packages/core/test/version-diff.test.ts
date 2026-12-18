import { describe, expect, it } from 'vitest';

import {
  addCheck,
  addColumn,
  addIndex,
  computeVersionEngineDiff,
  createSchema,
  createTable,
  deepEqual,
  effectiveModel,
  emptyModel,
  inspectVersionEngineDiff,
  isVersionEngineDiffEmpty,
  type Model,
} from '../src/index.ts';

const baseModel = (): Model => {
  const m = emptyModel('pg');
  createSchema(m, 'public', 's-pub');
  const t = createTable(m, 's-pub', 'orders', 't-orders');
  addColumn(m, t, { name: 'id', type: 'bigint', notNull: true, id: 'c-id' });
  addColumn(m, t, {
    name: 'amount',
    type: 'numeric',
    default: { expr: '0' },
    id: 'c-amt',
  });
  (m.objects['c-amt'] as { comment: string | null }).comment = 'order amount';
  addCheck(m, t, 'amount >= 0', 'k-amt');
  addIndex(m, t, [{ column: 'c-amt' }], { where: 'amount > 0' }, 'idx-amt');
  m.objects['op-v1'] = {
    id: 'op-v1',
    kind: 'opaque',
    parent: 's-pub',
    objType: 'view',
    name: 'active_orders',
    ddl: ['CREATE VIEW public.active_orders AS SELECT id FROM public.orders'],
    drop: 'DROP VIEW public.active_orders',
    deps: ['t-orders'],
    order: 1,
    comment: null,
  };
  return m;
};

describe('VersionEngineDiff & effectiveModel（ADR 07 第 7 节）', () => {
  it('相同模型返回 null，isVersionEngineDiffEmpty 判定准确', () => {
    const base = baseModel();
    expect(computeVersionEngineDiff(base, structuredClone(base))).toBeNull();
    expect(isVersionEngineDiffEmpty(null)).toBe(true);
    expect(isVersionEngineDiffEmpty(undefined)).toBe(true);
    expect(isVersionEngineDiffEmpty({})).toBe(true);
  });

  it('无硬编码字段白名单：准确采集任意属性变更（set / unset）并精确还原', () => {
    const base = baseModel();
    const actual = structuredClone(base);
    // 修改 CHECK expr、列 comment、列 notNullNameMode（新增/删除字段）、索引 where、不透明对象 ddl
    (actual.objects['k-amt'] as { expr: string }).expr = '(amount >= (0)::numeric)';
    (actual.objects['c-amt'] as { comment: string | null }).comment = null;
    (actual.objects['c-id'] as { notNullName?: string | null }).notNullName = 'orders_id_nn_pg18';
    delete (actual.objects['idx-amt'] as { where?: string | null }).where;
    (actual.objects['op-v1'] as { ddl: string[] }).ddl = [
      'CREATE VIEW public.active_orders AS SELECT orders.id FROM public.orders',
    ];

    const diff = computeVersionEngineDiff(base, actual);
    expect(diff).not.toBeNull();
    expect(diff!.patch?.['k-amt']?.set).toEqual({ expr: '(amount >= (0)::numeric)' });
    expect(diff!.patch?.['c-amt']?.set).toEqual({ comment: null });
    expect(diff!.patch?.['c-id']?.set).toEqual({ notNullName: 'orders_id_nn_pg18' });
    expect(diff!.patch?.['idx-amt']?.unset).toEqual(['where']);
    expect(diff!.patch?.['op-v1']?.set).toEqual({
      ddl: ['CREATE VIEW public.active_orders AS SELECT orders.id FROM public.orders'],
    });

    const reconstructed = effectiveModel(base, diff);
    expect(deepEqual(reconstructed, actual)).toBe(true);
    // 纯函数不修改 base
    expect((base.objects['k-amt'] as { expr: string }).expr).toBe('amount >= 0');
    expect((base.objects['idx-amt'] as { where?: string | null }).where).toBe('amount > 0');
  });

  it('支持对象级 added / removed 与同 ID kind 替换并精确往返', () => {
    const base = baseModel();
    const actual = structuredClone(base);
    delete actual.objects['idx-amt'];
    addCheck(actual, 't-orders', 'id > 0', 'k-extra');

    const diff = computeVersionEngineDiff(base, actual);
    expect(diff).not.toBeNull();
    expect(diff!.removed).toEqual(['idx-amt']);
    expect(Object.keys(diff!.added ?? {})).toEqual(['k-extra']);

    const reconstructed = effectiveModel(base, diff);
    expect(deepEqual(reconstructed, actual)).toBe(true);
  });

  it('effectiveModel 在 diff 为空时返回原 base 引用', () => {
    const base = baseModel();
    expect(effectiveModel(base, null)).toBe(base);
    expect(effectiveModel(base, undefined)).toBe(base);
    expect(effectiveModel(base, {})).toBe(base);
  });

  it('inspectVersionEngineDiff 输出可读的对象名、属性、基准值、读回值并支持截断', () => {
    const base = baseModel();
    const actual = structuredClone(base);
    (actual.objects['k-amt'] as { expr: string }).expr = '(amount >= 0)';
    (actual.objects['c-amt'] as { type: string }).type = 'numeric(10,2)';
    delete actual.objects['idx-amt'];

    const diff = computeVersionEngineDiff(base, actual)!;
    const full = inspectVersionEngineDiff(base, diff);
    expect(full.total).toBe(3);
    expect(full.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          objectId: 'k-amt',
          object: expect.stringContaining('public.orders.'),
          property: 'expr',
          baseValue: 'amount >= 0',
          actualValue: '(amount >= 0)',
        }),
        expect.objectContaining({
          objectId: 'c-amt',
          object: 'public.orders.amount',
          property: 'type',
          baseValue: 'numeric',
          actualValue: 'numeric(10,2)',
        }),
        expect.objectContaining({
          objectId: 'idx-amt',
          property: 'kind',
          baseValue: 'index',
          actualValue: null,
        }),
      ]),
    );

    const truncated = inspectVersionEngineDiff(base, diff, 1);
    expect(truncated.total).toBe(3);
    expect(truncated.items).toHaveLength(1);
  });
});
