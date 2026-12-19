// 四方言真实引擎索引高级选项与 updateIndex 闭环验证（Issue #227）：
// - PostgreSQL：method（btree / hash / gin）、表达式元素、desc + nullsFirst、opclass + collation、
//   include、where、nullsNotDistinct、显式名与注释保留，以及分区表索引 updateIndex；
// - MySQL：表达式元素、desc、前缀长度 ext.mysql.lengths、unique 与注释保留；
// - SQLite（node:sqlite）：表达式元素、desc、collation（NOCASE）、where、unique 与严格零读回差异；
// - SQL Server：desc、include、where、ext.mssql.clustered（含聚集索引切换）、fillFactor、unique 与注释保留。
import {
  addColumn,
  addIndex,
  addPrimaryKey,
  createPartition,
  createSchema,
  createTable,
  emptyModel,
  type Index,
  renameKey,
  setComment,
  setPartitionBy,
  setPrimaryKey,
  updateIndex,
  validate,
} from '@dowel/core';
import { openSqliteDb } from '@dowel/engines';
import { beforeAll, describe, expect, test } from 'vitest';

import { createTestMssqlDb, getMssqlAdminUrl, MSSQL_VERSION } from '../../../test/mssql.ts';
import { MYSQL_URL, useMysqlTestDb } from '../../../test/mysql.ts';
import { PG_URL, useTestDb } from '../../../test/pg.ts';
import { verify } from '../src/index.ts';

describe('四方言真实引擎索引高级选项与 updateIndex 闭环验证（#227）', () => {
  test('SQLite（node:sqlite）：表达式、DESC、COLLATE NOCASE、WHERE、UNIQUE 与 updateIndex 双向零差异', async () => {
    const conn = openSqliteDb(':memory:');
    try {
      const m0 = emptyModel('sqlite');
      const s = createSchema(m0, 'main');
      const t = createTable(m0, s, 'articles');
      const id = addColumn(m0, t, { id: 'c_id', name: 'id', type: 'INTEGER', notNull: true });
      const title = addColumn(m0, t, { id: 'c_title', name: 'title', type: 'TEXT', notNull: true });
      const slug = addColumn(m0, t, { id: 'c_slug', name: 'slug', type: 'TEXT' });
      addPrimaryKey(m0, t, [id]);

      // 1. addIndex：列 + COLLATE NOCASE + DESC + UNIQUE + WHERE
      const m1 = structuredClone(m0);
      const ixId = addIndex(
        m1,
        t,
        [{ column: title, desc: true, collation: 'NOCASE' }],
        { unique: true, where: 'slug IS NOT NULL' },
        'ix_sq_title',
      );
      expect(validate(m1)).toEqual([]);
      const r1 = await verify(conn.db, m0, m1);
      expect(r1.upDiff).toEqual([]);
      expect(r1.downDiff).toEqual([]);
      expect(r1.readback?.up.total).toBe(0);
      expect(r1.readback?.down.total).toBe(0);

      // 2. updateIndex：改为表达式索引 + 多元素 + 显式名保留
      const m2 = structuredClone(m1);
      renameKey(m2, ixId, 'ix_sq_custom');
      updateIndex(m2, ixId, {
        elements: [
          { expr: 'lower(title)', desc: false, collation: 'NOCASE' },
          { column: slug, desc: true },
        ],
        unique: false,
        where: null,
      });
      expect((m2.objects[ixId] as Index).name).toBe('ix_sq_custom');
      expect(validate(m2)).toEqual([]);
      const r2 = await verify(conn.db, m1, m2);
      expect(r2.upDiff).toEqual([]);
      expect(r2.downDiff).toEqual([]);
      expect(r2.readback?.up.total).toBe(0);
      expect(r2.readback?.down.total).toBe(0);
    } finally {
      conn.close();
    }
  });

  describe.skipIf(!PG_URL)('PostgreSQL 真实引擎闭环（#227）', () => {
    const db = useTestDb('ver_idx_pg');

    test('btree/hash/gin、表达式、desc/nullsFirst、opclass/collation、include、where、nullsNotDistinct、显式名与注释保留双向零差异', async () => {
      const m0 = emptyModel('pg');
      const s = createSchema(m0, 'public');
      const t = createTable(m0, s, 'documents');
      const id = addColumn(m0, t, { id: 'c_id', name: 'id', type: 'bigint', notNull: true });
      const email = addColumn(m0, t, { id: 'c_email', name: 'email', type: 'text', notNull: true });
      const code = addColumn(m0, t, { id: 'c_code', name: 'code', type: 'text' });
      const payload = addColumn(m0, t, { id: 'c_payload', name: 'payload', type: 'jsonb' });
      addPrimaryKey(m0, t, [id]);

      // 1. addIndex：高级 btree（collation + opclass + DESC + NULLS LAST + 表达式 + INCLUDE + WHERE + NULLS NOT DISTINCT）
      //    + 显式名 + 注释；另建一个 hash 索引与一个 gin 索引
      const m1 = structuredClone(m0);
      const btreeIx = addIndex(
        m1,
        t,
        [
          {
            column: email,
            desc: true,
            nullsFirst: false,
            opclass: 'pg_catalog.text_pattern_ops',
            collation: 'pg_catalog."C"',
          },
          { expr: 'lower(code)', desc: false, nullsFirst: true },
        ],
        {
          unique: true,
          method: 'btree',
          include: [payload],
          where: '(code IS NOT NULL)',
          nullsNotDistinct: true,
        },
        'ix_pg_btree',
      );
      renameKey(m1, btreeIx, 'ix_docs_email_custom');
      setComment(m1, btreeIx, 'custom btree index');

      const hashIx = addIndex(m1, t, [{ column: code }], { method: 'hash' }, 'ix_pg_hash');
      const ginIx = addIndex(
        m1,
        t,
        [{ column: payload, opclass: 'pg_catalog.jsonb_path_ops' }],
        { method: 'gin' },
        'ix_pg_gin',
      );
      expect(validate(m1)).toEqual([]);

      const r1 = await verify(db(), m0, m1);
      expect(r1.upDiff).toEqual([]);
      expect(r1.downDiff).toEqual([]);

      // 2. updateIndex：原地更新 btree（保留显式名与注释），将 hash 改为 btree + 表达式（刷新推导名），将 gin 改为默认 opclass
      const m2 = structuredClone(m1);
      updateIndex(m2, btreeIx, {
        elements: [{ column: email, desc: false, nullsFirst: true }],
        unique: true,
        method: 'btree',
        include: [code],
        where: null,
        nullsNotDistinct: false,
      });
      expect((m2.objects[btreeIx] as Index).name).toBe('ix_docs_email_custom');
      expect((m2.objects[btreeIx] as Index).comment).toBe('custom btree index');

      updateIndex(m2, hashIx, {
        elements: [{ expr: 'lower(email)', desc: true }],
        unique: false,
        method: 'btree',
        where: '(code IS NOT NULL)',
      });
      expect((m2.objects[hashIx] as Index).name).toBe('documents_lower_idx');

      updateIndex(m2, ginIx, {
        elements: [{ column: payload }],
        method: 'gin',
      });
      expect(validate(m2)).toEqual([]);

      const r2 = await verify(db(), m1, m2);
      expect(r2.upDiff).toEqual([]);
      expect(r2.downDiff).toEqual([]);
    });

    test('PG 分区父表索引原地 updateIndex 双向零差异', async () => {
      const m0 = emptyModel('pg');
      const s = createSchema(m0, 'public');
      const pt = createTable(m0, s, 'logs');
      const id = addColumn(m0, pt, { id: 'c_id', name: 'id', type: 'bigint', notNull: true });
      const yr = addColumn(m0, pt, { id: 'c_yr', name: 'yr', type: 'integer', notNull: true });
      const tag = addColumn(m0, pt, { id: 'c_tag', name: 'tag', type: 'text' });
      setPartitionBy(m0, pt, {
        strategy: 'range',
        keys: [{ column: yr, expr: null, opclass: null, collation: null }],
      });
      createPartition(m0, pt, 'logs_2025', 'FOR VALUES FROM (2025) TO (2026)');
      const pIx = addIndex(m0, pt, [{ column: tag }], {}, 'ix_logs_tag');

      const m1 = structuredClone(m0);
      updateIndex(m1, pIx, {
        elements: [{ column: yr }, { column: id }],
        unique: true,
        method: 'btree',
      });
      expect(validate(m1)).toEqual([]);

      const r1 = await verify(db(), m0, m1);
      expect(r1.upDiff).toEqual([]);
      expect(r1.downDiff).toEqual([]);
    });
  });

  describe.skipIf(!MYSQL_URL)('MySQL 真实引擎闭环（#227）', () => {
    const getMysql = useMysqlTestDb('ver_idx_mysql');

    test('表达式、DESC、前缀长度 ext.mysql.lengths、UNIQUE、注释保留与 updateIndex 双向零差异', async (ctx) => {
      const handle = getMysql();
      if (!handle) {
        ctx.skip();
        return;
      }

      const m0 = emptyModel('mysql');
      const s = createSchema(m0, 'default');
      const t = createTable(m0, s, 'customers');
      const id = addColumn(m0, t, { id: 'c_id', name: 'id', type: 'bigint', notNull: true });
      const email = addColumn(m0, t, { id: 'c_email', name: 'email', type: 'varchar(255)', notNull: true });
      const bio = addColumn(m0, t, { id: 'c_bio', name: 'bio', type: 'text' });
      addPrimaryKey(m0, t, [id]);

      // 1. addIndex：前缀长度 + DESC + 注释 + 显式名，以及表达式索引
      const m1 = structuredClone(m0);
      const prefIx = addIndex(
        m1,
        t,
        [{ column: email, desc: true }, { column: bio }],
        { ext: { mysql: { lengths: [32, 64] } } },
        'ix_my_pref',
      );
      renameKey(m1, prefIx, 'idx_customers_custom');
      setComment(m1, prefIx, 'prefix lookup');

      const exprIx = addIndex(
        m1,
        t,
        [{ expr: 'lower(`email`)', desc: true }],
        { unique: true },
        'ix_my_expr',
      );
      expect(validate(m1)).toEqual([]);

      const r1 = await verify(handle.db, m0, m1);
      expect(r1.upDiff).toEqual([]);
      expect(r1.downDiff).toEqual([]);

      // 2. updateIndex：更新前缀长度与唯一性（保留显式名与注释），并把表达式索引改为列索引（刷新推导名）
      const m2 = structuredClone(m1);
      updateIndex(m2, prefIx, {
        elements: [{ column: email }],
        unique: true,
        ext: { mysql: { lengths: [64] } },
      });
      expect((m2.objects[prefIx] as Index).name).toBe('idx_customers_custom');
      expect((m2.objects[prefIx] as Index).comment).toBe('prefix lookup');

      updateIndex(m2, exprIx, {
        elements: [{ column: bio }],
        unique: false,
        ext: { mysql: { lengths: [40] } },
      });
      expect((m2.objects[exprIx] as Index).name).toBe('customers_bio_idx');
      expect(validate(m2)).toEqual([]);

      const r2 = await verify(handle.db, m1, m2);
      expect(r2.upDiff).toEqual([]);
      expect(r2.downDiff).toEqual([]);
    }, 120_000);
  });

  describe(`SQL Server (${MSSQL_VERSION}) 真实引擎闭环（#227）`, () => {
    let adminUrl: string | null = null;
    beforeAll(async () => {
      adminUrl = await getMssqlAdminUrl();
    }, 240_000);

    test(`SQL Server ${MSSQL_VERSION}：DESC、INCLUDE、WHERE、CLUSTERED 切换、FILLFACTOR、UNIQUE 与注释保留双向零差异`, async (ctx) => {
      if (!adminUrl) {
        ctx.skip();
        return;
      }
      const testDb = await createTestMssqlDb('ver_idx_mssql');
      try {
        const m0 = emptyModel('mssql');
        const dbo = createSchema(m0, 'dbo');
        const t = createTable(m0, dbo, 'orders');
        const id = addColumn(m0, t, { id: 'c_id', name: 'id', type: 'bigint', notNull: true });
        const code = addColumn(m0, t, { id: 'c_code', name: 'code', type: 'nvarchar(64)', notNull: true });
        const note = addColumn(m0, t, { id: 'c_note', name: 'note', type: 'nvarchar(200)' });
        addPrimaryKey(m0, t, [id], 'pk_orders', { mssql: { clustered: false } });

        // 1. addIndex：带 INCLUDE + WHERE + DESC + FILLFACTOR + 显式名与注释，以及一个 CLUSTERED 索引
        const m1 = structuredClone(m0);
        const ncIx = addIndex(
          m1,
          t,
          [{ column: code, desc: true }],
          {
            unique: true,
            include: [note],
            where: '[note] IS NOT NULL',
            ext: { mssql: { fillFactor: 80 } },
          },
          'ix_ms_nc',
        );
        renameKey(m1, ncIx, 'IX_orders_custom');
        setComment(m1, ncIx, 'filtered unique lookup');

        const clIx = addIndex(
          m1,
          t,
          [{ column: id }],
          { ext: { mssql: { clustered: true, fillFactor: 90 } } },
          'ix_ms_cl',
        );
        expect(validate(m1)).toEqual([]);

        const r1 = await verify(testDb.db, m0, m1);
        expect(r1.upDiff).toEqual([]);
        expect(r1.downDiff).toEqual([]);

        // 2. updateIndex：交换 CLUSTERED 归属（先取消 clIx 的 CLUSTERED，再把 ncIx 改为 CLUSTERED 并保留显式名与注释）
        const m2 = structuredClone(m1);
        setPrimaryKey(m2, t, [id], 'pk_orders', { mssql: { clustered: false } });
        updateIndex(m2, clIx, {
          elements: [{ column: id, desc: true }],
          include: [note],
          where: '[note] IS NOT NULL',
          ext: null,
        });
        updateIndex(m2, ncIx, {
          elements: [{ column: code }],
          unique: true,
          include: [],
          where: null,
          ext: { mssql: { clustered: true, fillFactor: 85 } },
        });
        expect((m2.objects[ncIx] as Index).name).toBe('IX_orders_custom');
        expect((m2.objects[ncIx] as Index).comment).toBe('filtered unique lookup');
        expect(validate(m2)).toEqual([]);

        const r2 = await verify(testDb.db, m1, m2);
        expect(r2.upDiff).toEqual([]);
        expect(r2.downDiff).toEqual([]);
      } finally {
        await testDb.close();
      }
    }, 120_000);
  });
});
