import type { Me, ProjectInfo, VersionInfo } from '@dowel/api';
import {
  addCheck,
  addColumn,
  addForeignKey,
  addIndex,
  addPrimaryKey,
  addUnique,
  buildModelIndex,
  type Check,
  createSchema,
  createTable,
  type Dialect,
  emptyModel,
  type ForeignKey,
  getDialect,
  listTargetForeignKeyKeys,
  type Model,
  type PrimaryKey,
  setPrimaryKey,
  type Table,
  type Unique,
} from '@dowel/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, test } from 'vitest';

import { Inspector } from '../src/components/Inspector.tsx';
import {
  buildAddCheckArgs,
  buildAddForeignKeyArgs,
  buildAddUniqueArgs,
  buildUpdateCheckArgs,
  buildUpdateForeignKeyArgs,
  buildUpdateUniqueArgs,
  type ConstraintValidationCode,
  draftFromCheck,
  draftFromForeignKey,
  draftFromUnique,
  emptyForeignKeyDraft,
  emptyUniqueDraft,
  formatCheckSummary,
  formatForeignKeySummary,
  formatPkSummary,
  formatTargetKeyLabel,
  formatUniqueSummary,
  localizeConstraintValidationError,
  moveForeignKeyPair,
  moveUniqueColumn,
  reorderPkColumns,
  selectForeignKeyRefTable,
  selectForeignKeyTargetKey,
  toggleUniqueColumn,
  updateForeignKeyPair,
  validateAndBuildCheckPayload,
  validateAndBuildForeignKeyPayload,
  validateAndBuildUniquePayload,
} from '../src/constraint-editor.ts';
import i18n from '../src/i18n.ts';
import { ProjectProvider } from '../src/project.tsx';
import { Workspace } from '../src/workspace.ts';

afterEach(async () => {
  await i18n.changeLanguage('zh');
});

const makeProjectCtx = (dialect: Dialect) => {
  const project: ProjectInfo = {
    id: `proj-con-${dialect}`,
    name: `Con-${dialect}`,
    slug: `con-${dialect}`,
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

const intType = (d: Dialect) => (d === 'sqlite' ? 'INTEGER' : d === 'mssql' ? 'int' : 'integer');
const textType = (d: Dialect) =>
  d === 'mysql' ? 'varchar(64)' : d === 'mssql' ? 'nvarchar(64)' : d === 'sqlite' ? 'TEXT' : 'text';

const makeTwoTables = (dialect: Dialect) => {
  const m = emptyModel(dialect);
  const s = createSchema(m, getDialect(dialect).capabilities.defaultSchema);
  const parentId = createTable(m, s, 'parents', 't_parent');
  const pA = addColumn(m, parentId, { id: 'p_a', name: 'a', type: intType(dialect), notNull: true });
  const pB = addColumn(m, parentId, { id: 'p_b', name: 'b', type: textType(dialect), notNull: true });
  const pC = addColumn(m, parentId, { id: 'p_c', name: 'c', type: textType(dialect) });
  const pkId = addPrimaryKey(m, parentId, [pA, pB], 'pk_parent');

  const childId = createTable(m, s, 'children', 't_child');
  const cId = addColumn(m, childId, { id: 'c_id', name: 'id', type: intType(dialect), notNull: true });
  const cA = addColumn(m, childId, { id: 'c_a', name: 'pa', type: intType(dialect) });
  const cB = addColumn(m, childId, { id: 'c_b', name: 'pb', type: textType(dialect) });
  addPrimaryKey(m, childId, [cId], 'pk_child');

  return {
    m,
    parent: m.objects[parentId] as Table,
    child: m.objects[childId] as Table,
    pA,
    pB,
    pC,
    pkId,
    cId,
    cA,
    cB,
  };
};

describe('目标唯一键发现与复合 FK 编辑器逻辑', () => {
  test('PG: 列出 PK、非 DEFERRABLE UNIQUE 与非部分唯一索引，排除 DEFERRABLE UNIQUE 与部分索引', () => {
    const { m, parent, child, pA, pB, pC, cA, cB } = makeTwoTables('pg');
    const uqNormal = addUnique(m, parent.id, [pB, pC], true, 'uq_nnd');
    const uqDef = addUnique(m, parent.id, [pC], false, 'uq_def', undefined, {
      deferrable: true,
      initiallyDeferred: true,
    });
    const ixUq = addIndex(m, parent.id, [{ column: pA }, { column: pC }], { unique: true }, 'ix_uq_ac');
    const ixPartial = addIndex(
      m,
      parent.id,
      [{ column: pC }],
      { unique: true, where: 'c IS NOT NULL' },
      'ix_part',
    );

    const keys = listTargetForeignKeyKeys(m, parent.id);
    expect(keys.map((k) => k.id)).toEqual(['pk_parent', uqNormal, ixUq]);
    expect(keys.some((k) => k.id === uqDef)).toBe(false);
    expect(keys.some((k) => k.id === ixPartial)).toBe(false);
    expect(formatTargetKeyLabel(m, keys[0]!)).toBe('PK parents_pkey (a, b)');
    expect(formatTargetKeyLabel(m, keys[1]!)).toContain('UQ ');
    expect(formatTargetKeyLabel(m, keys[2]!)).toContain('IDX ');

    // 选择目标表自动绑定第一个键（复合 PK），切换目标键后重映射 pairs
    let draft = selectForeignKeyRefTable(m, emptyForeignKeyDraft(), parent.id);
    expect(draft.targetKeyId).toBe('pk_parent');
    expect(draft.pairs.map((p) => p.refColumn)).toEqual([pA, pB]);

    draft = updateForeignKeyPair(draft, 0, { column: cA });
    draft = updateForeignKeyPair(draft, 1, { column: cB });
    draft = selectForeignKeyTargetKey(m, draft, ixUq);
    expect(draft.pairs.map((p) => [p.column, p.refColumn])).toEqual([
      [cA, pA],
      [cB, pC],
    ]);

    // 复合 FK 校验 + PG MATCH FULL + DEFERRABLE INITIALLY DEFERRED + 可选显式名
    draft = {
      ...draft,
      name: 'fk_child_parent_ac',
      onDelete: 'cascade',
      onUpdate: 'restrict',
      match: 'full',
      deferrable: true,
      initiallyDeferred: true,
    };
    const res = validateAndBuildForeignKeyPayload(m, child, draft, { mode: 'add' });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(buildAddForeignKeyArgs('fk_new', child.id, res)).toEqual({
        id: 'fk_new',
        table: child.id,
        name: 'fk_child_parent_ac',
        columns: [cA, cB],
        refTable: parent.id,
        refColumns: [pA, pC],
        onDelete: 'cascade',
        onUpdate: 'restrict',
        match: 'full',
        deferrable: true,
        initiallyDeferred: true,
      });
    }

    // 交换 pair 顺序（PG 无序允许）
    const swapped = moveForeignKeyPair(draft, 0, 1);
    expect(swapped.pairs.map((p) => p.column)).toEqual([cB, cA]);
  });

  test('MySQL / SQLite / MSSQL: 目标键发现过滤非法索引，方言校验拒绝不支持动作/选项', () => {
    // MySQL: 排除带前缀长度的唯一索引
    const my = makeTwoTables('mysql');
    const ixPref = addIndex(
      my.m,
      my.parent.id,
      [{ column: my.pB }],
      { unique: true, ext: { mysql: { lengths: [10] } } },
      'ix_pref',
    );
    const ixOk = addIndex(my.m, my.parent.id, [{ column: my.pC }], { unique: true }, 'ix_ok');
    expect(listTargetForeignKeyKeys(my.m, my.parent.id).map((k) => k.id)).toEqual(['pk_parent', ixOk]);
    expect(listTargetForeignKeyKeys(my.m, my.parent.id).some((k) => k.id === ixPref)).toBe(false);

    // SQLite: 排除 collation 不匹配的唯一索引；支持 FK DEFERRABLE
    const sq = makeTwoTables('sqlite');
    const ixBadColl = addIndex(
      sq.m,
      sq.parent.id,
      [{ column: sq.pC, collation: 'NOCASE' }],
      { unique: true },
      'ix_bad_coll',
    );
    expect(listTargetForeignKeyKeys(sq.m, sq.parent.id).some((k) => k.id === ixBadColl)).toBe(false);
    let sqFkDraft = selectForeignKeyRefTable(sq.m, emptyForeignKeyDraft(), sq.parent.id);
    sqFkDraft = updateForeignKeyPair(sqFkDraft, 0, { column: sq.cA });
    sqFkDraft = updateForeignKeyPair(sqFkDraft, 1, { column: sq.cB });
    sqFkDraft = { ...sqFkDraft, deferrable: true, initiallyDeferred: true };
    const sqRes = validateAndBuildForeignKeyPayload(sq.m, sq.child, sqFkDraft, { mode: 'add' });
    expect(sqRes.ok).toBe(true);

    // MSSQL: 拒绝 RESTRICT、MATCH FULL 与 DEFERRABLE
    const ms = makeTwoTables('mssql');
    let msDraft = selectForeignKeyRefTable(ms.m, emptyForeignKeyDraft(), ms.parent.id);
    msDraft = updateForeignKeyPair(msDraft, 0, { column: ms.cA });
    msDraft = updateForeignKeyPair(msDraft, 1, { column: ms.cB });
    expect(
      validateAndBuildForeignKeyPayload(
        ms.m,
        ms.child,
        { ...msDraft, onDelete: 'restrict' },
        { mode: 'add' },
      ),
    ).toMatchObject({ ok: false, code: 'fk_action_unsupported' });
    expect(
      validateAndBuildForeignKeyPayload(
        ms.m,
        ms.child,
        { ...msDraft, onUpdate: 'restrict' },
        { mode: 'add' },
      ),
    ).toMatchObject({ ok: false, code: 'fk_action_unsupported' });
    expect(
      validateAndBuildForeignKeyPayload(ms.m, ms.child, { ...msDraft, match: 'full' }, { mode: 'add' }),
    ).toMatchObject({ ok: false, code: 'fk_match_unsupported' });
    expect(
      validateAndBuildForeignKeyPayload(ms.m, ms.child, { ...msDraft, deferrable: true }, { mode: 'add' }),
    ).toMatchObject({ ok: false, code: 'deferrable_unsupported' });
  });
});

describe('PK 列重排、Unique / Check / FK 原地编辑草稿与校验本地化', () => {
  test('PK 列重排：PG 无序放行，MySQL / MSSQL 受外键守门，有同序兜底键后放行', () => {
    const pg = makeTwoTables('pg');
    addForeignKey(pg.m, pg.child.id, [pg.cA, pg.cB], pg.parent.id, [pg.pA, pg.pB]);
    const pgRes = reorderPkColumns(pg.m, pg.m.objects[pg.pkId] as PrimaryKey, 0, 1);
    expect(pgRes).toEqual({ ok: true, columns: [pg.pB, pg.pA] });

    const my = makeTwoTables('mysql');
    addForeignKey(my.m, my.child.id, [my.cA, my.cB], my.parent.id, [my.pA, my.pB], {}, 'fk_my');
    const myBlocked = reorderPkColumns(my.m, my.m.objects[my.pkId] as PrimaryKey, 0, 1);
    expect(myBlocked).toMatchObject({ ok: false, code: 'fk_referenced' });

    addUnique(my.m, my.parent.id, [my.pA, my.pB]);
    const myAllowed = reorderPkColumns(my.m, my.m.objects[my.pkId] as PrimaryKey, 0, 1);
    expect(myAllowed).toEqual({ ok: true, columns: [my.pB, my.pA] });
  });

  test('Unique / Check / FK 原地编辑草稿构建与外键引用守门', () => {
    const pg = makeTwoTables('pg');
    const uqId = addUnique(pg.m, pg.parent.id, [pg.pA, pg.pC], true, 'uq_pg');
    addForeignKey(pg.m, pg.child.id, [pg.cA, pg.cB], pg.parent.id, [pg.pA, pg.pC], {}, 'fk_ref_uq');

    let uqDraft = draftFromUnique(pg.m.objects[uqId] as Unique);
    uqDraft = moveUniqueColumn(uqDraft, 0, 1);
    expect(uqDraft.columns).toEqual([pg.pC, pg.pA]);
    // 尝试把被外键引用的 PG UNIQUE 改为 DEFERRABLE 被前端校验拦截
    const uqBlocked = validateAndBuildUniquePayload(
      pg.m,
      pg.parent,
      { ...uqDraft, deferrable: true },
      { mode: 'edit', editingId: uqId },
    );
    expect(uqBlocked).toMatchObject({ ok: false, code: 'fk_referenced' });

    // toggleUniqueColumn 添加/移除列与 payload 构造
    let addUqDraft = toggleUniqueColumn(emptyUniqueDraft(), pg.pC, true);
    addUqDraft = {
      ...addUqDraft,
      name: 'uq_custom',
      nullsNotDistinct: true,
      deferrable: true,
      initiallyDeferred: true,
    };
    const addUqRes = validateAndBuildUniquePayload(pg.m, pg.parent, addUqDraft, { mode: 'add' });
    expect(addUqRes.ok).toBe(true);
    if (addUqRes.ok) {
      expect(buildAddUniqueArgs('u1', pg.parent.id, addUqRes)).toMatchObject({
        name: 'uq_custom',
        nullsNotDistinct: true,
        deferrable: true,
        initiallyDeferred: true,
      });
      expect(buildUpdateUniqueArgs('u1', addUqRes)).toMatchObject({
        nullsNotDistinct: true,
        deferrable: true,
        initiallyDeferred: true,
      });
    }

    // Check add/edit
    const ckId = addCheck(pg.m, pg.parent.id, 'a > 0', 'ck_pg', true);
    const ckDraft = draftFromCheck(pg.m.objects[ckId] as Check);
    expect(ckDraft.noInherit).toBe(true);
    const ckRes = validateAndBuildCheckPayload(
      pg.m,
      pg.parent,
      { ...ckDraft, expr: 'a >= 1', noInherit: false },
      { mode: 'edit' },
    );
    expect(ckRes.ok).toBe(true);
    if (ckRes.ok) {
      expect(buildUpdateCheckArgs(ckId, ckRes)).toEqual({ id: ckId, expr: 'a >= 1', noInherit: false });
      expect(buildAddCheckArgs('c_new', pg.parent.id, { ...ckRes, explicitName: 'ck_pos' })).toEqual({
        id: 'c_new',
        table: pg.parent.id,
        name: 'ck_pos',
        expr: 'a >= 1',
      });
    }

    // FK edit round-trip
    const fkObj = pg.m.objects.fk_ref_uq as ForeignKey;
    const fkEditDraft = draftFromForeignKey(pg.m, fkObj);
    expect(fkEditDraft.targetKeyId).toBe(uqId);
    const fkEditRes = validateAndBuildForeignKeyPayload(
      pg.m,
      pg.child,
      { ...fkEditDraft, onUpdate: 'cascade', match: 'full' },
      { mode: 'edit' },
    );
    expect(fkEditRes.ok).toBe(true);
    if (fkEditRes.ok) {
      expect(buildUpdateForeignKeyArgs(fkObj.id, fkEditRes)).toMatchObject({
        id: fkObj.id,
        onUpdate: 'cascade',
        match: 'full',
      });
    }
  });

  test('全部 ConstraintValidationCode 在中英文下都有本地化文案且英文零中文字符透传', async () => {
    const allCodes: ConstraintValidationCode[] = [
      'empty_columns',
      'duplicate_columns',
      'invalid_name',
      'duplicate_name',
      'empty_expr',
      'no_inherit_unsupported',
      'no_inherit_partitioned',
      'nulls_not_distinct_unsupported',
      'deferrable_unsupported',
      'initially_deferred_requires_deferrable',
      'clustered_conflict',
      'fk_missing_ref_table',
      'fk_no_target_key',
      'fk_empty_pairs',
      'fk_missing_column',
      'fk_missing_ref_column',
      'fk_duplicate_ref_columns',
      'fk_ref_not_supported',
      'fk_action_unsupported',
      'fk_match_unsupported',
      'fk_referenced',
    ];
    const hasCjk = /[\u4e00-\u9fff]/;

    await i18n.changeLanguage('en');
    for (const code of allCodes) {
      const msg = localizeConstraintValidationError({ ok: false, code, detail: 'fk_test' }, (k, o) =>
        o ? i18n.t(k, o) : i18n.t(k),
      );
      expect(msg.length).toBeGreaterThan(0);
      expect(hasCjk.test(msg)).toBe(false);
    }

    await i18n.changeLanguage('zh');
    for (const code of allCodes) {
      const msg = localizeConstraintValidationError({ ok: false, code, detail: 'fk_test' }, (k, o) =>
        o ? i18n.t(k, o) : i18n.t(k),
      );
      expect(msg.length).toBeGreaterThan(0);
    }
  });
});

describe('ConstraintSection 组件渲染与 E2E 兼容性', () => {
  test('四方言摘要渲染、徽标、MSSQL CLUSTERED 勾选与复合 PK 上下重排控件', () => {
    // PG: 复合 PK 重排按钮 + UNIQUE NULLS NOT DISTINCT + DEFERRABLE + CHECK NO INHERIT + FK MATCH FULL
    const pg = makeTwoTables('pg');
    const uq = addUnique(pg.m, pg.parent.id, [pg.pC], true, 'uq_pg', undefined, {
      deferrable: true,
      initiallyDeferred: true,
    });
    const ck = addCheck(pg.m, pg.parent.id, 'a > 0', 'ck_pg', true);
    const fk = addForeignKey(pg.m, pg.child.id, [pg.cA, pg.cB], pg.parent.id, [pg.pA, pg.pB], {
      onDelete: 'cascade',
      onUpdate: 'restrict',
      match: 'full',
      deferrable: true,
      initiallyDeferred: true,
    });

    expect(formatPkSummary(pg.m, pg.m.objects[pg.pkId] as PrimaryKey).primary).toBe('(a, b)');
    expect(formatUniqueSummary(pg.m, pg.m.objects[uq] as Unique)).toEqual({
      primary: 'UNIQUE (c)',
      badges: ['NULLS NOT DISTINCT', 'DEFERRABLE INITIALLY DEFERRED'],
    });
    expect(formatCheckSummary(pg.m, pg.m.objects[ck] as Check).badges).toEqual(['NO INHERIT']);
    expect(formatForeignKeySummary(pg.m, pg.m.objects[fk] as ForeignKey).badges).toEqual([
      'ON DELETE CASCADE',
      'ON UPDATE RESTRICT',
      'MATCH FULL',
      'DEFERRABLE INITIALLY DEFERRED',
    ]);

    const parentHtml = renderTableInspector(pg.m, pg.parent.id);
    expect(parentHtml).toContain('NULLS NOT DISTINCT');
    expect(parentHtml).toContain('DEFERRABLE INITIALLY DEFERRED');
    expect(parentHtml).toContain('NO INHERIT');
    expect(parentHtml).toContain('上移主键列 a');
    expect(parentHtml).toContain('下移主键列 b');
    expect(parentHtml).toContain('表达式 parents_a_check');

    // 只读态隐藏所有编辑/重排/删除按钮
    const roHtml = renderTableInspector(pg.m, pg.parent.id, true);
    expect(roHtml).not.toContain('上移主键列');
    expect(roHtml).not.toContain('添加约束');

    const childHtml = renderTableInspector(pg.m, pg.child.id);
    expect(childHtml).toContain('ON DELETE CASCADE');
    expect(childHtml).toContain('ON UPDATE RESTRICT');
    expect(childHtml).toContain('MATCH FULL');
    expect(childHtml).toContain('DEFERRABLE INITIALLY DEFERRED');

    // MSSQL: 保持 E2E 精确文本 `CLUSTERED (id)` / `NONCLUSTERED (id)` 与 `UNIQUE NONCLUSTERED (c)`
    const ms = makeTwoTables('mssql');
    setPrimaryKey(ms.m, ms.parent.id, [ms.pA], ms.pkId);
    addUnique(ms.m, ms.parent.id, [ms.pC]);
    const msHtml = renderTableInspector(ms.m, ms.parent.id);
    expect(msHtml).toContain('CLUSTERED (a)');
    expect(msHtml).toContain('UNIQUE NONCLUSTERED (c)');
    expect(msHtml).toContain('pkClustered');
  });

  test('B2 / B1 / B5 / B6: 单列与复合 FK 摘要格式、存量 PG/MSSQL 约束草稿归一化与 PG/SQLite 重复子列放行', () => {
    // B2: 单列 FK 不加括号（兼容 e2e/copy-paste.spec.ts），复合 FK 保留括号
    const sq = makeTwoTables('sqlite');
    const uqSingle = addUnique(sq.m, sq.parent.id, [sq.pA], false, 'uq_a');
    expect(uqSingle).toBe('uq_a');
    const fkSingle = addForeignKey(sq.m, sq.child.id, [sq.cA], sq.parent.id, [sq.pA], {}, 'fk_single');
    const fkComposite = addForeignKey(
      sq.m,
      sq.child.id,
      [sq.cA, sq.cB],
      sq.parent.id,
      [sq.pA, sq.pB],
      {},
      'fk_composite',
    );
    expect(formatForeignKeySummary(sq.m, sq.m.objects[fkSingle] as ForeignKey).primary).toBe(
      'pa → parents.a',
    );
    expect(formatForeignKeySummary(sq.m, sq.m.objects[fkComposite] as ForeignKey).primary).toBe(
      '(pa, pb) → parents.(a, b)',
    );

    // B1: 存量 PG Unique 缺失 deferrable / initiallyDeferred 时，草稿安全归一化为 false
    const pg = makeTwoTables('pg');
    const uqLegacyId = addUnique(pg.m, pg.parent.id, [pg.pC], false, 'uq_legacy');
    const legacyUqObj = pg.m.objects[uqLegacyId] as unknown as Record<string, unknown>;
    delete legacyUqObj.deferrable;
    delete legacyUqObj.initiallyDeferred;
    const legacyUqDraft = draftFromUnique(pg.m.objects[uqLegacyId] as Unique);
    expect(legacyUqDraft.deferrable).toBe(false);
    expect(legacyUqDraft.initiallyDeferred).toBe(false);

    // B5: 存量 MSSQL 外键含 restrict 时，编辑草稿归一化为 noAction 并可正常保存
    const ms = makeTwoTables('mssql');
    const msFkId = addForeignKey(ms.m, ms.child.id, [ms.cA, ms.cB], ms.parent.id, [ms.pA, ms.pB]);
    const msFk = ms.m.objects[msFkId] as ForeignKey;
    msFk.onDelete = 'restrict';
    msFk.onUpdate = 'restrict';
    const msEditDraft = draftFromForeignKey(ms.m, msFk);
    expect(msEditDraft.onDelete).toBe('noAction');
    expect(msEditDraft.onUpdate).toBe('noAction');
    expect(validateAndBuildForeignKeyPayload(ms.m, ms.child, msEditDraft, { mode: 'edit' }).ok).toBe(true);

    // B6: PG / SQLite 放行重复子列 (a, a) -> (a, b)，MySQL / MSSQL 拒绝为 duplicate_columns
    for (const d of ['pg', 'sqlite'] as const) {
      const m = emptyModel(d);
      const s = createSchema(m, getDialect(d).capabilities.defaultSchema);
      const p = createTable(m, s, 'p', 't_p');
      const px = addColumn(m, p, {
        id: 'px',
        name: 'x',
        type: d === 'sqlite' ? 'INTEGER' : 'integer',
        notNull: true,
      });
      const py = addColumn(m, p, {
        id: 'py',
        name: 'y',
        type: d === 'sqlite' ? 'INTEGER' : 'integer',
        notNull: true,
      });
      addPrimaryKey(m, p, [px, py], 'pk_p');
      const c = createTable(m, s, 'c', 't_c');
      const ca = addColumn(m, c, { id: 'ca', name: 'a', type: d === 'sqlite' ? 'INTEGER' : 'integer' });
      let fkDraft = selectForeignKeyRefTable(m, emptyForeignKeyDraft(), p);
      fkDraft = updateForeignKeyPair(fkDraft, 0, { column: ca });
      fkDraft = updateForeignKeyPair(fkDraft, 1, { column: ca });
      expect(validateAndBuildForeignKeyPayload(m, m.objects[c] as Table, fkDraft, { mode: 'add' }).ok).toBe(
        true,
      );
    }

    for (const d of ['mysql', 'mssql'] as const) {
      const t = makeTwoTables(d);
      let fkDraft = selectForeignKeyRefTable(t.m, emptyForeignKeyDraft(), t.parent.id);
      fkDraft = updateForeignKeyPair(fkDraft, 0, { column: t.cA });
      fkDraft = updateForeignKeyPair(fkDraft, 1, { column: t.cA });
      expect(validateAndBuildForeignKeyPayload(t.m, t.child, fkDraft, { mode: 'add' })).toMatchObject({
        ok: false,
        code: 'duplicate_columns',
      });
    }
  });
});
