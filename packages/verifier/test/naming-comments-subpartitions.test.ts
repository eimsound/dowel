// Wave 8 (#229) 四方言真实引擎闭环验证：
// 1. 约束与索引显式命名 / 重置推导名（renameKey / resetKeyName）：
//    - SQLite（node:sqlite）：常规 PK / AUTOINCREMENT 内联 PK / UNIQUE / CHECK / FK / INDEX 显式命名与重置零读回差异；
//    - PostgreSQL：PK / UNIQUE / CHECK / FK / INDEX 显式命名与重置零差异；
//    - MySQL：UNIQUE / CHECK / FK / INDEX 显式命名与重置（PK 恒为 PRIMARY）零差异；
//    - SQL Server：PK / UNIQUE / CHECK / FK / INDEX 显式命名与重置零差异；
// 2. 非表/非序列对象注释（setComment：新增、更新、清空为 null）：
//    - PostgreSQL：column / enum / PK / UNIQUE / CHECK / FK / INDEX；
//    - MySQL：table / column / index；
//    - SQL Server：schema / table / sequence / column / PK / UNIQUE / CHECK / FK / INDEX（MS_Description）；
// 3. PostgreSQL 三级声明式子分区（root -> mid -> leaf）完整生命周期：
//    - 建 root -> mid -> leaf1、挂载独立表 leaf2 到 mid、修改 mid 与 leaf1 的 partitionBound、
//      脱离 leaf2 与带子节点脱离 mid 均严格 0-diff。
import {
  addCheck,
  addColumn,
  addForeignKey,
  addIndex,
  addPrimaryKey,
  addUnique,
  attachPartition,
  createEnum,
  createPartition,
  createSchema,
  createSequence,
  createTable,
  detachPartition,
  dropTable,
  emptyModel,
  type PrimaryKey,
  renameKey,
  resetKeyName,
  setColumnExt,
  setComment,
  setPartitionBound,
  setPartitionBy,
  validate,
} from '@dowel/core';
import { openSqliteDb, resetMssqlShadow } from '@dowel/engines';
import { beforeAll, describe, expect, test } from 'vitest';

import { createTestMssqlDb, getMssqlAdminUrl, MSSQL_VERSION } from '../../../test/mssql.ts';
import { MYSQL_URL, useMysqlTestDb } from '../../../test/mysql.ts';
import { PG_URL, useTestDb } from '../../../test/pg.ts';
import { verify } from '../src/index.ts';

describe('Wave 8 (#229) 四方言真实引擎闭环验证', () => {
  test('SQLite（node:sqlite）：常规 PK、AUTOINCREMENT 内联 PK、UNIQUE、CHECK、FK、INDEX 显式命名与重置严格 0-diff', async () => {
    const conn = openSqliteDb(':memory:');
    try {
      const v0 = emptyModel('sqlite');
      const s = createSchema(v0, 'main');

      const parents = createTable(v0, s, 'parents', 't_p');
      const pId = addColumn(v0, parents, { id: 'p_id', name: 'id', type: 'INTEGER', notNull: true });
      const pPk = addPrimaryKey(v0, parents, [pId], 'pk_p');
      setColumnExt(v0, pId, { sqlite: { autoincrement: true } });
      renameKey(v0, pPk, 'pk_parents_ai_custom');

      const items = createTable(v0, s, 'items', 't_i');
      const cA = addColumn(v0, items, { id: 'c_a', name: 'a', type: 'INTEGER', notNull: true });
      const cB = addColumn(v0, items, { id: 'c_b', name: 'b', type: 'TEXT', notNull: true });
      const cP = addColumn(v0, items, { id: 'c_p', name: 'parent_id', type: 'INTEGER' });
      const cN = addColumn(v0, items, { id: 'c_n', name: 'amount', type: 'INTEGER' });
      const pkId = addPrimaryKey(v0, items, [cA, cB], 'pk_i');
      const uqId = addUnique(v0, items, [cB], false, 'uq_i');
      const ckId = addCheck(v0, items, 'amount >= 0', 'ck_i');
      const fkId = addForeignKey(v0, items, [cP], parents, [pId], { onDelete: 'cascade' }, 'fk_i');
      const ixId = addIndex(v0, items, [{ column: cN }], {}, 'ix_i');
      expect(validate(v0)).toEqual([]);

      // v0 -> v1：全部约束和索引改为显式名
      const v1 = structuredClone(v0);
      renameKey(v1, pkId, 'pk_items_explicit');
      renameKey(v1, uqId, 'uq_items_b_explicit');
      renameKey(v1, ckId, 'ck_items_amount_explicit');
      renameKey(v1, fkId, 'fk_items_parent_explicit');
      renameKey(v1, ixId, 'ix_items_amount_explicit');
      expect(validate(v1)).toEqual([]);

      const r01 = await verify(conn.db, v0, v1);
      expect(r01.upDiff).toEqual([]);
      expect(r01.downDiff).toEqual([]);
      expect(r01.readback?.up.total).toBe(0);
      expect(r01.readback?.down.total).toBe(0);

      // v1 -> v2：全部恢复为推导名（包含 AUTOINCREMENT 内联主键）
      const v2 = structuredClone(v1);
      resetKeyName(v2, pPk);
      resetKeyName(v2, pkId);
      resetKeyName(v2, uqId);
      resetKeyName(v2, ckId);
      resetKeyName(v2, fkId);
      resetKeyName(v2, ixId);
      expect(validate(v2)).toEqual([]);

      const r12 = await verify(conn.db, v1, v2);
      expect(r12.upDiff).toEqual([]);
      expect(r12.downDiff).toEqual([]);
      expect(r12.readback?.up.total).toBe(0);
      expect(r12.readback?.down.total).toBe(0);
    } finally {
      conn.close();
    }
  });

  describe.skipIf(!PG_URL)('PostgreSQL 真实引擎闭环（#229）', () => {
    const db = useTestDb('ver_w8_pg');

    test('显式命名/重置与列、枚举、PK、UNIQUE、CHECK、FK、INDEX 注释增改删严格 0-diff', async () => {
      const v0 = emptyModel('pg');
      const s = createSchema(v0, 'public');
      const en = createEnum(v0, s, 'order_state', ['draft', 'paid'], 'e_state');
      const parents = createTable(v0, s, 'orgs', 't_orgs');
      const oId = addColumn(v0, parents, { id: 'o_id', name: 'id', type: 'integer', notNull: true });
      addPrimaryKey(v0, parents, [oId], 'pk_orgs');

      const orders = createTable(v0, s, 'orders', 't_orders');
      const cId = addColumn(v0, orders, { id: 'c_id', name: 'id', type: 'bigint', notNull: true });
      const cOrg = addColumn(v0, orders, { id: 'c_org', name: 'org_id', type: 'integer', notNull: true });
      const cCode = addColumn(v0, orders, { id: 'c_code', name: 'code', type: 'text', notNull: true });
      const cState = addColumn(v0, orders, {
        id: 'c_state',
        name: 'state',
        type: '',
        typeRef: en,
        notNull: true,
      });
      const cAmt = addColumn(v0, orders, { id: 'c_amt', name: 'amount', type: 'integer', notNull: true });

      const pkId = addPrimaryKey(v0, orders, [cId], 'pk_ord');
      const uqId = addUnique(v0, orders, [cCode], false, 'uq_ord');
      const ckId = addCheck(v0, orders, 'amount >= 0', 'ck_ord');
      const fkId = addForeignKey(v0, orders, [cOrg], parents, [oId], { onDelete: 'restrict' }, 'fk_ord');
      const ixId = addIndex(v0, orders, [{ column: cAmt }], {}, 'ix_ord');
      expect(validate(v0)).toEqual([]);

      // v0 -> v1：显式改名 + 全部支持对象添加注释
      const v1 = structuredClone(v0);
      renameKey(v1, pkId, 'pk_orders_explicit');
      renameKey(v1, uqId, 'uq_orders_code_explicit');
      renameKey(v1, ckId, 'ck_orders_amount_explicit');
      renameKey(v1, fkId, 'fk_orders_org_explicit');
      renameKey(v1, ixId, 'ix_orders_amount_explicit');

      setComment(v1, en, 'order state enum');
      setComment(v1, cState, 'current order state');
      setComment(v1, pkId, 'orders pk comment');
      setComment(v1, uqId, 'orders unique code comment');
      setComment(v1, ckId, 'orders positive amount check');
      setComment(v1, fkId, 'orders org fk comment');
      setComment(v1, ixId, 'orders amount index comment');
      expect(validate(v1)).toEqual([]);

      const r01 = await verify(db(), v0, v1);
      expect(r01.upDiff).toEqual([]);
      expect(r01.downDiff).toEqual([]);

      // v1 -> v2：重置推导名 + 更新与清空注释
      const v2 = structuredClone(v1);
      resetKeyName(v2, pkId);
      resetKeyName(v2, uqId);
      resetKeyName(v2, ckId);
      resetKeyName(v2, fkId);
      resetKeyName(v2, ixId);

      setComment(v2, en, 'order state enum v2');
      setComment(v2, cState, null);
      setComment(v2, pkId, null);
      setComment(v2, uqId, 'updated unique comment');
      setComment(v2, ckId, null);
      setComment(v2, fkId, 'updated fk comment');
      setComment(v2, ixId, null);
      expect(validate(v2)).toEqual([]);

      const r12 = await verify(db(), v1, v2);
      expect(r12.upDiff).toEqual([]);
      expect(r12.downDiff).toEqual([]);
    }, 60_000);

    test('三级声明式子分区（root -> mid -> leaf）建表、挂载、改边界与带子节点脱离严格 0-diff', async () => {
      const v0 = emptyModel('pg');
      const s = createSchema(v0, 'public');
      const root = createTable(v0, s, 'metrics', 't_root');
      const cId = addColumn(v0, root, { id: 'c_id', name: 'id', type: 'bigint', notNull: true });
      const cAt = addColumn(v0, root, { id: 'c_at', name: 'day', type: 'date', notNull: true });
      const cReg = addColumn(v0, root, { id: 'c_reg', name: 'region', type: 'text', notNull: true });
      addPrimaryKey(v0, root, [cId, cAt, cReg], 'pk_root');
      setPartitionBy(v0, root, {
        strategy: 'range',
        keys: [{ column: cAt, expr: null, collation: null, opclass: null }],
      });

      const mid = createPartition(
        v0,
        root,
        'metrics_2025',
        "FOR VALUES FROM ('2025-01-01') TO ('2026-01-01')",
        't_mid',
      );
      setPartitionBy(v0, mid, {
        strategy: 'list',
        keys: [{ column: cReg, expr: null, collation: null, opclass: null }],
      });
      const leaf1 = createPartition(v0, mid, 'metrics_2025_us', "FOR VALUES IN ('us')", 't_leaf1');

      // 准备一张兼容独立普通表，将在 v1 中挂载到 mid 下
      const leaf2 = createTable(v0, s, 'metrics_2025_eu', 't_leaf2');
      addColumn(v0, leaf2, { id: 'l2_id', name: 'id', type: 'bigint', notNull: true });
      addColumn(v0, leaf2, { id: 'l2_at', name: 'day', type: 'date', notNull: true });
      addColumn(v0, leaf2, { id: 'l2_reg', name: 'region', type: 'text', notNull: true });
      expect(validate(v0)).toEqual([]);

      // v0 -> v1：挂载 leaf2 到 mid、新建三级叶子 leaf3、修改 mid 自身与 leaf1 边界
      const v1 = structuredClone(v0);
      attachPartition(v1, mid, leaf2, "FOR VALUES IN ('eu')");
      createPartition(v1, mid, 'metrics_2025_apac', "FOR VALUES IN ('apac')", 't_leaf3');
      setPartitionBound(v1, leaf1, "FOR VALUES IN ('us', 'ca')");
      setPartitionBound(v1, mid, "FOR VALUES FROM ('2025-01-01') TO ('2025-07-01')");
      expect(validate(v1)).toEqual([]);

      const r01 = await verify(db(), v0, v1);
      expect(r01.upDiff).toEqual([]);
      expect(r01.downDiff).toEqual([]);

      // v1 -> v2：先脱离三级叶子 leaf2，再带剩余子节点（leaf1、leaf3）整体脱离二级分区 mid
      const v2 = structuredClone(v1);
      detachPartition(v2, leaf2);
      detachPartition(v2, mid);
      expect(validate(v2)).toEqual([]);

      const r12 = await verify(db(), v1, v2);
      expect(r12.upDiff).toEqual([]);
      expect(r12.downDiff).toEqual([]);
    }, 60_000);

    test('B2 脱离四级子分区子树（root -> l1 -> l2 -> l3，detachPartition(l1)）双向 0-diff', async () => {
      const m0 = emptyModel('pg');
      const s = createSchema(m0, 'public', 's_pub');
      const root = createTable(m0, s, 'logs', 't_root');
      const cId = addColumn(m0, root, { id: 'c_id', name: 'id', type: 'bigint', notNull: true });
      const cDay = addColumn(m0, root, { id: 'c_day', name: 'day', type: 'date', notNull: true });
      const cReg = addColumn(m0, root, { id: 'c_reg', name: 'region', type: 'text', notNull: true });
      const cTenant = addColumn(m0, root, { id: 'c_ten', name: 'tenant', type: 'integer', notNull: true });
      addPrimaryKey(m0, root, [cId, cDay, cReg, cTenant], 'pk_root');
      setPartitionBy(m0, root, {
        strategy: 'range',
        keys: [{ column: cDay, expr: null, collation: null, opclass: null }],
      });

      const l1 = createPartition(
        m0,
        root,
        'logs_2025',
        "FOR VALUES FROM ('2025-01-01') TO ('2026-01-01')",
        't_l1',
      );
      setPartitionBy(m0, l1, {
        strategy: 'list',
        keys: [{ column: cReg, expr: null, collation: null, opclass: null }],
      });
      const l2 = createPartition(m0, l1, 'logs_2025_us', "FOR VALUES IN ('us')", 't_l2');
      setPartitionBy(m0, l2, {
        strategy: 'hash',
        keys: [{ column: cTenant, expr: null, collation: null, opclass: null }],
      });
      const l3 = createPartition(
        m0,
        l2,
        'logs_2025_us_0',
        'FOR VALUES WITH (modulus 2, remainder 0)',
        't_l3',
      );
      addIndex(m0, l3, [{ column: cId }], {}, 'ix_l3_local');
      expect(validate(m0)).toEqual([]);

      const m1 = structuredClone(m0);
      detachPartition(m1, l1);
      expect(validate(m1)).toEqual([]);

      const r = await verify(db(), m0, m1);
      expect(r.upDiff).toEqual([]);
      expect(r.downDiff).toEqual([]);
    }, 60_000);

    test('B2 挂载独立三级分区子树（x(LIST) -> x1(HASH) -> x2，attachPartition(root, x)）双向 0-diff', async () => {
      const m0 = emptyModel('pg');
      const s = createSchema(m0, 'public', 's_pub');
      const root = createTable(m0, s, 'events', 't_root');
      const rId = addColumn(m0, root, { id: 'r_id', name: 'id', type: 'bigint', notNull: true });
      const rDay = addColumn(m0, root, { id: 'r_day', name: 'day', type: 'date', notNull: true });
      const rReg = addColumn(m0, root, { id: 'r_reg', name: 'region', type: 'text', notNull: true });
      const rTen = addColumn(m0, root, { id: 'r_ten', name: 'tenant', type: 'integer', notNull: true });
      addPrimaryKey(m0, root, [rId, rDay, rReg, rTen], 'pk_root');
      setPartitionBy(m0, root, {
        strategy: 'range',
        keys: [{ column: rDay, expr: null, collation: null, opclass: null }],
      });

      const x = createTable(m0, s, 'events_2026', 't_x');
      const xId = addColumn(m0, x, { id: 'x_id', name: 'id', type: 'bigint', notNull: true });
      const xDay = addColumn(m0, x, { id: 'x_day', name: 'day', type: 'date', notNull: true });
      const xReg = addColumn(m0, x, { id: 'x_reg', name: 'region', type: 'text', notNull: true });
      const xTen = addColumn(m0, x, { id: 'x_ten', name: 'tenant', type: 'integer', notNull: true });
      addPrimaryKey(m0, x, [xId, xDay, xReg, xTen], 'pk_x');
      setPartitionBy(m0, x, {
        strategy: 'list',
        keys: [{ column: xReg, expr: null, collation: null, opclass: null }],
      });
      const x1 = createPartition(m0, x, 'events_2026_eu', "FOR VALUES IN ('eu')", 't_x1');
      setPartitionBy(m0, x1, {
        strategy: 'hash',
        keys: [{ column: xTen, expr: null, collation: null, opclass: null }],
      });
      const x2 = createPartition(
        m0,
        x1,
        'events_2026_eu_0',
        'FOR VALUES WITH (modulus 2, remainder 0)',
        't_x2',
      );
      addIndex(m0, x2, [{ column: xId }], {}, 'ix_x2_local');
      expect(validate(m0)).toEqual([]);

      const m1 = structuredClone(m0);
      attachPartition(m1, root, x, "FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')");
      expect(validate(m1)).toEqual([]);

      const r = await verify(db(), m0, m1);
      expect(r.upDiff).toEqual([]);
      expect(r.downDiff).toEqual([]);
    }, 60_000);

    test('B3 同版本脱离中间分区表并删除根父表（detachPartition(mid) + dropTable(root)）双向 0-diff', async () => {
      const m0 = emptyModel('pg');
      const s = createSchema(m0, 'public', 's_pub');
      const root = createTable(m0, s, 'archive_root', 't_root');
      const cId = addColumn(m0, root, { id: 'c_id', name: 'id', type: 'bigint', notNull: true });
      const cDay = addColumn(m0, root, { id: 'c_day', name: 'day', type: 'date', notNull: true });
      const cReg = addColumn(m0, root, { id: 'c_reg', name: 'region', type: 'text', notNull: true });
      addPrimaryKey(m0, root, [cId, cDay, cReg], 'pk_root');
      setPartitionBy(m0, root, {
        strategy: 'range',
        keys: [{ column: cDay, expr: null, collation: null, opclass: null }],
      });

      const mid = createPartition(
        m0,
        root,
        'archive_2025',
        "FOR VALUES FROM ('2025-01-01') TO ('2026-01-01')",
        't_mid',
      );
      setPartitionBy(m0, mid, {
        strategy: 'list',
        keys: [{ column: cReg, expr: null, collation: null, opclass: null }],
      });
      createPartition(m0, mid, 'archive_2025_us', "FOR VALUES IN ('us')", 't_leaf');
      expect(validate(m0)).toEqual([]);

      const m1 = structuredClone(m0);
      detachPartition(m1, mid);
      dropTable(m1, root);
      expect(validate(m1)).toEqual([]);

      const r = await verify(db(), m0, m1);
      expect(r.upDiff).toEqual([]);
      expect(r.downDiff).toEqual([]);
    }, 60_000);

    test('B3 同版本新建根分区表并挂载已有分区表（createTable(root) + attachPartition(root, existingSubPart)）双向 0-diff', async () => {
      const m0 = emptyModel('pg');
      const s = createSchema(m0, 'public', 's_pub');
      const sub = createTable(m0, s, 'telemetry_2026', 't_sub');
      const sId = addColumn(m0, sub, { id: 's_id', name: 'id', type: 'bigint', notNull: true });
      const sDay = addColumn(m0, sub, { id: 's_day', name: 'day', type: 'date', notNull: true });
      const sReg = addColumn(m0, sub, { id: 's_reg', name: 'region', type: 'text', notNull: true });
      addPrimaryKey(m0, sub, [sId, sDay, sReg], 'pk_sub');
      setPartitionBy(m0, sub, {
        strategy: 'list',
        keys: [{ column: sReg, expr: null, collation: null, opclass: null }],
      });
      createPartition(m0, sub, 'telemetry_2026_us', "FOR VALUES IN ('us')", 't_leaf');
      expect(validate(m0)).toEqual([]);

      const m1 = structuredClone(m0);
      const root = createTable(m1, s, 'telemetry', 't_root');
      const rId = addColumn(m1, root, { id: 'r_id', name: 'id', type: 'bigint', notNull: true });
      const rDay = addColumn(m1, root, { id: 'r_day', name: 'day', type: 'date', notNull: true });
      const rReg = addColumn(m1, root, { id: 'r_reg', name: 'region', type: 'text', notNull: true });
      addPrimaryKey(m1, root, [rId, rDay, rReg], 'pk_root');
      setPartitionBy(m1, root, {
        strategy: 'range',
        keys: [{ column: rDay, expr: null, collation: null, opclass: null }],
      });
      attachPartition(m1, root, sub, "FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')");
      expect(validate(m1)).toEqual([]);

      const r = await verify(db(), m0, m1);
      expect(r.upDiff).toEqual([]);
      expect(r.downDiff).toEqual([]);
    }, 60_000);

    test('R2-B4 叶子分区与根父表存在同定义索引与 UNIQUE 时，脱离与挂载中间分区均双向 0-diff', async () => {
      const m0 = emptyModel('pg');
      const s = createSchema(m0, 'public', 's_pub');
      const root = createTable(m0, s, 'r2b4_root', 't_root');
      const cId = addColumn(m0, root, { id: 'c_id', name: 'id', type: 'bigint', notNull: true });
      const cDay = addColumn(m0, root, { id: 'c_day', name: 'day', type: 'date', notNull: true });
      const cReg = addColumn(m0, root, { id: 'c_reg', name: 'region', type: 'text', notNull: true });
      const cCode = addColumn(m0, root, { id: 'c_code', name: 'code', type: 'text', notNull: true });
      addPrimaryKey(m0, root, [cId, cDay, cReg], 'pk_root');
      addUnique(m0, root, [cCode, cDay, cReg], false, 'uq_root_code');
      addIndex(m0, root, [{ column: cCode }], {}, 'ix_root_code');
      setPartitionBy(m0, root, {
        strategy: 'range',
        keys: [{ column: cDay, expr: null, collation: null, opclass: null }],
      });

      const mid = createPartition(
        m0,
        root,
        'r2b4_mid',
        "FOR VALUES FROM ('2025-01-01') TO ('2026-01-01')",
        't_mid',
      );
      setPartitionBy(m0, mid, {
        strategy: 'list',
        keys: [{ column: cReg, expr: null, collation: null, opclass: null }],
      });
      const leaf = createPartition(m0, mid, 'r2b4_leaf', "FOR VALUES IN ('us')", 't_leaf');
      // 叶子上存在与根父表同定义的本地索引和本地 UNIQUE
      addIndex(m0, leaf, [{ column: cCode }], { name: 'leaf_custom_ix' }, 'ix_leaf_custom');
      addUnique(m0, leaf, [cCode, cDay, cReg], false, 'uq_leaf_custom', undefined, {
        name: 'leaf_custom_uq',
      });
      expect(validate(m0)).toEqual([]);

      // 1. 脱离 mid（down 方向会将 mid 重新挂载回 root，测试 ATTACH 时本地索引与 UNIQUE 保留）
      const m1 = structuredClone(m0);
      detachPartition(m1, mid);
      expect(validate(m1)).toEqual([]);
      const rDetach = await verify(db(), m0, m1);
      expect(rDetach.upDiff).toEqual([]);
      expect(rDetach.downDiff).toEqual([]);

      // 2. 反向挂载 mid 回 root（up 方向直接测试挂载子树时的保留）
      const rAttach = await verify(db(), m1, m0);
      expect(rAttach.upDiff).toEqual([]);
      expect(rAttach.downDiff).toEqual([]);
    }, 60_000);

    test('R3-B1 (DESC vs ASC): 根表 INDEX (code) 与叶子 INDEX (code DESC / NULLS FIRST) 在脱离/挂载后代子树时双向 0-diff', async () => {
      const m0 = emptyModel('pg');
      const s = createSchema(m0, 'public', 's_pub');
      const root = createTable(m0, s, 'r3_desc_root', 't_root');
      const cId = addColumn(m0, root, { id: 'c_id', name: 'id', type: 'bigint', notNull: true });
      const cDay = addColumn(m0, root, { id: 'c_day', name: 'day', type: 'date', notNull: true });
      const cReg = addColumn(m0, root, { id: 'c_reg', name: 'region', type: 'text', notNull: true });
      const cTen = addColumn(m0, root, { id: 'c_ten', name: 'tenant', type: 'integer', notNull: true });
      const cCode = addColumn(m0, root, { id: 'c_code', name: 'code', type: 'text', notNull: true });
      addPrimaryKey(m0, root, [cId, cDay, cReg, cTen], 'pk_root');
      addIndex(m0, root, [{ column: cCode }], {}, 'ix_root_code_asc');
      setPartitionBy(m0, root, {
        strategy: 'range',
        keys: [{ column: cDay, expr: null, collation: null, opclass: null }],
      });

      const mid = createPartition(
        m0,
        root,
        'r3_desc_mid',
        "FOR VALUES FROM ('2025-01-01') TO ('2026-01-01')",
        't_mid',
      );
      setPartitionBy(m0, mid, {
        strategy: 'list',
        keys: [{ column: cReg, expr: null, collation: null, opclass: null }],
      });
      const sub = createPartition(m0, mid, 'r3_desc_sub', "FOR VALUES IN ('us')", 't_sub');
      setPartitionBy(m0, sub, {
        strategy: 'hash',
        keys: [{ column: cTen, expr: null, collation: null, opclass: null }],
      });
      const leaf = createPartition(
        m0,
        sub,
        'r3_desc_leaf',
        'FOR VALUES WITH (modulus 2, remainder 0)',
        't_leaf',
      );
      addIndex(
        m0,
        leaf,
        [{ column: cCode, desc: true, nullsFirst: false }],
        { name: 'leaf_code_desc_ix' },
        'ix_leaf_desc',
      );
      expect(validate(m0)).toEqual([]);

      const m1 = structuredClone(m0);
      detachPartition(m1, sub);
      expect(validate(m1)).toEqual([]);

      const rDetach = await verify(db(), m0, m1);
      expect(rDetach.upDiff).toEqual([]);
      expect(rDetach.downDiff).toEqual([]);

      const rAttach = await verify(db(), m1, m0);
      expect(rAttach.upDiff).toEqual([]);
      expect(rAttach.downDiff).toEqual([]);
    }, 60_000);

    test('R3-B1 (祖先 UNIQUE vs 叶子本地 PRIMARY KEY): 脱离/挂载中间分区时本地 PK 不被祖先 UNIQUE 吸收，双向 0-diff', async () => {
      const m0 = emptyModel('pg');
      const s = createSchema(m0, 'public', 's_pub');
      const root = createTable(m0, s, 'r3_pk_root', 't_root');
      const cDay = addColumn(m0, root, { id: 'c_day', name: 'day', type: 'date', notNull: true });
      const cReg = addColumn(m0, root, { id: 'c_reg', name: 'region', type: 'text', notNull: true });
      const cCode = addColumn(m0, root, { id: 'c_code', name: 'code', type: 'text', notNull: true });
      addUnique(m0, root, [cCode, cDay, cReg], false, 'uq_root_code');
      setPartitionBy(m0, root, {
        strategy: 'range',
        keys: [{ column: cDay, expr: null, collation: null, opclass: null }],
      });

      const mid = createPartition(
        m0,
        root,
        'r3_pk_mid',
        "FOR VALUES FROM ('2025-01-01') TO ('2026-01-01')",
        't_mid',
      );
      setPartitionBy(m0, mid, {
        strategy: 'list',
        keys: [{ column: cReg, expr: null, collation: null, opclass: null }],
      });
      const leaf = createPartition(m0, mid, 'r3_pk_leaf', "FOR VALUES IN ('us')", 't_leaf');
      addPrimaryKey(m0, leaf, [cCode, cDay, cReg], 'pk_leaf_local');
      expect(validate(m0)).toEqual([]);

      const m1 = structuredClone(m0);
      detachPartition(m1, mid);
      expect(validate(m1)).toEqual([]);

      const rDetach = await verify(db(), m0, m1);
      expect(rDetach.upDiff).toEqual([]);
      expect(rDetach.downDiff).toEqual([]);

      const rAttach = await verify(db(), m1, m0);
      expect(rAttach.upDiff).toEqual([]);
      expect(rAttach.downDiff).toEqual([]);
    }, 60_000);
  });

  describe.skipIf(!MYSQL_URL)('MySQL 真实引擎闭环（#229）', () => {
    const getMysql = useMysqlTestDb('ver_w8_mysql');

    test('显式命名/重置（UNIQUE/CHECK/FK/INDEX，PK 保持 PRIMARY）与表/列/索引注释增改删严格 0-diff', async (ctx) => {
      const handle = getMysql();
      if (!handle) {
        ctx.skip();
        return;
      }

      const v0 = emptyModel('mysql');
      const s = createSchema(v0, 'default');
      const orgs = createTable(v0, s, 'orgs', 't_orgs');
      const oId = addColumn(v0, orgs, { id: 'o_id', name: 'id', type: 'int', notNull: true });
      addPrimaryKey(v0, orgs, [oId], 'pk_orgs');

      const orders = createTable(v0, s, 'orders', 't_orders');
      const cId = addColumn(v0, orders, { id: 'c_id', name: 'id', type: 'int', notNull: true });
      const cOrg = addColumn(v0, orders, { id: 'c_org', name: 'org_id', type: 'int', notNull: true });
      const cCode = addColumn(v0, orders, { id: 'c_code', name: 'code', type: 'varchar(32)', notNull: true });
      const cAmt = addColumn(v0, orders, { id: 'c_amt', name: 'amount', type: 'int', notNull: true });

      const pkId = addPrimaryKey(v0, orders, [cId], 'pk_ord');
      const uqId = addUnique(v0, orders, [cCode], false, 'uq_ord');
      const ckId = addCheck(v0, orders, '`amount` >= 0', 'ck_ord');
      const fkId = addForeignKey(v0, orders, [cOrg], orgs, [oId], { onDelete: 'restrict' }, 'fk_ord');
      const ixId = addIndex(v0, orders, [{ column: cAmt }], {}, 'ix_ord');
      expect((v0.objects[pkId] as PrimaryKey).name).toBe('PRIMARY');
      expect(validate(v0)).toEqual([]);

      // v0 -> v1：显式改名 + 添加表/列/索引注释
      const v1 = structuredClone(v0);
      renameKey(v1, uqId, 'uq_orders_code_explicit');
      renameKey(v1, ckId, 'ck_orders_amount_explicit');
      renameKey(v1, fkId, 'fk_orders_org_explicit');
      renameKey(v1, ixId, 'ix_orders_amount_explicit');

      setComment(v1, orders, 'orders table note');
      setComment(v1, cCode, 'unique order code');
      setComment(v1, ixId, 'amount lookup index');
      expect(validate(v1)).toEqual([]);

      const r01 = await verify(handle.db, v0, v1);
      expect(r01.upDiff).toEqual([]);
      expect(r01.downDiff).toEqual([]);

      // v1 -> v2：重置推导名 + 更新与清空注释
      const v2 = structuredClone(v1);
      resetKeyName(v2, uqId);
      resetKeyName(v2, ckId);
      resetKeyName(v2, fkId);
      resetKeyName(v2, ixId);

      setComment(v2, orders, null);
      setComment(v2, cCode, 'updated code note');
      setComment(v2, ixId, null);
      expect(validate(v2)).toEqual([]);

      const r12 = await verify(handle.db, v1, v2);
      expect(r12.upDiff).toEqual([]);
      expect(r12.downDiff).toEqual([]);
    }, 90_000);
  });

  describe(`SQL Server (${MSSQL_VERSION}) 真实引擎闭环（#229）`, () => {
    let adminUrl: string | null = null;
    beforeAll(async () => {
      adminUrl = await getMssqlAdminUrl();
    }, 180_000);

    test('显式命名/重置（PK/UNIQUE/CHECK/FK/INDEX）与全量 MS_Description 注释增改删严格 0-diff', async (ctx) => {
      if (!adminUrl) {
        ctx.skip();
        return;
      }
      const handle = await createTestMssqlDb('ver_w8_mssql');
      try {
        const v0 = emptyModel('mssql');
        const dbo = createSchema(v0, 'dbo', 's_dbo');
        const app = createSchema(v0, 'app', 's_app');
        const seqId = createSequence(v0, app, 'order_seq', { type: 'bigint', start: '100' }, 'seq_1');

        const orgs = createTable(v0, app, 'orgs', 't_orgs');
        const oId = addColumn(v0, orgs, { id: 'o_id', name: 'id', type: 'int', notNull: true });
        addPrimaryKey(v0, orgs, [oId], 'pk_orgs');

        const orders = createTable(v0, app, 'orders', 't_orders');
        const cId = addColumn(v0, orders, { id: 'c_id', name: 'id', type: 'bigint', notNull: true });
        const cOrg = addColumn(v0, orders, { id: 'c_org', name: 'org_id', type: 'int', notNull: true });
        const cCode = addColumn(v0, orders, {
          id: 'c_code',
          name: 'code',
          type: 'nvarchar(32)',
          notNull: true,
        });
        const cAmt = addColumn(v0, orders, { id: 'c_amt', name: 'amount', type: 'int', notNull: true });

        const pkId = addPrimaryKey(v0, orders, [cId], 'pk_ord');
        const uqId = addUnique(v0, orders, [cCode], false, 'uq_ord');
        const ckId = addCheck(v0, orders, '[amount] >= (0)', 'ck_ord');
        const fkId = addForeignKey(v0, orders, [cOrg], orgs, [oId], { onDelete: 'noAction' }, 'fk_ord');
        const ixId = addIndex(v0, orders, [{ column: cAmt }], {}, 'ix_ord');
        expect(dbo).toBe('s_dbo');
        expect(validate(v0)).toEqual([]);

        // v0 -> v1：全部约束/索引显式改名 + 全量支持对象添加 MS_Description 注释
        const v1 = structuredClone(v0);
        renameKey(v1, pkId, 'PK_orders_explicit');
        renameKey(v1, uqId, 'UQ_orders_code_explicit');
        renameKey(v1, ckId, 'CK_orders_amount_explicit');
        renameKey(v1, fkId, 'FK_orders_org_explicit');
        renameKey(v1, ixId, 'IX_orders_amount_explicit');

        setComment(v1, app, 'app schema note');
        setComment(v1, seqId, 'order seq note');
        setComment(v1, orders, 'orders table note');
        setComment(v1, cCode, 'order code note');
        setComment(v1, pkId, 'orders pk note');
        setComment(v1, uqId, 'orders uq note');
        setComment(v1, ckId, 'orders ck note');
        setComment(v1, fkId, 'orders fk note');
        setComment(v1, ixId, 'orders ix note');
        expect(validate(v1)).toEqual([]);

        const r01 = await verify(handle.db, v0, v1);
        expect(r01.upDiff).toEqual([]);
        expect(r01.downDiff).toEqual([]);

        // v1 -> v2：全部重置推导名 + 更新与清空 MS_Description 注释
        const v2 = structuredClone(v1);
        resetKeyName(v2, pkId);
        resetKeyName(v2, uqId);
        resetKeyName(v2, ckId);
        resetKeyName(v2, fkId);
        resetKeyName(v2, ixId);

        setComment(v2, app, null);
        setComment(v2, seqId, 'order seq note v2');
        setComment(v2, orders, null);
        setComment(v2, cCode, 'order code note v2');
        setComment(v2, pkId, null);
        setComment(v2, uqId, 'orders uq note v2');
        setComment(v2, ckId, null);
        setComment(v2, fkId, 'orders fk note v2');
        setComment(v2, ixId, null);
        expect(validate(v2)).toEqual([]);

        const r12 = await verify(handle.db, v1, v2);
        expect(r12.upDiff).toEqual([]);
        expect(r12.downDiff).toEqual([]);
      } finally {
        await handle.close();
      }
    }, 120_000);

    test('B4 保留内置 schema dbo 的 MS_Description 注释增改删闭环 0-diff，且 resetMssqlShadow 彻底清理残留属性', async (ctx) => {
      if (!adminUrl) {
        ctx.skip();
        return;
      }
      const handle = await createTestMssqlDb('ver_w8_mssql_dbo');
      try {
        const m0 = emptyModel('mssql');
        const dbo = createSchema(m0, 'dbo', 's_dbo');
        expect(validate(m0)).toEqual([]);

        // m0 -> m1：给内置 dbo 添加注释
        const m1 = structuredClone(m0);
        setComment(m1, dbo, 'default dbo schema note');
        expect(validate(m1)).toEqual([]);
        const r01 = await verify(handle.db, m0, m1);
        expect(r01.upDiff).toEqual([]);
        expect(r01.downDiff).toEqual([]);

        // m1 -> m2：修改 dbo 注释
        const m2 = structuredClone(m1);
        setComment(m2, dbo, 'default dbo schema note v2');
        expect(validate(m2)).toEqual([]);
        const r12 = await verify(handle.db, m1, m2);
        expect(r12.upDiff).toEqual([]);
        expect(r12.downDiff).toEqual([]);

        // m2 -> m3：清空 dbo 注释为 null
        const m3 = structuredClone(m2);
        setComment(m3, dbo, null);
        expect(validate(m3)).toEqual([]);
        const r23 = await verify(handle.db, m2, m3);
        expect(r23.upDiff).toEqual([]);
        expect(r23.downDiff).toEqual([]);

        // verify(m2, m3) 结束于回滚后的 m2 状态（dbo 上仍带 MS_Description）；验证 resetMssqlShadow 会彻底清理
        const beforeReset = await handle.db.query<{ name: string }>(
          `SELECT s.name
             FROM sys.extended_properties ep
             JOIN sys.schemas s ON s.schema_id = ep.major_id
            WHERE ep.class = 3 AND ep.minor_id = 0 AND ep.name = N'MS_Description' AND s.name = N'dbo'`,
        );
        expect(beforeReset).toEqual([{ name: 'dbo' }]);
        await resetMssqlShadow(handle.db);
        const rows = await handle.db.query<{ name: string }>(
          `SELECT s.name
             FROM sys.extended_properties ep
             JOIN sys.schemas s ON s.schema_id = ep.major_id
            WHERE ep.class = 3 AND ep.minor_id = 0 AND ep.name = N'MS_Description' AND s.name = N'dbo'`,
        );
        expect(rows).toEqual([]);

        // 再次验证 m0 -> m1，绝不再触发 Property 'MS_Description' already exists for 'dbo'
        const rAgain = await verify(handle.db, m0, m1);
        expect(rAgain.upDiff).toEqual([]);
        expect(rAgain.downDiff).toEqual([]);
      } finally {
        await handle.close();
      }
    }, 120_000);
  });
});
