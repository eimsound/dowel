// MSSQL fast-check 随机闭环验证（支持 MSSQL_VERSION=2019|2022|2025）：
// 覆盖多 schema、建删改表/列、带名 DEFAULT 约束、计算列、外键、CHECK、CLUSTERED & filtered & INCLUDE 索引、
// 序列、MS_Description 注释、verifyScripts 冻结脚本闭环及执行器端到端闭环。
import * as E from '@dowel/core';
import { emptyBase, emptyModel, plan, validate } from '@dowel/core';
import { getEngine, stepsChecksum, toScriptSteps } from '@dowel/engines';
import { type ChainVersion, checkDrift, diffAgainst, execute, markApplied } from '@dowel/executor';
import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';

import { createTestMssqlDb, getMssqlAdminUrl, MSSQL_VERSION } from '../../../test/mssql.ts';
import { analyze, buildTarget, runSteps, verify, verifyPassed, verifyScripts } from '../src/index.ts';
import {
  buildMssqlPair,
  makeMssqlPrng,
  mutateMssqlSequenceOptions,
  randomMssqlSeqOptions,
} from './mssql-gen.ts';

describe(`MSSQL (${MSSQL_VERSION}) fast-check random roundtrip`, () => {
  let adminUrl: string | null = null;

  beforeAll(async () => {
    adminUrl = await getMssqlAdminUrl();
  }, 120_000);

  it('verifies up/down closure and frozen verifyScripts over random MSSQL schema transitions', async () => {
    if (!adminUrl) return;
    const shadow = await createTestMssqlDb('mssql_rnd');
    let totalSteps = 0;
    let alterSeqSteps = 0;
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 1, max: 1_000_000 }),
          fc.integer({ min: 3, max: 8 }),
          fc.integer({ min: 2, max: 6 }),
          async (seed, initOps, diffOps) => {
            const { from, to } = buildMssqlPair(seed, initOps, diffOps);
            expect(validate(from)).toEqual([]);
            expect(validate(to)).toEqual([]);

            const res = await verify(shadow.db, from, to);
            expect(res.upDiff).toEqual([]);
            expect(res.downDiff).toEqual([]);
            totalSteps += res.up.length;

            for (const step of [...res.up, ...res.down]) {
              if (step.kind === 'alterSequence') {
                expect(step.sql).not.toMatch(/\bRESTART\b/i);
                alterSeqSteps += 1;
              }
            }

            const upSeqIds = new Set(E.all(to, 'sequence').map((q) => q.id));
            const downSeqIds = new Set(E.all(from, 'sequence').map((q) => q.id));
            const assertNoSeqReadbackDiff = (
              items: { kind: string; target: string }[] | undefined,
              seqIds: Set<string>,
            ) => {
              for (const item of items ?? []) {
                expect(item.kind).not.toBe('unresolvable');
                expect(item.kind.toLowerCase()).not.toContain('sequence');
                expect(seqIds.has(item.target)).toBe(false);
              }
            };
            assertNoSeqReadbackDiff(res.readback?.up.items, upSeqIds);
            assertNoSeqReadbackDiff(res.readback?.down.items, downSeqIds);

            const upFrozen = toScriptSteps(res.up, 'mssql');
            const downFrozen = toScriptSteps(res.down, 'mssql');
            const frozenRes = await verifyScripts(shadow.db, from, to, upFrozen, downFrozen);
            expect(frozenRes.upDiff).toEqual([]);
            expect(frozenRes.downDiff).toEqual([]);
            assertNoSeqReadbackDiff(frozenRes.readback?.up.items, upSeqIds);
            assertNoSeqReadbackDiff(frozenRes.readback?.down.items, downSeqIds);
          },
        ),
        { numRuns: 25, seed: 20261121 },
      );
      expect(totalSteps).toBeGreaterThan(20);
      expect(alterSeqSteps).toBeGreaterThan(0);
    } finally {
      await shadow.close();
    }
  }, 240_000);

  it('executes, rolls back, re-executes, detects drift, and marks versions end-to-end on MSSQL', async () => {
    if (!adminUrl) return;
    const { from: m1, to: m2 } = buildMssqlPair(98765, 6, 5);
    const m0 = emptyBase(m1, null);

    const up1 = toScriptSteps(plan(m0, m1), 'mssql');
    const down1 = toScriptSteps(plan(m1, m0), 'mssql');
    const up2 = toScriptSteps(plan(m1, m2), 'mssql');
    const down2 = toScriptSteps(plan(m2, m1), 'mssql');

    const chain: ChainVersion[] = [
      {
        id: 'ver-1',
        number: 1,
        parentId: null,
        name: 'initial',
        model: m1,
        upSteps: up1,
        downSteps: down1,
        checksum: stepsChecksum(up1, down1),
        verified: true,
        publishedAt: new Date().toISOString(),
        publishedBy: 'tester',
        scope: null,
      },
      {
        id: 'ver-2',
        number: 2,
        parentId: 'ver-1',
        name: 'evolve',
        model: m2,
        upSteps: up2,
        downSteps: down2,
        checksum: stepsChecksum(up2, down2),
        verified: true,
        publishedAt: new Date().toISOString(),
        publishedBy: 'tester',
        scope: null,
      },
    ];

    const shadow = await createTestMssqlDb('mssql_risk');
    try {
      const risks = await analyze(shadow.db, m1, plan(m1, m2));
      expect(risks).toHaveLength(up2.length);
    } finally {
      await shadow.close();
    }

    const target = await createTestMssqlDb('mssql_exec_e2e');
    try {
      const rUp = await execute({
        db: target.db,
        dialect: 'mssql',
        projectId: 'proj-mssql',
        projectName: 'MSSQL App',
        instanceId: 'inst-1',
        chain,
        to: 'ver-2',
        executedBy: 'u1',
      });
      expect(rUp.current).toBe('ver-2');
      expect(rUp.ran).toHaveLength(2);

      expect(await checkDrift({ db: target.db, dialect: 'mssql', projectId: 'proj-mssql', chain })).toEqual({
        status: 'ok',
        version: 'ver-2',
      });

      const rDown = await execute({
        db: target.db,
        dialect: 'mssql',
        projectId: 'proj-mssql',
        projectName: 'MSSQL App',
        instanceId: 'inst-1',
        chain,
        to: 'ver-1',
        direction: 'down',
        executedBy: 'u1',
      });
      expect(rDown.current).toBe('ver-1');

      const rUpAgain = await execute({
        db: target.db,
        dialect: 'mssql',
        projectId: 'proj-mssql',
        projectName: 'MSSQL App',
        instanceId: 'inst-1',
        chain,
        to: 'ver-2',
        executedBy: 'u1',
      });
      expect(rUpAgain.current).toBe('ver-2');

      // 人为制造漂移
      await target.db.exec('CREATE TABLE [dbo].[rogue_table] ([x] int NOT NULL PRIMARY KEY)');
      const drifted = await checkDrift({ db: target.db, dialect: 'mssql', projectId: 'proj-mssql', chain });
      expect(drifted.status).toBe('drifted');

      await target.db.exec('DROP TABLE [dbo].[rogue_table]');
      for (const s of down2) await target.db.exec(s.sql);

      const marked = await markApplied({
        db: target.db,
        dialect: 'mssql',
        projectId: 'proj-mssql',
        projectName: 'MSSQL App',
        instanceId: 'inst-1',
        chain,
        to: 'ver-1',
        executedBy: 'u1',
      });
      expect(marked.plan.direction).toBe('backward');
      expect(marked.runId).not.toBeNull();
    } finally {
      await target.close();
    }
  }, 180_000);

  it('supports SQL Server 2025 native json and vector(n) roundtrip when MSSQL_VERSION=2025', async () => {
    if (!adminUrl || MSSQL_VERSION !== '2025') return;
    const shadow = await createTestMssqlDb('mssql_2025');
    try {
      const m0 = emptyModel('mssql');
      const dbo = E.createSchema(m0, 'dbo');
      const t = E.createTable(m0, dbo, 'docs');
      const id = E.addColumn(m0, t, { name: 'id', type: 'int', notNull: true });
      E.addPrimaryKey(m0, t, [id]);

      const m1 = structuredClone(m0);
      E.addColumn(m1, t, { name: 'meta', type: 'json' });
      E.addColumn(m1, t, { name: 'embedding', type: 'vector(3)' });

      const res = await verify(shadow.db, m0, m1);
      expect(res.upDiff).toEqual([]);
      expect(res.downDiff).toEqual([]);
    } finally {
      await shadow.close();
    }
  }, 120_000);

  it('alters sequence non-start options without RESTART, preserves live current_value, and passes strict readback', async () => {
    if (!adminUrl) return;
    const shadow = await createTestMssqlDb('mssql_seq_alter');
    try {
      const makeSeq = (id: string, opts: Partial<E.SequenceOptions>): E.Model => {
        const m = emptyModel('mssql');
        const dbo = E.createSchema(m, 'dbo', 's-dbo');
        E.createSequence(m, dbo, 'order_seq', opts, id);
        expect(validate(m)).toEqual([]);
        return m;
      };
      const cloneWithOpts = (m: E.Model, id: string, patch: Partial<E.SequenceOptions>): E.Model => {
        const next = structuredClone(m);
        Object.assign((next.objects[id] as E.Sequence).options, patch);
        expect(validate(next)).toEqual([]);
        return next;
      };

      const m0 = makeSeq('q-order', {
        type: 'bigint',
        start: '100',
        increment: '1',
        min: '10',
        max: '10000',
        cache: '1',
        cycle: false,
      });
      const m1 = cloneWithOpts(m0, 'q-order', {
        increment: '5',
        min: '50',
        max: '50000',
        cache: '20',
        cycle: true,
      });
      const m2 = cloneWithOpts(m1, 'q-order', {
        min: null,
        max: null,
        cache: '0',
      });

      // 1. 实测运行态计数器保留：先推进序列，再执行非 start 修改
      await buildTarget(shadow.db, m0);
      for (const expected of ['100', '101', '102']) {
        const [row] = await shadow.db.query<{ v: string }>(
          `SELECT CAST(NEXT VALUE FOR [dbo].[order_seq] AS nvarchar(64)) AS v`,
        );
        expect(row?.v).toBe(expected);
      }

      const up01 = plan(m0, m1);
      expect(up01.map((s) => s.kind)).toEqual(['alterSequence']);
      expect(up01[0]!.sql).not.toMatch(/\bRESTART\b/i);
      await runSteps(shadow.db, up01, 'mssql');

      const [catRow] = await shadow.db.query<{ startVal: string; currentVal: string }>(
        `SELECT CAST(q.start_value AS nvarchar(64)) AS startVal,
                CAST(q.current_value AS nvarchar(64)) AS currentVal
           FROM sys.sequences q
           JOIN sys.schemas s ON s.schema_id = q.schema_id
          WHERE s.name = N'dbo' AND q.name = N'order_seq'`,
      );
      expect(catRow?.startVal).toBe('100');
      expect(catRow?.currentVal).toBe('102');

      const [nextAfter01] = await shadow.db.query<{ v: string }>(
        `SELECT CAST(NEXT VALUE FOR [dbo].[order_seq] AS nvarchar(64)) AS v`,
      );
      expect(nextAfter01?.v).toBe('107');

      const engine = getEngine('mssql');
      expect(diffAgainst(await engine.readSnapshot(shadow.db), m1).total).toBe(0);

      const up12 = plan(m1, m2);
      expect(up12.map((s) => s.kind)).toEqual(['alterSequence']);
      expect(up12[0]!.sql).not.toMatch(/\bRESTART\b/i);
      expect(up12[0]!.sql).not.toMatch(/\bDROP\s+SEQUENCE\b/i);
      await runSteps(shadow.db, up12, 'mssql');

      const [nextAfter12] = await shadow.db.query<{ v: string }>(
        `SELECT CAST(NEXT VALUE FOR [dbo].[order_seq] AS nvarchar(64)) AS v`,
      );
      expect(nextAfter12?.v).toBe('112');
      expect(diffAgainst(await engine.readSnapshot(shadow.db), m2).total).toBe(0);

      // 2. 严格双向闭环验证（含放宽边界时显式保留原 start 与冗余 start ↔ null 等价）
      const mMinDef = makeSeq('q-order', { type: 'integer', min: '10', start: null, cache: '1' });
      const mMinWideKeepStart = cloneWithOpts(mMinDef, 'q-order', {
        min: null,
        start: '10',
        cache: '10',
      });
      const mRedundantStart = makeSeq('q-order', { type: 'integer', min: '10', start: '10', cache: '1' });
      const mNullStartCache = cloneWithOpts(mRedundantStart, 'q-order', {
        start: null,
        cache: '20',
      });

      for (const [a, b] of [
        [m0, m1],
        [m1, m2],
        [mMinDef, mMinWideKeepStart],
        [mRedundantStart, mNullStartCache],
      ] as const) {
        const res = await verify(shadow.db, a, b);
        expect(verifyPassed(res)).toBe(true);
        for (const s of [...res.up, ...res.down]) {
          expect(s.sql).not.toMatch(/\bRESTART\b/i);
        }
      }

      // 3. 随机生成 15 组合法序列选项修改，真实执行并校验严格读回零差异
      const seqRand = makeMssqlPrng(20261130);
      let checkedRandomAlters = 0;
      for (let i = 0; i < 15; i++) {
        const initOpts = randomMssqlSeqOptions(seqRand);
        const mFrom = makeSeq('q-rnd', initOpts);
        const mTo = structuredClone(mFrom);
        const tgtSeq = mTo.objects['q-rnd'] as E.Sequence;
        const mutCount = 1 + Math.floor(seqRand() * 3);
        let mutated = false;
        for (let k = 0; k < mutCount; k++) {
          const nextOpts = mutateMssqlSequenceOptions(tgtSeq.options, seqRand);
          if (nextOpts) {
            tgtSeq.options = nextOpts;
            mutated = true;
          }
        }
        expect(validate(mTo)).toEqual([]);
        const res = await verify(shadow.db, mFrom, mTo);
        expect(verifyPassed(res)).toBe(true);
        for (const s of [...res.up, ...res.down]) {
          expect(s.sql).not.toMatch(/\bRESTART\b/i);
          if (s.kind === 'alterSequence') checkedRandomAlters += 1;
        }
        if (mutated && res.up.length > 0) {
          expect(res.up.some((s) => s.kind === 'alterSequence')).toBe(true);
        }
      }
      expect(checkedRandomAlters).toBeGreaterThan(0);
    } finally {
      await shadow.close();
    }
  }, 120_000);
});
