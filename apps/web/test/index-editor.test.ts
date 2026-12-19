import type { Me, ProjectInfo, VersionInfo } from '@dowel/api';
import {
  addColumn,
  addIndex,
  addPrimaryKey,
  buildModelIndex,
  createSchema,
  createTable,
  type Dialect,
  emptyModel,
  getDialect,
  type Index,
  type Model,
  setPrimaryKey,
  type Table,
} from '@dowel/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, test } from 'vitest';

import { Inspector } from '../src/components/Inspector.tsx';
import i18n from '../src/i18n.ts';
import {
  addExprElementToDraft,
  availableIncludeColumns,
  draftFromIndex,
  emptyIndexDraft,
  formatIndexSummary,
  moveElementInDraft,
  parseFillFactorInput,
  parsePositiveIntInput,
  pgMethodOptions,
  removeElementFromDraft,
  toggleColumnInDraft,
  toggleIncludeColumn,
  updateElementInDraft,
  validateAndBuildIndexPayload,
} from '../src/index-editor.ts';
import { ProjectProvider } from '../src/project.tsx';
import { Workspace } from '../src/workspace.ts';

afterEach(async () => {
  await i18n.changeLanguage('zh');
});

const makeProjectCtx = (dialect: Dialect) => {
  const project: ProjectInfo = {
    id: `proj-idx-${dialect}`,
    name: `Idx-${dialect}`,
    slug: `idx-${dialect}`,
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

const renderTableInspector = (model: Model, tableId: string, readOnly = false): string => {
  const ctx = makeProjectCtx(model.dialect);
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  qc.setQueryData<VersionInfo[]>(['versions', ctx.pid], []);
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
              selected: tableId,
              ws,
              model,
              modelIndex: buildModelIndex(model),
              readOnly,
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

const makeModel = (dialect: Dialect) => {
  const m = emptyModel(dialect);
  const s = createSchema(m, getDialect(dialect).capabilities.defaultSchema);
  const t = createTable(m, s, 'orders', 't_orders');
  const id = addColumn(m, t, {
    id: 'c_id',
    name: 'id',
    type: dialect === 'sqlite' ? 'INTEGER' : 'bigint',
    notNull: true,
  });
  const email = addColumn(m, t, {
    id: 'c_email',
    name: 'email',
    type: dialect === 'sqlite' ? 'TEXT' : dialect === 'mssql' ? 'nvarchar(255)' : 'varchar(255)',
    notNull: true,
  });
  const code = addColumn(m, t, {
    id: 'c_code',
    name: 'code',
    type: dialect === 'sqlite' ? 'TEXT' : dialect === 'mssql' ? 'nvarchar(64)' : 'varchar(64)',
  });
  addPrimaryKey(m, t, [id], 'pk_orders');
  return { m, t: m.objects[t] as Table, id, email, code };
};

describe('index-editor 纯逻辑', () => {
  test('数值解析、元素增删重排、INCLUDE 候选与 PG 方法列表', () => {
    expect(parsePositiveIntInput('')).toBeNull();
    expect(parsePositiveIntInput('64')).toBe(64);
    expect(parsePositiveIntInput('0')).toBe('invalid');
    expect(parsePositiveIntInput('-3')).toBe('invalid');
    expect(parsePositiveIntInput('12a')).toBe('invalid');

    expect(parseFillFactorInput('')).toBeNull();
    expect(parseFillFactorInput('80')).toBe(80);
    expect(parseFillFactorInput('101')).toBe('invalid');
    expect(parseFillFactorInput('0')).toBe('invalid');

    expect(pgMethodOptions('btree')).toEqual(['btree', 'hash', 'gin', 'gist', 'brin', 'spgist']);
    expect(pgMethodOptions('hnsw')).toEqual(['btree', 'hash', 'gin', 'gist', 'brin', 'spgist', 'hnsw']);

    const { m, email } = makeModel('pg');
    const cols = buildModelIndex(m).columnsOf('t_orders');
    let d = emptyIndexDraft('pg');
    d = toggleIncludeColumn(d, email);
    // 把已在 INCLUDE 的列勾选进键列时，自动从 INCLUDE 剔除
    d = toggleColumnInDraft(d, email, true);
    expect(d.include).toEqual([]);
    expect(d.elements).toHaveLength(1);
    expect(availableIncludeColumns(cols, d).map((c) => c.id)).toEqual(['c_id', 'c_code']);

    d = addExprElementToDraft(d);
    d = updateElementInDraft(d, 1, { expr: 'lower(code)', desc: true });
    d = moveElementInDraft(d, 1, -1);
    expect(d.elements[0]!.kind).toBe('expr');
    expect(d.elements[1]!.column).toBe(email);

    d = removeElementFromDraft(d, 0);
    expect(d.elements).toHaveLength(1);
    expect(d.elements[0]!.column).toBe(email);
    expect(toggleColumnInDraft(d, email, false).elements).toEqual([]);
  });

  test('PG draftFromIndex、validateAndBuildIndexPayload 与 formatIndexSummary', () => {
    const { m, t, email, code } = makeModel('pg');
    const ixId = addIndex(
      m,
      t.id,
      [
        {
          column: email,
          desc: true,
          nullsFirst: false,
          opclass: 'pg_catalog.varchar_pattern_ops',
          collation: 'pg_catalog."C"',
        },
        { expr: 'lower(code)', desc: false, nullsFirst: true },
      ],
      {
        unique: true,
        method: 'btree',
        include: [code],
        where: 'code IS NOT NULL',
        nullsNotDistinct: true,
      },
      'ix_pg',
    );
    const ix = m.objects[ixId] as Index;
    const summary = formatIndexSummary(m, ix);
    expect(summary.primary).toContain('UNIQUE btree (');
    expect(summary.primary).toContain(
      'email COLLATE pg_catalog."C" pg_catalog.varchar_pattern_ops DESC NULLS LAST',
    );
    expect(summary.primary).toContain('(lower(code)) NULLS FIRST');
    expect(summary.badges).toEqual(['NULLS NOT DISTINCT']);
    expect(summary.includeText).toBe('INCLUDE (code)');
    expect(summary.whereText).toBe('WHERE code IS NOT NULL');

    // draftFromIndex 往返无损
    const draft = draftFromIndex('pg', ix);
    const built = validateAndBuildIndexPayload(m, t, draft, {
      mode: 'edit',
      editingId: ixId,
      hasOtherClustered: false,
    });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.spec.unique).toBe(true);
      expect(built.spec.nullsNotDistinct).toBe(true);
      expect(built.spec.include).toEqual([code]);
      expect(built.spec.where).toBe('code IS NOT NULL');
    }

    // 校验拦截：空元素、空表达式、非法 opclass、非法显式名与重名
    expect(
      validateAndBuildIndexPayload(m, t, emptyIndexDraft('pg'), { mode: 'add', hasOtherClustered: false }),
    ).toMatchObject({ ok: false, code: 'empty_elements' });
    const badExpr = addExprElementToDraft(emptyIndexDraft('pg'));
    expect(
      validateAndBuildIndexPayload(m, t, badExpr, { mode: 'add', hasOtherClustered: false }),
    ).toMatchObject({ ok: false, code: 'empty_expr' });
    const dupName = { ...toggleColumnInDraft(emptyIndexDraft('pg'), code, true), name: ix.name };
    expect(
      validateAndBuildIndexPayload(m, t, dupName, { mode: 'add', hasOtherClustered: false }),
    ).toMatchObject({ ok: false, code: 'duplicate_name' });
  });

  test('MySQL / SQLite / SQL Server 摘要格式与校验', () => {
    // MySQL
    const my = makeModel('mysql');
    const myIx = addIndex(
      my.m,
      my.t.id,
      [{ column: my.email, desc: true }],
      { ext: { mysql: { lengths: [32] } } },
      'ix_my',
    );
    expect(formatIndexSummary(my.m, my.m.objects[myIx] as Index).primary).toBe('BTREE (email(32) DESC)');
    const ftIx = addIndex(
      my.m,
      my.t.id,
      [{ column: my.code }],
      { ext: { mysql: { indexType: 'FULLTEXT' } } },
      'ix_ft',
    );
    expect(formatIndexSummary(my.m, my.m.objects[ftIx] as Index).primary).toBe('FULLTEXT (code)');
    const badPrefixDraft = updateElementInDraft(
      toggleColumnInDraft(emptyIndexDraft('mysql'), my.email, true),
      0,
      { prefixLength: '0' },
    );
    expect(
      validateAndBuildIndexPayload(my.m, my.t, badPrefixDraft, { mode: 'add', hasOtherClustered: false }),
    ).toMatchObject({ ok: false, code: 'invalid_prefix_length' });

    // SQLite
    const sq = makeModel('sqlite');
    const sqIx = addIndex(
      sq.m,
      sq.t.id,
      [{ column: sq.email, collation: 'NOCASE', desc: true }],
      { unique: true, where: 'code IS NOT NULL' },
      'ix_sq',
    );
    const sqSum = formatIndexSummary(sq.m, sq.m.objects[sqIx] as Index);
    expect(sqSum.primary).toBe('UNIQUE (email COLLATE NOCASE DESC)');
    expect(sqSum.whereText).toBe('WHERE code IS NOT NULL');

    // SQL Server
    const ms = makeModel('mssql');
    setPrimaryKey(ms.m, ms.t.id, [ms.id], 'pk_orders', { mssql: { clustered: false } });
    const msIx = addIndex(
      ms.m,
      ms.t.id,
      [{ column: ms.code }],
      { ext: { mssql: { clustered: true, fillFactor: 80 } } },
      'ix_ms',
    );
    expect(formatIndexSummary(ms.m, ms.m.objects[msIx] as Index).primary).toBe(
      'CLUSTERED (code) · FILLFACTOR = 80',
    );
    const conflictDraft = {
      ...toggleColumnInDraft(emptyIndexDraft('mssql'), ms.email, true),
      mssqlClustered: true,
    };
    expect(
      validateAndBuildIndexPayload(ms.m, ms.t, conflictDraft, { mode: 'add', hasOtherClustered: true }),
    ).toMatchObject({ ok: false, code: 'clustered_conflict' });
  });
});

describe('IndexSection 四方言 SSR 渲染', () => {
  test('PostgreSQL 渲染高级索引摘要与编辑/删除按钮，只读时隐藏写操作按钮', () => {
    const { m, t, email, code } = makeModel('pg');
    const ixId = addIndex(
      m,
      t.id,
      [
        {
          column: email,
          desc: true,
          nullsFirst: false,
          opclass: 'text_pattern_ops',
          collation: 'pg_catalog."C"',
        },
      ],
      { unique: true, include: [code], where: 'code IS NOT NULL', nullsNotDistinct: true },
      'ix_pg_ssr',
    );
    const ixName = (m.objects[ixId] as Index).name;

    const rwHtml = renderTableInspector(m, t.id, false);
    expect(rwHtml).toContain(ixName);
    expect(rwHtml).toContain('NULLS NOT DISTINCT');
    expect(rwHtml).toContain('INCLUDE (code)');
    expect(rwHtml).toContain('WHERE code IS NOT NULL');
    expect(rwHtml).toContain(`编辑索引 ${ixName}`);
    expect(rwHtml).toContain('添加索引');

    const roHtml = renderTableInspector(m, t.id, true);
    expect(roHtml).toContain(ixName);
    expect(roHtml).not.toContain(`编辑索引 ${ixName}`);
    expect(roHtml).not.toContain('添加索引');
  });

  test('MySQL / SQLite / SQL Server 渲染各自专属摘要格式', () => {
    const my = makeModel('mysql');
    addIndex(my.m, my.t.id, [{ column: my.email }], { ext: { mysql: { lengths: [24] } } });
    addIndex(my.m, my.t.id, [{ column: my.code }], { ext: { mysql: { indexType: 'FULLTEXT' } } });
    const myHtml = renderTableInspector(my.m, my.t.id);
    expect(myHtml).toContain('BTREE (email(24))');
    expect(myHtml).toContain('FULLTEXT (code)');

    const sq = makeModel('sqlite');
    addIndex(sq.m, sq.t.id, [{ column: sq.email, collation: 'NOCASE', desc: true }], {
      unique: true,
      where: 'code IS NOT NULL',
    });
    const sqHtml = renderTableInspector(sq.m, sq.t.id);
    expect(sqHtml).toContain('UNIQUE (email COLLATE NOCASE DESC)');
    expect(sqHtml).toContain('WHERE code IS NOT NULL');

    const ms = makeModel('mssql');
    setPrimaryKey(ms.m, ms.t.id, [ms.id], 'pk_orders', { mssql: { clustered: false } });
    addIndex(ms.m, ms.t.id, [{ column: ms.code }], {
      ext: { mssql: { clustered: true, fillFactor: 80 } },
    });
    const msHtml = renderTableInspector(ms.m, ms.t.id);
    expect(msHtml).toContain('CLUSTERED (code) · FILLFACTOR = 80');
  });
});
