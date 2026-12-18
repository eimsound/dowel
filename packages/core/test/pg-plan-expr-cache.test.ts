// Issue #197：PG 规划器复用 exprRefNames 缓存替代逐列 exprReferences，避免多列删列 / 改类型 / 分区子表重建时重复词法分析。
import { describe, expect, test } from 'vitest';

import {
  type Check,
  type Column,
  derivedNameStats,
  emptyModel,
  type Index,
  plan,
  resetDerivedNameStats,
  type Schema,
  type Table,
} from '../src/index.ts';

const col = (overrides: Partial<Column> & Pick<Column, 'id' | 'parent' | 'name' | 'pos'>): Column => ({
  kind: 'column',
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

const baseWithSchema = () => {
  const m = emptyModel('pg');
  const s: Schema = { id: 's1', kind: 'schema', name: 'public', comment: null };
  m.objects[s.id] = s;
  return m;
};

describe('PG plan() exprRefNames single-tokenization caching (#197)', () => {
  test('multi-column dropWithColumn tokenizes each CHECK / expression index / partial index expression at most once', () => {
    // 直接构造 IR 对象（绕过 addCheck/addIndex，避免提前预热全局 exprRefNames LRU），使用全局唯一表达式确保精确计数。
    const from = baseWithSchema();
    const tbl: Table = {
      id: 't1',
      kind: 'table',
      parent: 's1',
      name: 'metrics',
      partitionBy: null,
      partitionOf: null,
      comment: null,
    };
    from.objects[tbl.id] = tbl;

    // 保留列 k0..k1，待删除列 d0..d11（12 列）
    from.objects.k0 = col({ id: 'k0', parent: 't1', name: 'k0', pos: 'a0' });
    from.objects.k1 = col({ id: 'k1', parent: 't1', name: 'k1', pos: 'a1' });
    const dropCount = 12;
    for (let i = 0; i < dropCount; i++) {
      from.objects[`d${i}`] = col({ id: `d${i}`, parent: 't1', name: `d${i}`, pos: `b${i.toString(36)}` });
    }

    // 6 条 CHECK（3 条引用被删列，3 条仅引用保留列）、4 个表达式索引、4 个部分索引（共 14 条唯一表达式）
    const exprTag = 'issue197_drop_multi';
    for (let i = 0; i < 6; i++) {
      const refCol = i < 3 ? `d${i * 3}` : 'k0';
      const ck: Check = {
        id: `ck_${i}`,
        kind: 'check',
        parent: 't1',
        name: `ck_${i}`,
        nameMode: 'explicit',
        expr: `(${refCol} + ${i + 101} > 0 AND '${exprTag}_ck_${i}' <> '')`,
        noInherit: false,
        comment: null,
      };
      from.objects[ck.id] = ck;
    }
    for (let i = 0; i < 4; i++) {
      const refCol = i < 2 ? `d${i * 4 + 1}` : 'k1';
      const ix: Index = {
        id: `ixe_${i}`,
        kind: 'index',
        parent: 't1',
        name: `ixe_${i}`,
        nameMode: 'explicit',
        unique: false,
        method: 'btree',
        elements: [
          {
            column: null,
            expr: `(${refCol} + ${i + 201} + length('${exprTag}_ixe_${i}'))`,
            desc: false,
            nullsFirst: null,
            opclass: null,
            collation: null,
          },
        ],
        include: [],
        where: null,
        nullsNotDistinct: false,
        comment: null,
      };
      from.objects[ix.id] = ix;
    }
    for (let i = 0; i < 4; i++) {
      const refCol = i < 2 ? `d${i * 4 + 2}` : 'k0';
      const ix: Index = {
        id: `ixp_${i}`,
        kind: 'index',
        parent: 't1',
        name: `ixp_${i}`,
        nameMode: 'explicit',
        unique: false,
        method: 'btree',
        elements: [
          { column: 'k0', expr: null, desc: false, nullsFirst: null, opclass: null, collation: null },
        ],
        include: [],
        where: `(${refCol} > ${i + 301} AND '${exprTag}_ixp_${i}' <> '')`,
        nullsNotDistinct: false,
        comment: null,
      };
      from.objects[ix.id] = ix;
    }

    const to = structuredClone(from);
    for (let i = 0; i < dropCount; i++) delete to.objects[`d${i}`];
    // 与 PG DROP COLUMN 级联语义一致：目标模型移除了引用被删列的约束和索引，保留仅引用 k0/k1 的对象
    delete to.objects.ck_0;
    delete to.objects.ck_1;
    delete to.objects.ck_2;
    delete to.objects.ixe_0;
    delete to.objects.ixe_1;
    delete to.objects.ixp_0;
    delete to.objects.ixp_1;

    // 保留的 CHECK/INDEX 留在目标模型中，DROP COLUMN 12 次扫描 dropWithColumn 时都会检查这些对象
    resetDerivedNameStats();
    const steps = plan(from, to, { pgMajor: 18 });
    const firstLexes = derivedNameStats.exprLexes;

    // 行为正确：只删除 12 个被删列与 7 个依赖它们的约束/索引，保留的 7 个约束/索引毫发无损
    expect(steps.filter((s) => s.kind === 'dropColumn')).toHaveLength(dropCount);
    expect(steps.some((s) => s.target === 'ck_3' || s.target === 'ixe_2' || s.target === 'ixp_2')).toBe(
      false,
    );
    // 单趟分词：每条存活于 dropWithColumn 扫描中的表达式至多分词 1 次（总唯一表达式 14 条，未乘以 12 列）
    expect(firstLexes).toBeGreaterThan(0);
    expect(firstLexes).toBeLessThanOrEqual(14);

    // 第二次规划直接命中 exprRefNames 缓存，0 次词法分析
    resetDerivedNameStats();
    const steps2 = plan(from, to, { pgMajor: 18 });
    expect(steps2).toEqual(steps);
    expect(derivedNameStats.exprLexes).toBe(0);
  });

  test('multi-column type changes & partition child rebind tokenize each expression at most once', () => {
    const from = baseWithSchema();
    const root: Table = {
      id: 'p_root',
      kind: 'table',
      parent: 's1',
      name: 'events',
      partitionBy: {
        strategy: 'range',
        keys: [{ column: 'c_k', expr: null, opclass: null, collation: null }],
      },
      partitionOf: null,
      comment: null,
    };
    const child: Table = {
      id: 'p_child',
      kind: 'table',
      parent: 's1',
      name: 'events_1',
      partitionBy: null,
      partitionOf: { parent: 'p_root', bound: 'FOR VALUES FROM (0) TO (100)' },
      comment: null,
    };
    from.objects[root.id] = root;
    from.objects[child.id] = child;
    from.objects.c_k = col({ id: 'c_k', parent: 'p_root', name: 'k', pos: 'a0', notNull: true });
    from.objects.c_stay = col({ id: 'c_stay', parent: 'p_root', name: 'stay', pos: 'a1' });

    const typeChangeCount = 8;
    for (let i = 0; i < typeChangeCount; i++) {
      from.objects[`c_t${i}`] = col({
        id: `c_t${i}`,
        parent: 'p_root',
        name: `t${i}`,
        pos: `b${i}`,
        type: 'integer',
      });
    }

    const exprTag = 'issue197_part_rebind';
    // 生成列 1 引用改类型列 t7（最后一个，若逐列 exprReferences 会分词 8 次）；生成列 2 仅引用 stay
    from.objects.c_g_hit = col({
      id: 'c_g_hit',
      parent: 'p_root',
      name: 'g_hit',
      pos: 'c0',
      type: 'bigint',
      generated: { expr: `(t7::bigint + length('${exprTag}_ghit'))`, stored: true },
    });
    from.objects.c_g_keep = col({
      id: 'c_g_keep',
      parent: 'p_root',
      name: 'g_keep',
      pos: 'c1',
      type: 'integer',
      generated: { expr: `(stay + length('${exprTag}_gkeep'))`, stored: true },
    });
    // 子分区上两条 CHECK（一条引用 t6，一条引用 stay）
    const ckHit: Check = {
      id: 'ck_child_hit',
      kind: 'check',
      parent: 'p_child',
      name: 'ck_child_hit',
      nameMode: 'explicit',
      expr: `(t6 > 0 AND '${exprTag}_ckhit' <> '')`,
      noInherit: false,
      comment: null,
    };
    const ckKeep: Check = {
      id: 'ck_child_keep',
      kind: 'check',
      parent: 'p_child',
      name: 'ck_child_keep',
      nameMode: 'explicit',
      expr: `(stay > 0 AND '${exprTag}_ckkeep' <> '')`,
      noInherit: false,
      comment: null,
    };
    from.objects[ckHit.id] = ckHit;
    from.objects[ckKeep.id] = ckKeep;

    const to = structuredClone(from);
    for (let i = 0; i < typeChangeCount; i++) {
      (to.objects[`c_t${i}`] as Column).type = 'bigint';
    }
    // 同时触发子分区 rebind（P0b DETACH → P12h colsToDropOnChild + ATTACH）
    (to.objects.p_child as Table).partitionOf = { parent: 'p_root', bound: 'FOR VALUES FROM (0) TO (200)' };

    resetDerivedNameStats();
    const steps = plan(from, to, { pgMajor: 18 });
    const lexes = derivedNameStats.exprLexes;

    // 行为正确：g_hit 在父表与子表均被 DROP+ADD，g_keep 既不被删也不被改；ck_child_hit 重建，ck_child_keep 保持
    expect(steps.some((s) => s.kind === 'dropColumn' && s.sql.includes('g_hit'))).toBe(true);
    expect(steps.some((s) => s.kind === 'dropColumn' && s.sql.includes('g_keep'))).toBe(false);
    expect(steps.some((s) => s.kind === 'dropCheck' && s.target === 'ck_child_hit')).toBe(true);
    expect(steps.some((s) => s.kind === 'dropCheck' && s.target === 'ck_child_keep')).toBe(false);
    // 全部唯一表达式仅 4 条（g_hit / g_keep / ck_child_hit / ck_child_keep），绝不随 8 个改类型列倍增
    expect(lexes).toBe(4);
  });
});
