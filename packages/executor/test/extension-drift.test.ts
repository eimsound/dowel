// PG 扩展版本导入、漂移检测与首次运行分类测试（Issue #226 Round 2 B1）。零数据库。
import { createExtension, createSchema, emptyBase, emptyModel, type Extension, validate } from '@dowel/core';
import { importSnapshot, type Snapshot } from '@dowel/engines';
import { describe, expect, test } from 'vitest';

import { type ChainVersion, classifyFirstRun, diffAgainst } from '../src/index.ts';

const chainVersion = (model: ChainVersion['model']): ChainVersion => ({
  id: 'v1',
  number: 1,
  parentId: null,
  name: 'v1',
  model,
  upSteps: [],
  downSteps: [],
  checksum: 'c',
  verified: true,
  publishedAt: '2026-01-01T00:00:00Z',
  publishedBy: null,
  scope: null,
});

const pgExtSnapshot = (extVersion: string | null): Snapshot => ({
  version: 180000,
  schemas: { public: { comment: null } },
  extensions: {
    citext: {
      schema: 'public',
      extVersion,
      comment: null,
    },
  },
  opaques: {},
  enums: {},
  sequences: {},
  tables: {},
});

describe('PG Extension 导入与版本漂移检测（B1）', () => {
  test('importSnapshot 不锁定扩展版本（version 为 null），同时快照保留 extVersion', () => {
    const snap = pgExtSnapshot('1.8');
    expect(snap.extensions.citext!.extVersion).toBe('1.8');

    const imported = importSnapshot(snap);
    expect(validate(imported)).toEqual([]);
    const ext = Object.values(imported.objects).find((o): o is Extension => o.kind === 'extension');
    expect(ext).toBeDefined();
    expect(ext!.name).toBe('citext');
    expect(ext!.version).toBeNull();
  });

  test('未锁定版本的模型（version: null）对任意已安装目标版本（1.4 / 1.8）均零差异、无漂移', () => {
    const model = emptyModel('pg');
    const pub = createSchema(model, 'public', 's_pub');
    createExtension(model, pub, 'citext', null, 'ext_citext');
    expect(validate(model)).toEqual([]);

    for (const installed of ['1.4', '1.8']) {
      const snap = pgExtSnapshot(installed);
      const diff = diffAgainst(snap, model);
      expect(diff.total).toBe(0);
      expect(diff.items).toEqual([]);

      const firstRun = classifyFirstRun(snap, chainVersion(model), emptyBase(model, null));
      expect(firstRun.kind).toBe('baseline');
      expect(firstRun.diff.total).toBe(0);
    }
  });

  test('显式锁定版本的模型（version: 1.8）匹配同版本零差异，对旧版本（1.4）检出 UPDATE TO 漂移', () => {
    const model = emptyModel('pg');
    const pub = createSchema(model, 'public', 's_pub');
    createExtension(model, pub, 'citext', '1.8', 'ext_citext');
    expect(validate(model)).toEqual([]);

    const sameSnap = pgExtSnapshot('1.8');
    expect(diffAgainst(sameSnap, model).total).toBe(0);
    expect(classifyFirstRun(sameSnap, chainVersion(model), emptyBase(model, null)).kind).toBe('baseline');

    const olderSnap = pgExtSnapshot('1.4');
    const olderDiff = diffAgainst(olderSnap, model);
    expect(olderDiff.total).toBe(1);
    expect(olderDiff.items[0]!.sql).toBe(`ALTER EXTENSION citext UPDATE TO '1.8'`);

    const olderFirstRun = classifyFirstRun(olderSnap, chainVersion(model), emptyBase(model, null));
    expect(olderFirstRun.kind).toBe('drift');
    expect(olderFirstRun.diff.total).toBe(1);
  });
});
