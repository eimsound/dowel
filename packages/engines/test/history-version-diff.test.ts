import { addColumn, createSchema, createTable, emptyModel, type VersionEngineDiff } from '@dowel/core';
import { describe, expect, test } from 'vitest';

import { getEngine, openSqliteDb, stepsChecksum } from '../src/index.ts';

describe('目标库历史表 engine_version 与 version_diff（ADR 02 第 2 节）', () => {
  test('SQLite dowel_versions 读写 engine_version 与 version_diff，format_version 保持为 1 且 model 保持基准模型', async () => {
    const handle = openSqliteDb(':memory:');
    try {
      const history = getEngine('sqlite').history;
      await history.ensureHistory(handle.db);
      expect(await history.readHistoryFormat(handle.db)).toBe(1);

      const m = emptyModel('sqlite');
      createSchema(m, 'main', 's-main');
      const t = createTable(m, 's-main', 'users', 't-users');
      addColumn(m, t, { name: 'id', type: 'INTEGER', notNull: true, id: 'c-id' });

      const diff: VersionEngineDiff = {
        patch: {
          'c-id': { set: { comment: 'engine-specific' } },
        },
      };

      const emptySum = stepsChecksum([], []);
      await history.recordVersion(handle.db, {
        projectId: 'p1',
        versionId: 'v1',
        number: 1,
        parentId: null,
        name: 'init',
        model: m,
        upSteps: [],
        downSteps: [],
        checksum: emptySum,
        fingerprint: 'fp-1',
        publishedAt: '2026-01-01T00:00:00.000Z',
        publishedBy: null,
        scope: null,
        engineVersion: '3.46.1',
        versionDiff: diff,
      });

      await history.recordVersion(handle.db, {
        projectId: 'p1',
        versionId: 'v2',
        number: 2,
        parentId: 'v1',
        name: 'second',
        model: m,
        upSteps: [],
        downSteps: [],
        checksum: emptySum,
        fingerprint: 'fp-2',
        publishedAt: '2026-01-02T00:00:00.000Z',
        publishedBy: null,
        scope: null,
        engineVersion: '3.46.1',
        versionDiff: null,
      });

      const rows = (await history.readHistory(handle.db, 'p1')).versions;
      expect(rows).toHaveLength(2);
      expect(rows[0]!.model).toEqual(m);
      expect(rows[0]!.engineVersion).toBe('3.46.1');
      expect(rows[0]!.versionDiff).toEqual(diff);
      expect(rows[1]!.engineVersion).toBe('3.46.1');
      expect(rows[1]!.versionDiff).toBeNull();
    } finally {
      handle.close();
    }
  });
});
