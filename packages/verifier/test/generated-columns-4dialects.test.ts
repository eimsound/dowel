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
  getDialect,
  MSSQL_EXPR_RESERVED_KEYWORDS,
  MYSQL_EXPR_RESERVED_KEYWORDS,
  PG_EXPR_RESERVED_KEYWORDS,
  pgMajorOf,
  pgSerialOf,
  renameColumn,
  runMacro,
  setDefault,
  setGenerated,
  setMssqlInferredNotNull,
  setNotNull,
  setSequenceOwnedBy,
  SQLITE_EXPR_RESERVED_KEYWORDS,
  validate,
} from '@dowel/core';
import { type Db, getEngine, openSqliteDb } from '@dowel/engines';
import { beforeAll, describe, expect, test } from 'vitest';

import { createTestMssqlDb, getMssqlAdminUrl, MSSQL_VERSION } from '../../../test/mssql.ts';
import { useMysqlTestDb } from '../../../test/mysql.ts';
import { PG_URL, useTestDb } from '../../../test/pg.ts';
import { resetShadow, runSteps, verify } from '../src/index.ts';

const readTestPgMajor = async (db: Db): Promise<number> => {
  const vNum = await getEngine('pg').readVersionNum?.(db);
  return vNum !== null && vNum !== undefined ? (pgMajorOf(vNum) ?? 0) : 0;
};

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

  test('SQLite（node:sqlite）：raw DDL → readSnapshot → importSnapshot → validate()（CASE ... END 与 "end" 列）', async () => {
    const conn = openSqliteDb(':memory:');
    try {
      await conn.db.exec(`
        CREATE TABLE items (
          id INTEGER PRIMARY KEY,
          a INTEGER NOT NULL,
          "end" INTEGER GENERATED ALWAYS AS (CASE WHEN a > 0 THEN 1 ELSE 0. END) STORED,
          precision REAL GENERATED ALWAYS AS (CAST(a AS double precision)) VIRTUAL
        );
      `);
      const eng = getEngine('sqlite');
      const snap = await eng.readSnapshot(conn.db);
      const model = eng.importSnapshot(snap);
      expect(validate(model)).toEqual([]);

      // F1-b / F1-c: SQLite ELSE 0. END 与 CASE WHEN label LIKE/GLOB end THEN 1 ELSE 0 END 改名闭环
      const mCase0 = emptyModel('sqlite');
      const sCase = createSchema(mCase0, 'main');
      const tCase = createTable(mCase0, sCase, 'pat');
      const cid = addColumn(mCase0, tCase, { id: 'p_id', name: 'id', type: 'INTEGER', notNull: true });
      addColumn(mCase0, tCase, { id: 'p_lbl', name: 'label', type: 'TEXT', notNull: true });
      const cEnd = addColumn(mCase0, tCase, { id: 'p_end', name: 'end', type: 'TEXT', notNull: true });
      addColumn(mCase0, tCase, {
        id: 'p_like',
        name: 'm_like',
        type: 'REAL',
        generated: { expr: 'CASE WHEN label LIKE end THEN 1 ELSE 0. END', stored: false },
      });
      addColumn(mCase0, tCase, {
        id: 'p_glob',
        name: 'm_glob',
        type: 'INTEGER',
        generated: { expr: 'CASE WHEN label GLOB end THEN 1 ELSE 0 END', stored: false },
      });
      addPrimaryKey(mCase0, tCase, [cid]);
      expect(validate(mCase0)).toEqual([]);

      const mCase1 = structuredClone(mCase0);
      renameColumn(mCase1, cEnd, 'finish');
      expect(validate(mCase1)).toEqual([]);
      const rCase = await verify(conn.db, mCase0, mCase1);
      expect(rCase.upDiff).toEqual([]);
      expect(rCase.downDiff).toEqual([]);
    } finally {
      conn.close();
    }
  });

  test('SQLite（node:sqlite）：SQLITE_EXPR_RESERVED_KEYWORDS 真实引擎守门 + end/true 列改名与删列重建闭环（B1）', async () => {
    const conn = openSqliteDb(':memory:');
    try {
      // 1. 真实引擎守门：SQLITE_EXPR_RESERVED_KEYWORDS 中没有任何词能在表达式里以未加引号形式解析到同名列
      const sqliteNiladicTimeLiterals = new Set(['current_date', 'current_time', 'current_timestamp']);
      const resolvedAsCol: string[] = [];
      const unexpectedCreateOk: string[] = [];
      for (const word of SQLITE_EXPR_RESERVED_KEYWORDS) {
        if (!sqliteNiladicTimeLiterals.has(word)) {
          try {
            await conn.db.exec(`DROP TABLE IF EXISTS _probe_unq; CREATE TABLE _probe_unq (${word} INT)`);
            unexpectedCreateOk.push(word);
          } catch {
            // 预期被引擎拒绝作为未加引号列名
          }
        }
        await conn.db.exec(
          `DROP TABLE IF EXISTS _probe_q; CREATE TABLE _probe_q ("${word}" INT); INSERT INTO _probe_q VALUES (12345)`,
        );
        try {
          const rows = await conn.db.query<{ v: unknown }>(`SELECT ${word} AS v FROM _probe_q`);
          if (rows[0]?.v === 12345) resolvedAsCol.push(word);
        } catch {
          // 预期语法错误
        }
      }
      expect(unexpectedCreateOk).toEqual([]);
      expect(resolvedAsCol).toEqual([]);

      // 2. end - start / CASE ... END + end / CHECK (end > start) 重命名 end -> finish 真实引擎闭环
      const m0 = emptyModel('sqlite');
      const s = createSchema(m0, 'main');
      const t = createTable(m0, s, 'ev');
      const id = addColumn(m0, t, { id: 'c_id', name: 'id', type: 'INTEGER', notNull: true });
      addColumn(m0, t, { id: 'c_start', name: 'start', type: 'INTEGER', notNull: true });
      const cEnd = addColumn(m0, t, { id: 'c_end', name: 'end', type: 'INTEGER', notNull: true });
      const cDur = addColumn(m0, t, {
        id: 'c_dur',
        name: 'dur',
        type: 'INTEGER',
        generated: { expr: 'end - start', stored: false },
      });
      const cFlag = addColumn(m0, t, {
        id: 'c_flag',
        name: 'flag',
        type: 'INTEGER',
        generated: { expr: 'CASE WHEN start > 0 THEN 1 ELSE 0 END + end', stored: false },
      });
      addPrimaryKey(m0, t, [id]);
      addCheck(m0, t, 'end > start');
      expect(validate(m0)).toEqual([]);

      const m1 = structuredClone(m0);
      renameColumn(m1, cEnd, 'finish');
      expect(validate(m1)).toEqual([]);
      const rRen = await verify(conn.db, m0, m1);
      expect(rRen.upDiff).toEqual([]);
      expect(rRen.downDiff).toEqual([]);

      // 3. 删除仍被 CHECK 引用的 unquoted end 列触发重建表且闭环零漂移
      const mDrop = structuredClone(m0);
      dropColumn(mDrop, cDur);
      dropColumn(mDrop, cFlag);
      dropColumn(mDrop, cEnd);
      expect(validate(mDrop)).toEqual([]);
      const rDrop = await verify(conn.db, m0, mDrop);
      expect(rDrop.up.some((st) => st.kind === 'rebuildTable')).toBe(true);
      expect(rDrop.upDiff).toEqual([]);
      expect(rDrop.downDiff).toEqual([]);

      // 4. SQLite 未加引号 true 列在表达式中重命名闭环
      const mb0 = emptyModel('sqlite');
      const sb = createSchema(mb0, 'main');
      const tb = createTable(mb0, sb, 'flags');
      const bid = addColumn(mb0, tb, { id: 'b_id', name: 'id', type: 'INTEGER', notNull: true });
      const bTrue = addColumn(mb0, tb, { id: 'b_true', name: 'true', type: 'INTEGER', notNull: true });
      addColumn(mb0, tb, {
        id: 'b_g',
        name: 'g',
        type: 'INTEGER',
        generated: { expr: 'true + 1', stored: false },
      });
      addPrimaryKey(mb0, tb, [bid]);
      const mb1 = structuredClone(mb0);
      renameColumn(mb1, bTrue, 'is_on');
      expect(validate(mb1)).toEqual([]);
      const rBool = await verify(conn.db, mb0, mb1);
      expect(rBool.upDiff).toEqual([]);
      expect(rBool.downDiff).toEqual([]);
    } finally {
      conn.close();
    }
  });

  describe.skipIf(!PG_URL)('PostgreSQL 真实容器', () => {
    const db = useTestDb('ver_gen_pg');

    test('普通列 ↔ STORED / VIRTUAL 生成列、约束/FK 与已解绑序列闭环', async () => {
      const pgMajor = await readTestPgMajor(db());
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

      // 普通列 → STORED（带 PK/UNIQUE/INDEX/FK）与 VIRTUAL（PG 18+）或 STORED（PG < 18）
      const m1 = structuredClone(m0);
      setGenerated(m1, b, { expr: '(a + 1)', stored: true });
      setGenerated(m1, v, { expr: '(a * 2)', stored: pgMajor < 18 });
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

    test('单步 serial → 生成列（含 alterColumn 与真实数据升降级）、删列/删表保留序列与 PG 17+ 原地 SET EXPRESSION AS 闭环', async () => {
      const pgMajor = await readTestPgMajor(db());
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

      // 3. PG 17+ 原地 SET EXPRESSION AS（不删列），以及 PG 18+ setDefault(null) + setGenerated 转 VIRTUAL
      const m2 = structuredClone(m1);
      runMacro(m2, 'alterColumn', {
        id,
        generated: { expr: '(a + 100)', stored: true },
      });
      expect(validate(m2)).toEqual([]);
      const r2 = await verify(db(), m1, m2);
      expect(r2.upDiff).toEqual([]);
      expect(r2.downDiff).toEqual([]);
      if (pgMajor >= 17) {
        expect(r2.up.some((st) => st.kind === 'setGeneratedExpression' && st.target === id)).toBe(true);
        expect(r2.up.some((st) => st.kind === 'dropColumn' && st.target === id)).toBe(false);
      }

      if (pgMajor >= 18) {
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
      }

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

    test('raw DDL → readSnapshot → importSnapshot → validate()（EXTRACT / AT TIME ZONE / VIRTUAL+索引 / OWNED BY 生成列）', async () => {
      const conn = db();
      const pgMajor = await readTestPgMajor(conn);
      await resetShadow(conn, 'pg');
      await conn.exec(`
        CREATE SCHEMA public;
        CREATE TABLE public.t_expr (
          id integer PRIMARY KEY,
          d date NOT NULL,
          ts timestamp with time zone NOT NULL,
          a integer NOT NULL,
          s text NOT NULL,
          x xml NOT NULL,
          year integer GENERATED ALWAYS AS (extract(year from d)) STORED,
          "time" time GENERATED ALWAYS AS ((ts at time zone 'UTC')::time) STORED,
          y2 integer GENERATED ALWAYS AS (extract(year from d)) STORED,
          precision double precision GENERATED ALWAYS AS (a::double precision) STORED,
          "end" integer GENERATED ALWAYS AS (CASE WHEN a > 0 THEN 1 ELSE 0 END) STORED,
          json boolean GENERATED ALWAYS AS (s IS JSON OBJECT WITH UNIQUE KEYS) STORED,
          document boolean GENERATED ALWAYS AS (x IS DOCUMENT) STORED,
          normalized boolean GENERATED ALWAYS AS (s IS NFC NORMALIZED) STORED
        );
        CREATE SEQUENCE public.s_gen_owned OWNED BY public.t_expr.y2;
      `);
      if (pgMajor >= 17) {
        await conn.exec(`
          CREATE TABLE public.t_json_value (
            id integer PRIMARY KEY,
            doc jsonb NOT NULL,
            "date" date GENERATED ALWAYS AS (JSON_VALUE(doc, '$.date' RETURNING date)) STORED,
            "text" text GENERATED ALWAYS AS (JSON_VALUE(doc, '$.s' RETURNING text)) STORED,
            quotes jsonb GENERATED ALWAYS AS (JSON_QUERY(doc, '$.quotes')) STORED,
            keep jsonb GENERATED ALWAYS AS (JSON_QUERY(doc, '$.k' WITHOUT WRAPPER OMIT QUOTES)) STORED,
            conditional jsonb GENERATED ALWAYS AS (JSON_QUERY(doc, '$.c' WITH CONDITIONAL WRAPPER)) STORED,
            wrapper jsonb GENERATED ALWAYS AS (JSON_QUERY(doc, '$.w' EMPTY ARRAY ON EMPTY EMPTY OBJECT ON ERROR)) STORED,
            empty jsonb GENERATED ALWAYS AS (JSON_QUERY(doc, '$.e' EMPTY ARRAY ON EMPTY)) STORED,
            object jsonb GENERATED ALWAYS AS (JSON_QUERY(doc, '$.o' EMPTY OBJECT ON ERROR)) STORED,
            passing jsonb GENERATED ALWAYS AS (JSON_QUERY(doc, '$ ? (@.id == $y)' PASSING id AS y)) STORED,
            y jsonb GENERATED ALWAYS AS (JSON_QUERY(doc, '$ ? (@.id == $y)' PASSING id AS y)) STORED,
            absent jsonb GENERATED ALWAYS AS (JSON_OBJECT('k': id ABSENT ON NULL RETURNING jsonb)) STORED
          );
        `);
      }
      if (pgMajor >= 18) {
        await conn.exec(`
          CREATE TABLE public.t_virt_expr (
            id integer PRIMARY KEY,
            d date NOT NULL,
            year integer GENERATED ALWAYS AS (date_part('year', d)) VIRTUAL,
            y2 integer GENERATED ALWAYS AS (extract(year from d)) STORED
          );
          CREATE INDEX idx_t_virt_expr_year ON public.t_virt_expr ((extract(year from d)));
        `);
      }
      const eng = getEngine('pg');
      const snap = await eng.readSnapshot(conn);
      const model = eng.importSnapshot(snap);
      expect(validate(model)).toEqual([]);

      // PG 17+ 源列（passing / key / value）与普通列 quotes 改名均不破坏 SQL/JSON 读回表达式且双向零漂移
      if (pgMajor >= 17) {
        await resetShadow(conn, 'pg');
        await conn.exec(`
          CREATE SCHEMA public;
          CREATE TABLE public.t_json_src (
            id integer PRIMARY KEY,
            doc jsonb NOT NULL,
            passing integer NOT NULL,
            key text NOT NULL,
            value text NOT NULL,
            quotes text NOT NULL,
            g_q jsonb GENERATED ALWAYS AS (JSON_QUERY(doc, '$ ? (@.a == $x)' PASSING passing AS x)) STORED,
            g_obj1 jsonb GENERATED ALWAYS AS (JSON_OBJECT('k' : passing RETURNING jsonb)) STORED,
            g_obj2 jsonb GENERATED ALWAYS AS (JSON_OBJECT(key : value RETURNING jsonb)) STORED,
            g_keep jsonb GENERATED ALWAYS AS (JSON_QUERY(doc, '$.quotes')) STORED
          );
        `);
        const mSrc0 = eng.importSnapshot(await eng.readSnapshot(conn));
        expect(validate(mSrc0)).toEqual([]);
        const tblSrc = Object.values(mSrc0.objects).find(
          (o) => o.kind === 'table' && o.name === 't_json_src',
        )!;
        const colOf = (name: string) =>
          Object.values(mSrc0.objects).find(
            (o): o is Column => o.kind === 'column' && o.parent === tblSrc.id && o.name === name,
          )!.id;
        const mSrc1 = structuredClone(mSrc0);
        renameColumn(mSrc1, colOf('passing'), 'passing_new');
        renameColumn(mSrc1, colOf('key'), 'key_new');
        renameColumn(mSrc1, colOf('value'), 'value_new');
        renameColumn(mSrc1, colOf('quotes'), 'quotes_new');
        expect(validate(mSrc1)).toEqual([]);
        const rSrc = await verify(conn, mSrc0, mSrc1);
        expect(rSrc.upDiff).toEqual([]);
        expect(rSrc.downDiff).toEqual([]);
      }
    }, 60_000);

    test('PG_EXPR_RESERVED_KEYWORDS 真实引擎守门：集合中零词可作为未加引号列名（B1）', async () => {
      const conn = db();
      const createOk: string[] = [];
      const resolvedAsCol: string[] = [];
      for (const word of PG_EXPR_RESERVED_KEYWORDS) {
        try {
          await conn.exec(`CREATE TEMP TABLE _probe_unq (${word} int); DROP TABLE _probe_unq`);
          createOk.push(word);
        } catch {
          // 预期被 PG 拒绝
        }
        await conn.exec(
          `DROP TABLE IF EXISTS _probe_q; CREATE TEMP TABLE _probe_q ("${word}" int); INSERT INTO _probe_q VALUES (12345)`,
        );
        try {
          const rows = await conn.query<{ v: unknown }>(`SELECT ${word} AS v FROM _probe_q`);
          if (Number(rows[0]?.v) === 12345) resolvedAsCol.push(word);
        } catch {
          // 预期语法错误
        }
      }
      expect(createOk).toEqual([]);
      expect(resolvedAsCol).toEqual([]);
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

    test('raw DDL → readSnapshot → importSnapshot → validate()（EXTRACT / TIMESTAMPDIFF / INTERVAL / CASE END）', async () => {
      const handle = getMysql();
      if (!handle) return;
      await resetShadow(handle.db, 'mysql');
      await handle.db.exec(`
        CREATE TABLE t_expr (
          id int PRIMARY KEY,
          d date NOT NULL,
          a datetime NOT NULL,
          b datetime NOT NULL,
          \`year\` int GENERATED ALWAYS AS (extract(year from d)) STORED,
          \`day\` int GENERATED ALWAYS AS (timestampdiff(day, a, b)) STORED,
          \`end\` int GENERATED ALWAYS AS (CASE WHEN id > 0 THEN 1 ELSE 0 END) STORED
        );
      `);
      await handle.db.exec(`
        CREATE TABLE t_interval (
          id int PRIMARY KEY,
          d date NOT NULL,
          \`day\` date GENERATED ALWAYS AS (d + interval 1 day) STORED
        );
      `);
      await handle.db.exec(`
        CREATE TABLE t_typed_lit (
          id int PRIMARY KEY,
          \`date\` date GENERATED ALWAYS AS (DATE '2020-01-01') STORED,
          \`time\` time GENERATED ALWAYS AS (TIME '12:34:56') STORED,
          \`timestamp\` timestamp GENERATED ALWAYS AS (TIMESTAMP '2020-01-01 12:34:56') STORED
        );
      `);
      await handle.db.exec(`
        CREATE TABLE t_charset_case (
          id int PRIMARY KEY,
          a varchar(20) NOT NULL,
          b varchar(20) NOT NULL,
          \`end\` int GENERATED ALWAYS AS (CASE WHEN charset(a) = charset(b) THEN 1 ELSE 0 END) STORED
        );
      `);
      await handle.db.exec(`
        CREATE TABLE t_json_value (
          id int PRIMARY KEY,
          doc json NOT NULL,
          \`date\` date GENERATED ALWAYS AS (JSON_VALUE(doc, '$.date' RETURNING DATE)) STORED,
          \`char\` varchar(32) GENERATED ALWAYS AS (JSON_VALUE(doc, '$.s' RETURNING CHAR(32) CHARSET utf8mb4)) STORED
        );
      `);
      const eng = getEngine('mysql');
      const snap = await eng.readSnapshot(handle.db);
      const model = eng.importSnapshot(snap);
      expect(validate(model)).toEqual([]);

      // 普通列 date 改名为 dt 时不破坏 JSON_VALUE(... RETURNING DATE)
      const mJv0 = emptyModel('mysql');
      const sJv = createSchema(mJv0, 'default');
      const tJv = createTable(mJv0, sJv, 'jv_rename');
      const jvId = addColumn(mJv0, tJv, { id: 'jv_id', name: 'id', type: 'int', notNull: true });
      addColumn(mJv0, tJv, { id: 'jv_doc', name: 'doc', type: 'json', notNull: true });
      const jvDate = addColumn(mJv0, tJv, { id: 'jv_date', name: 'date', type: 'date' });
      addColumn(mJv0, tJv, {
        id: 'jv_ext',
        name: 'ext_date',
        type: 'date',
        generated: { expr: "json_value(`doc`, '$.date' returning date)", stored: true },
      });
      addPrimaryKey(mJv0, tJv, [jvId]);
      expect(validate(mJv0)).toEqual([]);
      const mJv1 = structuredClone(mJv0);
      renameColumn(mJv1, jvDate, 'dt');
      expect(validate(mJv1)).toEqual([]);
      const rJv = await verify(handle.db, mJv0, mJv1);
      expect(rJv.upDiff).toEqual([]);
      expect(rJv.downDiff).toEqual([]);
    }, 60_000);

    test('MYSQL_EXPR_RESERVED_KEYWORDS 真实引擎守门 + end / charset 列重命名与反向守门（B1 / F1 / F2）', async () => {
      const handle = getMysql();
      if (!handle) return;
      await resetShadow(handle.db, 'mysql');

      // 1. 真实引擎守门：MYSQL_EXPR_RESERVED_KEYWORDS 中零词可作为未加引号列名
      const createOk: string[] = [];
      const resolvedAsCol: string[] = [];
      for (const word of MYSQL_EXPR_RESERVED_KEYWORDS) {
        await handle.db.exec('DROP TABLE IF EXISTS `_probe_unq`');
        try {
          await handle.db.exec(`CREATE TABLE \`_probe_unq\` (${word} int)`);
          createOk.push(word);
        } catch {
          // 预期被 MySQL 拒绝
        }
        await handle.db.exec('DROP TABLE IF EXISTS `_probe_q`');
        await handle.db.exec(`CREATE TABLE \`_probe_q\` (\`${word}\` int)`);
        await handle.db.exec('INSERT INTO `_probe_q` VALUES (12345)');
        try {
          const rows = await handle.db.query<{ v: unknown }>(`SELECT ${word} AS v FROM \`_probe_q\``);
          if (Number(rows[0]?.v) === 12345) resolvedAsCol.push(word);
        } catch {
          // 预期语法错误
        }
      }
      await handle.db.exec('DROP TABLE IF EXISTS `_probe_unq`');
      await handle.db.exec('DROP TABLE IF EXISTS `_probe_q`');
      expect(createOk).toEqual([]);
      expect(resolvedAsCol).toEqual([]);

      // 1b. 反向守门：MySQL 8.4 接受的未加引号非保留列名（含 charset/end/date/time/year/day 等），columnRefs 必须报告
      const mysqlCols = getDialect('mysql');
      const reverseCandidates = [
        'charset',
        'end',
        'date',
        'time',
        'timestamp',
        'year',
        'day',
        'month',
        'hour',
        'zone',
        'value',
        'status',
        'data',
        'text',
        'type',
        'action',
        'engine',
        'comment',
      ];
      for (const word of reverseCandidates) {
        await handle.db.exec('DROP TABLE IF EXISTS `_probe_rev`');
        await handle.db.exec(
          `CREATE TABLE \`_probe_rev\` (${word} int); INSERT INTO \`_probe_rev\` VALUES (7)`,
        );
        const rows = await handle.db.query<{ v: unknown }>(`SELECT (${word} + 1) AS v FROM \`_probe_rev\``);
        expect(Number(rows[0]?.v)).toBe(8);
        expect(mysqlCols.columnRefs(`${word} + 1`).map((t) => t.text)).toContain(word);
      }
      await handle.db.exec('DROP TABLE IF EXISTS `_probe_rev`');

      // 2. end - start / CASE WHEN charset(...) ... END / charset 列重命名闭环验证
      const m0 = emptyModel('mysql');
      const s = createSchema(m0, 'default');
      const t = createTable(m0, s, 'ev');
      const id = addColumn(m0, t, { id: 'c_id', name: 'id', type: 'int', notNull: true });
      addColumn(m0, t, { id: 'c_start', name: 'start', type: 'int', notNull: true });
      addColumn(m0, t, { id: 'c_a', name: 'a', type: 'varchar(20)', notNull: true });
      addColumn(m0, t, { id: 'c_b', name: 'b', type: 'varchar(20)', notNull: true });
      const cEnd = addColumn(m0, t, { id: 'c_end', name: 'end', type: 'int', notNull: true });
      const cCharset = addColumn(m0, t, { id: 'c_cs', name: 'charset', type: 'int', notNull: true });
      addColumn(m0, t, {
        id: 'c_dur',
        name: 'dur',
        type: 'int',
        generated: { expr: 'end - start', stored: true },
      });
      addColumn(m0, t, {
        id: 'c_flag',
        name: 'flag',
        type: 'int',
        generated: { expr: '(CASE WHEN charset(a) = charset(b) THEN 1 ELSE 0 END) + end', stored: true },
      });
      addColumn(m0, t, {
        id: 'c_cs_plus',
        name: 'cs_plus',
        type: 'int',
        generated: { expr: 'charset + 1', stored: true },
      });
      addPrimaryKey(m0, t, [id]);
      addCheck(m0, t, '(end > start)');
      expect(validate(m0)).toEqual([]);

      const m1 = structuredClone(m0);
      renameColumn(m1, cEnd, 'finish');
      renameColumn(m1, cCharset, 'cs_val');
      expect(validate(m1)).toEqual([]);
      const r = await verify(handle.db, m0, m1);
      expect(r.upDiff).toEqual([]);
      expect(r.downDiff).toEqual([]);
    }, 120_000);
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

        // 3. 普通列（含显式 COLLATE）→ 计算列：自动清掉残余 collation，真实引擎闭环零漂移
        const mCol0 = emptyModel('mssql');
        const sCol = createSchema(mCol0, 'dbo');
        const tCol = createTable(mCol0, sCol, 'collated');
        addColumn(mCol0, tCol, { id: 'cc_id', name: 'id', type: 'int', notNull: true });
        addColumn(mCol0, tCol, { id: 'cc_a', name: 'a', type: 'nvarchar(50)', notNull: true });
        const ccVal = addColumn(mCol0, tCol, {
          id: 'cc_val',
          name: 'val',
          type: 'nvarchar(50)',
          collation: 'Latin1_General_CS_AS',
        });
        addPrimaryKey(mCol0, tCol, ['cc_id']);
        const mCol1 = structuredClone(mCol0);
        setGenerated(mCol1, ccVal, { expr: "([a]+N'_x')", stored: true });
        expect((mCol1.objects[ccVal] as Column).collation).toBeNull();
        expect(validate(mCol1)).toEqual([]);
        const rCol = await verify(shadow.db, mCol0, mCol1);
        expect(rCol.upDiff).toEqual([]);
        expect(rCol.downDiff).toEqual([]);
      } finally {
        await shadow.close();
      }
    }, 90_000);

    test('raw DDL → readSnapshot → importSnapshot → validate()（AT TIME ZONE / DATEDIFF / CASE END）', async () => {
      if (!adminUrl) return;
      const shadow = await createTestMssqlDb('ver_gen_mssql_raw');
      try {
        await shadow.db.exec(`
          CREATE TABLE [dbo].[t_expr] (
            [id] int NOT NULL PRIMARY KEY,
            [ts] datetime2 NOT NULL,
            [a] date NOT NULL,
            [b] date NOT NULL,
            [time] AS ([ts] AT TIME ZONE 'UTC'),
            [day] AS (DATEDIFF(day, [a], [b])) PERSISTED,
            [end] AS (CASE WHEN [id] > 0 THEN 1 ELSE 0 END) PERSISTED
          );
        `);
        const eng = getEngine('mssql');
        const snap = await eng.readSnapshot(shadow.db);
        const model = eng.importSnapshot(snap);
        expect(validate(model)).toEqual([]);
      } finally {
        await shadow.close();
      }
    }, 90_000);

    test('MSSQL_EXPR_RESERVED_KEYWORDS 真实引擎守门 + precision 列重命名闭环（B1）', async () => {
      if (!adminUrl) return;
      const shadow = await createTestMssqlDb('ver_gen_mssql_kw');
      try {
        // 1. 真实引擎守门：MSSQL_EXPR_RESERVED_KEYWORDS 中零词可作为未加引号列名
        const createOk: string[] = [];
        const resolvedAsCol: string[] = [];
        for (const word of MSSQL_EXPR_RESERVED_KEYWORDS) {
          try {
            await shadow.db.exec(
              `IF OBJECT_ID('tempdb..#_probe_unq') IS NOT NULL DROP TABLE #_probe_unq; CREATE TABLE #_probe_unq (${word} int);`,
            );
            createOk.push(word);
          } catch {
            // 预期被 SQL Server 拒绝
          }
          await shadow.db.exec(
            `IF OBJECT_ID('tempdb..#_probe_q') IS NOT NULL DROP TABLE #_probe_q; CREATE TABLE #_probe_q ([${word}] int); INSERT INTO #_probe_q VALUES (12345);`,
          );
          try {
            const rows = await shadow.db.query<{ v: unknown }>(`SELECT ${word} AS v FROM #_probe_q`);
            if (Number(rows[0]?.v) === 12345) resolvedAsCol.push(word);
          } catch {
            // 预期语法错误
          }
        }
        expect(createOk).toEqual([]);
        expect(resolvedAsCol).toEqual([]);

        // 2. precision 未加引号列在计算列中重命名 precision -> prec 闭环验证
        const m0 = emptyModel('mssql');
        const s = createSchema(m0, 'dbo');
        const t = createTable(m0, s, 'metrics');
        const id = addColumn(m0, t, { id: 'c_id', name: 'id', type: 'int', notNull: true });
        const cPrec = addColumn(m0, t, { id: 'c_prec', name: 'precision', type: 'int', notNull: true });
        addColumn(m0, t, {
          id: 'c_scaled',
          name: 'scaled',
          type: 'int',
          generated: { expr: 'precision + 1', stored: true },
        });
        addPrimaryKey(m0, t, [id]);
        expect(validate(m0)).toEqual([]);

        const m1 = structuredClone(m0);
        renameColumn(m1, cPrec, 'prec');
        expect(validate(m1)).toEqual([]);
        const r = await verify(shadow.db, m0, m1);
        expect(r.upDiff).toEqual([]);
        expect(r.downDiff).toEqual([]);
      } finally {
        await shadow.close();
      }
    }, 120_000);
  });
});
