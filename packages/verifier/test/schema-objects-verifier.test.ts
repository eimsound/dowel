// Issue #226 真实引擎闭环验证（PostgreSQL 18 + SQL Server 2022）：
// - PostgreSQL：Extension（createExtension / dropExtension / VERSION / COMMENT）、
//   Enum 全生命周期（setEnumValues 重排/删值/替换值 + 依赖列/CHECK/DEFAULT/VIEW + 分区键/早期不透明对象 PlanError）、
//   多 Schema 管理与跨 Schema moveToSchema（普通表含 PK/UQ/CHECK/FK/INDEX/IDENTITY/SERIAL、分区表+子分区、独立序列、枚举+视图、跨 schema 同名互换）
// - SQL Server：多 Schema 管理（createSchema / renameSchema / dropSchema）与跨 Schema moveToSchema（表含 PK/FK/INDEX/DEFAULT/CHECK、序列 { nextval }、跨 schema 互换）
import {
  addCheck,
  addColumn,
  addForeignKey,
  addIndex,
  addPrimaryKey,
  addUnique,
  clonePlain,
  createEnum,
  createExtension,
  createPartition,
  createSchema,
  createSequence,
  createTable,
  dropExtension,
  dropSchema,
  emptyModel,
  type Extension,
  moveToSchema,
  PlanError,
  plan,
  renameSchema,
  setComment,
  setDefault,
  setEnumValues,
  setPartitionBy,
  validate,
} from '@dowel/core';
import { getEngine, type Snapshot } from '@dowel/engines';
import { diffAgainst } from '@dowel/executor';
import { beforeAll, describe, expect, test } from 'vitest';

import { createTestMssqlDb, getMssqlAdminUrl, MSSQL_VERSION } from '../../../test/mssql.ts';
import { PG_URL, useTestDb } from '../../../test/pg.ts';
import { resetShadow, verify } from '../src/index.ts';

describe('Schema 级对象真实引擎闭环验证（Issue #226）', () => {
  describe.skipIf(!PG_URL)(
    'PostgreSQL 真实引擎闭环（Extensions / Enum / Multi-Schema / moveToSchema）',
    () => {
      const db = useTestDb('ver_schema_objs_pg');

      test('PG Extension：createExtension（默认版本与显式 VERSION）/ COMMENT / dropExtension 双向零差异', async () => {
        const avail = await db().query<{ name: string; default_version: string }>(
          `SELECT name, default_version FROM pg_available_extensions WHERE name IN ('pg_trgm', 'citext', 'hstore') ORDER BY name`,
        );
        expect(avail.length).toBeGreaterThanOrEqual(2);
        const first = avail[0]!;
        const second = avail[1]!;

        const m0 = emptyModel('pg');
        const pub = createSchema(m0, 'public', 's_pub');
        const extSch = createSchema(m0, 'ext_ns', 's_ext');

        // 1) 创建两个扩展：一个不锁版本（null），一个显式锁定当前可用默认版本，并加注释
        const m1 = clonePlain(m0);
        const id1 = createExtension(m1, pub, first.name, null, 'ext_1');
        const id2 = createExtension(m1, extSch, second.name, second.default_version, 'ext_2');
        setComment(m1, id1, 'extension comment');
        expect(validate(m1)).toEqual([]);

        const r1 = await verify(db(), m0, m1);
        expect(r1.upDiff).toEqual([]);
        expect(r1.downDiff).toEqual([]);
        expect(r1.readback?.up.total).toBe(0);
        expect(r1.readback?.down.total).toBe(0);

        // 2) 删除其中一个扩展并清除另一个注释
        const m2 = clonePlain(m1);
        dropExtension(m2, id2);
        setComment(m2, id1, null);
        expect(validate(m2)).toEqual([]);

        const r2 = await verify(db(), m1, m2);
        expect(r2.upDiff).toEqual([]);
        expect(r2.downDiff).toEqual([]);
        expect(r2.readback?.up.total).toBe(0);
        expect(r2.readback?.down.total).toBe(0);

        // 3) 原始 SQL CREATE EXTENSION 导入不锁定 version（为 null），且对不同 extVersion 快照零差异
        await resetShadow(db());
        await db().exec(`CREATE SCHEMA public; CREATE EXTENSION ${first.name} WITH SCHEMA public;`);
        const pgEng = getEngine('pg');
        const rawSnap = await pgEng.readSnapshot(db());
        const snapPayload = rawSnap.payload as Snapshot;
        expect(snapPayload.extensions[first.name]?.extVersion).toBe(first.default_version);
        const rawImported = pgEng.importSnapshot(rawSnap);
        const impExt = Object.values(rawImported.objects).find(
          (o): o is Extension => o.kind === 'extension' && o.name === first.name,
        )!;
        expect(impExt.version).toBeNull();
        // 模拟目标库运行不同扩展版本（如 0.1），未锁版本模型仍零差异
        const otherVerSnap: Snapshot = {
          ...snapPayload,
          extensions: {
            ...snapPayload.extensions,
            [first.name]: { ...snapPayload.extensions[first.name]!, extVersion: '0.1' },
          },
        };
        expect(diffAgainst(otherVerSnap, rawImported).total).toBe(0);

        // 4) B2：dropExtension + createExtension 同名扩展配对（同 schema / 跨 schema / 锁定版本）真实 PG 18 双向零差异
        const baseExt = emptyModel('pg');
        const sPub = createSchema(baseExt, 'public', 's_pub');
        const sAlt = createSchema(baseExt, 'alt_ext', 's_alt');
        const oldId = createExtension(baseExt, sPub, first.name, null, 'ext_orig');

        // 4a) 同 schema 重建 → 0 SQL、0 差异
        const mSame = clonePlain(baseExt);
        dropExtension(mSame, oldId);
        createExtension(mSame, sPub, first.name, null, 'ext_same');
        const rSame = await verify(db(), baseExt, mSame);
        expect(rSame.up).toEqual([]);
        expect(rSame.down).toEqual([]);
        expect(rSame.upDiff).toEqual([]);
        expect(rSame.downDiff).toEqual([]);
        expect(rSame.readback?.up.total).toBe(0);
        expect(rSame.readback?.down.total).toBe(0);

        // 4b) 换 schema 重建 → ALTER EXTENSION ... SET SCHEMA ...，双向零差异
        const mOtherSch = clonePlain(baseExt);
        dropExtension(mOtherSch, oldId);
        createExtension(mOtherSch, sAlt, first.name, null, 'ext_moved');
        const rMoved = await verify(db(), baseExt, mOtherSch);
        expect(rMoved.up.map((s) => s.sql)).toEqual([`ALTER EXTENSION ${first.name} SET SCHEMA alt_ext`]);
        expect(rMoved.down.map((s) => s.sql)).toEqual([`ALTER EXTENSION ${first.name} SET SCHEMA public`]);
        expect(rMoved.upDiff).toEqual([]);
        expect(rMoved.downDiff).toEqual([]);
        expect(rMoved.readback?.up.total).toBe(0);
        expect(rMoved.readback?.down.total).toBe(0);

        // 4c) 同 schema 锁定当前默认版本 → ALTER EXTENSION ... UPDATE TO '...'（反向取消锁定 0 SQL），双向零差异
        const mPinned = clonePlain(baseExt);
        dropExtension(mPinned, oldId);
        createExtension(mPinned, sPub, first.name, first.default_version, 'ext_pinned');
        const rPinned = await verify(db(), baseExt, mPinned);
        expect(rPinned.up.map((s) => s.sql)).toEqual([
          `ALTER EXTENSION ${first.name} UPDATE TO '${first.default_version}'`,
        ]);
        expect(rPinned.down).toEqual([]);
        expect(rPinned.upDiff).toEqual([]);
        expect(rPinned.downDiff).toEqual([]);
        expect(rPinned.readback?.up.total).toBe(0);
        expect(rPinned.readback?.down.total).toBe(0);

        // 5) R2-2：真实跨版本升级（找一个有旧版→默认版升级路径的扩展，如 citext 1.6 → 1.8）
        const upgradeRows = await db().query<{ source: string; target: string }>(
          `SELECT source, target FROM pg_extension_update_paths($1)
            WHERE target = $2 AND source <> target AND path IS NOT NULL
            ORDER BY source DESC LIMIT 1`,
          [first.name, first.default_version],
        );
        if (upgradeRows.length > 0) {
          const oldVer = upgradeRows[0]!.source;
          const newVer = upgradeRows[0]!.target;
          const mOldPin = emptyModel('pg');
          const sp = createSchema(mOldPin, 'public', 'sp_ver');
          const extId = createExtension(mOldPin, sp, first.name, oldVer, 'ext_ver');

          const mNewPin = clonePlain(mOldPin);
          (mNewPin.objects[extId] as Extension).version = newVer;
          // 直接锁定版本→锁定版本在规划期明确拦截（PG 扩展无降级路径）
          expect(() => plan(mOldPin, mNewPin)).toThrow(PlanError);

          // 按提示分两步：先取消锁定（oldVer → null），再锁定新版本（null → newVer），两步 verify 均双向零差异
          const mUnpin = clonePlain(mOldPin);
          (mUnpin.objects[extId] as Extension).version = null;
          const rStep1 = await verify(db(), mOldPin, mUnpin);
          expect(rStep1.up).toEqual([]);
          expect(rStep1.upDiff).toEqual([]);
          expect(rStep1.downDiff).toEqual([]);
          expect(rStep1.readback?.up.total).toBe(0);
          expect(rStep1.readback?.down.total).toBe(0);

          const rStep2 = await verify(db(), mUnpin, mNewPin);
          expect(rStep2.up.map((s) => s.sql)).toEqual([
            `ALTER EXTENSION ${first.name} UPDATE TO '${newVer}'`,
          ]);
          expect(rStep2.down).toEqual([]);
          expect(rStep2.upDiff).toEqual([]);
          expect(rStep2.downDiff).toEqual([]);
          expect(rStep2.readback?.up.total).toBe(0);
          expect(rStep2.readback?.down.total).toBe(0);

          // 在真实安装 oldVer 的库上验证 diffAgainst 产出 UPDATE TO，且依次执行两步后实装版本升至 newVer
          await resetShadow(db());
          await db().exec(
            `CREATE SCHEMA public; CREATE EXTENSION ${first.name} WITH SCHEMA public VERSION '${oldVer}';`,
          );
          const liveOldSnap = await pgEng.readSnapshot(db());
          const drift = diffAgainst(liveOldSnap.payload as Snapshot, mNewPin);
          expect(drift.total).toBe(1);
          expect(drift.items[0]!.sql).toBe(`ALTER EXTENSION ${first.name} UPDATE TO '${newVer}'`);
          for (const st of [...rStep1.up, ...rStep2.up]) {
            await db().exec(st.sql);
          }
          const upgradedSnap = (await pgEng.readSnapshot(db())).payload as Snapshot;
          expect(upgradedSnap.extensions[first.name]?.extVersion).toBe(newVer);
        }
      }, 120_000);

      test('PG Enum：setEnumValues（重排、删未使用值、替换值）含依赖列/CHECK/DEFAULT/VIEW 双向零差异，且分区键/早期不透明对象仍抛 PlanError', async () => {
        // 先在真实 PG 中创建基线（含 VIEW 与规范 CHECK/DEFAULT），再导入获得真实引擎规范化模型
        await resetShadow(db());
        await db().exec(`
        CREATE SCHEMA public;
        CREATE TYPE public.order_status AS ENUM ('draft', 'open', 'paused', 'closed');
        CREATE TABLE public.orders (
          id bigint PRIMARY KEY,
          status public.order_status NOT NULL DEFAULT 'open'::public.order_status,
          CONSTRAINT ck_status_valid CHECK (status <> 'closed'::public.order_status)
        );
        CREATE VIEW public.open_orders AS
          SELECT id, status FROM public.orders WHERE status = 'open'::public.order_status;
      `);
        const pgEng = getEngine('pg');
        const snap0 = await pgEng.readSnapshot(db());
        const m0 = pgEng.importSnapshot(snap0);
        const enumObj = Object.values(m0.objects).find(
          (o) => o.kind === 'enum' && o.name === 'order_status',
        )!;
        expect(enumObj).toBeDefined();

        // 1) 重排 + 删除未被引用的 'paused' 并新增 'pending'
        const m1 = clonePlain(m0);
        setEnumValues(m1, enumObj.id, ['open', 'pending', 'draft', 'closed']);
        expect(validate(m1)).toEqual([]);
        const r1 = await verify(db(), m0, m1);
        expect(r1.upDiff).toEqual([]);
        expect(r1.downDiff).toEqual([]);
        expect(r1.readback?.up.total).toBe(0);
        expect(r1.readback?.down.total).toBe(0);

        // 2) 分区键使用枚举时重建仍报 PlanError
        const mp0 = emptyModel('pg');
        const ps = createSchema(mp0, 'public', 'ps');
        const pe = createEnum(mp0, ps, 'tier', ['a', 'b'], 'pe');
        const pt = createTable(mp0, ps, 'events', 'pt');
        const pc = addColumn(mp0, pt, { id: 'pc', name: 'tier', type: '', typeRef: pe, notNull: true });
        setPartitionBy(mp0, pt, {
          strategy: 'list',
          keys: [{ column: pc, expr: null, opclass: null, collation: null }],
        });
        const mp1 = clonePlain(mp0);
        setEnumValues(mp1, pe, ['b', 'a']);
        expect(() => plan(mp0, mp1)).toThrow(PlanError);

        // 3) 早期不透明对象（domain）依赖枚举时重建仍报 PlanError
        await resetShadow(db());
        await db().exec(`
        CREATE SCHEMA public;
        CREATE TYPE public.mood AS ENUM ('happy', 'sad');
        CREATE DOMAIN public.pos_mood AS public.mood;
      `);
        const snapDom = await pgEng.readSnapshot(db());
        const md0 = pgEng.importSnapshot(snapDom);
        const moodId = Object.values(md0.objects).find((o) => o.kind === 'enum' && o.name === 'mood')!.id;
        const md1 = clonePlain(md0);
        setEnumValues(md1, moodId, ['sad', 'happy']);
        expect(() => plan(md0, md1)).toThrow(PlanError);
      }, 120_000);

      test('PG moveToSchema：普通表（PK/UQ/CHECK/FK/INDEX/IDENTITY/SERIAL）、分区表+子分区、独立序列、枚举+视图与同名互换双向零差异', async () => {
        // 1) 普通表（含 PK/UQ/CHECK/FK/INDEX/IDENTITY/SERIAL）、独立序列（{ nextval }）与枚举
        const m0 = emptyModel('pg');
        const pub = createSchema(m0, 'public', 's_pub');
        const app = createSchema(m0, 'app', 's_app');
        const refTbl = createTable(m0, pub, 'customers', 't_cust');
        const custId = addColumn(m0, refTbl, { id: 'c_cid', name: 'id', type: 'bigint', notNull: true });
        addPrimaryKey(m0, refTbl, [custId], 'pk_cust');

        const seq = createSequence(m0, pub, 'invoice_no_seq', { type: 'bigint', start: '100' }, 'q_inv');
        const en = createEnum(m0, pub, 'inv_state', ['draft', 'paid'], 'e_inv');

        const tbl = createTable(m0, pub, 'invoices', 't_inv');
        const idCol = addColumn(m0, tbl, { id: 'c_id', name: 'id', type: 'serial' });
        const identCol = addColumn(m0, tbl, {
          id: 'c_ident',
          name: 'ext_id',
          type: 'bigint',
          identity: { always: false },
        });
        const custFkCol = addColumn(m0, tbl, {
          id: 'c_cust',
          name: 'customer_id',
          type: 'bigint',
          notNull: true,
        });
        const numCol = addColumn(m0, tbl, {
          id: 'c_num',
          name: 'invoice_no',
          type: 'bigint',
          notNull: true,
          default: { nextval: seq },
        });
        addColumn(m0, tbl, { id: 'c_st', name: 'state', type: '', typeRef: en, notNull: true });
        addPrimaryKey(m0, tbl, [idCol], 'pk_inv');
        addUnique(m0, tbl, [identCol], false, 'uq_inv_ident');
        addCheck(m0, tbl, '(invoice_no > 0)', 'ck_inv_num');
        addForeignKey(m0, tbl, [custFkCol], refTbl, [custId], {}, 'fk_inv_cust');
        addIndex(m0, tbl, [{ column: numCol }], {}, 'ix_inv_num');

        // 分区父表 + 分区子表
        const partParent = createTable(m0, pub, 'logs', 't_logs');
        const logDt = addColumn(m0, partParent, { id: 'c_dt', name: 'dt', type: 'integer', notNull: true });
        addPrimaryKey(m0, partParent, [logDt], 'pk_logs');
        setPartitionBy(m0, partParent, {
          strategy: 'range',
          keys: [{ column: logDt, expr: null, opclass: null, collation: null }],
        });
        const partChild = createPartition(
          m0,
          partParent,
          'logs_2026',
          'FOR VALUES FROM (202601) TO (202701)',
          't_logs_2026',
        );

        const m1 = clonePlain(m0);
        const billing = createSchema(m1, 'billing', 's_bill');
        moveToSchema(m1, tbl, billing);
        moveToSchema(m1, seq, app);
        moveToSchema(m1, en, app);
        moveToSchema(m1, partParent, app);
        moveToSchema(m1, partChild, billing);
        expect(validate(m1)).toEqual([]);

        const r1 = await verify(db(), m0, m1);
        expect(r1.upDiff).toEqual([]);
        expect(r1.downDiff).toEqual([]);
        expect(r1.readback?.up.total).toBe(0);
        expect(r1.readback?.down.total).toBe(0);

        // 2) 枚举被 CHECK / DEFAULT / VIEW 引用时的跨 schema 移动（导入真实规范化模型后移动）
        await resetShadow(db());
        await db().exec(`
        CREATE SCHEMA public;
        CREATE SCHEMA domain_ns;
        CREATE TYPE public.priority AS ENUM ('low', 'high');
        CREATE TABLE public.tasks (
          id int PRIMARY KEY,
          prio public.priority NOT NULL DEFAULT 'low'::public.priority,
          CONSTRAINT ck_prio CHECK (prio IN ('low'::public.priority, 'high'::public.priority))
        );
        CREATE VIEW public.high_tasks AS
          SELECT id FROM public.tasks WHERE prio = 'high'::public.priority;
      `);
        const pgEng = getEngine('pg');
        const snapEnum = await pgEng.readSnapshot(db());
        const me0 = pgEng.importSnapshot(snapEnum);
        const prioId = Object.values(me0.objects).find((o) => o.kind === 'enum' && o.name === 'priority')!.id;
        const domainSchId = Object.values(me0.objects).find(
          (o) => o.kind === 'schema' && o.name === 'domain_ns',
        )!.id;
        const me1 = clonePlain(me0);
        moveToSchema(me1, prioId, domainSchId);
        expect(validate(me1)).toEqual([]);

        const rEnum = await verify(db(), me0, me1);
        expect(rEnum.upDiff).toEqual([]);
        expect(rEnum.downDiff).toEqual([]);
        expect(rEnum.readback?.up.total).toBe(0);
        expect(rEnum.readback?.down.total).toBe(0);

        // 3) 跨 schema 同名表互换（s1.items <-> s2.items）
        const ms0 = emptyModel('pg');
        const sA = createSchema(ms0, 'sa', 's_a');
        const sB = createSchema(ms0, 'sb', 's_b');
        const tA = createTable(ms0, sA, 'items', 't_a');
        const cA = addColumn(ms0, tA, { id: 'c_a', name: 'id', type: 'integer', notNull: true });
        addPrimaryKey(ms0, tA, [cA], 'pk_a');
        const tB = createTable(ms0, sB, 'items', 't_b');
        const cB = addColumn(ms0, tB, { id: 'c_b', name: 'id', type: 'integer', notNull: true });
        addPrimaryKey(ms0, tB, [cB], 'pk_b');
        const ms1 = clonePlain(ms0);
        (ms1.objects[tA] as { parent: string }).parent = sB;
        (ms1.objects[tB] as { parent: string }).parent = sA;
        expect(validate(ms1)).toEqual([]);

        const rSwap = await verify(db(), ms0, ms1);
        expect(rSwap.upDiff).toEqual([]);
        expect(rSwap.downDiff).toEqual([]);
        expect(rSwap.readback?.up.total).toBe(0);
        expect(rSwap.readback?.down.total).toBe(0);

        // 验证快照读回确含 extVersion 字段不会破坏空扩展
        expect((snapEnum.payload as Snapshot).extensions).toBeDefined();
      }, 120_000);
    },
  );

  describe(`SQL Server (${MSSQL_VERSION}) 真实引擎闭环（Multi-Schema / moveToSchema）`, () => {
    let adminUrl: string | null = null;
    beforeAll(async () => {
      adminUrl = await getMssqlAdminUrl();
    }, 240_000);

    test(`SQL Server ${MSSQL_VERSION}：createSchema / renameSchema / dropSchema 与跨 schema moveToSchema（表+PK/FK/INDEX/DEFAULT/CHECK、序列 { nextval }、同名互换）双向零差异`, async (ctx) => {
      if (!adminUrl) {
        ctx.skip();
        return;
      }
      const testDb = await createTestMssqlDb('ver_schema_objs_mssql');
      try {
        // 1) createSchema + 表（PK/FK/INDEX/DEFAULT/CHECK）与序列（{ nextval }）跨 schema 移动
        const m0 = emptyModel('mssql');
        const dbo = createSchema(m0, 'dbo', 's_dbo');
        const refT = createTable(m0, dbo, 'accounts', 't_acc');
        const accId = addColumn(m0, refT, { id: 'c_acc', name: 'id', type: 'bigint', notNull: true });
        addPrimaryKey(m0, refT, [accId], 'pk_acc');

        const seq = createSequence(m0, dbo, 'seq_order_no', { type: 'bigint', start: '100' }, 'q_ord');
        const ordT = createTable(m0, dbo, 'orders', 't_ord');
        const ordId = addColumn(m0, ordT, { id: 'c_oid', name: 'id', type: 'bigint', notNull: true });
        const ordAcc = addColumn(m0, ordT, {
          id: 'c_oacc',
          name: 'account_id',
          type: 'bigint',
          notNull: true,
        });
        const ordNo = addColumn(m0, ordT, { id: 'c_ono', name: 'order_no', type: 'bigint', notNull: true });
        addColumn(m0, ordT, {
          id: 'c_oamt',
          name: 'amount',
          type: 'int',
          notNull: true,
          default: { expr: '((0))' },
        });
        setDefault(m0, ordNo, { nextval: seq });
        addPrimaryKey(m0, ordT, [ordId], 'pk_ord');
        addForeignKey(m0, ordT, [ordAcc], refT, [accId], {}, 'fk_ord_acc');
        addIndex(m0, ordT, [{ column: ordNo }], {}, 'ix_ord_no');
        addCheck(m0, ordT, '([amount]>=(0))', 'ck_ord_amt');

        const m1 = clonePlain(m0);
        const sales = createSchema(m1, 'sales', 's_sales');
        const ops = createSchema(m1, 'ops', 's_ops');
        moveToSchema(m1, ordT, sales);
        moveToSchema(m1, seq, ops);
        expect(validate(m1)).toEqual([]);

        const r1 = await verify(testDb.db, m0, m1);
        expect(r1.upDiff).toEqual([]);
        expect(r1.downDiff).toEqual([]);
        expect(r1.readback?.up.total).toBe(0);
        expect(r1.readback?.down.total).toBe(0);

        // 2) renameSchema + dropSchema
        const m2 = clonePlain(m1);
        renameSchema(m2, sales, 'commerce');
        moveToSchema(m2, seq, dbo);
        dropSchema(m2, ops);
        expect(validate(m2)).toEqual([]);

        const r2 = await verify(testDb.db, m1, m2);
        expect(r2.upDiff).toEqual([]);
        expect(r2.downDiff).toEqual([]);
        expect(r2.readback?.up.total).toBe(0);
        expect(r2.readback?.down.total).toBe(0);

        // 3) 跨 schema 同名表互换（s1.items <-> s2.items）
        const sw0 = emptyModel('mssql');
        createSchema(sw0, 'dbo', 's_dbo');
        const s1 = createSchema(sw0, 's1', 's_1');
        const s2 = createSchema(sw0, 's2', 's_2');
        const t1 = createTable(sw0, s1, 'items', 't_1');
        const c1 = addColumn(sw0, t1, { id: 'c_1', name: 'id', type: 'int', notNull: true });
        addPrimaryKey(sw0, t1, [c1], 'pk_1');
        const t2 = createTable(sw0, s2, 'items', 't_2');
        const c2 = addColumn(sw0, t2, { id: 'c_2', name: 'id', type: 'int', notNull: true });
        addPrimaryKey(sw0, t2, [c2], 'pk_2');

        const sw1 = clonePlain(sw0);
        (sw1.objects[t1] as { parent: string }).parent = s2;
        (sw1.objects[t2] as { parent: string }).parent = s1;
        expect(validate(sw1)).toEqual([]);

        const rSwap = await verify(testDb.db, sw0, sw1);
        expect(rSwap.upDiff).toEqual([]);
        expect(rSwap.downDiff).toEqual([]);
        expect(rSwap.readback?.up.total).toBe(0);
        expect(rSwap.readback?.down.total).toBe(0);
      } finally {
        await testDb.close();
      }
    }, 120_000);
  });
});
