import type { Me, ProjectInfo, VersionInfo } from '@dowel/api';
import {
  addColumn,
  addForeignKey,
  addIndex,
  addPrimaryKey,
  buildModelIndex,
  createSchema,
  createTable,
  type Dialect,
  emptyModel,
  getDialect,
  hasOtherMssqlClustered,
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
  buildAddIndexArgs,
  draftFromIndex,
  emptyIndexDraft,
  formatIndexSummary,
  type IndexValidationCode,
  localizeIndexValidationError,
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

    // MSSQL：把已在 INCLUDE 的列勾选进键列时自动从 INCLUDE 剔除，且候选列表排除键列
    const ms = makeModel('mssql');
    const msCols = buildModelIndex(ms.m).columnsOf('t_orders');
    let dMs = emptyIndexDraft('mssql');
    dMs = toggleIncludeColumn(dMs, ms.email);
    dMs = toggleColumnInDraft(dMs, ms.email, true, undefined, 'mssql');
    expect(dMs.include).toEqual([]);
    expect(availableIncludeColumns(msCols, dMs, 'mssql').map((c) => c.id)).toEqual(['c_id', 'c_code']);

    // PG (B3)：允许键列与 INCLUDE 重叠，候选列表保留全部列且不静默清空
    const { m, email } = makeModel('pg');
    const cols = buildModelIndex(m).columnsOf('t_orders');
    let d = emptyIndexDraft('pg');
    d = toggleIncludeColumn(d, email);
    d = toggleColumnInDraft(d, email, true, undefined, 'pg');
    expect(d.include).toEqual([email]);
    expect(d.elements).toHaveLength(1);
    expect(availableIncludeColumns(cols, d, 'pg').map((c) => c.id)).toEqual(['c_id', 'c_email', 'c_code']);

    d = addExprElementToDraft(d);
    d = updateElementInDraft(d, 1, { expr: 'lower(code)', desc: true });
    d = moveElementInDraft(d, 1, -1);
    expect(d.elements[0]!.kind).toBe('expr');
    expect(d.elements[1]!.column).toBe(email);

    d = removeElementFromDraft(d, 0);
    expect(d.elements).toHaveLength(1);
    expect(d.elements[0]!.column).toBe(email);
    expect(toggleColumnInDraft(d, email, false, undefined, 'pg').elements).toEqual([]);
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
      ...toggleColumnInDraft(emptyIndexDraft('mssql'), ms.email, true, undefined, 'mssql'),
      mssqlClustered: true,
    };
    expect(
      validateAndBuildIndexPayload(ms.m, ms.t, conflictDraft, { mode: 'add', hasOtherClustered: true }),
    ).toMatchObject({ ok: false, code: 'clustered_conflict' });
  });

  test('B2 / B3 / Polish #1-#3：默认 PK 允许 clustered、PG INCLUDE/NND 无损往返、单步显式名创建与英文零中文错误', async () => {
    // B2：MSSQL 默认 PK（无显式 clustered: true）不构成 clustered 冲突
    const ms = makeModel('mssql');
    expect(hasOtherMssqlClustered(ms.m, ms.t.id, '')).toBe(false);
    const msDraft = {
      ...toggleColumnInDraft(emptyIndexDraft('mssql'), ms.email, true, undefined, 'mssql'),
      mssqlClustered: true,
    };
    expect(validateAndBuildIndexPayload(ms.m, ms.t, msDraft, { mode: 'add' }).ok).toBe(true);
    setPrimaryKey(ms.m, ms.t.id, [ms.id], 'pk_orders', { mssql: { clustered: true } });
    expect(hasOtherMssqlClustered(ms.m, ms.t.id, '')).toBe(true);
    expect(validateAndBuildIndexPayload(ms.m, ms.t, msDraft, { mode: 'add' })).toMatchObject({
      ok: false,
      code: 'clustered_conflict',
    });

    // B3 + Polish #1：PG (a) INCLUDE (a)、(a) INCLUDE (b, b) 与非唯一 NULLS NOT DISTINCT 往返无损
    const pg = makeModel('pg');
    const overlapId = addIndex(pg.m, pg.t.id, [{ column: pg.email }], { include: [pg.email] }, 'ix_ov');
    const dupId = addIndex(
      pg.m,
      pg.t.id,
      [{ column: pg.email }],
      { include: [pg.code, pg.code], unique: false, nullsNotDistinct: true },
      'ix_dup_nnd',
    );
    const ovBuilt = validateAndBuildIndexPayload(
      pg.m,
      pg.t,
      draftFromIndex('pg', pg.m.objects[overlapId] as Index),
      { mode: 'edit', editingId: overlapId },
    );
    expect(ovBuilt.ok).toBe(true);
    if (ovBuilt.ok) expect(ovBuilt.spec.include).toEqual([pg.email]);

    const dupBuilt = validateAndBuildIndexPayload(
      pg.m,
      pg.t,
      draftFromIndex('pg', pg.m.objects[dupId] as Index),
      { mode: 'edit', editingId: dupId },
    );
    expect(dupBuilt.ok).toBe(true);
    if (dupBuilt.ok) {
      expect(dupBuilt.spec.include).toEqual([pg.code, pg.code]);
      expect(dupBuilt.spec.unique).toBe(false);
      expect(dupBuilt.spec.nullsNotDistinct).toBe(true);
    }

    // Polish #2：创建带显式名的索引仅产生 1 条 SyncClient 待确认 op（单步撤销/提交）
    const ws = new Workspace('proj-named-idx');
    ws.client.receive({ t: 'snapshot', model: pg.m, versions: {}, seq: 1, lastProcessed: 0 });
    const namedDraft = {
      ...toggleColumnInDraft(emptyIndexDraft('pg'), pg.code, true, undefined, 'pg'),
      name: 'ix_single_undo_step',
    };
    const namedBuilt = validateAndBuildIndexPayload(ws.client.view, pg.t, namedDraft, { mode: 'add' });
    expect(namedBuilt.ok).toBe(true);
    if (namedBuilt.ok) {
      expect(ws.act('addIndex', buildAddIndexArgs('ix_once', pg.t.id, namedBuilt))).toBe(true);
      expect(ws.client.pending).toHaveLength(1);
      expect(ws.client.pending[0]!.name).toBe('addIndex');
      const created = ws.client.view.objects['ix_once'] as Index;
      expect(created.name).toBe('ix_single_undo_step');
      expect(created.nameMode).toBe('explicit');
    }

    // B1 + Polish #3：SQLite FK 保护在前置校验阶段拦截并返回本地化文案，英文界面绝不漏出中文
    const sq = makeModel('sqlite');
    const sqUq = addIndex(
      sq.m,
      sq.t.id,
      [{ column: sq.email }, { column: sq.code }],
      { unique: true },
      'ix_sq_fk',
    );
    const child = createTable(
      sq.m,
      Object.values(sq.m.objects).find((o) => o.kind === 'schema')!.id,
      'items',
    );
    const cE = addColumn(sq.m, child, { name: 'e', type: 'TEXT' });
    const cC = addColumn(sq.m, child, { name: 'c', type: 'TEXT' });
    addForeignKey(sq.m, child, [cE, cC], sq.t.id, [sq.email, sq.code]);
    const badSqDraft = updateElementInDraft(draftFromIndex('sqlite', sq.m.objects[sqUq] as Index), 1, {
      collation: 'NOCASE',
    });
    const sqRes = validateAndBuildIndexPayload(sq.m, sq.t, badSqDraft, { mode: 'edit', editingId: sqUq });
    expect(sqRes).toMatchObject({ ok: false, code: 'fk_referenced' });

    const allCodes: IndexValidationCode[] = [
      'empty_elements',
      'invalid_name',
      'duplicate_name',
      'invalid_method',
      'empty_expr',
      'empty_column',
      'invalid_opclass',
      'invalid_collation',
      'invalid_prefix_length',
      'expr_unsupported',
      'clustered_conflict',
      'invalid_fillfactor',
      'fk_referenced',
    ];
    await i18n.changeLanguage('en');
    for (const code of allCodes) {
      const msg = localizeIndexValidationError(
        { ok: false, code, detail: 'fk_test', message: '中文核心错误' },
        (k, opts) => (opts ? i18n.t(k, opts) : i18n.t(k)),
      );
      expect(msg.length, `en:${code}`).toBeGreaterThan(0);
      expect(/[\u4e00-\u9fff]/.test(msg), `en:${code} leaked Chinese: ${msg}`).toBe(false);
    }
    await i18n.changeLanguage('zh');
    for (const code of allCodes) {
      const msg = localizeIndexValidationError(
        { ok: false, code, detail: 'fk_test', message: '中文核心错误' },
        (k, opts) => (opts ? i18n.t(k, opts) : i18n.t(k)),
      );
      expect(msg.length, `zh:${code}`).toBeGreaterThan(0);
    }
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
