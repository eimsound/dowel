// mssql-gen 序列选项生成与变异的快速纯单测（不依赖 Docker / Testcontainers）。
import * as E from '@dowel/core';
import { emptyBase, PlanError, plan, validate } from '@dowel/core';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  buildMssqlPair,
  isSafeMssqlSeqTransition,
  isValidMssqlSeqOptions,
  makeMssqlPrng,
  mutateMssqlSequenceOptions,
  randomMssqlSeqOptions,
} from './mssql-gen.ts';

describe('mssql-gen sequence option mutation invariants', () => {
  it('maintains valid bidirectional MSSQL plans with zero PlanError and zero RESTART over 400 random pairs', () => {
    const r = makeMssqlPrng(20261130);
    let alterSeqCount = 0;

    for (let i = 0; i < 400; i++) {
      const seed = Math.floor(r() * 1_000_000) + 1;
      const initOps = 3 + Math.floor(r() * 6);
      const diffOps = 2 + Math.floor(r() * 5);
      const { from, to } = buildMssqlPair(seed, initOps, diffOps);

      expect(validate(from)).toEqual([]);
      expect(validate(to)).toEqual([]);

      for (const s of [...E.all(from, 'sequence'), ...E.all(to, 'sequence')]) {
        expect(isValidMssqlSeqOptions(s.options)).toBe(true);
      }

      for (const toSeq of E.all(to, 'sequence')) {
        const fromObj = from.objects[toSeq.id];
        if (fromObj?.kind === 'sequence') {
          expect(fromObj.options.type).toBe(toSeq.options.type);
          expect(isSafeMssqlSeqTransition(fromObj.options, toSeq.options)).toBe(true);
        }
      }

      const up = plan(from, to);
      const down = plan(to, from);
      for (const step of [...up, ...down]) {
        if (step.kind === 'alterSequence') {
          expect(step.sql).not.toMatch(/\bRESTART\b/i);
          alterSeqCount += 1;
        }
      }
    }

    expect(alterSeqCount).toBeGreaterThan(20);
  });

  it('matches mssql-random.test.ts deterministic seeds and produces alterSequence steps with zero PlanError', () => {
    const samples = fc.sample(
      fc.tuple(
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.integer({ min: 3, max: 8 }),
        fc.integer({ min: 2, max: 6 }),
      ),
      { numRuns: 25, seed: 20261121 },
    );

    let totalSteps = 0;
    let alterSeqSteps = 0;
    for (const [seed, initOps, diffOps] of samples) {
      const { from, to } = buildMssqlPair(seed, initOps, diffOps);
      expect(validate(from)).toEqual([]);
      expect(validate(to)).toEqual([]);
      const up = plan(from, to);
      const down = plan(to, from);
      totalSteps += up.length;
      for (const step of [...up, ...down]) {
        if (step.kind === 'alterSequence') {
          expect(step.sql).not.toMatch(/\bRESTART\b/i);
          alterSeqSteps += 1;
        }
      }
    }

    expect(totalSteps).toBeGreaterThan(20);
    expect(alterSeqSteps).toBeGreaterThan(0);

    const { from: m1, to: m2 } = buildMssqlPair(98765, 6, 5);
    expect(validate(m1)).toEqual([]);
    expect(validate(m2)).toEqual([]);
    const m0 = emptyBase(m1, null);
    const up01 = plan(m0, m1);
    const down01 = plan(m1, m0);
    const up12 = plan(m1, m2);
    const down12 = plan(m2, m1);
    expect(up12.length).toBeGreaterThan(0);
    expect(down12.length).toBeGreaterThan(0);
    for (const step of [...up01, ...down01, ...up12, ...down12]) {
      if (step.kind === 'alterSequence') {
        expect(step.sql).not.toMatch(/\bRESTART\b/i);
      }
    }
  });

  it('covers all sequence types, cache modes, cycle, increment sign/magnitude, bounds, and redundant start', () => {
    const r = makeMssqlPrng(135792468);
    const makeSeqModel = (opts: E.SequenceOptions): E.Model => {
      const m = E.emptyModel('mssql');
      const dbo = E.createSchema(m, 'dbo', 's-dbo');
      E.createSequence(m, dbo, 'rnd_seq', opts, 'q-rnd');
      return m;
    };

    const alterTypes = new Set<E.SequenceOptions['type']>();
    let sawNoCache = false;
    let sawCache1 = false;
    let sawCache10 = false;
    let sawCache50 = false;
    let sawCycle = false;
    let sawNoCycle = false;
    let sawPosInc = false;
    let sawNegInc = false;
    let sawSignFlip = false;
    let sawMinVal = false;
    let sawNoMinVal = false;
    let sawMaxVal = false;
    let sawNoMaxVal = false;
    let sawRedundantZeroSteps = false;
    let sawRedundantWithAlter = false;

    for (let i = 0; i < 300; i++) {
      const initOpts = randomMssqlSeqOptions(r);
      expect(isValidMssqlSeqOptions(initOpts)).toBe(true);
      const from = makeSeqModel(initOpts);
      const to = structuredClone(from);
      const seq = to.objects['q-rnd'] as E.Sequence;

      const stepsCount = 1 + Math.floor(r() * 3);
      for (let k = 0; k < stepsCount; k++) {
        const next = mutateMssqlSequenceOptions(seq.options, r);
        expect(next).not.toBeNull();
        if (next) {
          expect(isSafeMssqlSeqTransition(seq.options, next)).toBe(true);
          seq.options = next;
        }
      }

      expect(isSafeMssqlSeqTransition(initOpts, seq.options)).toBe(true);
      const up = plan(from, to);
      const down = plan(to, from);
      expect(up.some((s) => s.kind === 'dropSequence')).toBe(false);
      expect(down.some((s) => s.kind === 'dropSequence')).toBe(false);

      if (up.length === 0) {
        expect(down).toEqual([]);
        if ((initOpts.start === null) !== (seq.options.start === null)) {
          sawRedundantZeroSteps = true;
        }
      } else {
        expect(up.map((s) => s.kind)).toEqual(['alterSequence']);
        expect(down.map((s) => s.kind)).toEqual(['alterSequence']);
        const sql = up[0]!.sql;
        expect(sql).not.toMatch(/\bRESTART\b/i);
        expect(down[0]!.sql).not.toMatch(/\bRESTART\b/i);

        alterTypes.add(seq.options.type);
        if (sql.includes('NO CACHE')) sawNoCache = true;
        if (/\bCACHE 1\b/.test(sql)) sawCache1 = true;
        if (/\bCACHE 10\b/.test(sql)) sawCache10 = true;
        if (/\bCACHE 50\b/.test(sql)) sawCache50 = true;
        if (/\bNO CYCLE\b/.test(sql)) sawNoCycle = true;
        else if (/\bCYCLE\b/.test(sql)) sawCycle = true;
        if (/INCREMENT BY -\d+/.test(sql)) sawNegInc = true;
        else if (/INCREMENT BY \d+/.test(sql)) sawPosInc = true;
        if (initOpts.increment.startsWith('-') !== seq.options.increment.startsWith('-')) {
          sawSignFlip = true;
        }
        if (sql.includes('NO MINVALUE')) sawNoMinVal = true;
        else if (/MINVALUE [+-]?\d+/.test(sql)) sawMinVal = true;
        if (sql.includes('NO MAXVALUE')) sawNoMaxVal = true;
        else if (/MAXVALUE [+-]?\d+/.test(sql)) sawMaxVal = true;
        if ((initOpts.start === null) !== (seq.options.start === null)) {
          sawRedundantWithAlter = true;
        }
      }
    }

    expect(alterTypes).toEqual(new Set(['smallint', 'integer', 'bigint']));
    expect(sawNoCache).toBe(true);
    expect(sawCache1).toBe(true);
    expect(sawCache10).toBe(true);
    expect(sawCache50).toBe(true);
    expect(sawCycle).toBe(true);
    expect(sawNoCycle).toBe(true);
    expect(sawPosInc).toBe(true);
    expect(sawNegInc).toBe(true);
    expect(sawSignFlip).toBe(true);
    expect(sawMinVal).toBe(true);
    expect(sawNoMinVal).toBe(true);
    expect(sawMaxVal).toBe(true);
    expect(sawNoMaxVal).toBe(true);
    expect(sawRedundantZeroSteps).toBe(true);
    expect(sawRedundantWithAlter).toBe(true);
  });

  it('treats MSSQL sequence type changes as unsafe and verifies planner rejects them with PlanError in both directions', () => {
    const types: E.SequenceOptions['type'][] = ['smallint', 'integer', 'bigint'];
    const makeSeqModel = (opts: E.SequenceOptions): E.Model => {
      const m = E.emptyModel('mssql');
      const dbo = E.createSchema(m, 'dbo', 's-dbo');
      E.createSequence(m, dbo, 'typed_seq', opts, 'q-typed');
      return m;
    };

    for (const fromType of types) {
      for (const toType of types) {
        if (fromType === toType) continue;
        const fromOpts: E.SequenceOptions = {
          type: fromType,
          increment: '1',
          min: null,
          max: null,
          start: '1',
          cache: '1',
          cycle: false,
        };
        const toOpts: E.SequenceOptions = { ...fromOpts, type: toType };
        expect(isSafeMssqlSeqTransition(fromOpts, toOpts)).toBe(false);

        const from = makeSeqModel(fromOpts);
        const to = makeSeqModel(toOpts);
        expect(() => plan(from, to)).toThrow(PlanError);
        expect(() => plan(to, from)).toThrow(PlanError);
      }
    }
  });
});
