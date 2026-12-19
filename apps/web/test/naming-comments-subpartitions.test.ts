import type { Me, ProjectInfo, VersionInfo, VersionModel } from '@dowel/api';
import {
  addCheck,
  addColumn,
  addIndex,
  addPrimaryKey,
  addUnique,
  buildModelIndex,
  createEnum,
  createPartition,
  createSchema,
  createTable,
  type Dialect,
  emptyModel,
  type Index,
  type Model,
  type PrimaryKey,
  renameKey,
  setComment,
  setPartitionBy,
  type Table,
  type Unique,
} from '@dowel/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, test } from 'vitest';

import { EnumInspector } from '../src/components/EnumInspector.tsx';
import { Inspector } from '../src/components/Inspector.tsx';
import { Sidebar } from '../src/components/Sidebar.tsx';
import i18n from '../src/i18n.ts';
import {
  canEditKeyMeta,
  localizeKeyRenameError,
  normalizeCommentInput,
  validateKeyRename,
} from '../src/key-meta-editor.ts';
import { compatibleAttachTables } from '../src/partition-editor.ts';
import { ProjectProvider } from '../src/project.tsx';
import { Workspace } from '../src/workspace.ts';

afterEach(async () => {
  await i18n.changeLanguage('zh');
});

const makeProjectCtx = (dialect: Dialect) => {
  const project: ProjectInfo = {
    id: `proj-w8-${dialect}`,
    name: `W8-${dialect}`,
    slug: `w8-${dialect}`,
    dialect,
    role: 'admin',
    branch: 'main',
    group: { id: 'g1', slug: 'g1', name: 'G1' },
    defaultRole: null,
    groupDefaultRole: 'viewer',
    groupRole: 'admin',
    schemas: null,
    targetPgMajor: null,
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

const renderInspector = (
  model: Model,
  selectedId: string,
  opts: {
    readOnly?: boolean;
    publishedHeadModel?: Model;
    publishedTableIds?: string[];
  } = {},
): string => {
  const ctx = makeProjectCtx(model.dialect);
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  if (opts.publishedHeadModel) {
    const vInfo: VersionInfo = {
      id: 'v1',
      number: 1,
      seq: 1,
      name: 'v1',
      parentId: null,
      createdAt: '2026-01-01T00:00:00Z',
      createdBy: 'admin',
      verifiedAt: '2026-01-01T00:00:00Z',
      verifiedOn: ['18.0'],
      edited: false,
      latest: true,
      retiredAt: null,
      retiredBy: null,
      executed: false,
      unretirable: false,
      restoredAt: null,
    };
    qc.setQueryData<VersionInfo[]>(['versions', ctx.pid], [vInfo]);
    qc.setQueryData<VersionModel<Model>>(['version-model', ctx.pid, 'v1'], {
      id: 'v1',
      model: opts.publishedHeadModel,
    });
    qc.setQueryData<Set<string>>(
      ['published-tables', ctx.pid, 'v1', 1],
      new Set(opts.publishedTableIds ?? []),
    );
  } else {
    qc.setQueryData<VersionInfo[]>(['versions', ctx.pid], []);
  }
  const ws = new Workspace(ctx.pid);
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
            selected: selectedId,
            ws,
            model,
            modelIndex: buildModelIndex(model),
            readOnly: opts.readOnly ?? false,
            onSelect: () => {},
          }),
        ),
      ),
    ),
  );
};

describe('Wave 8 (#229): Web 约束/索引命名、注释能力门控与多级分区面板', () => {
  test('validateKeyRename 与 localizeKeyRenameError：中英文均无原始中文泄漏，按方言准确拦截', async () => {
    const m = emptyModel('mysql');
    const s = createSchema(m, 'default');
    const t = createTable(m, s, 'orders', 't1');
    const cId = addColumn(m, t, { id: 'c_id', name: 'id', type: 'int', notNull: true });
    const cCode = addColumn(m, t, { id: 'c_code', name: 'code', type: 'varchar(32)', notNull: true });
    const pkId = addPrimaryKey(m, t, [cId], 'pk1');
    const uqId = addUnique(m, t, [cCode], false, 'uq1');
    const ixId = addIndex(m, t, [{ column: cCode }], {}, 'ix1');

    const pk = m.objects[pkId] as PrimaryKey;
    const uq = m.objects[uqId] as Unique;
    const ix = m.objects[ixId] as Index;

    expect(canEditKeyMeta('mysql', 'primaryKey')).toBe(false);
    expect(canEditKeyMeta('mysql', 'unique')).toBe(true);
    expect(canEditKeyMeta('pg', 'primaryKey')).toBe(true);
    expect(canEditKeyMeta('mssql', 'primaryKey')).toBe(true);
    expect(canEditKeyMeta('sqlite', 'primaryKey')).toBe(true);

    expect(validateKeyRename(m, pk, 'pk_custom')).toEqual({ code: 'unsupported' });
    expect(validateKeyRename(m, uq, '   ')).toEqual({ code: 'empty' });
    expect(validateKeyRename(m, uq, 'PRIMARY')).toEqual({ code: 'reserved_primary' });
    expect(validateKeyRename(m, ix, 'dowel_reserved')).toEqual({ code: 'reserved_prefix', prefix: 'dowel_' });
    expect(validateKeyRename(m, uq, 'a'.repeat(65))).toEqual({ code: 'too_long', max: 64, unit: 'chars' });
    expect(validateKeyRename(m, uq, ix.name)).toEqual({ code: 'duplicate_name', name: ix.name });
    expect(validateKeyRename(m, uq, 'uq_orders_code_custom')).toBeNull();

    await i18n.changeLanguage('en');
    const trEn = (key: string, params?: Record<string, string | number>) =>
      params ? i18n.t(key, params) : i18n.t(key);
    for (const err of [
      { code: 'unsupported' } as const,
      { code: 'empty' } as const,
      { code: 'too_long', max: 63, unit: 'bytes' } as const,
      { code: 'too_long', max: 64, unit: 'chars' } as const,
      { code: 'reserved_primary' } as const,
      { code: 'reserved_prefix', prefix: 'sqlite_' } as const,
      { code: 'duplicate_name', name: 'foo' } as const,
      { code: 'invalid_ident' } as const,
    ]) {
      const msg = localizeKeyRenameError(err, trEn);
      expect(msg.length).toBeGreaterThan(0);
      expect(msg).not.toMatch(/[\u4e00-\u9fff]/);
    }

    expect(normalizeCommentInput('   ')).toBeNull();
    expect(normalizeCommentInput('  order total  ')).toBe('order total');
  });

  test('四方言 Inspector 渲染：命名状态徽标、主键编辑入口与注释预览严格按能力门控', () => {
    // 1. PostgreSQL：PK/Unique/Check/FK/Index 均显示推导/自定义徽标、编辑按钮与注释预览
    const pg = emptyModel('pg');
    const pgS = createSchema(pg, 'public');
    const pgT = createTable(pg, pgS, 'orders', 't1');
    const pgId = addColumn(pg, pgT, { id: 'c1', name: 'id', type: 'bigint', notNull: true });
    const pgCode = addColumn(pg, pgT, { id: 'c2', name: 'code', type: 'text', notNull: true });
    const pgPk = addPrimaryKey(pg, pgT, [pgId], 'pk1');
    renameKey(pg, pgPk, 'pk_orders_custom');
    setComment(pg, pgPk, 'orders primary key');
    const pgUq = addUnique(pg, pgT, [pgCode], false, 'uq1');
    setComment(pg, pgUq, 'unique order code');
    const pgCk = addCheck(pg, pgT, 'id > 0', 'ck1');
    setComment(pg, pgCk, 'positive id');
    const pgIx = addIndex(pg, pgT, [{ column: pgCode }], {}, 'ix1');
    setComment(pg, pgIx, 'lookup by code');

    const pgHtml = renderInspector(pg, pgT);
    expect(pgHtml).toContain('pk_orders_custom');
    expect(pgHtml).toContain('自定义');
    expect(pgHtml).toContain('推导');
    expect(pgHtml).toContain('编辑主键 pk_orders_custom');
    expect(pgHtml).toContain('orders primary key');
    expect(pgHtml).toContain('unique order code');
    expect(pgHtml).toContain('positive id');
    expect(pgHtml).toContain('lookup by code');

    // 2. MySQL：PK 固定 PRIMARY，不渲染主键编辑按钮与自定义徽标；索引显示注释预览，约束不显示注释预览
    const my = emptyModel('mysql');
    const myS = createSchema(my, 'default');
    const myT = createTable(my, myS, 'orders', 't1');
    const myId = addColumn(my, myT, { id: 'c1', name: 'id', type: 'int', notNull: true });
    const myCode = addColumn(my, myT, { id: 'c2', name: 'code', type: 'varchar(32)', notNull: true });
    const myPk = addPrimaryKey(my, myT, [myId], 'pk1');
    setComment(my, myPk, 'should not display on mysql pk');
    const myUq = addUnique(my, myT, [myCode], false, 'uq1');
    setComment(my, myUq, 'should not display on mysql uq');
    const myIx = addIndex(my, myT, [{ column: myCode }], {}, 'ix1');
    setComment(my, myIx, 'mysql index comment');

    const myHtml = renderInspector(my, myT);
    expect(myHtml).toContain('PRIMARY');
    expect(myHtml).not.toContain('编辑主键 PRIMARY');
    expect(myHtml).not.toContain('should not display on mysql pk');
    expect(myHtml).not.toContain('should not display on mysql uq');
    expect(myHtml).toContain('mysql index comment');

    // 3. SQLite：支持显式 PK/约束/索引命名编辑，但完全不渲染注释输入框或注释预览
    const sq = emptyModel('sqlite');
    const sqS = createSchema(sq, 'main');
    const sqT = createTable(sq, sqS, 'orders', 't1');
    const sqId = addColumn(sq, sqT, { id: 'c1', name: 'id', type: 'INTEGER', notNull: true });
    const sqPk = addPrimaryKey(sq, sqT, [sqId], 'pk1');
    renameKey(sq, sqPk, 'pk_sq_orders');
    setComment(sq, sqT, 'should not show on sqlite');
    setComment(sq, sqPk, 'should not show on sqlite pk');

    const sqHtml = renderInspector(sq, sqT);
    expect(sqHtml).toContain('pk_sq_orders');
    expect(sqHtml).toContain('编辑主键 pk_sq_orders');
    expect(sqHtml).not.toContain('should not show on sqlite');
    expect(sqHtml).not.toContain('aria-label="注释"');

    // 4. PG Enum 注释编辑
    const pgEnumId = createEnum(pg, pgS, 'order_status', ['open', 'closed'], 'e1');
    setComment(pg, pgEnumId, 'order lifecycle enum');
    const ctx = makeProjectCtx('pg');
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
    });
    qc.setQueryData<VersionInfo[]>(['versions', ctx.pid], []);
    const ws = new Workspace(ctx.pid);
    const enumHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          ProjectProvider,
          { value: ctx },
          createElement(
            I18nextProvider,
            { i18n },
            createElement(EnumInspector, {
              enumObj: pg.objects[pgEnumId] as never,
              ws,
              model: pg,
              readOnly: false,
            }),
          ),
        ),
      ),
    );
    expect(enumHtml).toContain('order lifecycle enum');
  });

  test('PG 三级声明式子分区（root -> mid -> leaf）：Inspector 开放多级编辑、#149 告警、compatibleAttachTables 与 Sidebar 嵌套展示', () => {
    const m = emptyModel('pg');
    const s = createSchema(m, 'public');
    const root = createTable(m, s, 'events', 't_root');
    const cId = addColumn(m, root, { id: 'c_id', name: 'id', type: 'bigint', notNull: true });
    const cAt = addColumn(m, root, { id: 'c_at', name: 'created_at', type: 'date', notNull: true });
    const cReg = addColumn(m, root, { id: 'c_reg', name: 'region', type: 'text', notNull: true });
    addPrimaryKey(m, root, [cId, cAt, cReg], 'pk_root');
    setPartitionBy(m, root, {
      strategy: 'range',
      keys: [{ column: cAt, expr: null, collation: null, opclass: null }],
    });

    const mid = createPartition(
      m,
      root,
      'events_2025',
      "FOR VALUES FROM ('2025-01-01') TO ('2026-01-01')",
      't_mid',
    );
    setPartitionBy(m, mid, {
      strategy: 'list',
      keys: [{ column: cReg, expr: null, collation: null, opclass: null }],
    });
    const leaf = createPartition(m, mid, 'events_2025_us', "FOR VALUES IN ('us')", 't_leaf');

    // 兼容的独立普通表与兼容的独立分区表应进入候选列表；自身与祖先排除
    const standalone = createTable(m, s, 'events_2025_eu', 't_eu');
    addColumn(m, standalone, { id: 'eu_id', name: 'id', type: 'bigint', notNull: true });
    addColumn(m, standalone, { id: 'eu_at', name: 'created_at', type: 'date', notNull: true });
    addColumn(m, standalone, { id: 'eu_reg', name: 'region', type: 'text', notNull: true });

    const standalonePart = createTable(m, s, 'events_2026', 't_2026');
    const p26Id = addColumn(m, standalonePart, { id: 'p26_id', name: 'id', type: 'bigint', notNull: true });
    const p26At = addColumn(m, standalonePart, {
      id: 'p26_at',
      name: 'created_at',
      type: 'date',
      notNull: true,
    });
    const p26Reg = addColumn(m, standalonePart, {
      id: 'p26_reg',
      name: 'region',
      type: 'text',
      notNull: true,
    });
    addPrimaryKey(m, standalonePart, [p26Id, p26At, p26Reg], 'pk_2026');
    setPartitionBy(m, standalonePart, {
      strategy: 'list',
      keys: [{ column: p26Reg, expr: null, collation: null, opclass: null }],
    });

    const midCands = compatibleAttachTables(m, m.objects[mid] as Table, buildModelIndex(m)).map((x) => x.id);
    expect(midCands).toContain(standalone);
    expect(midCands).not.toContain(root);
    expect(midCands).not.toContain(mid);
    expect(midCands).not.toContain(leaf);

    const rootCands = compatibleAttachTables(m, m.objects[root] as Table, buildModelIndex(m)).map(
      (x) => x.id,
    );
    expect(rootCands).toContain(standalone);
    expect(rootCands).toContain(standalonePart);

    // 选中二级分区 mid：同时展示父分区边界编辑/脱离、自身分区策略编辑、子分区 leaf 编辑/脱离/添加/挂载
    const midHtml = renderInspector(m, mid);
    expect(midHtml).toContain('events');
    expect(midHtml).toContain('修改子分区 events_2025 的边界');
    expect(midHtml).toContain('脱离子分区 events_2025');
    expect(midHtml).toContain('多级分区');
    expect(midHtml).not.toContain('多级只读');
    expect(midHtml).toContain('LIST (region)');
    expect(midHtml).toContain('编辑策略');
    expect(midHtml).toContain('添加子分区');
    expect(midHtml).toContain('挂载已有表');
    expect(midHtml).toContain('events_2025_us');
    expect(midHtml).toContain('修改子分区 events_2025_us 的边界');
    expect(midHtml).toContain('脱离子分区 events_2025_us');

    // 选中三级叶子分区 leaf：展示“配置分区”按钮允许继续划分子分区
    const leafHtml = renderInspector(m, leaf);
    expect(leafHtml).toContain('events_2025');
    expect(leafHtml).toContain('配置分区');
    expect(leafHtml).toContain('修改子分区 events_2025_us 的边界');
    expect(leafHtml).toContain('脱离子分区 events_2025_us');

    // #149 已发布子分区策略变更警告：mid 在已发布模型中是 LIST，当前改为 HASH
    const published = structuredClone(m);
    const modified = structuredClone(m);
    delete modified.objects[leaf];
    setPartitionBy(modified, mid, {
      strategy: 'hash',
      keys: [{ column: cReg, expr: null, collation: null, opclass: null }],
    });
    const guardHtml = renderInspector(modified, mid, {
      publishedHeadModel: published,
      publishedTableIds: [root, mid],
    });
    expect(guardHtml).toContain(i18n.t('part.guard.keyChanged'));

    // Sidebar 渲染顶层分区统计
    const sidebarHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(Sidebar, {
          model: m,
          selected: mid,
          modelIndex: buildModelIndex(m),
          onSelect: () => {},
        }),
      ),
    );
    expect(sidebarHtml).toContain('events');
    expect(sidebarHtml).toContain('RANGE · 1');
  });

  test('MSSQL 约束与索引的 nameMode 徽标不与默认约束名“自动推导 / 显式”冲突', () => {
    const ms = emptyModel('mssql');
    const s = createSchema(ms, 'dbo');
    const t = createTable(ms, s, 'orders', 't1');
    const idCol = addColumn(ms, t, { id: 'c1', name: 'id', type: 'int', notNull: true });
    const codeCol = addColumn(ms, t, { id: 'c2', name: 'code', type: 'nvarchar(32)', notNull: true });
    addPrimaryKey(ms, t, [idCol], 'pk1');
    addUnique(ms, t, [codeCol], false, 'uq1');
    addCheck(ms, t, '[id] > 0', 'ck1');
    addIndex(ms, t, [{ column: codeCol }], {}, 'ix1');

    const html = renderInspector(ms, t);
    expect(html).toContain('PK_orders');
    expect(html).toContain('UQ_orders_code');
    expect(html).toContain('推导');
    expect(html).not.toContain('自动推导');
    expect(html).not.toContain('显式');
    expect(html).toContain('编辑主键 PK_orders');
  });
});
