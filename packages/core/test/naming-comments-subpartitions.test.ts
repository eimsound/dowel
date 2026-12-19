import {
  addCheck,
  addColumn,
  addForeignKey,
  addIndex,
  addPrimaryKey,
  addUnique,
  attachPartition,
  type Check,
  createPartition,
  createSchema,
  createTable,
  detachPartition,
  detectPublishedPartitionChange,
  type Dialect,
  dropTable,
  emptyModel,
  type ForeignKey,
  type Index,
  type KeyKind,
  type Kind,
  MutableModelIndex,
  type Obj,
  OverlayModelIndex,
  plan,
  type PrimaryKey,
  renameKey,
  resetKeyName,
  runMutator,
  setComment,
  setPartitionBound,
  setPartitionBy,
  supportsKeyExplicitName,
  supportsObjectComment,
  type Table,
  type Unique,
  validate,
  withModelIndex,
} from '@dowel/core';
import { describe, expect, test } from 'vitest';

const ALL_DIALECTS: readonly Dialect[] = ['pg', 'mysql', 'mssql', 'sqlite'];
const ALL_KEY_KINDS: readonly KeyKind[] = ['primaryKey', 'unique', 'check', 'foreignKey', 'index'];
const ALL_OBJECT_KINDS: readonly Kind[] = [
  'schema',
  'extension',
  'enum',
  'sequence',
  'table',
  'column',
  'primaryKey',
  'unique',
  'check',
  'foreignKey',
  'index',
  'opaque',
];

const defaultSchemaOf = (d: Dialect): string =>
  d === 'pg' ? 'public' : d === 'mssql' ? 'dbo' : d === 'mysql' ? 'default' : 'main';

const intTypeOf = (d: Dialect): string => (d === 'pg' ? 'integer' : d === 'sqlite' ? 'INTEGER' : 'int');

describe('Wave 8 (#229): Core 显式命名、对象注释与多级分区能力', () => {
  test('supportsKeyExplicitName 真值表覆盖 4 方言 × 5 键类', () => {
    for (const d of ALL_DIALECTS) {
      for (const k of ALL_KEY_KINDS) {
        const expected = !(d === 'mysql' && k === 'primaryKey');
        expect(supportsKeyExplicitName(d, k), `${d}:${k}`).toBe(expected);
      }
    }
  });

  test('supportsObjectComment 真值表覆盖 4 方言 × 12 对象类', () => {
    const expected: Record<Dialect, ReadonlySet<Kind>> = {
      pg: new Set([
        'schema',
        'extension',
        'enum',
        'sequence',
        'table',
        'column',
        'primaryKey',
        'unique',
        'check',
        'foreignKey',
        'index',
      ]),
      mysql: new Set(['table', 'column', 'index']),
      mssql: new Set([
        'schema',
        'table',
        'sequence',
        'column',
        'primaryKey',
        'unique',
        'check',
        'foreignKey',
        'index',
      ]),
      sqlite: new Set(),
    };
    for (const d of ALL_DIALECTS) {
      for (const k of ALL_OBJECT_KINDS) {
        expect(supportsObjectComment(d, k), `${d}:${k}`).toBe(expected[d].has(k));
      }
    }
  });

  test('MySQL 主键拒绝 renameKey 与 resetKeyName；其余约束/索引正常改名与重置', () => {
    const m = emptyModel('mysql');
    const s = createSchema(m, 'default');
    const t = createTable(m, s, 'orders', 't1');
    const idCol = addColumn(m, t, { id: 'c_id', name: 'id', type: 'int', notNull: true });
    const codeCol = addColumn(m, t, { id: 'c_code', name: 'code', type: 'varchar(32)', notNull: true });
    const pkId = addPrimaryKey(m, t, [idCol], 'pk1');
    const uqId = addUnique(m, t, [codeCol], false, 'uq1');
    const ixId = addIndex(m, t, [{ column: codeCol }], {}, 'ix1');

    expect(() => renameKey(m, pkId, 'pk_custom')).toThrow(/PRIMARY/);
    expect(() => resetKeyName(m, pkId)).toThrow(/PRIMARY/);
    expect((m.objects[pkId] as PrimaryKey).name).toBe('PRIMARY');
    expect((m.objects[pkId] as PrimaryKey).nameMode).toBe('derived');

    expect(() => renameKey(m, uqId, 'PRIMARY')).toThrow();
    expect(() => renameKey(m, ixId, 'primary')).toThrow();

    renameKey(m, uqId, 'uq_orders_custom');
    expect((m.objects[uqId] as Unique).name).toBe('uq_orders_custom');
    expect((m.objects[uqId] as Unique).nameMode).toBe('explicit');

    resetKeyName(m, uqId);
    expect((m.objects[uqId] as Unique).nameMode).toBe('derived');
    expect((m.objects[uqId] as Unique).name).toBe('orders_code_key');

    renameKey(m, ixId, 'ix_orders_custom');
    expect((m.objects[ixId] as Index).name).toBe('ix_orders_custom');
    resetKeyName(m, ixId);
    expect((m.objects[ixId] as Index).nameMode).toBe('derived');
    expect(validate(m)).toEqual([]);
  });

  test('MSSQL 索引命名空间按表级 sys.indexes 判重，拒绝同表重名索引并允许复用表名', () => {
    const m = emptyModel('mssql');
    const s = createSchema(m, 'dbo');
    const t = createTable(m, s, 'orders', 't1');
    const a = addColumn(m, t, { id: 'c_a', name: 'a', type: 'int', notNull: true });
    const b = addColumn(m, t, { id: 'c_b', name: 'b', type: 'int', notNull: true });
    const pk = addPrimaryKey(m, t, [a], 'pk1');
    const ix1 = addIndex(m, t, [{ column: a }], {}, 'ix1');
    const ix2 = addIndex(m, t, [{ column: b }], {}, 'ix2');

    // 同表索引重名必须被拦截
    expect(() => renameKey(m, ix2, (m.objects[ix1] as Index).name)).toThrow(/已被占用/);
    // 与同表 PK 同名也必须被拦截（sys.indexes 同表冲突）
    expect(() => renameKey(m, ix2, (m.objects[pk] as PrimaryKey).name)).toThrow(/已被占用/);
    // 索引名与同 schema 表名一致在 SQL Server 中合法（sys.indexes vs sys.objects 独立）
    renameKey(m, ix2, 'orders');
    expect((m.objects[ix2] as Index).name).toBe('orders');
    expect((m.objects[ix2] as Index).nameMode).toBe('explicit');
    expect(validate(m)).toEqual([]);

    resetKeyName(m, ix2);
    expect((m.objects[ix2] as Index).nameMode).toBe('derived');
    expect((m.objects[ix2] as Index).name).toBe('IX_orders_b');
    expect(validate(m)).toEqual([]);
  });

  test('四方言 renameKey 边界校验（空白、超长、碰撞）与 OverlayNameTracker 逐字节等价', () => {
    for (const dialect of ALL_DIALECTS) {
      const makeBase = () => {
        const m = emptyModel(dialect);
        const s = createSchema(m, defaultSchemaOf(dialect), 's_def');
        const p = createTable(m, s, 'parents', 't_p');
        const pId = addColumn(m, p, { id: 'p_id', name: 'id', type: intTypeOf(dialect), notNull: true });
        addPrimaryKey(m, p, [pId], 'pk_p');

        const t = createTable(m, s, 'items', 't_i');
        const cId = addColumn(m, t, { id: 'c_id', name: 'id', type: intTypeOf(dialect), notNull: true });
        const cRef = addColumn(m, t, { id: 'c_ref', name: 'parent_id', type: intTypeOf(dialect) });
        const cVal = addColumn(m, t, { id: 'c_val', name: 'val', type: intTypeOf(dialect) });
        addPrimaryKey(m, t, [cId], 'pk_i');
        addUnique(m, t, [cVal], false, 'uq_i');
        addCheck(m, t, 'val > 0', 'ck_i');
        addForeignKey(m, t, [cRef], p, [pId], {}, 'fk_i');
        addIndex(m, t, [{ column: cVal }], {}, 'ix_i');
        return m;
      };

      const plain = makeBase();
      const base = makeBase();
      const baseIdx = new MutableModelIndex(base);
      const overlayMap = new Map<string, Obj | undefined>();
      const draftModel: typeof base = { ...base, objects: { ...base.objects } };
      const overlay = new OverlayModelIndex(baseIdx, overlayMap, draftModel);
      const note = overlay.trackWrites();
      const maxLen = dialect === 'pg' ? 63 : dialect === 'mysql' ? 64 : 128;

      // 空白与超长均拒绝
      expect(() => renameKey(plain, 'uq_i', '   ')).toThrow();
      expect(() => renameKey(plain, 'uq_i', 'a'.repeat(maxLen + 1))).toThrow();

      // 合法重命名与重置在普通模型与 OverlayModelIndex 下完全等价
      const ops: Array<{ name: 'renameKey' | 'resetKeyName'; args: Record<string, unknown> }> = [
        ...(supportsKeyExplicitName(dialect, 'primaryKey')
          ? [{ name: 'renameKey' as const, args: { id: 'pk_i', name: 'pk_items_custom' } }]
          : []),
        { name: 'renameKey', args: { id: 'uq_i', name: 'uq_items_val_custom' } },
        { name: 'renameKey', args: { id: 'ck_i', name: 'ck_items_val_custom' } },
        { name: 'renameKey', args: { id: 'fk_i', name: 'fk_items_parent_custom' } },
        { name: 'renameKey', args: { id: 'ix_i', name: 'ix_items_val_custom' } },
        ...(supportsKeyExplicitName(dialect, 'primaryKey')
          ? [{ name: 'resetKeyName' as const, args: { id: 'pk_i' } }]
          : []),
        { name: 'resetKeyName', args: { id: 'uq_i' } },
        { name: 'resetKeyName', args: { id: 'ck_i' } },
        { name: 'resetKeyName', args: { id: 'fk_i' } },
        { name: 'resetKeyName', args: { id: 'ix_i' } },
      ];

      for (const op of ops) {
        const keyId = op.args.id as string;
        runMutator(plain, op.name, op.args);
        withModelIndex(
          draftModel,
          () => {
            const raw = overlayMap.has(keyId)
              ? overlayMap.get(keyId)!
              : structuredClone(base.objects[keyId]!);
            overlayMap.set(keyId, raw);
            draftModel.objects[keyId] = new Proxy(raw, {
              set(target, prop, value) {
                (target as Record<PropertyKey, unknown>)[prop] = value;
                note(keyId);
                return true;
              },
              deleteProperty(target, prop) {
                delete (target as Record<PropertyKey, unknown>)[prop];
                note(keyId);
                return true;
              },
            });
            runMutator(draftModel, op.name, op.args);
            draftModel.objects[keyId] = raw;
            note(keyId);
          },
          overlay,
        );
      }

      expect({ ...draftModel, objects: { ...draftModel.objects } }).toEqual(plain);
      expect(validate(plain)).toEqual([]);
      expect((plain.objects['uq_i'] as Unique).nameMode).toBe('derived');
      expect((plain.objects['ck_i'] as Check).nameMode).toBe('derived');
      expect((plain.objects['fk_i'] as ForeignKey).nameMode).toBe('derived');
      expect((plain.objects['ix_i'] as Index).nameMode).toBe('derived');
    }
  });

  test('PG 三级声明式子分区（root -> mid -> leaf）完整操作、#149 守门与非法操作拦截', () => {
    const m = emptyModel('pg');
    const s = createSchema(m, 'public');
    const root = createTable(m, s, 'events', 't_root');
    const cId = addColumn(m, root, { id: 'c_id', name: 'id', type: 'bigint', notNull: true });
    const cAt = addColumn(m, root, { id: 'c_at', name: 'created_at', type: 'date', notNull: true });
    const cReg = addColumn(m, root, { id: 'c_reg', name: 'region', type: 'text', notNull: true });
    addPrimaryKey(m, root, [cId, cAt, cReg], 'pk_root');
    setPartitionBy(m, root, {
      strategy: 'range',
      keys: [{ column: cAt, expr: null, collation: null, opclass: null }],
    });

    // 创建二级分区 mid，再配置为 LIST (region) 子分区父表，并创建三级叶子 leaf1
    const mid = createPartition(
      m,
      root,
      'events_2025',
      "FOR VALUES FROM ('2025-01-01') TO ('2026-01-01')",
      't_mid',
    );
    setPartitionBy(m, mid, {
      strategy: 'list',
      keys: [{ column: cReg, expr: null, collation: null, opclass: null }],
    });
    const leaf1 = createPartition(m, mid, 'events_2025_us', "FOR VALUES IN ('us')", 't_leaf1');
    expect(validate(m)).toEqual([]);

    // 有子分区时禁止取消 mid 的分区策略
    expect(() => setPartitionBy(m, mid, null)).toThrow(/子分区/);
    // 禁止形成环挂载（把 root 挂到 mid 下）
    expect(() => attachPartition(m, mid, root, "FOR VALUES IN ('eu')")).toThrow(/循环/);

    // 挂载兼容独立普通表 leaf2 到 mid 下
    const leaf2 = createTable(m, s, 'events_2025_eu', 't_leaf2');
    addColumn(m, leaf2, { id: 'l2_id', name: 'id', type: 'bigint', notNull: true });
    addColumn(m, leaf2, { id: 'l2_at', name: 'created_at', type: 'date', notNull: true });
    addColumn(m, leaf2, { id: 'l2_reg', name: 'region', type: 'text', notNull: true });
    attachPartition(m, mid, leaf2, "FOR VALUES IN ('eu')");
    expect((m.objects[leaf2] as Table).partitionOf).toEqual({ parent: mid, bound: "FOR VALUES IN ('eu')" });
    expect(validate(m)).toEqual([]);

    // 已发布快照：修改 mid 的分区策略触发 #149 key_or_strategy_changed 告警
    const published = structuredClone(m);
    const modified = structuredClone(m);
    detachPartition(modified, leaf1);
    detachPartition(modified, leaf2);
    setPartitionBy(modified, mid, {
      strategy: 'hash',
      keys: [{ column: cReg, expr: null, collation: null, opclass: null }],
    });
    expect(detectPublishedPartitionChange(published, modified, mid)).toBe('key_or_strategy_changed');

    // 修改 mid 自身边界（含子节点 leaf1/leaf2）
    setPartitionBound(m, mid, "FOR VALUES FROM ('2025-01-01') TO ('2025-07-01')");
    expect((m.objects[mid] as Table).partitionOf?.bound).toBe(
      "FOR VALUES FROM ('2025-01-01') TO ('2025-07-01')",
    );
    expect(validate(m)).toEqual([]);

    // 带子节点直接脱离 mid：mid 独立拥有物化列与分区策略，leaf1/leaf2 仍挂在 mid 下且列引用完整重映射
    detachPartition(m, mid);
    expect((m.objects[mid] as Table).partitionOf).toBeNull();
    expect((m.objects[mid] as Table).partitionBy).not.toBeNull();
    expect((m.objects[leaf1] as Table).partitionOf?.parent).toBe(mid);
    expect((m.objects[leaf2] as Table).partitionOf?.parent).toBe(mid);
    expect(validate(m)).toEqual([]);

    // setComment 写入与清除
    setComment(m, cReg, 'region code');
    expect(m.objects[cReg]?.comment).toBe('region code');
    setComment(m, cReg, null);
    expect(m.objects[cReg]?.comment).toBeNull();
  });

  test('PG 规划器 B2 & B3：四级子分区整体脱离/三级子树挂载、同版本脱离+删根表、新建根表+挂载已有分区表均可双向规划', () => {
    // B2 detach: root -> l1 -> l2 -> l3, detachPartition(l1)
    const d0 = emptyModel('pg');
    const ds = createSchema(d0, 'public', 'ds');
    const dRoot = createTable(d0, ds, 'logs', 'dr');
    const dId = addColumn(d0, dRoot, { id: 'dc_id', name: 'id', type: 'bigint', notNull: true });
    const dDay = addColumn(d0, dRoot, { id: 'dc_day', name: 'day', type: 'date', notNull: true });
    const dReg = addColumn(d0, dRoot, { id: 'dc_reg', name: 'region', type: 'text', notNull: true });
    const dTen = addColumn(d0, dRoot, { id: 'dc_ten', name: 'tenant', type: 'integer', notNull: true });
    addPrimaryKey(d0, dRoot, [dId, dDay, dReg, dTen], 'dpk');
    setPartitionBy(d0, dRoot, {
      strategy: 'range',
      keys: [{ column: dDay, expr: null, collation: null, opclass: null }],
    });
    const dL1 = createPartition(
      d0,
      dRoot,
      'logs_2025',
      "FOR VALUES FROM ('2025-01-01') TO ('2026-01-01')",
      'dl1',
    );
    setPartitionBy(d0, dL1, {
      strategy: 'list',
      keys: [{ column: dReg, expr: null, collation: null, opclass: null }],
    });
    const dL2 = createPartition(d0, dL1, 'logs_2025_us', "FOR VALUES IN ('us')", 'dl2');
    setPartitionBy(d0, dL2, {
      strategy: 'hash',
      keys: [{ column: dTen, expr: null, collation: null, opclass: null }],
    });
    createPartition(d0, dL2, 'logs_2025_us_0', 'FOR VALUES WITH (modulus 2, remainder 0)', 'dl3');

    const d1 = structuredClone(d0);
    detachPartition(d1, dL1);
    expect(plan(d0, d1).some((s) => s.sql.includes('DETACH PARTITION'))).toBe(true);
    expect(plan(d1, d0).some((s) => s.sql.includes('ATTACH PARTITION'))).toBe(true);

    // B3 detach + drop root (and reverse = create root + attach existing partitioned table)
    const b1 = structuredClone(d0);
    detachPartition(b1, dL1);
    dropTable(b1, dRoot);
    expect(plan(d0, b1).some((s) => s.sql.includes('DROP TABLE'))).toBe(true);
    const downSteps = plan(b1, d0);
    expect(downSteps.some((s) => s.sql.includes('CREATE TABLE') && s.sql.includes('PARTITION BY'))).toBe(
      true,
    );
    expect(downSteps.some((s) => s.sql.includes('ATTACH PARTITION'))).toBe(true);
  });
});
