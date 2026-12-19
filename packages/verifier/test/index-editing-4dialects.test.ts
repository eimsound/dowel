// 四方言真实引擎索引高级选项与 updateIndex 闭环验证（Issue #227）：
// - PostgreSQL：method（btree / hash / gin）、表达式元素、desc + nullsFirst、opclass + collation、
//   include、where、nullsNotDistinct、显式名与注释保留，以及分区表索引 updateIndex；
// - MySQL：表达式元素、desc、前缀长度 ext.mysql.lengths、unique 与注释保留；
// - SQLite（node:sqlite）：表达式元素、desc、collation（NOCASE）、where、unique 与严格零读回差异；
// - SQL Server：desc、include、where、ext.mssql.clustered（含聚集索引切换）、fillFactor、unique 与注释保留。
import {
  addColumn,
  addForeignKey,
  addIndex,
  addPrimaryKey,
  copyTables,
  createAll,
  createPartition,
  createSchema,
  createTable,
  emptyModel,
  type Index,
  plan,
  planPaste,
  renameKey,
  runMutator,
  setComment,
  setPartitionBy,
  setPrimaryKey,
  updateIndex,
  validate,
} from '@dowel/core';
import {
  diffSnapshots,
  importMssqlSnapshot,
  importMysqlSnapshot,
  importSnapshot,
  openSqliteDb,
  readMssqlSnapshot,
  readMysqlSnapshot,
  readSnapshot,
} from '@dowel/engines';
import { beforeAll, describe, expect, test } from 'vitest';

import { createTestMssqlDb, getMssqlAdminUrl, MSSQL_VERSION } from '../../../test/mssql.ts';
import { createMysqlTestDb, MYSQL_URL, useMysqlTestDb } from '../../../test/mysql.ts';
import { createTestDb, PG_URL, useTestDb } from '../../../test/pg.ts';
import { verify } from '../src/index.ts';

const CLIP_SRC = { projectId: 'p1', projectName: 'test', origin: 'canvas' as const, seq: null };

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

  test('B1 (SQLite): 外键引用唯一索引禁止修改 collation 为不匹配值；列本身 COLLATE NOCASE 允许且真库外键写入通过', async () => {
    const conn = openSqliteDb(':memory:');
    try {
      const m0 = emptyModel('sqlite');
      const s = createSchema(m0, 'main');
      const parent = createTable(m0, s, 'p_coll');
      const pId = addColumn(m0, parent, { id: 'c_pid', name: 'id', type: 'INTEGER', notNull: true });
      const pCode = addColumn(m0, parent, { id: 'c_pcode', name: 'code', type: 'TEXT', notNull: true });
      const pTag = addColumn(m0, parent, {
        id: 'c_ptag',
        name: 'tag',
        type: 'TEXT',
        notNull: true,
        collation: 'NOCASE',
      });
      addPrimaryKey(m0, parent, [pId]);
      const uqBin = addIndex(m0, parent, [{ column: pId }, { column: pCode }], { unique: true }, 'ix_p_bin');
      const uqNc = addIndex(m0, parent, [{ column: pTag }], { unique: true }, 'ix_p_nc');

      const child = createTable(m0, s, 'c_coll');
      const cId = addColumn(m0, child, { id: 'c_cid', name: 'id', type: 'INTEGER', notNull: true });
      const cPid = addColumn(m0, child, { id: 'c_cpid', name: 'pid', type: 'INTEGER', notNull: true });
      const cPcode = addColumn(m0, child, { id: 'c_cpcode', name: 'pcode', type: 'TEXT', notNull: true });
      const cPtag = addColumn(m0, child, { id: 'c_cptag', name: 'ptag', type: 'TEXT', notNull: true });
      addPrimaryKey(m0, child, [cId]);
      addForeignKey(m0, child, [cPid, cPcode], parent, [pId, pCode]);
      addForeignKey(m0, child, [cPtag], parent, [pTag]);

      // 将默认 BINARY 列的被引用唯一索引改为 NOCASE 必须被拒绝
      expect(() =>
        updateIndex(m0, uqBin, {
          elements: [{ column: pId }, { column: pCode, collation: 'NOCASE' }],
          unique: true,
        }),
      ).toThrow(/外键/);

      // 将本身 COLLATE NOCASE 列的被引用唯一索引显式设为 NOCASE 允许且真库闭环 0 差异
      const m1 = structuredClone(m0);
      updateIndex(m1, uqNc, { elements: [{ column: pTag, collation: 'NOCASE' }], unique: true });
      expect(validate(m1)).toEqual([]);
      const r = await verify(conn.db, m0, m1);
      expect(r.upDiff).toEqual([]);
      expect(r.downDiff).toEqual([]);

      // 在真库 SQLite 开启 PRAGMA foreign_keys = ON 实测子表 INSERT，确认无 foreign key mismatch
      await conn.db.exec('PRAGMA foreign_keys = ON');
      await conn.db.exec(`INSERT INTO "p_coll" ("id", "code", "tag") VALUES (1, 'A', 'Tag1')`);
      await conn.db.exec(`INSERT INTO "c_coll" ("id", "pid", "pcode", "ptag") VALUES (10, 1, 'A', 'tag1')`);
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

    test('B3 / B5 / Polish #1 (PG): INCLUDE 重叠与重复、非唯一 NULLS NOT DISTINCT 导入/编辑/粘贴与复合 FK 重排 0 差异', async () => {
      // 1. 在独立 PG 18 测试库建表：包含 (a) INCLUDE (a)、(a) INCLUDE (b, b)、非唯一 NULLS NOT DISTINCT，以及复合 FK 引用唯一索引
      const isolated = await createTestDb('ver_idx_pg_r2');
      try {
        const pgDb = isolated.db;
        await pgDb.exec(
          'CREATE TABLE public.pg_r2_parent (id bigint PRIMARY KEY, a text NOT NULL, b text NOT NULL)',
        );
        await pgDb.exec('CREATE INDEX ix_pg_r2_inc_overlap ON public.pg_r2_parent (a) INCLUDE (a)');
        await pgDb.exec('CREATE INDEX ix_pg_r2_inc_dup ON public.pg_r2_parent (a) INCLUDE (b, b)');
        await pgDb.exec('CREATE INDEX ix_pg_r2_nnd_nonuq ON public.pg_r2_parent (a) NULLS NOT DISTINCT');
        await pgDb.exec('CREATE UNIQUE INDEX ix_pg_r2_fk_uq ON public.pg_r2_parent (a, b)');
        await pgDb.exec(
          'CREATE TABLE public.pg_r2_child (id bigint PRIMARY KEY, pa text NOT NULL, pb text NOT NULL, FOREIGN KEY (pa, pb) REFERENCES public.pg_r2_parent (a, b))',
        );
        const imported = importSnapshot(await readSnapshot(pgDb, ['public']));
        const parentTbl = Object.values(imported.objects).find(
          (o) => o.kind === 'table' && o.name === 'pg_r2_parent',
        )!;
        if (parentTbl.kind !== 'table') throw new Error('missing pg_r2_parent');
        const indexes = Object.values(imported.objects).filter(
          (o): o is Index => o.kind === 'index' && o.parent === parentTbl.id,
        );
        const ovIx = indexes.find((x) => x.name === 'ix_pg_r2_inc_overlap')!;
        const dupIx = indexes.find((x) => x.name === 'ix_pg_r2_inc_dup')!;
        const nndIx = indexes.find((x) => x.name === 'ix_pg_r2_nnd_nonuq')!;
        const fkIx = indexes.find((x) => x.name === 'ix_pg_r2_fk_uq')!;
        expect(nndIx.unique).toBe(false);
        expect(nndIx.nullsNotDistinct).toBe(true);

        // no-op updateIndex：保留 (a) INCLUDE (a)、(a) INCLUDE (b, b) 与非唯一 NULLS NOT DISTINCT
        const m1 = structuredClone(imported);
        updateIndex(m1, ovIx.id, {
          elements: ovIx.elements,
          unique: ovIx.unique,
          method: ovIx.method,
          include: ovIx.include,
          where: ovIx.where,
          nullsNotDistinct: ovIx.nullsNotDistinct,
        });
        updateIndex(m1, dupIx.id, {
          elements: dupIx.elements,
          unique: dupIx.unique,
          method: dupIx.method,
          include: dupIx.include,
          where: dupIx.where,
          nullsNotDistinct: dupIx.nullsNotDistinct,
        });
        updateIndex(m1, nndIx.id, {
          elements: nndIx.elements,
          unique: nndIx.unique,
          method: nndIx.method,
          include: nndIx.include,
          where: nndIx.where,
          nullsNotDistinct: nndIx.nullsNotDistinct,
        });
        expect((m1.objects[nndIx.id] as Index).nullsNotDistinct).toBe(true);

        // B5: PG 允许将复合 FK 引用的唯一索引从 (a, b) 重排为 (b, a)
        updateIndex(m1, fkIx.id, {
          elements: [fkIx.elements[1]!, fkIx.elements[0]!],
          unique: true,
          method: 'btree',
        });

        // 剪贴板整表复制粘贴（包含重叠/重复 INCLUDE 与非唯一 NND）
        const clip = copyTables(m1, [parentTbl.id], { source: CLIP_SRC });
        const pPlan = planPaste(m1, clip);
        expect(pPlan.ops.length).toBeGreaterThan(0);
        runMutator(m1, 'paste', { ops: pPlan.ops });
        expect(validate(m1)).toEqual([]);

        const r = await verify(pgDb, imported, m1);
        expect(r.upDiff).toEqual([]);
        expect(r.downDiff).toEqual([]);
      } finally {
        await isolated.close();
      }
    });

    test('N1 (PG): 逐版本演进（v0 唯一索引支撑 FK → v1 补兜底 PK → v2 唯一索引降级非唯一）在同库执行成功且无漂移', async () => {
      const isolated = await createTestDb('ver_idx_pg_n1');
      try {
        const pgDb = isolated.db;
        const m0 = emptyModel('pg');
        const s = createSchema(m0, 'public');
        const p = createTable(m0, s, 'p_n1');
        const pa = addColumn(m0, p, { id: 'c_pa', name: 'a', type: 'integer', notNull: true });
        const uqIx = addIndex(m0, p, [{ column: pa }], { unique: true }, 'ix_p_n1_a');
        const c = createTable(m0, s, 'c_n1');
        const cid = addColumn(m0, c, { id: 'c_cid', name: 'id', type: 'integer', notNull: true });
        const ca = addColumn(m0, c, { id: 'c_ca', name: 'a', type: 'integer', notNull: true });
        addPrimaryKey(m0, c, [cid]);
        addForeignKey(m0, c, [ca], p, [pa]);

        // v1：给父表补上兜底主键
        const m1 = structuredClone(m0);
        addPrimaryKey(m1, p, [pa]);

        // v2：将唯一索引降级为非唯一（旧库上 FK 实际绑定的是唯一索引，规划器必须先删 FK 再删旧索引并重建）
        const m2 = structuredClone(m1);
        updateIndex(m2, uqIx, { elements: [{ column: pa }], unique: false });
        expect(validate(m2)).toEqual([]);

        // 在同一真实 PG 库上按 v0 -> v1 -> v2 逐版本执行，复现旧索引物理被 FK 绑定的场景
        await pgDb.exec('DROP SCHEMA IF EXISTS public CASCADE');
        for (const step of createAll(m0)) await pgDb.exec(step.sql);
        const snapV0 = await readSnapshot(pgDb, ['public']);
        for (const step of plan(m0, m1)) await pgDb.exec(step.sql);
        for (const step of plan(m1, m2)) await pgDb.exec(step.sql);

        const snapV2 = await readSnapshot(pgDb, ['public']);
        const importedV2 = importSnapshot(snapV2);
        const ixV2 = Object.values(importedV2.objects).find(
          (o): o is Index => o.kind === 'index' && o.name === 'p_n1_a_idx',
        );
        expect(ixV2?.unique).toBe(false);
        expect(Object.values(importedV2.objects).some((o) => o.kind === 'foreignKey')).toBe(true);

        // 同库再按 v2 -> v1 -> v0 逆向回退，验证完整往返零漂移
        for (const step of plan(m2, m1)) await pgDb.exec(step.sql);
        for (const step of plan(m1, m0)) await pgDb.exec(step.sql);
        const snapDown = await readSnapshot(pgDb, ['public']);
        expect(diffSnapshots(snapV0, snapDown)).toEqual([]);

        // 在独立库直接建 m2 作为标准快照，对比逐版本演进得到的 snapV2 零差异
        const expected = await createTestDb('ver_idx_pg_n1_exp');
        try {
          await expected.db.exec('DROP SCHEMA IF EXISTS public CASCADE');
          for (const step of createAll(m2)) await expected.db.exec(step.sql);
          const snapExpectedV2 = await readSnapshot(expected.db, ['public']);
          expect(diffSnapshots(snapExpectedV2, snapV2)).toEqual([]);
        } finally {
          await expected.close();
        }

        // 直接跨步 v0 -> v2 双向闭环验证也应 0 差异
        const rDirect = await verify(pgDb, m0, m2);
        expect(rDirect.upDiff).toEqual([]);
        expect(rDirect.downDiff).toEqual([]);
      } finally {
        await isolated.close();
      }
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

    test('B4 & B5 (MySQL): 导入 SPATIAL 索引丢弃 SUB_PART=32 并支持编辑/粘贴/双向 0 差异；外键引用唯一索引禁止重排或前缀长度', async (ctx) => {
      const isolated = await createMysqlTestDb('ver_idx_mysql_r2');
      if (!isolated) {
        ctx.skip();
        return;
      }

      try {
        // B4: 真库建 SPATIAL INDEX 后导入，确认不携带 lengths: [32]
        await isolated.db.exec(
          'CREATE TABLE places (id bigint NOT NULL PRIMARY KEY, a int NOT NULL, b varchar(64) NOT NULL, loc point NOT NULL SRID 4326, UNIQUE KEY uq_places_ab (a, b), SPATIAL INDEX sp_places_loc (loc)) ENGINE=InnoDB',
        );
        await isolated.db.exec(
          'CREATE TABLE places_child (id bigint NOT NULL PRIMARY KEY, pa int NOT NULL, pb varchar(64) NOT NULL, CONSTRAINT fk_places_ab FOREIGN KEY (pa, pb) REFERENCES places (a, b)) ENGINE=InnoDB',
        );
        const imported = importMysqlSnapshot(await readMysqlSnapshot(isolated.db));
        const placesTbl = Object.values(imported.objects).find(
          (o) => o.kind === 'table' && o.name === 'places',
        )!;
        if (placesTbl.kind !== 'table') throw new Error('missing places');
        const spIx = Object.values(imported.objects).find(
          (o): o is Index => o.kind === 'index' && o.parent === placesTbl.id && o.name === 'sp_places_loc',
        )!;
        expect(spIx.ext?.mysql?.indexType).toBe('SPATIAL');
        expect(spIx.ext?.mysql?.lengths).toBeUndefined();

        // no-op updateIndex 与剪贴板整表粘贴均必须成功
        const m1 = structuredClone(imported);
        updateIndex(m1, spIx.id, {
          elements: spIx.elements,
          unique: spIx.unique,
          method: spIx.method,
          ext: spIx.ext,
        });
        const clip = copyTables(m1, [placesTbl.id], { source: CLIP_SRC });
        const pPlan = planPaste(m1, clip);
        expect(pPlan.ops.length).toBeGreaterThan(0);
        runMutator(m1, 'paste', { ops: pPlan.ops });

        // 编辑 SPATIAL 索引注释并验证双向 0 差异
        setComment(m1, spIx.id, 'spatial lookup');
        expect(validate(m1)).toEqual([]);
        const rSp = await verify(isolated.db, imported, m1);
        expect(rSp.upDiff).toEqual([]);
        expect(rSp.downDiff).toEqual([]);

        // B5: MySQL 复合外键引用的唯一索引拒绝重排和前缀长度，允许不破坏顺序的 DESC 修改
        const mFk0 = emptyModel('mysql');
        const sch = createSchema(mFk0, 'default');
        const p = createTable(mFk0, sch, 'my_fk_p');
        const pId = addColumn(mFk0, p, { id: 'c_pid', name: 'id', type: 'bigint', notNull: true });
        const pA = addColumn(mFk0, p, { id: 'c_pa', name: 'a', type: 'int', notNull: true });
        const pB = addColumn(mFk0, p, { id: 'c_pb', name: 'b', type: 'varchar(64)', notNull: true });
        addPrimaryKey(mFk0, p, [pId]);
        const uqIx = addIndex(mFk0, p, [{ column: pA }, { column: pB }], { unique: true }, 'ix_my_uq');
        const c = createTable(mFk0, sch, 'my_fk_c');
        const cId = addColumn(mFk0, c, { id: 'c_cid', name: 'id', type: 'bigint', notNull: true });
        const cA = addColumn(mFk0, c, { id: 'c_ca', name: 'pa', type: 'int', notNull: true });
        const cB = addColumn(mFk0, c, { id: 'c_cb', name: 'pb', type: 'varchar(64)', notNull: true });
        addPrimaryKey(mFk0, c, [cId]);
        addForeignKey(mFk0, c, [cA, cB], p, [pA, pB]);

        expect(() =>
          updateIndex(mFk0, uqIx, { elements: [{ column: pB }, { column: pA }], unique: true }),
        ).toThrow(/外键/);
        expect(() =>
          updateIndex(mFk0, uqIx, {
            elements: [{ column: pA }, { column: pB }],
            unique: true,
            ext: { mysql: { lengths: [null, 10] } },
          }),
        ).toThrow(/外键/);
        const mFk1 = structuredClone(mFk0);
        updateIndex(mFk1, uqIx, { elements: [{ column: pA }, { column: pB, desc: true }], unique: true });
        const rFk = await verify(isolated.db, mFk0, mFk1);
        expect(rFk.upDiff).toEqual([]);
        expect(rFk.downDiff).toEqual([]);
      } finally {
        await isolated.close();
      }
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

    test(`B2 & B5 (SQL Server ${MSSQL_VERSION}): 导入 PK NONCLUSTERED + CLUSTERED INDEX 粘贴/切换与 FK 唯一索引重排保护`, async (ctx) => {
      if (!adminUrl) {
        ctx.skip();
        return;
      }
      const testDb = await createTestMssqlDb('ver_idx_ms_r2');
      try {
        // B2: 真库创建 PRIMARY KEY NONCLUSTERED + CREATE CLUSTERED INDEX，导入后执行粘贴与 clustered 关→开
        await testDb.db.exec(`
          CREATE TABLE dbo.ms_r2_parent (
            id bigint NOT NULL,
            a int NOT NULL,
            b nvarchar(64) NOT NULL,
            CONSTRAINT PK_ms_r2_parent PRIMARY KEY NONCLUSTERED (id)
          );
          CREATE CLUSTERED INDEX IX_ms_r2_cl ON dbo.ms_r2_parent (a);
          CREATE UNIQUE NONCLUSTERED INDEX IX_ms_r2_uq ON dbo.ms_r2_parent (a, b);
          CREATE TABLE dbo.ms_r2_child (
            id bigint NOT NULL PRIMARY KEY,
            pa int NOT NULL,
            pb nvarchar(64) NOT NULL,
            CONSTRAINT FK_ms_r2_ab FOREIGN KEY (pa, pb) REFERENCES dbo.ms_r2_parent (a, b)
          );
        `);
        const imported = importMssqlSnapshot(await readMssqlSnapshot(testDb.db, ['dbo']));
        const parentTbl = Object.values(imported.objects).find(
          (o) => o.kind === 'table' && o.name === 'ms_r2_parent',
        )!;
        if (parentTbl.kind !== 'table') throw new Error('missing ms_r2_parent');
        const clIx = Object.values(imported.objects).find(
          (o): o is Index => o.kind === 'index' && o.parent === parentTbl.id && o.name === 'IX_ms_r2_cl',
        )!;
        const uqIx = Object.values(imported.objects).find(
          (o): o is Index => o.kind === 'index' && o.parent === parentTbl.id && o.name === 'IX_ms_r2_uq',
        )!;

        // B5: SQL Server 被外键引用的唯一索引拒绝重排 (a, b) -> (b, a)
        expect(() =>
          updateIndex(imported, uqIx.id, {
            elements: [uqIx.elements[1]!, uqIx.elements[0]!],
            unique: true,
          }),
        ).toThrow(/外键/);

        // B2: 剪贴板整表粘贴 + 关闭再重开 clustered + 保持外键唯一索引顺序加 DESC
        const m1 = structuredClone(imported);
        const clip = copyTables(m1, [parentTbl.id], { source: CLIP_SRC });
        const pPlan = planPaste(m1, clip);
        expect(pPlan.ops.length).toBeGreaterThan(0);
        runMutator(m1, 'paste', { ops: pPlan.ops });

        updateIndex(m1, clIx.id, { elements: clIx.elements, ext: null });
        updateIndex(m1, clIx.id, {
          elements: clIx.elements,
          ext: { mssql: { clustered: true, fillFactor: 85 } },
        });
        updateIndex(m1, uqIx.id, {
          elements: [uqIx.elements[0]!, { ...uqIx.elements[1]!, desc: true }],
          unique: true,
        });
        expect(validate(m1)).toEqual([]);

        const r = await verify(testDb.db, imported, m1);
        expect(r.upDiff).toEqual([]);
        expect(r.downDiff).toEqual([]);
      } finally {
        await testDb.close();
      }
    }, 120_000);
  });
});
