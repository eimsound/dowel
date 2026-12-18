// 闭环验证的读回核对与每版本读回真相（ADR 07 第 7 节）：
// - 外部影子库方言（PG / MySQL / SQL Server）：闭环一致即通过，差异采集为相对基准模型的增量 VersionEngineDiff；
//   effectiveModel(to, diff) 与真实读回完全一致（零 readbackDiff），规范形式产生 null（稀疏不存行）。
// - SQLite：单内置引擎继续严格零差异读回核对，未规范化写法仍被拒绝（readback_mismatch）。
// 没有对应数据库时跳过（本地 DOWEL_TEST_PG/MYSQL/MSSQL=skip）。
import {
  addCheck,
  addColumn,
  createSchema,
  createTable,
  type Dialect,
  effectiveModel,
  emptyModel,
  inspectVersionEngineDiff,
  type Model,
} from '@dowel/core';
import { type Db, getEngine, openSqliteDb } from '@dowel/engines';
import { importLive, readbackDiff } from '@dowel/executor';
import { describe, expect, test } from 'vitest';

import { createTestMssqlDb, getMssqlAdminUrl } from '../../../test/mssql.ts';
import { useMysqlTestDb } from '../../../test/mysql.ts';
import { PG_URL, useTestDb } from '../../../test/pg.ts';
import { build, verify, verifyPassed } from '../src/index.ts';

const SCHEMA: Record<Exclude<Dialect, 'sqlite'>, string> = { pg: 'public', mysql: 'default', mssql: 'dbo' };

/** from：只有 schema；to：一张带 CHECK 的表，CHECK 写的是原文 */
const pair = (dialect: Exclude<Dialect, 'sqlite'>, rawCheck: string): { from: Model; to: Model } => {
  const from = emptyModel(dialect);
  createSchema(from, SCHEMA[dialect], 's');
  const to = structuredClone(from);
  const t = createTable(to, 's', 'items', 't-items');
  addColumn(to, t, { name: 'id', type: dialect === 'mssql' ? 'int' : 'integer', notNull: true, id: 'c-id' });
  addColumn(to, t, { name: 'qty', type: dialect === 'mssql' ? 'int' : 'integer', id: 'c-qty' });
  addCheck(to, t, rawCheck, 'k-qty');
  return { from, to };
};

/** 在影子库里建一遍再读回：数据库的写法，沿用原来的 ID（发布时 flush 写回的就是这个） */
const canonical = async (db: Db, m: Model): Promise<Model> => {
  await build(db, m);
  return importLive(await getEngine(m.dialect).readSnapshot(db), m);
};

const expectRawCapturesDiffAndCanonicalIsNull = async (db: Db, dialect: Exclude<Dialect, 'sqlite'>) => {
  const raw = 'qty>0';
  const { from, to } = pair(dialect, raw);
  const r = await verify(db, from, to);
  // ADR 07 第 7 节：外部影子库方言闭环一致即通过，同时采集增量读回差异
  expect(verifyPassed(r)).toBe(true);
  expect(r.upDiff).toEqual([]);
  expect(r.downDiff).toEqual([]);
  expect(r.versionDiffs?.up).not.toBeNull();
  expect(r.versionDiffs?.down).toBeNull();

  const inspected = inspectVersionEngineDiff(to, r.versionDiffs!.up);
  const check = inspected.items.find((d) => d.property === 'expr');
  expect(check, JSON.stringify(inspected.items)).toBeDefined();
  expect(check!.baseValue).toBe(raw);
  expect(check!.actualValue).not.toBe(raw);

  // effectiveModel(to, diff) 与真实数据库读回零差异
  const eff = effectiveModel(to, r.versionDiffs!.up);
  await build(db, to);
  const snap = await getEngine(dialect).readSnapshot(db);
  expect(readbackDiff(snap, eff).total).toBe(0);

  // 模型换成规范形式后：验证通过且增量差异为 null（稀疏存储不落盘）
  const fixed = await canonical(db, to);
  expect((Object.values(fixed.objects).find((o) => o.kind === 'check') as { expr: string }).expr).toBe(
    check!.actualValue,
  );
  const ok = await verify(db, from, fixed);
  expect(verifyPassed(ok)).toBe(true);
  expect(ok.versionDiffs?.up).toBeNull();
  expect(ok.versionDiffs?.down).toBeNull();
  expect(ok.engineVersion).toMatch(/^\d+\.\d+/);
};

describe('SQLite：严格读回核对保持不变（ADR 07 第 7 节）', () => {
  test('绕过规范化的原文类型在 SQLite 上仍被读回核对拒绝', async () => {
    const from = emptyModel('sqlite');
    createSchema(from, 'main', 's');
    const to = structuredClone(from);
    const t = createTable(to, 's', 'notes', 't-notes');
    const id = addColumn(to, t, { name: 'id', type: 'INTEGER', notNull: true, id: 'c-id' });
    (to.objects[id] as { type: string }).type = 'integer';
    const handle = openSqliteDb(':memory:');
    try {
      const r = await verify(handle.db, from, to);
      expect(verifyPassed(r)).toBe(false);
      expect(r.upDiff).toEqual([]);
      expect(r.downDiff).toEqual([]);
      expect(r.readback?.up.total).toBeGreaterThan(0);
    } finally {
      handle.close();
    }
  });
});

describe.skipIf(!PG_URL)('PG：每版本读回真相（ADR 07 第 7 节）', () => {
  const conn = useTestDb('ver_readback');
  test('原文 CHECK 闭环通过并采集精确增量 diff，规范形式 diff 为 null', async () => {
    await expectRawCapturesDiffAndCanonicalIsNull(conn(), 'pg');
  });
});

describe('MySQL：每版本读回真相（ADR 07 第 7 节）', () => {
  const getDb = useMysqlTestDb('ver_readback');
  test('原文 CHECK 闭环通过并采集精确增量 diff，规范形式 diff 为 null', async () => {
    const handle = getDb();
    if (!handle) return;
    await expectRawCapturesDiffAndCanonicalIsNull(handle.db, 'mysql');
  });
});

describe('SQL Server：每版本读回真相（ADR 07 第 7 节）', () => {
  test('原文 CHECK 闭环通过并采集精确增量 diff，规范形式 diff 为 null', { timeout: 120_000 }, async () => {
    if (!(await getMssqlAdminUrl())) return;
    const shadow = await createTestMssqlDb('ver_readback');
    try {
      await expectRawCapturesDiffAndCanonicalIsNull(shadow.db, 'mssql');
    } finally {
      await shadow.close();
    }
  });
});
