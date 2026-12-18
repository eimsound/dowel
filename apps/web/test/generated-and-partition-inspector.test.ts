import type { Me, ProjectInfo, VersionInfo, VersionModel } from '@dowel/api';
import {
  addCheck,
  addColumn,
  addForeignKey,
  addIndex,
  addPrimaryKey,
  addUnique,
  buildModelIndex,
  type Column,
  createPartition,
  createSchema,
  createSequence,
  createTable,
  detachPartition,
  emptyModel,
  type Model,
  renameColumn,
  setColumnExt,
  setMssqlInferredNotNull,
  setNotNull,
  setPartitionBy,
  type Sequence,
  type Table,
} from '@dowel/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, test } from 'vitest';

import { ColumnGeneratedEditor, Inspector } from '../src/components/Inspector.tsx';
import {
  canClearGeneratedColumn,
  canEnableGeneratedColumn,
  canUseVirtualGenerated,
  generatedStoredLabelKey,
} from '../src/generated-column.ts';
import i18n from '../src/i18n.ts';
import { ProjectProvider } from '../src/project.tsx';
import { isPublishedPartitionKeyChanged, publishedPartitionKeyChange } from '../src/published-head.ts';
import { eligibleSequenceOwnerColumns } from '../src/sequence-inspector.ts';
import { Workspace } from '../src/workspace.ts';

afterEach(async () => {
  await i18n.changeLanguage('zh');
});

const makeVersion = (id: string, number: number, overrides: Partial<VersionInfo> = {}): VersionInfo => ({
  id,
  number,
  name: `v${number}`,
  seq: number,
  parentId: null,
  createdAt: '2026-01-01T00:00:00Z',
  createdBy: 'admin',
  verifiedAt: '2026-01-01T00:00:00Z',
  verifiedOn: [],
  edited: false,
  latest: false,
  retiredAt: null,
  retiredBy: null,
  executed: false,
  unretirable: false,
  restoredAt: null,
  ...overrides,
});

const makeProjectCtx = (dialect: ProjectInfo['dialect'], targetPgMajor: number | null = null) => {
  const project: ProjectInfo = {
    id: 'proj-insp',
    name: 'Insp',
    slug: 'insp',
    dialect,
    role: 'admin',
    branch: 'main',
    group: { id: 'g1', slug: 'g1', name: 'G1' },
    defaultRole: null,
    groupDefaultRole: 'viewer',
    groupRole: 'admin',
    schemas: null,
    targetPgMajor,
    envPgMajors: [],
  };
  const me: Me = {
    id: 'u1',
    username: 'admin',
    name: 'Admin',
    email: null,
    role: 'admin',
    status: 'active',
    createdAt: '2026-01-01T00:00:00Z',
    lastLoginAt: null,
    hasPassword: true,
    mustChangePassword: false,
  };
  return { pid: project.id, project, me };
};

describe('生成列 / 计算列 Inspector 辅助与组件渲染（#189）', () => {
  test('四方言存储模式标签与互斥守卫完整覆盖', () => {
    expect(generatedStoredLabelKey('pg')).toBe('insp.generatedStored');
    expect(generatedStoredLabelKey('mysql')).toBe('insp.generatedStored');
    expect(generatedStoredLabelKey('sqlite')).toBe('insp.generatedStored');
    expect(generatedStoredLabelKey('mssql')).toBe('insp.generatedPersisted');

    // PG：普通列允许，default / identity / 分区键阻止；PG < 18 阻止 VIRTUAL，PG >= 18 或 null 允许
    const pg = emptyModel('pg');
    const pub = createSchema(pg, 'public', 's1');
    const pt = createTable(pg, pub, 'orders', 't1');
    const cPlain = addColumn(pg, pt, { id: 'c_plain', name: 'plain', type: 'integer' });
    const cDef = addColumn(pg, pt, { id: 'c_def', name: 'def', type: 'integer', default: { expr: '0' } });
    const cId = addColumn(pg, pt, {
      id: 'c_id',
      name: 'id',
      type: 'bigint',
      identity: { always: false },
    });

    expect(canEnableGeneratedColumn(pg, pg.objects[cPlain] as Column, false)).toEqual({
      allowed: true,
      reasonKey: null,
    });
    expect(canEnableGeneratedColumn(pg, pg.objects[cPlain] as Column, true)).toEqual({
      allowed: false,
      reasonKey: 'insp.generatedBlockedPartKey',
    });
    expect(canEnableGeneratedColumn(pg, pg.objects[cDef] as Column, false).reasonKey).toBe(
      'insp.generatedBlockedDefault',
    );
    expect(canEnableGeneratedColumn(pg, pg.objects[cId] as Column, false).reasonKey).toBe(
      'insp.generatedBlockedIdentity',
    );
    expect(canUseVirtualGenerated(pg, pg.objects[cPlain] as Column, false, 16)).toEqual({
      allowed: false,
      reasonKey: 'insp.generatedVirtualRequiresPg18',
    });
    expect(canUseVirtualGenerated(pg, pg.objects[cPlain] as Column, false, 18).allowed).toBe(true);
    expect(canUseVirtualGenerated(pg, pg.objects[cPlain] as Column, false, null).allowed).toBe(true);

    // MySQL：AUTO_INCREMENT 与 ON UPDATE CURRENT_TIMESTAMP 阻止
    const my = emptyModel('mysql');
    const ds = createSchema(my, 'default', 'sm');
    const mt = createTable(my, ds, 'items', 'tm');
    const mAi = addColumn(my, mt, {
      id: 'm_ai',
      name: 'id',
      type: 'int',
      notNull: true,
      ext: { mysql: { autoIncrement: true } },
    });
    const mTs = addColumn(my, mt, {
      id: 'm_ts',
      name: 'updated_at',
      type: 'timestamp',
      ext: { mysql: { onUpdateCurrentTimestamp: true } },
    });
    expect(canEnableGeneratedColumn(my, my.objects[mAi] as Column, false).reasonKey).toBe(
      'insp.generatedBlockedAutoincrement',
    );
    expect(canEnableGeneratedColumn(my, my.objects[mTs] as Column, false).reasonKey).toBe(
      'insp.generatedBlockedOnUpdate',
    );

    // SQLite：AUTOINCREMENT 阻止
    const sq = emptyModel('sqlite');
    const main = createSchema(sq, 'main', 'ss');
    const st = createTable(sq, main, 'notes', 'ts');
    const sId = addColumn(sq, st, { id: 's_id', name: 'id', type: 'INTEGER' });
    addPrimaryKey(sq, st, [sId]);
    setColumnExt(sq, sId, { sqlite: { autoincrement: true } });
    expect(canEnableGeneratedColumn(sq, sq.objects[sId] as Column, false).reasonKey).toBe(
      'insp.generatedBlockedAutoincrement',
    );

    // MSSQL：IDENTITY / SPARSE / ROWGUIDCOL 阻止；NOT NULL / PK 阻止 VIRTUAL；仅推断非空主键阻止取消生成列
    const ms = emptyModel('mssql');
    const dbo = createSchema(ms, 'dbo', 'sd');
    const mst = createTable(ms, dbo, 'calc', 'td');
    const msId = addColumn(ms, mst, {
      id: 'ms_id',
      name: 'id',
      type: 'int',
      notNull: true,
      ext: { mssql: { identity: { seed: '1', increment: '1' } } },
    });
    const msSp = addColumn(ms, mst, {
      id: 'ms_sp',
      name: 'sp',
      type: 'int',
      ext: { mssql: { sparse: true } },
    });
    const msRg = addColumn(ms, mst, {
      id: 'ms_rg',
      name: 'rg',
      type: 'uniqueidentifier',
      ext: { mssql: { rowguidcol: true } },
    });
    const msGen = addColumn(ms, mst, {
      id: 'ms_g',
      name: 'g',
      type: 'int',
      generated: { expr: 'id * 2', stored: true },
    });
    expect(canEnableGeneratedColumn(ms, ms.objects[msId] as Column, false).reasonKey).toBe(
      'insp.generatedBlockedIdentity',
    );
    expect(canEnableGeneratedColumn(ms, ms.objects[msSp] as Column, false).reasonKey).toBe(
      'insp.generatedBlockedSparse',
    );
    expect(canEnableGeneratedColumn(ms, ms.objects[msRg] as Column, false).reasonKey).toBe(
      'insp.generatedBlockedRowguidcol',
    );
    expect(canUseVirtualGenerated(ms, ms.objects[msGen] as Column, false, null).allowed).toBe(true);
    setMssqlInferredNotNull(ms.objects[msGen] as Column, true);
    addPrimaryKey(ms, mst, [msGen]);
    expect(canUseVirtualGenerated(ms, ms.objects[msGen] as Column, true, null).reasonKey).toBe(
      'insp.generatedMssqlVirtualNotNull',
    );
    setNotNull(ms, msGen, false);
    expect(canClearGeneratedColumn(ms, ms.objects[msGen] as Column, true).reasonKey).toBe(
      'insp.generatedClearPkNotNull',
    );
  });

  test('ColumnGeneratedEditor 渲染可编辑表达式、方言存储模式切换、PG<18 警示与只读锁定', async () => {
    const renderEditor = (opts: {
      model: Model;
      column: Column;
      isPk?: boolean;
      targetPgMajor?: number | null;
      readOnly?: boolean;
      drafting?: boolean;
    }) => {
      const ws = new Workspace('proj-gen');
      return renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(ColumnGeneratedEditor, {
            ws,
            model: opts.model,
            column: opts.column,
            tableIds: [opts.column.parent, opts.column.id],
            isPk: opts.isPk ?? false,
            targetPgMajor: opts.targetPgMajor ?? null,
            readOnly: opts.readOnly ?? false,
            drafting: opts.drafting ?? false,
            draftExpr: '',
            draftStored: true,
            draftErr: null,
            onChangeDraftExpr: () => {},
            onChangeDraftStored: () => {},
            onCancelDraft: () => {},
            onCommitDraft: () => {},
          }),
        ),
      );
    };

    // PG 16 下 VIRTUAL 生成列：展示表达式输入框、STORED/VIRTUAL 切换与 PG 18 提示
    const pg = emptyModel('pg');
    const pub = createSchema(pg, 'public', 's1');
    const pt = createTable(pg, pub, 'orders', 't1');
    addColumn(pg, pt, { id: 'c_a', name: 'a', type: 'integer' });
    const cPg = addColumn(pg, pt, {
      id: 'c_g',
      name: 'g',
      type: 'integer',
      generated: { expr: 'a * 2', stored: false },
    });
    const pg16Html = renderEditor({
      model: pg,
      column: pg.objects[cPg] as Column,
      targetPgMajor: 16,
    });
    expect(pg16Html).toContain('value="a * 2"');
    expect(pg16Html).toContain('STORED');
    expect(pg16Html).toContain('VIRTUAL');
    expect(pg16Html).toContain(i18n.t('insp.generatedVirtualRequiresPg18', { target: 16 }));

    // MSSQL：使用 PERSISTED 而非 STORED；显式 NOT NULL 时禁用 VIRTUAL
    const ms = emptyModel('mssql');
    const dbo = createSchema(ms, 'dbo', 'sd');
    const mt = createTable(ms, dbo, 'calc', 'td');
    addColumn(ms, mt, { id: 'ma', name: 'a', type: 'int', notNull: true });
    const cMs = addColumn(ms, mt, {
      id: 'mg',
      name: 'g',
      type: 'int',
      notNull: true,
      generated: { expr: 'a * 2', stored: true },
    });
    const msHtml = renderEditor({ model: ms, column: ms.objects[cMs] as Column });
    expect(msHtml).toContain('PERSISTED');
    expect(msHtml).not.toContain('>STORED<');
    expect(msHtml).toContain('disabled=""');

    // 只读成员：全部交互控件禁用
    const roHtml = renderEditor({ model: pg, column: pg.objects[cPg] as Column, readOnly: true });
    expect(roHtml).toContain('name="generatedToggle_c_g"');
    expect(roHtml).toContain('name="generatedExpr_c_g"');
    expect(roHtml.match(/disabled=""/g)?.length).toBeGreaterThanOrEqual(4);

    // i18n 中英文覆盖 hist.op.setGenerated
    expect(i18n.t('hist.op.setGenerated')).toBe('修改生成列');
    await i18n.changeLanguage('en');
    expect(i18n.t('hist.op.setGenerated')).toBe('Edit generated column');
  });
});

describe('已发布分区表分区键变更提前警告（#149）', () => {
  const makePartitionedModel = () => {
    const m = emptyModel('pg');
    const pub = createSchema(m, 'public', 's1');
    const t = createTable(m, pub, 'events', 't_events');
    const cAt = addColumn(m, t, { id: 'c_at', name: 'created_at', type: 'timestamptz', notNull: true });
    const cTenant = addColumn(m, t, { id: 'c_tenant', name: 'tenant_id', type: 'integer', notNull: true });
    const cCode = addColumn(m, t, { id: 'c_code', name: 'code', type: 'text', notNull: true });
    setPartitionBy(m, t, {
      strategy: 'range',
      keys: [{ column: cAt, expr: null, opclass: null, collation: null }],
    });
    return { m, pub, t, cAt, cTenant, cCode };
  };

  const renderTableInspector = (opts: {
    model: Model;
    tableId: string;
    versions: VersionInfo[];
    publishedTableIds?: string[];
    versionModels?: Record<string, Model>;
  }): string => {
    const ctx = makeProjectCtx('pg');
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
    });
    qc.setQueryData<VersionInfo[]>(['versions', ctx.pid], opts.versions);
    const versionCount = opts.versions.length;
    const latestId = opts.versions.find((v) => v.latest)?.id;
    if (versionCount > 0) {
      qc.setQueryData<Set<string>>(
        ['published-tables', ctx.pid, latestId, versionCount],
        new Set(opts.publishedTableIds ?? []),
      );
    }
    for (const [vid, verModel] of Object.entries(opts.versionModels ?? {})) {
      qc.setQueryData<VersionModel<Model>>(['version-model', ctx.pid, vid], { id: vid, model: verModel });
    }
    const ws = new Workspace(ctx.pid);
    try {
      return renderToStaticMarkup(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(
            ProjectProvider,
            { value: ctx },
            createElement(
              I18nextProvider,
              { i18n },
              createElement(Inspector, {
                selected: opts.tableId,
                ws,
                model: opts.model,
                modelIndex: buildModelIndex(opts.model),
                readOnly: false,
                onSelect: () => {},
              }),
            ),
          ),
        ),
      );
    } finally {
      qc.clear();
    }
  };

  test('纯函数 publishedPartitionKeyChange 准确识别策略/键变更与普通表互转，且对列改名与未发布表零误报', () => {
    const { m: published, t, cAt, cTenant, cCode } = makePartitionedModel();

    // 1. 未变更 → null
    expect(
      publishedPartitionKeyChange(published, structuredClone(published), published.objects[t] as Table),
    ).toBeNull();

    // 2. 仅重命名分区键列（直接列键与表达式键）→ null（无误报）
    const renamedDirect = structuredClone(published);
    renameColumn(renamedDirect, cAt, 'occurred_at');
    expect(
      publishedPartitionKeyChange(published, renamedDirect, renamedDirect.objects[t] as Table),
    ).toBeNull();

    const exprPub = structuredClone(published);
    setPartitionBy(exprPub, t, {
      strategy: 'list',
      keys: [{ column: null, expr: 'lower(code)', opclass: null, collation: null }],
    });
    const exprRenamed = structuredClone(exprPub);
    renameColumn(exprRenamed, cCode, 'sku');
    expect(publishedPartitionKeyChange(exprPub, exprRenamed, exprRenamed.objects[t] as Table)).toBeNull();

    // 3. 修改表达式内容 → key_or_strategy_changed
    const exprChanged = structuredClone(exprPub);
    setPartitionBy(exprChanged, t, {
      strategy: 'list',
      keys: [{ column: null, expr: 'upper(code)', opclass: null, collation: null }],
    });
    expect(publishedPartitionKeyChange(exprPub, exprChanged, exprChanged.objects[t] as Table)).toBe(
      'key_or_strategy_changed',
    );

    // 4. 修改分区键列 / 策略 / 增减键 / 修改 opclass → key_or_strategy_changed
    const colChanged = structuredClone(published);
    setPartitionBy(colChanged, t, {
      strategy: 'range',
      keys: [{ column: cTenant, expr: null, opclass: null, collation: null }],
    });
    expect(isPublishedPartitionKeyChanged(published, colChanged, colChanged.objects[t] as Table)).toBe(true);

    const strategyChanged = structuredClone(published);
    setPartitionBy(strategyChanged, t, {
      strategy: 'hash',
      keys: [{ column: cAt, expr: null, opclass: null, collation: null }],
    });
    expect(publishedPartitionKeyChange(published, strategyChanged, strategyChanged.objects[t] as Table)).toBe(
      'key_or_strategy_changed',
    );

    const addedKey = structuredClone(published);
    setPartitionBy(addedKey, t, {
      strategy: 'range',
      keys: [
        { column: cAt, expr: null, opclass: null, collation: null },
        { column: cTenant, expr: null, opclass: null, collation: null },
      ],
    });
    expect(publishedPartitionKeyChange(published, addedKey, addedKey.objects[t] as Table)).toBe(
      'key_or_strategy_changed',
    );

    // 5. 已发布分区表取消分区 → partitioning_toggled
    const cleared = structuredClone(published);
    setPartitionBy(cleared, t, null);
    expect(publishedPartitionKeyChange(published, cleared, cleared.objects[t] as Table)).toBe(
      'partitioning_toggled',
    );

    // 6. 未发布表（无已发布基线，或表不在已发布链头中）→ null
    expect(publishedPartitionKeyChange(null, colChanged, colChanged.objects[t] as Table)).toBeNull();
    const withNewTable = structuredClone(published);
    const tNew = createTable(withNewTable, 's1', 'audit_new', 't_new');
    const cNew = addColumn(withNewTable, tNew, { id: 'c_new_at', name: 'at', type: 'timestamptz' });
    setPartitionBy(withNewTable, tNew, {
      strategy: 'range',
      keys: [{ column: cNew, expr: null, opclass: null, collation: null }],
    });
    expect(
      publishedPartitionKeyChange(published, withNewTable, withNewTable.objects[tNew] as Table),
    ).toBeNull();
  });

  test('TableInspector：已发布分区表变更分区键后立即且跨重新挂载持续显示警告，未发布表与仅作废版本零误报', async () => {
    const { m: v1Model, t, cTenant } = makePartitionedModel();
    const draft = structuredClone(v1Model);
    setPartitionBy(draft, t, {
      strategy: 'range',
      keys: [{ column: cTenant, expr: null, opclass: null, collation: null }],
    });

    // 1. 已发布分区表分区键变更：首次渲染与重新挂载（取消选中再选中 / 刷新页面）均显示警告横幅
    const firstHtml = renderTableInspector({
      model: draft,
      tableId: t,
      versions: [makeVersion('v1', 1, { latest: true })],
      publishedTableIds: [t],
      versionModels: { v1: v1Model },
    });
    const remountHtml = renderTableInspector({
      model: draft,
      tableId: t,
      versions: [makeVersion('v1', 1, { latest: true })],
      publishedTableIds: [t],
      versionModels: { v1: v1Model },
    });
    expect(firstHtml).toContain(i18n.t('part.guard.keyChanged'));
    expect(remountHtml).toContain(i18n.t('part.guard.keyChanged'));

    // 英文文案同样正常展示
    await i18n.changeLanguage('en');
    const enHtml = renderTableInspector({
      model: draft,
      tableId: t,
      versions: [makeVersion('v1', 1, { latest: true })],
      publishedTableIds: [t],
      versionModels: { v1: v1Model },
    });
    expect(enHtml).toContain(i18n.t('part.guard.keyChanged'));
    await i18n.changeLanguage('zh');

    // 2. 已发布分区表被取消分区 → 显示普通表与分区表互转警告
    const cleared = structuredClone(v1Model);
    setPartitionBy(cleared, t, null);
    const clearedHtml = renderTableInspector({
      model: cleared,
      tableId: t,
      versions: [makeVersion('v1', 1, { latest: true })],
      publishedTableIds: [t],
      versionModels: { v1: v1Model },
    });
    expect(clearedHtml).toContain(i18n.t('part.guard.toggled'));

    // 3. 发布 v2（或恢复与 v1 一致）后警告自动消除
    const afterPublishHtml = renderTableInspector({
      model: draft,
      tableId: t,
      versions: [
        makeVersion('v2', 2, { parentId: 'v1', latest: true }),
        makeVersion('v1', 1, { latest: false }),
      ],
      publishedTableIds: [t],
      versionModels: { v1: v1Model, v2: draft },
    });
    expect(afterPublishHtml).not.toContain(i18n.t('part.guard.keyChanged'));

    // 4. 无已发布版本 → 零警告
    const noVersionsHtml = renderTableInspector({
      model: draft,
      tableId: t,
      versions: [],
    });
    expect(noVersionsHtml).not.toContain(i18n.t('part.guard.keyChanged'));

    // 5. 仅存在已作废版本 → 零警告
    const retiredOnlyHtml = renderTableInspector({
      model: draft,
      tableId: t,
      versions: [makeVersion('v1', 1, { retiredAt: '2026-01-02T00:00:00Z', latest: false })],
      publishedTableIds: [],
      versionModels: { v1: v1Model },
    });
    expect(retiredOnlyHtml).not.toContain(i18n.t('part.guard.keyChanged'));

    // 6. 项目已有 v1，但该分区表是新建未发布表 → 零警告
    const draftWithNew = structuredClone(v1Model);
    const tNew = createTable(draftWithNew, 's1', 'metrics_new', 't_metrics_new');
    const cTs = addColumn(draftWithNew, tNew, { id: 'c_ts', name: 'ts', type: 'timestamptz' });
    setPartitionBy(draftWithNew, tNew, {
      strategy: 'range',
      keys: [{ column: cTs, expr: null, opclass: null, collation: null }],
    });
    const newTableHtml = renderTableInspector({
      model: draftWithNew,
      tableId: tNew,
      versions: [makeVersion('v1', 1, { latest: true })],
      publishedTableIds: [t],
      versionModels: { v1: v1Model },
    });
    expect(newTableHtml).not.toContain(i18n.t('part.guard.keyChanged'));
    expect(newTableHtml).not.toContain(i18n.t('part.guard.toggled'));
  });

  test('已发布子分区脱离后重命名分区键列（或先改名再脱离、表达式分区键）不误报，真正换键时准确警告（Finding 5）', () => {
    // 构造已发布多级分区表：root (RANGE created_at) -> sub (LIST region)
    const makePublished = (exprKey = false) => {
      const m = emptyModel('pg');
      const s = createSchema(m, 'public', 's1');
      const root = createTable(m, s, 'events', 't_root');
      const cCreated = addColumn(m, root, {
        id: 'c_created',
        name: 'created_at',
        type: 'date',
        notNull: true,
      });
      const cRegion = addColumn(m, root, { id: 'c_region', name: 'region', type: 'text', notNull: true });
      const cOther = addColumn(m, root, { id: 'c_other', name: 'other', type: 'text', notNull: true });
      setPartitionBy(m, root, {
        strategy: 'range',
        keys: [{ column: cCreated, expr: null, opclass: null, collation: null }],
      });
      const sub = createPartition(
        m,
        root,
        'events_2026',
        "FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')",
        't_sub',
      );
      setPartitionBy(m, sub, {
        strategy: 'list',
        keys: exprKey
          ? [{ column: null, expr: 'lower(region)', opclass: null, collation: null }]
          : [{ column: cRegion, expr: null, opclass: null, collation: null }],
      });
      return { m, root, sub, cRegion, cOther };
    };

    // (a) 已发布子分区脱离 + 重命名其分区键列 → 不误报
    {
      const { m: pub, sub } = makePublished(false);
      const cur = structuredClone(pub);
      detachPartition(cur, sub);
      const detRegion = Object.values(cur.objects).find(
        (o): o is Column => o.kind === 'column' && o.parent === sub && o.name === 'region',
      )!;
      renameColumn(cur, detRegion.id, 'area');
      expect(publishedPartitionKeyChange(pub, cur, cur.objects[sub] as Table)).toBeNull();
    }

    // (b) 先在根表重命名分区键列 + 再脱离已发布子分区 → 不误报
    {
      const { m: pub, sub, cRegion } = makePublished(false);
      const cur = structuredClone(pub);
      renameColumn(cur, cRegion, 'area');
      detachPartition(cur, sub);
      expect(publishedPartitionKeyChange(pub, cur, cur.objects[sub] as Table)).toBeNull();
    }

    // (c) 表达式分区键的已发布子分区脱离后重命名被引用的列 → 不误报
    {
      const { m: pub, sub } = makePublished(true);
      const cur = structuredClone(pub);
      detachPartition(cur, sub);
      const detRegion = Object.values(cur.objects).find(
        (o): o is Column => o.kind === 'column' && o.parent === sub && o.name === 'region',
      )!;
      renameColumn(cur, detRegion.id, 'area');
      expect(publishedPartitionKeyChange(pub, cur, cur.objects[sub] as Table)).toBeNull();
    }

    // (d) 脱离后的已发布子分区真正把分区键换成了另一列 → 准确警告
    {
      const { m: pub, sub } = makePublished(false);
      const cur = structuredClone(pub);
      detachPartition(cur, sub);
      const detOther = Object.values(cur.objects).find(
        (o): o is Column => o.kind === 'column' && o.parent === sub && o.name === 'other',
      )!;
      setPartitionBy(cur, sub, {
        strategy: 'list',
        keys: [{ column: detOther.id, expr: null, opclass: null, collation: null }],
      });
      expect(publishedPartitionKeyChange(pub, cur, cur.objects[sub] as Table)).toBe(
        'key_or_strategy_changed',
      );
      expect(isPublishedPartitionKeyChanged(pub, cur, cur.objects[sub] as Table)).toBe(true);
    }
  });

  test('Web 生成列守卫与序列归属列候选与四方言真实引擎规则对齐（Finding 2 & 4）', () => {
    // SQLite：PK 列禁生成列；最后 1 个非生成列禁生成列
    const sq = emptyModel('sqlite');
    const ss = createSchema(sq, 'main', 'ss');
    const st = createTable(sq, ss, 't', 'ts');
    const sa = addColumn(sq, st, { id: 'sa', name: 'a', type: 'INTEGER', notNull: true });
    const sb = addColumn(sq, st, { id: 'sb', name: 'b', type: 'INTEGER' });
    addPrimaryKey(sq, st, [sa]);
    expect(canEnableGeneratedColumn(sq, sq.objects[sa] as Column, false).reasonKey).toBe(
      'insp.generatedBlockedSqlitePk',
    );
    expect(canEnableGeneratedColumn(sq, sq.objects[sb] as Column, false).allowed).toBe(true);

    const sq2 = emptyModel('sqlite');
    const ss2 = createSchema(sq2, 'main', 'ss2');
    const st2 = createTable(sq2, ss2, 't2', 'ts2');
    const sOnly = addColumn(sq2, st2, { id: 's_only', name: 'a', type: 'INTEGER' });
    addColumn(sq2, st2, {
      id: 's_g',
      name: 'g',
      type: 'INTEGER',
      generated: { expr: '1 + 1', stored: true },
    });
    expect(canEnableGeneratedColumn(sq2, sq2.objects[sOnly] as Column, false).reasonKey).toBe(
      'insp.generatedBlockedSqliteOnlyGenerated',
    );

    // PG：被其他生成列引用的列禁生成列；UNIQUE/INDEX/FK 列禁 VIRTUAL；序列归属列排除生成列
    const pg = emptyModel('pg');
    const ps = createSchema(pg, 'public', 'ps');
    const pp = createTable(pg, ps, 'p', 'tp');
    const ppid = addColumn(pg, pp, { id: 'pp_id', name: 'id', type: 'integer', notNull: true });
    addPrimaryKey(pg, pp, [ppid]);
    const pt = createTable(pg, ps, 'c', 'tc');
    const pa = addColumn(pg, pt, { id: 'pa', name: 'a', type: 'integer', notNull: true });
    const pb = addColumn(pg, pt, { id: 'pb', name: 'b', type: 'integer', notNull: true });
    const pgCol = addColumn(pg, pt, {
      id: 'pg_col',
      name: 'g',
      type: 'integer',
      notNull: true,
      generated: { expr: 'a + 1', stored: true },
    });
    addUnique(pg, pt, [pgCol]);
    addIndex(pg, pt, [{ column: pb }]);
    addForeignKey(pg, pt, [pb], pp, [ppid], { onUpdate: 'cascade' });
    const seqId = createSequence(pg, ps, 'my_seq', {}, 'seq_1');

    expect(canEnableGeneratedColumn(pg, pg.objects[pa] as Column, false).reasonKey).toBe(
      'insp.generatedBlockedReferencedByGenerated',
    );
    expect(canEnableGeneratedColumn(pg, pg.objects[pb] as Column, false).reasonKey).toBe(
      'insp.generatedBlockedFkAction',
    );
    expect(canUseVirtualGenerated(pg, pg.objects[pgCol] as Column, false, 18).reasonKey).toBe(
      'insp.generatedBlockedPgVirtualConstraint',
    );
    const ownerIds = eligibleSequenceOwnerColumns(pg, pg.objects[seqId] as Sequence).map((o) => o.id);
    expect(ownerIds).toContain(pa);
    expect(ownerIds).not.toContain(pgCol);

    // MSSQL：带 CHECK 约束的列禁非 PERSISTED
    const ms = emptyModel('mssql');
    const msS = createSchema(ms, 'dbo', 'ms_s');
    const msT = createTable(ms, msS, 't', 'ms_t');
    addColumn(ms, msT, { id: 'ma', name: 'a', type: 'int', notNull: true });
    const mg = addColumn(ms, msT, {
      id: 'mg',
      name: 'g',
      type: 'int',
      generated: { expr: '[a] + 1', stored: true },
    });
    addCheck(ms, msT, '[g] > 0');
    expect(canUseVirtualGenerated(ms, ms.objects[mg] as Column, false, null).reasonKey).toBe(
      'insp.generatedBlockedMssqlVirtualConstraint',
    );
  });
});
