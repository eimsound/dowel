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
import { openSqliteDb } from '@dowel/engines';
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
  });
});
