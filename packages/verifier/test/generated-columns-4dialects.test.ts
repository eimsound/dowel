// 四方言（SQLite / PostgreSQL 18 / MySQL 8.4 / SQL Server 2022）真实引擎生成列闭环验证：
// 覆盖普通列 ↔ STORED/VIRTUAL 生成列互转、约束/索引/外键拆建、MySQL 单列表零列防护与链式生成列、
// PG 解绑序列与生成列迁移，以及 SQL Server 主键推断非空计算列表达式编辑闭环。
import {
  addCheck,
  addColumn,
  addForeignKey,
  addIndex,
  addPrimaryKey,
  addUnique,
  type Column,
  createAll,
  createSchema,
  createSequence,
  createTable,
  dropColumn,
  dropTable,
  emptyModel,
  pgSerialOf,
  runMacro,
  setDefault,
  setGenerated,
  setMssqlInferredNotNull,
  setNotNull,
  setSequenceOwnedBy,
  validate,
} from '@dowel/core';
import { openSqliteDb } from '@dowel/engines';
import { beforeAll, describe, expect, test } from 'vitest';

import { createTestMssqlDb, getMssqlAdminUrl, MSSQL_VERSION } from '../../../test/mssql.ts';
import { useMysqlTestDb } from '../../../test/mysql.ts';
import { PG_URL, useTestDb } from '../../../test/pg.ts';
import { resetShadow, runSteps, verify } from '../src/index.ts';

describe('四方言真实引擎生成列闭环验证（#189）', () => {
  test('SQLite（node:sqlite）：普通列 ↔ STORED/VIRTUAL 生成列与链式生成列闭环', async () => {
    const conn = openSqliteDb(':memory:');
    try {
      const m0 = emptyModel('sqlite');
      const s = createSchema(m0, 'main');
      const t = createTable(m0, s, 'items');
      const id = addColumn(m0, t, { id: 'c_id', name: 'id', type: 'INTEGER', notNull: true });
      const a = addColumn(m0, t, { id: 'c_a', name: 'a', type: 'INTEGER', notNull: true });
      const val = addColumn(m0, t, { id: 'c_val', name: 'val', type: 'INTEGER' });
      const extra = addColumn(m0, t, { id: 'c_extra', name: 'extra', type: 'INTEGER' });
      addPrimaryKey(m0, t, [id]);
      addUnique(m0, t, [val]);
      addIndex(m0, t, [{ column: val }]);
      addCheck(m0, t, 'val > 0');

      // 普通列 → STORED 生成列 + 链式 VIRTUAL 生成列
      const m1 = structuredClone(m0);
      setGenerated(m1, val, { expr: 'a + 1', stored: true });
      setGenerated(m1, extra, { expr: 'val * 2', stored: false });
      expect(validate(m1)).toEqual([]);

      const r1 = await verify(conn.db, m0, m1);
      expect(r1.upDiff).toEqual([]);
      expect(r1.downDiff).toEqual([]);

      // STORED ↔ VIRTUAL 切换 + 表达式修改
      const m2 = structuredClone(m1);
      setGenerated(m2, val, { expr: 'a + 2', stored: false });
      setGenerated(m2, extra, { expr: 'val * 3', stored: true });
      expect(validate(m2)).toEqual([]);

      const r2 = await verify(conn.db, m1, m2);
      expect(r2.upDiff).toEqual([]);
      expect(r2.downDiff).toEqual([]);
      expect(a).toBe('c_a');
    } finally {
      conn.close();
    }
  });

  describe.skipIf(!PG_URL)('PostgreSQL 18 真实容器', () => {
    const db = useTestDb('ver_gen_pg');

    test('普通列 ↔ STORED / VIRTUAL 生成列、约束/FK 与已解绑序列闭环', async () => {
      const m0 = emptyModel('pg');
      const s = createSchema(m0, 'public');
      const p = createTable(m0, s, 'parents');
      const pid = addColumn(m0, p, { id: 'p_id', name: 'id', type: 'integer', notNull: true });
      addPrimaryKey(m0, p, [pid]);

      const t = createTable(m0, s, 'orders');
      const a = addColumn(m0, t, { id: 'c_a', name: 'a', type: 'integer', notNull: true });
      const b = addColumn(m0, t, { id: 'c_b', name: 'b', type: 'integer', notNull: true });
      const v = addColumn(m0, t, { id: 'c_v', name: 'v', type: 'integer' });
      createSequence(m0, s, 'orders_extra_seq');
      addPrimaryKey(m0, t, [b]);
      addUnique(m0, t, [b]);
      addIndex(m0, t, [{ column: b }]);
      addCheck(m0, t, '(v > 0)');
      addForeignKey(m0, t, [b], p, [pid], { onDelete: 'cascade', onUpdate: 'noAction' });

      // 普通列 → STORED（带 PK/UNIQUE/INDEX/FK）与 VIRTUAL（带 CHECK）
      const m1 = structuredClone(m0);
      setGenerated(m1, b, { expr: '(a + 1)', stored: true });
      setGenerated(m1, v, { expr: '(a * 2)', stored: false });
      expect(validate(m1)).toEqual([]);

      const r1 = await verify(db(), m0, m1);
      expect(r1.upDiff).toEqual([]);
      expect(r1.downDiff).toEqual([]);

      // VIRTUAL → STORED 与表达式修改
      const m2 = structuredClone(m1);
      setGenerated(m2, b, { expr: '(a + 10)', stored: true });
      setGenerated(m2, v, { expr: '(a * 3)', stored: true });
      expect(validate(m2)).toEqual([]);

      const r2 = await verify(db(), m1, m2);
      expect(r2.upDiff).toEqual([]);
      expect(r2.downDiff).toEqual([]);
      expect(a).toBe('c_a');
    }, 60_000);

    test('单步 serial → 生成列（含 alterColumn 与真实数据升降级）、删列/删表保留序列与 PG 18 原地 SET EXPRESSION AS 闭环', async () => {
      const m0 = emptyModel('pg');
      const s = createSchema(m0, 'public');
      const t = createTable(m0, s, 'orders');
      const a = addColumn(m0, t, { id: 'c_a', name: 'a', type: 'integer', notNull: true });
      const id = addColumn(m0, t, { id: 'c_id', name: 'id', type: 'serial' });
      addPrimaryKey(m0, t, [id]);
      const seq = pgSerialOf(m0, m0.objects[id] as Column)!.sequence;

      // 1. 单步 alterColumn({ default: null, generated }) 将 serial 列转为 STORED 生成列
      const m1 = structuredClone(m0);
      runMacro(m1, 'alterColumn', {
        id,
        default: null,
        generated: { expr: '(a + 1)', stored: true },
      });
      expect(validate(m1)).toEqual([]);

      const r1 = await verify(db(), m0, m1);
      expect(r1.upDiff).toEqual([]);
      expect(r1.downDiff).toEqual([]);
      const unbindIdx = r1.up.findIndex(
        (st) => st.kind === 'sequenceOwnedBy' && st.target === seq.id && st.sql.endsWith('OWNED BY NONE'),
      );
      const dropIdx = r1.up.findIndex((st) => st.kind === 'dropColumn' && st.target === id);
      expect(unbindIdx).toBeGreaterThanOrEqual(0);
      expect(dropIdx).toBeGreaterThan(unbindIdx);

      // 2. 带真实数据执行 r1.up 与 r1.down：验证生成列重算、序列存活解绑，以及回滚后恢复 OWNED BY 与自增默认值
      const conn = db();
      await resetShadow(conn, 'pg');
      await runSteps(conn, createAll(m0), 'pg');
      await conn.query('INSERT INTO public.orders (a) VALUES (10), (20)');
      const beforeRows = await conn.query<{ a: number; id: number }>(
        'SELECT a, id FROM public.orders ORDER BY a',
      );
      expect(beforeRows).toEqual([
        { a: 10, id: 1 },
        { a: 20, id: 2 },
      ]);

      await runSteps(conn, r1.up, 'pg');
      const upRows = await conn.query<{ a: number; id: number }>(
        'SELECT a, id FROM public.orders ORDER BY a',
      );
      expect(upRows).toEqual([
        { a: 10, id: 11 },
        { a: 20, id: 21 },
      ]);
      const seqAlive = await conn.query<{ relname: string }>(
        `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind = 'S' AND c.relname = $1`,
        [seq.name],
      );
      expect(seqAlive).toHaveLength(1);

      await runSteps(conn, r1.down, 'pg');
      await conn.query('INSERT INTO public.orders (a) VALUES (30)');
      const downRows = await conn.query<{ a: number; id: number }>(
        'SELECT a, id FROM public.orders ORDER BY a',
      );
      expect(downRows.map((r) => r.a)).toEqual([10, 20, 30]);
      // 序列已恢复自增：原有 2 行与新增第 3 行都由 nextval 生成互异正整数
      expect(new Set(downRows.map((r) => r.id)).size).toBe(3);

      // 3. PG 18 原地 SET EXPRESSION AS（不删列），以及 setDefault(null) + setGenerated 转 VIRTUAL
      const m2 = structuredClone(m1);
      runMacro(m2, 'alterColumn', {
        id,
        generated: { expr: '(a + 100)', stored: true },
      });
      expect(validate(m2)).toEqual([]);
      const r2 = await verify(db(), m1, m2);
      expect(r2.upDiff).toEqual([]);
      expect(r2.downDiff).toEqual([]);
      expect(r2.up.some((st) => st.kind === 'setGeneratedExpression' && st.target === id)).toBe(true);
      expect(r2.up.some((st) => st.kind === 'dropColumn' && st.target === id)).toBe(false);

      const mSerBase = emptyModel('pg');
      const sv = createSchema(mSerBase, 'public');
      const tv = createTable(mSerBase, sv, 'virt_orders');
      addColumn(mSerBase, tv, { id: 'cv_a', name: 'a', type: 'integer', notNull: true });
      const cvId = addColumn(mSerBase, tv, { id: 'cv_id', name: 'v', type: 'serial' });
      const mVirt = structuredClone(mSerBase);
      setDefault(mVirt, cvId, null);
      setGenerated(mVirt, cvId, { expr: '(a + 2)', stored: false });
      expect(validate(mVirt)).toEqual([]);
      const rVirt = await verify(db(), mSerBase, mVirt);
      expect(rVirt.upDiff).toEqual([]);
      expect(rVirt.downDiff).toEqual([]);

      // 4. 删列保留解绑序列 & 删表保留改绑序列的真实容器闭环
      const mDropCol = structuredClone(m0);
      setSequenceOwnedBy(mDropCol, seq.id, null);
      dropColumn(mDropCol, id);
      expect(validate(mDropCol)).toEqual([]);
      const rDropCol = await verify(db(), m0, mDropCol);
      expect(rDropCol.upDiff).toEqual([]);
      expect(rDropCol.downDiff).toEqual([]);

      const mTblFrom = structuredClone(m0);
      const t2 = createTable(mTblFrom, s, 'archive_orders');
      const t2Id = addColumn(mTblFrom, t2, { id: 'c_t2_id', name: 'id', type: 'integer', notNull: true });
      const mTblTo = structuredClone(mTblFrom);
      setSequenceOwnedBy(mTblTo, seq.id, t2Id);
      dropTable(mTblTo, t);
      expect(validate(mTblTo)).toEqual([]);
      const rDropTbl = await verify(db(), mTblFrom, mTblTo);
      expect(rDropTbl.upDiff).toEqual([]);
      expect(rDropTbl.downDiff).toEqual([]);
      expect(a).toBe('c_a');
    }, 60_000);
  });

  describe('MySQL 8.4 真实容器（Finding 1）', () => {
    const getMysql = useMysqlTestDb('ver_gen_mysql');

    test('普通列 ↔ STORED / VIRTUAL 生成列（含 PK/UNIQUE/INDEX/CHECK/FK）、单列表零列防护与链式生成列闭环', async () => {
      const handle = getMysql();
      if (!handle) return;

      const m0 = emptyModel('mysql');
      const s = createSchema(m0, 'default');
      const p = createTable(m0, s, 'parents');
      const pid = addColumn(m0, p, { id: 'p_id', name: 'id', type: 'int', notNull: true });
      addPrimaryKey(m0, p, [pid]);

      const t = createTable(m0, s, 'orders');
      const a = addColumn(m0, t, { id: 'c_a', name: 'a', type: 'int', notNull: true });
      const sCol = addColumn(m0, t, { id: 'c_s', name: 's_col', type: 'int', notNull: true });
      const vCol = addColumn(m0, t, { id: 'c_v', name: 'v_col', type: 'int', notNull: true });
      addPrimaryKey(m0, t, [sCol]);
      addUnique(m0, t, [vCol]);
      addIndex(m0, t, [{ column: vCol }]);
      addCheck(m0, t, '(`v_col` > 0)');
      addForeignKey(m0, t, [sCol], p, [pid], { onDelete: 'cascade', onUpdate: 'noAction' });

      // 单列表（测试 0 列防护）
      const solo = createTable(m0, s, 'solo');
      const soloCol = addColumn(m0, solo, { id: 'solo_a', name: 'a', type: 'int', notNull: true });

      // 1. 普通列 → STORED（带 PK/FK）& VIRTUAL（带 UNIQUE/INDEX/CHECK）+ 单列表普通列 → STORED
      const m1 = structuredClone(m0);
      setGenerated(m1, sCol, { expr: '(`a` + 1)', stored: true });
      setGenerated(m1, vCol, { expr: '(`s_col` * 2)', stored: false });
      setGenerated(m1, soloCol, { expr: '(1 + 1)', stored: true });
      expect(validate(m1)).toEqual([]);

      const r1 = await verify(handle.db, m0, m1);
      expect(r1.upDiff).toEqual([]);
      expect(r1.downDiff).toEqual([]);

      // 2. s_col 有 ON DELETE CASCADE 外键，v_col 引用 s_col 时不能切换为 STORED（InnoDB 硬规则）；保持 VIRTUAL 修改表达式 + 单列表切 VIRTUAL 闭环通过
      const m2 = structuredClone(m1);
      expect(() => setGenerated(m2, vCol, { expr: '(`s_col` * 3)', stored: true })).toThrow(/STORED/);
      setGenerated(m2, sCol, { expr: '(`a` + 5)', stored: true });
      setGenerated(m2, vCol, { expr: '(`s_col` * 3)', stored: false });
      setGenerated(m2, soloCol, { expr: '(2 + 2)', stored: false });
      expect(validate(m2)).toEqual([]);

      const r2 = await verify(handle.db, m1, m2);
      expect(r2.upDiff).toEqual([]);
      expect(r2.downDiff).toEqual([]);
      expect(a).toBe('c_a');
    }, 60_000);
  });

  describe(`SQL Server (${MSSQL_VERSION}) 真实容器（Finding 4）`, () => {
    let adminUrl: string | null = null;
    beforeAll(async () => {
      adminUrl = await getMssqlAdminUrl();
    }, 120_000);

    test('普通列 ↔ PERSISTED / 非 PERSISTED 计算列，以及主键 inferredNotNull 改表达式闭环', async () => {
      if (!adminUrl) return;
      const shadow = await createTestMssqlDb('ver_gen_mssql');
      try {
        const m0 = emptyModel('mssql');
        const s = createSchema(m0, 'dbo');
        const p = createTable(m0, s, 'parents');
        const pid = addColumn(m0, p, { id: 'p_id', name: 'id', type: 'int', notNull: true });
        addPrimaryKey(m0, p, [pid]);

        const t = createTable(m0, s, 'items');
        addColumn(m0, t, { id: 'c_a', name: 'a', type: 'int', notNull: true });
        const gp = addColumn(m0, t, { id: 'c_gp', name: 'gp', type: 'int', notNull: true });
        const gnp = addColumn(m0, t, { id: 'c_gnp', name: 'gnp', type: 'int', notNull: false });
        addPrimaryKey(m0, t, [gp]);
        addCheck(m0, t, '([gp]>(0))');
        addForeignKey(m0, t, [gp], p, [pid], { onDelete: 'cascade', onUpdate: 'noAction' });
        addUnique(m0, t, [gnp]);
        addIndex(m0, t, [{ column: gnp }]);

        // 1. 普通列 → PERSISTED（带 PK/CHECK/FK，使用引擎推断非空表达式）与非 PERSISTED（带 UNIQUE/INDEX）
        const m1 = structuredClone(m0);
        setGenerated(m1, gp, { expr: '([a])', stored: true });
        setGenerated(m1, gnp, { expr: '([a]+(2))', stored: false });
        expect(validate(m1)).toEqual([]);

        const r1 = await verify(shadow.db, m0, m1);
        expect(r1.upDiff).toEqual([]);
        expect(r1.downDiff).toEqual([]);

        // 2. 主键持久化计算列去掉显式 NOT NULL（仅靠 inferredNotNull）后修改表达式：validate() 通过且真实引擎闭环通过
        const mPkInf = structuredClone(m1);
        setMssqlInferredNotNull(mPkInf.objects[gp] as Column, true);
        setNotNull(mPkInf, gp, false);
        expect(validate(mPkInf)).toEqual([]);

        const mPkEdited = structuredClone(mPkInf);
        setGenerated(mPkEdited, gp, { expr: '(isnull([a]+(10),(0)))', stored: true });
        expect(validate(mPkEdited)).toEqual([]);
        expect((mPkEdited.objects[gp] as Column).ext?.mssql?.inferredNotNull).toBe(true);

        const r2 = await verify(shadow.db, mPkInf, mPkEdited);
        expect(r2.upDiff).toEqual([]);
        expect(r2.downDiff).toEqual([]);
      } finally {
        await shadow.close();
      }
    }, 90_000);
  });
});
