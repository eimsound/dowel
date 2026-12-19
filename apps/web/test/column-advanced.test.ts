import {
  addCheck,
  addColumn,
  type Column,
  createEnum,
  createSchema,
  createSequence,
  createTable,
  emptyModel,
  renameKey,
  renameNotNull,
  setCollation,
  setColumnExt,
  setDefault,
  setIdentity,
} from '@dowel/core';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, test } from 'vitest';

import {
  availableDefaultSequences,
  canEditPgNotNullName,
  collationPlaceholder,
  columnCollationState,
  columnDefaultMode,
  isColumnDefaultDisabled,
  pgIdentityOptionPlaceholders,
  planMysqlNumericFlagToggle,
  validateColumnCollation,
  validatePgIdentityOptionField,
  validatePgIdentitySequenceName,
  validatePgNotNullName,
} from '../src/column-advanced.ts';
import {
  ColumnCollationEditor,
  ColumnDefaultEditor,
  PgIdentityOptionsEditor,
  PgNotNullNameEditor,
} from '../src/components/ColumnAdvancedSection.tsx';
import i18n from '../src/i18n.ts';
import type { SequenceTranslator } from '../src/sequence-inspector.ts';
import { Workspace } from '../src/workspace.ts';

afterEach(async () => {
  await i18n.changeLanguage('zh');
});

const render = (el: React.ReactElement) => renderToStaticMarkup(createElement(I18nextProvider, { i18n }, el));

const tr: SequenceTranslator = (key, params) => (params ? i18n.t(key, params) : i18n.t(key));

describe('列高级属性辅助逻辑（#169 / #225）', () => {
  test('四方言排序规则占位符、校验与显隐控制', () => {
    expect(collationPlaceholder('pg')).toBe('pg_catalog."C"');
    expect(collationPlaceholder('mysql')).toBe('utf8mb4_unicode_ci');
    expect(collationPlaceholder('mssql')).toBe('Latin1_General_CS_AS');
    expect(collationPlaceholder('sqlite')).toBe('NOCASE');

    expect(validateColumnCollation('pg', '"C"')).toBeNull();
    expect(validateColumnCollation('pg', 'pg_catalog."C"')).toBeNull();
    expect(validateColumnCollation('pg', 'pg_catalog."default"')).toBeNull();
    expect(validateColumnCollation('pg', 'public.c')).toBeNull();
    expect(validateColumnCollation('pg', 'public.posix')).toBeNull();
    expect(validateColumnCollation('pg', 'C')).not.toBeNull();
    expect(validateColumnCollation('pg', 'POSIX')).not.toBeNull();
    expect(validateColumnCollation('pg', 'pg_catalog.c')).not.toBeNull();
    expect(validateColumnCollation('pg', 'default')).not.toBeNull();
    expect(validateColumnCollation('pg', '"; DROP TABLE t; --')).not.toBeNull();
    expect(validateColumnCollation('mysql', 'utf8mb4_unicode_ci')).toBeNull();
    expect(validateColumnCollation('mysql', 'bad-coll')).not.toBeNull();
    expect(validateColumnCollation('mssql', 'Latin1_General_CS_AS')).toBeNull();
    expect(validateColumnCollation('mssql', 'bad coll')).not.toBeNull();
    expect(validateColumnCollation('sqlite', 'NOCASE')).toBeNull();

    const ms = emptyModel('mssql');
    const dbo = createSchema(ms, 'dbo');
    const t = createTable(ms, dbo, 'docs');
    const plain = addColumn(ms, t, { id: 'c1', name: 'a', type: 'nvarchar(50)' });
    const numCol = addColumn(ms, t, { id: 'c3', name: 'n', type: 'int' });
    const comp = addColumn(ms, t, {
      id: 'c2',
      name: 'b',
      type: 'nvarchar(50)',
      generated: { expr: 'upper([a])', stored: false },
    });
    expect(columnCollationState('mssql', ms.objects[plain] as Column, false)).toEqual({
      visible: true,
      disabled: false,
    });
    expect(columnCollationState('mssql', ms.objects[numCol] as Column, false)).toEqual({
      visible: false,
      disabled: true,
    });
    expect(columnCollationState('mssql', ms.objects[comp] as Column, false)).toEqual({
      visible: false,
      disabled: true,
    });
    expect(columnCollationState('pg', ms.objects[plain] as Column, true)).toEqual({
      visible: true,
      disabled: true,
    });

    const pg = emptyModel('pg');
    const pub = createSchema(pg, 'public');
    const pt = createTable(pg, pub, 't');
    const mood = createEnum(pg, pub, 'mood', ['ok', 'sad']);
    const enumCol = addColumn(pg, pt, { id: 'ce', name: 'm', type: '', typeRef: mood });
    expect(columnCollationState('pg', pg.objects[enumCol] as Column, false)).toEqual({
      visible: false,
      disabled: true,
    });
    const pgInt = addColumn(pg, pt, { id: 'p1', name: 'id', type: 'integer' });
    const pgArr = addColumn(pg, pt, { id: 'p2', name: 'tags', type: 'text[]' });
    const pgCitext = addColumn(pg, pt, { id: 'p3', name: 'email', type: 'citext' });
    expect(columnCollationState('pg', pg.objects[pgInt] as Column, false)).toEqual({
      visible: false,
      disabled: true,
    });
    expect(columnCollationState('pg', pg.objects[pgArr] as Column, false)).toEqual({
      visible: true,
      disabled: false,
    });
    expect(columnCollationState('pg', pg.objects[pgCitext] as Column, false)).toEqual({
      visible: true,
      disabled: false,
    });
  });

  test('PG / MSSQL 序列默认值候选列表、模式判断与禁用规则', () => {
    for (const dialect of ['pg', 'mssql'] as const) {
      const m = emptyModel(dialect);
      const s1 = createSchema(m, dialect === 'pg' ? 'public' : 'dbo');
      const s2 = createSchema(m, 'app');
      const seqB = createSequence(m, s1, 'z_seq');
      const seqA = createSequence(m, s2, 'a_seq');
      const t = createTable(m, s1, 'orders');
      const c = addColumn(m, t, { id: 'c1', name: 'id', type: 'bigint' });

      expect(availableDefaultSequences(m).map((x) => x.label)).toEqual([
        'app.a_seq',
        `${dialect === 'pg' ? 'public' : 'dbo'}.z_seq`,
      ]);
      expect(columnDefaultMode(m.objects[c] as Column)).toBe('expr');
      expect(isColumnDefaultDisabled(dialect, m.objects[c] as Column)).toBe(false);

      setDefault(m, c, { nextval: seqA });
      expect(columnDefaultMode(m.objects[c] as Column)).toBe('sequence');

      setDefault(m, c, { expr: '0' });
      expect(columnDefaultMode(m.objects[c] as Column)).toBe('expr');
      expect(seqB).toBeTruthy();
    }

    const sq = emptyModel('sqlite');
    createSchema(sq, 'main');
    expect(availableDefaultSequences(sq)).toEqual([]);
  });

  test('PG IDENTITY 序列参数校验、占位符与序列名冲突校验（中英文 i18n）', async () => {
    const m = emptyModel('pg');
    const s = createSchema(m, 'public');
    createSequence(m, s, 'taken_seq');
    const t = createTable(m, s, 'items');
    const c = addColumn(m, t, { id: 'c1', name: 'id', type: 'smallint' });
    setIdentity(m, c, { always: false });
    const col = m.objects[c] as Column;

    expect(pgIdentityOptionPlaceholders(col.identity!.options)).toEqual({
      min: '1',
      max: '32767',
      start: '1',
    });
    expect(validatePgIdentityOptionField(col.identity!.options, 'max', '50000', tr)).not.toBeNull();
    expect(validatePgIdentityOptionField(col.identity!.options, 'increment', '0', tr)).not.toBeNull();
    expect(validatePgIdentityOptionField(col.identity!.options, 'cache', '0', tr)).not.toBeNull();
    expect(validatePgIdentityOptionField(col.identity!.options, 'start', '100', tr)).toBeNull();

    expect(validatePgIdentitySequenceName(m, col, 'taken_seq', tr)).toContain('已被占用');
    expect(validatePgIdentitySequenceName(m, col, 'items_id_seq', tr)).toBeNull();
    expect(validatePgIdentitySequenceName(m, col, 'custom_id_seq', tr)).toBeNull();
    expect(validatePgIdentitySequenceName(m, col, '', tr)).toBeNull();
    expect(validatePgIdentitySequenceName(m, col, 'x'.repeat(64), tr)).toContain('63');

    await i18n.changeLanguage('en');
    const enErr = validatePgIdentitySequenceName(m, col, 'taken_seq', tr);
    expect(enErr).toBe('Name taken_seq is already taken');
  });

  test('PG 18+ NOT NULL 约束名版本门禁与冲突校验（中英文 i18n）', async () => {
    expect(canEditPgNotNullName(17)).toBe(false);
    expect(canEditPgNotNullName(18)).toBe(true);
    expect(canEditPgNotNullName(19)).toBe(true);
    expect(canEditPgNotNullName(null)).toBe(true);

    const m = emptyModel('pg');
    const s = createSchema(m, 'public');
    const t = createTable(m, s, 'items');
    const c = addColumn(m, t, { id: 'c1', name: 'id', type: 'bigint', notNull: true });
    const ck = addCheck(m, t, 'id > 0');
    renameKey(m, ck, 'ck_pos');
    const col = m.objects[c] as Column;

    expect(validatePgNotNullName(m, col, 'ck_pos', tr)).toContain('已被占用');
    expect(validatePgNotNullName(m, col, 'nn_items_id', tr)).toBeNull();
    expect(validatePgNotNullName(m, col, '', tr)).toBeNull();
    expect(validatePgNotNullName(m, col, 'x'.repeat(64), tr)).toContain('63');

    await i18n.changeLanguage('en');
    const enErr = validatePgNotNullName(m, col, 'ck_pos', tr);
    expect(enErr).toBe('Name ck_pos is already taken');
  });

  test('MySQL UNSIGNED / ZEROFILL 联动补丁并清理弃用 legacy 字段', () => {
    const m = emptyModel('mysql');
    const s = createSchema(m, 'default');
    const t = createTable(m, s, 'stats');
    const c = addColumn(m, t, {
      id: 'c1',
      name: 'cnt',
      type: 'int',
      ext: { mysql: { enumValues: ['old'] } },
    });
    const col = m.objects[c] as Column;

    // 开启 ZEROFILL → 自动开启 UNSIGNED 并清理 enumValues/setValues
    expect(planMysqlNumericFlagToggle(col, 'zerofill', true)).toEqual({
      nextType: null,
      extPatch: { enumValues: undefined, setValues: undefined, unsigned: true, zerofill: true },
    });
    setColumnExt(m, c, { mysql: { unsigned: true, zerofill: true } });

    // 关闭 ZEROFILL → 保留 UNSIGNED
    expect(planMysqlNumericFlagToggle(m.objects[c] as Column, 'zerofill', false)).toEqual({
      nextType: null,
      extPatch: { enumValues: undefined, setValues: undefined, unsigned: true, zerofill: undefined },
    });

    // 关闭 UNSIGNED → 同时清除 ZEROFILL
    expect(planMysqlNumericFlagToggle(m.objects[c] as Column, 'unsigned', false)).toEqual({
      nextType: null,
      extPatch: { enumValues: undefined, setValues: undefined, unsigned: undefined, zerofill: undefined },
    });
  });
});

describe('列高级属性组件渲染（ColumnAdvancedSection）', () => {
  test('PG 渲染序列默认值切换、可编辑排序规则、完整 IDENTITY 选项与 NOT NULL 约束名（含 PG < 18 门禁）', () => {
    const m = emptyModel('pg');
    const s = createSchema(m, 'public');
    const seq = createSequence(m, s, 'orders_seq');
    const t = createTable(m, s, 'orders');
    const cId = addColumn(m, t, { id: 'c_id', name: 'id', type: 'bigint', notNull: true });
    const cCode = addColumn(m, t, { id: 'c_code', name: 'code', type: 'text' });
    setIdentity(m, cId, {
      always: true,
      options: { start: '100', increment: '2', cache: '5', cycle: true },
      sequenceName: 'orders_custom_seq',
    });
    renameNotNull(m, cId, 'nn_orders_id');
    setDefault(m, cCode, { nextval: seq });
    setCollation(m, cCode, '"C"');

    const ws = new Workspace('proj-adv');
    const colId = m.objects[cId] as Column;
    const colCode = m.objects[cCode] as Column;

    const defHtml = render(
      createElement(ColumnDefaultEditor, { ws, model: m, column: colCode, readOnly: false }),
    );
    expect(defHtml).toContain('public.orders_seq');
    expect(defHtml).toContain('表达式');
    expect(defHtml).toContain('序列');

    const collHtml = render(
      createElement(ColumnCollationEditor, {
        ws,
        model: m,
        column: colCode,
        isPartKey: false,
        readOnly: false,
      }),
    );
    expect(collHtml).toContain('value="&quot;C&quot;"');
    expect(collHtml).toContain('清除排序规则');

    const idHtml = render(
      createElement(PgIdentityOptionsEditor, { ws, model: m, column: colId, tableId: t, readOnly: false }),
    );
    expect(idHtml).toContain('BY DEFAULT');
    expect(idHtml).toContain('ALWAYS');
    expect(idHtml).toContain('orders_custom_seq');
    expect(idHtml).toContain('恢复推导名');
    expect(idHtml).toContain('value="100"');

    const nn18Html = render(
      createElement(PgNotNullNameEditor, {
        ws,
        model: m,
        column: colId,
        tableId: t,
        targetPgMajor: 18,
        readOnly: false,
      }),
    );
    expect(nn18Html).toContain('nn_orders_id');
    expect(nn18Html).not.toContain('PostgreSQL 18+');

    const nn17Html = render(
      createElement(PgNotNullNameEditor, {
        ws,
        model: m,
        column: colId,
        tableId: t,
        targetPgMajor: 17,
        readOnly: false,
      }),
    );
    expect(nn17Html).toContain('PostgreSQL 18+');
    expect(nn17Html).toContain('disabled=""');
  });

  test('MSSQL 渲染序列默认值且计算列隐藏排序规则', () => {
    const m = emptyModel('mssql');
    const dbo = createSchema(m, 'dbo');
    const seq = createSequence(m, dbo, 'seq_order');
    const t = createTable(m, dbo, 'orders');
    const cId = addColumn(m, t, { id: 'c_id', name: 'id', type: 'bigint', default: { nextval: seq } });
    const cComp = addColumn(m, t, {
      id: 'c_comp',
      name: 'comp',
      type: 'bigint',
      generated: { expr: '[id] + 1', stored: false },
    });

    const ws = new Workspace('proj-adv');
    const defHtml = render(
      createElement(ColumnDefaultEditor, {
        ws,
        model: m,
        column: m.objects[cId] as Column,
        readOnly: false,
      }),
    );
    expect(defHtml).toContain('dbo.seq_order');

    const compCollHtml = render(
      createElement(ColumnCollationEditor, {
        ws,
        model: m,
        column: m.objects[cComp] as Column,
        isPartKey: false,
        readOnly: false,
      }),
    );
    expect(compCollHtml).toBe('');
  });
});
