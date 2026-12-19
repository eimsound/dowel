// 四方言真实引擎约束高级选项与原地编辑闭环验证（Issue #228）：
// - SQLite（node:sqlite）：复合 FK 引用 PK 与唯一索引、ON UPDATE/ON DELETE、DEFERRABLE INITIALLY DEFERRED、
//   复合 PK 列重排与 updateForeignKey/updateUnique/updateCheck 严格零读回差异；
// - PostgreSQL 18：复合 FK 引用 UNIQUE 约束与唯一索引、ON UPDATE、MATCH FULL、DEFERRABLE INITIALLY DEFERRED、
//   UNIQUE NULLS NOT DISTINCT + DEFERRABLE、CHECK NO INHERIT、复合 PK 重排、显式名与注释保留及 v0->v1->v2 演进；
// - MySQL 8.4：复合 FK 引用有序 UNIQUE 约束与唯一索引、ON UPDATE、复合 PK 重排（带/不带外键守门）、
//   updateForeignKey/updateUnique/updateCheck 与显式名保留；
// - SQL Server 2022：复合 FK 引用有序 UNIQUE 约束与唯一索引、ON UPDATE（合法 MSSQL 动作）、复合 PK 重排 +
//   CLUSTERED 保留与切换、UNIQUE CLUSTERED、updateForeignKey/updateUnique/updateCheck、显式名与注释保留。
import {
  addCheck,
  addColumn,
  addForeignKey,
  addIndex,
  addPrimaryKey,
  addUnique,
  type Check,
  createSchema,
  createTable,
  emptyModel,
  type ForeignKey,
  type PrimaryKey,
  renameKey,
  setComment,
  setPrimaryKey,
  type Unique,
  updateCheck,
  updateForeignKey,
  updateUnique,
  validate,
} from '@dowel/core';
import { openSqliteDb } from '@dowel/engines';
import { beforeAll, describe, expect, test } from 'vitest';

import { createTestMssqlDb, getMssqlAdminUrl, MSSQL_VERSION } from '../../../test/mssql.ts';
import { MYSQL_URL, useMysqlTestDb } from '../../../test/mysql.ts';
import { PG_URL, useTestDb } from '../../../test/pg.ts';
import { verify } from '../src/index.ts';

describe('四方言真实引擎约束高级选项与原地编辑闭环验证（#228）', () => {
  test('SQLite（node:sqlite）：复合 FK（PK & 唯一索引）、ON UPDATE/DELETE、DEFERRABLE、PK 重排与原地编辑严格零读回差异', async () => {
    const conn = openSqliteDb(':memory:');
    try {
      const m0 = emptyModel('sqlite');
      const s = createSchema(m0, 'main');
      const parent = createTable(m0, s, 'tenants', 't_p');
      const pA = addColumn(m0, parent, { id: 'p_a', name: 'region', type: 'TEXT', notNull: true });
      const pB = addColumn(m0, parent, { id: 'p_b', name: 'code', type: 'TEXT', notNull: true });
      const pC = addColumn(m0, parent, { id: 'p_c', name: 'ext_no', type: 'INTEGER', notNull: true });
      const pkId = addPrimaryKey(m0, parent, [pA, pB], 'pk_p');
      renameKey(m0, pkId, 'pk_tenants_explicit');
      addIndex(m0, parent, [{ column: pA }, { column: pC }], { unique: true }, 'ix_p_ac');
      const uqId = addUnique(m0, parent, [pB, pC], false, 'uq_p', undefined, { name: 'uq_tenants_bc' });
      const ckId = addCheck(m0, parent, 'ext_no > 0', 'ck_p', false, { name: 'ck_tenants_ext' });

      const child = createTable(m0, s, 'members', 't_c');
      const cId = addColumn(m0, child, { id: 'c_id', name: 'id', type: 'INTEGER', notNull: true });
      const cA = addColumn(m0, child, { id: 'c_a', name: 'region', type: 'TEXT' });
      const cB = addColumn(m0, child, { id: 'c_b', name: 'code', type: 'TEXT' });
      const cC = addColumn(m0, child, { id: 'c_c', name: 'ext_no', type: 'INTEGER' });
      addPrimaryKey(m0, child, [cId], 'pk_c');
      const fkId = addForeignKey(
        m0,
        child,
        [cA, cB],
        parent,
        [pA, pB],
        {
          name: 'fk_members_tenant',
          onDelete: 'cascade',
          onUpdate: 'restrict',
          deferrable: true,
          initiallyDeferred: true,
        },
        'fk_c',
      );
      expect(validate(m0)).toEqual([]);

      // v0 -> v1: 复合 PK 重排（SQLite 外键无序允许）、updateUnique、updateCheck、updateForeignKey 切到唯一索引
      const m1 = structuredClone(m0);
      expect(setPrimaryKey(m1, parent, [pB, pA])).toBe(pkId);
      expect((m1.objects[pkId] as PrimaryKey).name).toBe('pk_tenants_explicit');

      updateUnique(m1, uqId, { columns: [pC, pB] });
      expect((m1.objects[uqId] as Unique).name).toBe('uq_tenants_bc');

      updateCheck(m1, ckId, { expr: 'ext_no >= 10' });
      expect((m1.objects[ckId] as Check).name).toBe('ck_tenants_ext');

      updateForeignKey(m1, fkId, {
        columns: [cA, cC],
        refTable: parent,
        refColumns: [pA, pC],
        onDelete: 'setNull',
        onUpdate: 'cascade',
        deferrable: true,
        initiallyDeferred: false,
      });
      expect((m1.objects[fkId] as ForeignKey).name).toBe('fk_members_tenant');
      expect(validate(m1)).toEqual([]);

      const r = await verify(conn.db, m0, m1);
      expect(r.upDiff).toEqual([]);
      expect(r.downDiff).toEqual([]);
      expect(r.readback?.up.total).toBe(0);
      expect(r.readback?.down.total).toBe(0);
    } finally {
      conn.close();
    }
  });

  describe.skipIf(!PG_URL)('PostgreSQL 真实引擎闭环（#228）', () => {
    const db = useTestDb('ver_con_pg');

    test('v0 -> v1 -> v2: 复合 FK（UNIQUE 约束 & 唯一索引）、ON UPDATE、MATCH FULL、DEFERRABLE、UNIQUE NND + DEFERRABLE、CHECK NO INHERIT、PK 重排与显式名/注释保留零差异', async () => {
      const v0 = emptyModel('pg');
      const s = createSchema(v0, 'public');
      const parent = createTable(v0, s, 'accounts', 't_p');
      const pA = addColumn(v0, parent, { id: 'p_a', name: 'org_id', type: 'integer', notNull: true });
      const pB = addColumn(v0, parent, { id: 'p_b', name: 'code', type: 'text', notNull: true });
      const pC = addColumn(v0, parent, { id: 'p_c', name: 'ext_key', type: 'text' });
      const pD = addColumn(v0, parent, { id: 'p_d', name: 'score', type: 'integer', notNull: true });
      const pkId = addPrimaryKey(v0, parent, [pA, pB], 'pk_p');
      renameKey(v0, pkId, 'pk_accounts_custom');
      setComment(v0, pkId, 'composite account pk');

      const child = createTable(v0, s, 'entries', 't_c');
      const cId = addColumn(v0, child, { id: 'c_id', name: 'id', type: 'bigint', notNull: true });
      const cA = addColumn(v0, child, { id: 'c_a', name: 'org_id', type: 'integer' });
      const cB = addColumn(v0, child, { id: 'c_b', name: 'code', type: 'text' });
      const cC = addColumn(v0, child, { id: 'c_c', name: 'ext_key', type: 'text' });
      addPrimaryKey(v0, child, [cId], 'pk_c');
      expect(validate(v0)).toEqual([]);

      // v1: 添加 UNIQUE NULLS NOT DISTINCT（被复合 FK 引用）、UNIQUE DEFERRABLE INITIALLY DEFERRED、
      //     唯一索引（被复合 FK 引用）、CHECK NO INHERIT、复合 FK（ON UPDATE + MATCH FULL + DEFERRABLE INITIALLY DEFERRED）
      const v1 = structuredClone(v0);
      const uqRef = addUnique(v1, parent, [pA, pC], true, 'uq_ref', undefined, {
        name: 'uq_accounts_org_ext',
      });
      setComment(v1, uqRef, 'referenced unique nnd');

      const uqDef = addUnique(v1, parent, [pB, pD], true, 'uq_def', undefined, {
        deferrable: true,
        initiallyDeferred: true,
        name: 'uq_accounts_deferred',
      });
      setComment(v1, uqDef, 'deferred unique');

      addIndex(v1, parent, [{ column: pA }, { column: pD }], { unique: true }, 'ix_p_ad');
      const ckId = addCheck(v1, parent, '(score > 0)', 'ck_score', true, { name: 'ck_accounts_score' });
      setComment(v1, ckId, 'positive score');

      const fkFromUq = addForeignKey(
        v1,
        child,
        [cA, cC],
        parent,
        [pA, pC],
        {
          name: 'fk_entries_uq',
          onDelete: 'cascade',
          onUpdate: 'restrict',
          match: 'full',
          deferrable: true,
          initiallyDeferred: true,
        },
        'fk_uq',
      );
      setComment(v1, fkFromUq, 'fk referencing unique nnd');

      const fkFromPk = addForeignKey(
        v1,
        child,
        [cA, cB],
        parent,
        [pA, pB],
        {
          onDelete: 'noAction',
          onUpdate: 'cascade',
        },
        'fk_pk',
      );
      expect(validate(v1)).toEqual([]);

      const r1 = await verify(db(), v0, v1);
      expect(r1.upDiff).toEqual([]);
      expect(r1.downDiff).toEqual([]);

      // v2: 复合 PK 重排、updateUnique（保留显式名/注释；切换被引用 UNIQUE 的 nullsNotDistinct 并验证 FK 同步重建）、
      //     updateCheck 切换 noInherit、updateForeignKey 切换到唯一索引并调整动作/MATCH/DEFERRABLE
      const v2 = structuredClone(v1);
      expect(setPrimaryKey(v2, parent, [pB, pA])).toBe(pkId);
      expect(v2.objects[pkId]).toMatchObject({
        name: 'pk_accounts_custom',
        comment: 'composite account pk',
      });

      // PG 禁止把被外键引用的唯一约束设为 DEFERRABLE
      expect(() =>
        updateUnique(v2, uqRef, { columns: [pA, pC], nullsNotDistinct: true, deferrable: true }),
      ).toThrow(/外键/);
      // PG 允许切换被外键引用唯一约束的 nullsNotDistinct 与列序（规划器先拆 FK 再重建）
      updateUnique(v2, uqRef, { columns: [pC, pA], nullsNotDistinct: false });
      expect(v2.objects[uqRef]).toMatchObject({
        name: 'uq_accounts_org_ext',
        comment: 'referenced unique nnd',
      });

      updateUnique(v2, uqDef, {
        columns: [pD, pB],
        nullsNotDistinct: false,
        deferrable: true,
        initiallyDeferred: false,
      });
      expect(v2.objects[uqDef]).toMatchObject({
        name: 'uq_accounts_deferred',
        comment: 'deferred unique',
      });

      updateCheck(v2, ckId, { expr: '(score >= 10)', noInherit: false });
      expect(v2.objects[ckId]).toMatchObject({
        name: 'ck_accounts_score',
        comment: 'positive score',
      });

      const cD = addColumn(v2, child, { id: 'c_d', name: 'score', type: 'integer' });
      updateForeignKey(v2, fkFromUq, {
        columns: [cA, cD],
        refTable: parent,
        refColumns: [pA, pD],
        onDelete: 'setNull',
        onUpdate: 'cascade',
        match: 'simple',
        deferrable: true,
        initiallyDeferred: false,
      });
      expect(v2.objects[fkFromUq]).toMatchObject({
        name: 'fk_entries_uq',
        comment: 'fk referencing unique nnd',
      });
      // 衍生名 FK 随列改变刷新推导名
      updateForeignKey(v2, fkFromPk, {
        columns: [cB, cA],
        refTable: parent,
        refColumns: [pB, pA],
        onDelete: 'restrict',
        onUpdate: 'noAction',
        match: 'full',
      });
      expect((v2.objects[fkFromPk] as ForeignKey).name).toBe('entries_code_org_id_fkey');
      expect(validate(v2)).toEqual([]);

      const r2 = await verify(db(), v1, v2);
      expect(r2.upDiff).toEqual([]);
      expect(r2.downDiff).toEqual([]);
    }, 60_000);
  });

  describe.skipIf(!MYSQL_URL)('MySQL 真实引擎闭环（#228）', () => {
    const getMysql = useMysqlTestDb('ver_con_mysql');

    test('MySQL 8.4: 复合 FK（有序 UNIQUE 约束 & 唯一索引）、ON UPDATE、PK 重排（含外键守门）与原地编辑零差异', async (ctx) => {
      const handle = getMysql();
      if (!handle) {
        ctx.skip();
        return;
      }
      {
        const m0 = emptyModel('mysql');
        const s = createSchema(m0, 'default');
        const parent = createTable(m0, s, 'accounts', 't_p');
        const pA = addColumn(m0, parent, { id: 'p_a', name: 'org_id', type: 'int', notNull: true });
        const pB = addColumn(m0, parent, { id: 'p_b', name: 'code', type: 'varchar(32)', notNull: true });
        const pC = addColumn(m0, parent, { id: 'p_c', name: 'ext_no', type: 'int', notNull: true });
        const pkId = addPrimaryKey(m0, parent, [pA, pB], 'pk_p');
        const uqId = addUnique(m0, parent, [pA, pC], false, 'uq_ac', undefined, { name: 'uq_accounts_ac' });
        // MySQL 带注释的唯一索引在读回时保留为显式 UNIQUE INDEX（不折叠成纯 UNIQUE 约束）
        const ixUq = addIndex(m0, parent, [{ column: pB }, { column: pC }], { unique: true }, 'ix_bc');
        setComment(m0, ixUq, 'unique lookup index');
        const ckId = addCheck(m0, parent, '`ext_no` > 0', 'ck_ext', false, { name: 'ck_accounts_ext' });

        const child = createTable(m0, s, 'entries', 't_c');
        const cId = addColumn(m0, child, { id: 'c_id', name: 'id', type: 'bigint', notNull: true });
        const cA = addColumn(m0, child, { id: 'c_a', name: 'org_id', type: 'int' });
        const cB = addColumn(m0, child, { id: 'c_b', name: 'code', type: 'varchar(32)' });
        const cC = addColumn(m0, child, { id: 'c_c', name: 'ext_no', type: 'int' });
        addPrimaryKey(m0, child, [cId], 'pk_c');
        addForeignKey(
          m0,
          child,
          [cA, cB],
          parent,
          [pA, pB],
          { name: 'fk_entries_pk', onDelete: 'cascade', onUpdate: 'cascade' },
          'fk_pk',
        );
        const fkUq = addForeignKey(
          m0,
          child,
          [cA, cC],
          parent,
          [pA, pC],
          { name: 'fk_entries_uq', onDelete: 'restrict', onUpdate: 'setNull' },
          'fk_uq',
        );
        expect(validate(m0)).toEqual([]);

        // 无同序兜底键时，MySQL 拒绝重排被外键引用的复合主键
        expect(() => setPrimaryKey(m0, parent, [pB, pA])).toThrow(/外键/);

        // m1: 添加同序兜底唯一约束后重排复合 PK，并原地编辑 UNIQUE / CHECK / FK（切换到唯一索引）
        const m1 = structuredClone(m0);
        addUnique(m1, parent, [pA, pB], false, 'uq_pk_backup');
        expect(setPrimaryKey(m1, parent, [pB, pA])).toBe(pkId);

        updateForeignKey(m1, fkUq, {
          columns: [cB, cC],
          refTable: parent,
          refColumns: [pB, pC],
          onDelete: 'setNull',
          onUpdate: 'cascade',
        });
        expect((m1.objects[fkUq] as ForeignKey).name).toBe('fk_entries_uq');

        // uq_ac 已不再被外键引用，可安全重排并保留显式名
        updateUnique(m1, uqId, { columns: [pC, pA] });
        expect((m1.objects[uqId] as Unique).name).toBe('uq_accounts_ac');

        updateCheck(m1, ckId, { expr: '`ext_no` >= 10' });
        expect((m1.objects[ckId] as Check).name).toBe('ck_accounts_ext');
        expect(validate(m1)).toEqual([]);

        const r = await verify(handle.db, m0, m1);
        expect(r.upDiff).toEqual([]);
        expect(r.downDiff).toEqual([]);
      }
    }, 90_000);
  });

  describe(`SQL Server (${MSSQL_VERSION}) 真实引擎闭环（#228）`, () => {
    let adminUrl: string | null = null;
    beforeAll(async () => {
      adminUrl = await getMssqlAdminUrl();
    }, 240_000);

    test(`SQL Server ${MSSQL_VERSION}: 复合 FK（有序 UNIQUE 约束 & 唯一索引）、ON UPDATE、PK 重排 + CLUSTERED 切换、UNIQUE CLUSTERED、显式名与注释保留零差异`, async (ctx) => {
      if (!adminUrl) {
        ctx.skip();
        return;
      }
      const testDb = await createTestMssqlDb('ver_con_mssql');
      try {
        const m0 = emptyModel('mssql');
        const dbo = createSchema(m0, 'dbo');
        const parent = createTable(m0, dbo, 'accounts', 't_p');
        const pA = addColumn(m0, parent, { id: 'p_a', name: 'org_id', type: 'int', notNull: true });
        const pB = addColumn(m0, parent, { id: 'p_b', name: 'code', type: 'nvarchar(32)', notNull: true });
        const pC = addColumn(m0, parent, { id: 'p_c', name: 'ext_no', type: 'int', notNull: true });
        const pkId = addPrimaryKey(m0, parent, [pA, pB], 'pk_p', { mssql: { clustered: true } });
        renameKey(m0, pkId, 'PK_accounts_custom');
        setComment(m0, pkId, 'clustered composite pk');

        const uqId = addUnique(m0, parent, [pA, pC], false, 'uq_ac', undefined, { name: 'UQ_accounts_ac' });
        setComment(m0, uqId, 'unique ac');

        addIndex(m0, parent, [{ column: pB }, { column: pC }], { unique: true }, 'ix_bc');
        const ckId = addCheck(m0, parent, '([ext_no]>(0))', 'ck_ext', false, { name: 'CK_accounts_ext' });
        setComment(m0, ckId, 'positive ext_no');

        const child = createTable(m0, dbo, 'entries', 't_c');
        const cId = addColumn(m0, child, { id: 'c_id', name: 'id', type: 'bigint', notNull: true });
        const cA = addColumn(m0, child, { id: 'c_a', name: 'org_id', type: 'int' });
        const cB = addColumn(m0, child, { id: 'c_b', name: 'code', type: 'nvarchar(32)' });
        const cC = addColumn(m0, child, { id: 'c_c', name: 'ext_no', type: 'int' });
        addPrimaryKey(m0, child, [cId], 'pk_c');

        const fkUq = addForeignKey(
          m0,
          child,
          [cA, cC],
          parent,
          [pA, pC],
          { name: 'FK_entries_ac', onDelete: 'cascade', onUpdate: 'cascade' },
          'fk_uq',
        );
        setComment(m0, fkUq, 'composite fk');
        expect(validate(m0)).toEqual([]);

        // m1: 复合 PK 重排 + 改为 NONCLUSTERED，将 UNIQUE 切换为 CLUSTERED，原地更新 CHECK 与 FK（切至唯一索引）
        const m1 = structuredClone(m0);
        expect(setPrimaryKey(m1, parent, [pB, pA], pkId, { mssql: { clustered: false } })).toBe(pkId);
        expect(m1.objects[pkId]).toMatchObject({
          name: 'PK_accounts_custom',
          comment: 'clustered composite pk',
        });

        updateForeignKey(m1, fkUq, {
          columns: [cB, cC],
          refTable: parent,
          refColumns: [pB, pC],
          onDelete: 'setNull',
          onUpdate: 'noAction',
        });
        expect(m1.objects[fkUq]).toMatchObject({
          name: 'FK_entries_ac',
          comment: 'composite fk',
        });

        updateUnique(m1, uqId, {
          columns: [pC, pA],
          ext: { mssql: { clustered: true } },
        });
        expect(m1.objects[uqId]).toMatchObject({
          name: 'UQ_accounts_ac',
          comment: 'unique ac',
        });

        updateCheck(m1, ckId, { expr: '([ext_no]>=(10))' });
        expect(m1.objects[ckId]).toMatchObject({
          name: 'CK_accounts_ext',
          comment: 'positive ext_no',
        });
        expect(validate(m1)).toEqual([]);

        const r = await verify(testDb.db, m0, m1);
        expect(r.upDiff).toEqual([]);
        expect(r.downDiff).toEqual([]);
      } finally {
        await testDb.close();
      }
    }, 120_000);
  });
});
