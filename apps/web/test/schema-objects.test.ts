import type { Me, ProjectInfo, VersionInfo, VersionModel } from '@dowel/api';
import {
  addColumn,
  buildModelIndex,
  createEnum,
  createExtension,
  createSchema,
  createSequence,
  createTable,
  emptyModel,
  type Enum,
  type Model,
  type Schema,
  setEnumValues,
  setPartitionBy,
  setSequenceOwnedBy,
} from '@dowel/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, test } from 'vitest';

import { Inspector } from '../src/components/Inspector.tsx';
import { Sidebar } from '../src/components/Sidebar.tsx';
import i18n from '../src/i18n.ts';
import { ProjectProvider } from '../src/project.tsx';
import {
  analyzePublishedEnumValuesChange,
  availableSchemas,
  canMoveObjectToSchema,
  canRenameSchema,
  computeEnumInsertIndex,
  enumReferencingColumns,
  schemaChildCounts,
  schemaDeleteBlockReason,
  validateEnumLabel,
  validateExtensionInput,
} from '../src/schema-objects.ts';
import { Workspace } from '../src/workspace.ts';

afterEach(async () => {
  await i18n.changeLanguage('zh');
});

const makeProjectCtx = (dialect: 'pg' | 'mssql' | 'sqlite') => {
  const project: ProjectInfo = {
    id: 'proj-schema-obj',
    name: 'SchemaObj',
    slug: 'schema-obj',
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

const renderInspector = (opts: {
  model: Model;
  selected: string;
  versions?: VersionInfo[];
  versionModels?: Record<string, Model>;
}): string => {
  const dialect =
    opts.model.dialect === 'mssql' ? 'mssql' : opts.model.dialect === 'sqlite' ? 'sqlite' : 'pg';
  const ctx = makeProjectCtx(dialect);
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  qc.setQueryData<VersionInfo[]>(['versions', ctx.pid], opts.versions ?? []);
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
              selected: opts.selected,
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

describe('schema-objects 辅助逻辑', () => {
  test('availableSchemas 默认 schema 优先排序与删除/改名拦截规则', () => {
    const pg = emptyModel('pg');
    const sB = createSchema(pg, 'billing', 's_b');
    const pub = createSchema(pg, 'public', 's_pub');
    const sA = createSchema(pg, 'analytics', 's_a');
    expect(availableSchemas(pg).map((s) => s.name)).toEqual(['public', 'analytics', 'billing']);

    // 删除拦截：跨 schema 枚举引用
    const en = createEnum(pg, sB, 'plan', ['free', 'pro'], 'e_plan');
    const tPub = createTable(pg, pub, 'users', 't_users');
    addColumn(pg, tPub, { id: 'c_plan', name: 'plan', type: '', typeRef: en });
    expect(schemaDeleteBlockReason(pg, pg.objects[sB] as Schema)).toBe('enum_referenced_outside');
    expect(schemaDeleteBlockReason(pg, pg.objects[sA] as Schema)).toBeNull();

    // 最后一个 schema 禁止删除
    const pgOne = emptyModel('pg');
    const only = createSchema(pgOne, 'public', 's_only');
    expect(schemaDeleteBlockReason(pgOne, pgOne.objects[only] as Schema)).toBe('last_schema');

    // MSSQL dbo 禁止改名和删除
    const ms = emptyModel('mssql');
    const dbo = createSchema(ms, 'dbo', 's_dbo');
    const sales = createSchema(ms, 'sales', 's_sales');
    expect(canRenameSchema(ms, ms.objects[dbo] as Schema)).toBe(false);
    expect(schemaDeleteBlockReason(ms, ms.objects[dbo] as Schema)).toBe('mssql_dbo');
    expect(canRenameSchema(ms, ms.objects[sales] as Schema)).toBe(true);
    expect(schemaDeleteBlockReason(ms, ms.objects[sales] as Schema)).toBeNull();
  });

  test('枚举标签校验、插入位置计算与已发布重建风险分析', () => {
    expect(validateEnumLabel('', ['a'])).toBe('empty');
    expect(validateEnumLabel('a', ['a'])).toBe('duplicate');
    expect(validateEnumLabel('x'.repeat(64), ['a'])).toBe('too_long');
    expect(validateEnumLabel('b', ['a'])).toBeNull();

    const vals = ['draft', 'open', 'closed'];
    expect(computeEnumInsertIndex(vals, { kind: 'end' })).toBe(3);
    expect(computeEnumInsertIndex(vals, { kind: 'before', anchor: 'open' })).toBe(1);
    expect(computeEnumInsertIndex(vals, { kind: 'after', anchor: 'open' })).toBe(2);

    // 已发布枚举：仅追加 → add_only；重排/删值 → rebuild；分区键 → blocked_partition_key
    const pubModel = emptyModel('pg');
    const ps = createSchema(pubModel, 'public', 's1');
    const e1 = createEnum(pubModel, ps, 'status', ['a', 'b', 'c'], 'e1');
    const t = createTable(pubModel, ps, 'events', 't1');
    const c = addColumn(pubModel, t, { id: 'c1', name: 'st', type: '', typeRef: e1, notNull: true });

    const draftAdd = structuredClone(pubModel);
    (draftAdd.objects[e1] as Enum).values.push('d');
    expect(analyzePublishedEnumValuesChange(pubModel, draftAdd, draftAdd.objects[e1] as Enum).kind).toBe(
      'add_only',
    );

    const draftRebuild = structuredClone(pubModel);
    setEnumValues(draftRebuild, e1, ['b', 'a']);
    expect(
      analyzePublishedEnumValuesChange(pubModel, draftRebuild, draftRebuild.objects[e1] as Enum).kind,
    ).toBe('rebuild');

    // 分区键阻断
    const pubPart = structuredClone(pubModel);
    setPartitionBy(pubPart, t, {
      strategy: 'list',
      keys: [{ column: c, expr: null, opclass: null, collation: null }],
    });
    const draftPart = structuredClone(pubPart);
    setEnumValues(draftPart, e1, ['c', 'a']);
    const partAnalysis = analyzePublishedEnumValuesChange(pubPart, draftPart, draftPart.objects[e1] as Enum);
    expect(partAnalysis.kind).toBe('blocked_partition_key');
    expect(partAnalysis.blockingNames).toEqual(['events']);
    expect(enumReferencingColumns(draftPart, e1)).toHaveLength(1);
  });

  test('扩展名校验、schemaChildCounts 与序列移动权限', () => {
    const pg = emptyModel('pg');
    const pub = createSchema(pg, 'public', 's1');
    createExtension(pg, pub, 'pg_trgm', '1.6', 'ext1');
    const t = createTable(pg, pub, 'orders', 't1');
    const col = addColumn(pg, t, { id: 'c1', name: 'id', type: 'bigint', notNull: true });
    const seq = createSequence(pg, pub, 'orders_seq', {}, 'q1');
    setSequenceOwnedBy(pg, seq, col);

    expect(validateExtensionInput(pg, '')).toBe('name_empty');
    expect(validateExtensionInput(pg, 'pg_trgm')).toBe('name_duplicate');
    expect(validateExtensionInput(pg, 'a'.repeat(64))).toBe('name_too_long');
    expect(validateExtensionInput(pg, 'citext')).toBeNull();

    expect(schemaChildCounts(pg, pub)).toEqual({
      tables: 1,
      sequences: 1,
      enums: 0,
      extensions: 1,
      opaques: 0,
      total: 3,
    });
    expect(canMoveObjectToSchema(pg, pg.objects[seq] as never)).toBe(false);
    expect(canMoveObjectToSchema(pg, pg.objects[t] as never)).toBe(true);
  });
});

describe('Sidebar 与 Schema / Enum / Extension Inspector SSR 渲染', () => {
  test('PG Sidebar 渲染 Schema、枚举（含新增按钮）、序列与扩展分组', () => {
    const pg = emptyModel('pg');
    const pub = createSchema(pg, 'public', 's1');
    createEnum(pg, pub, 'status', ['open'], 'e1');
    createExtension(pg, pub, 'pg_trgm', '1.6', 'ext1');

    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(Sidebar, {
          model: pg,
          onSelect: () => {},
          onAddSchema: () => {},
          onAddEnum: () => {},
          onAddSequence: () => {},
          onAddExtension: () => {},
        }),
      ),
    );
    expect(html).toContain('public');
    expect(html).toContain('status');
    expect(html).toContain('pg_trgm');
    expect(html).toContain('1.6');
    expect(html).toContain('新建 Schema');
    expect(html).toContain('新建枚举');
    expect(html).toContain('添加扩展');
  });

  test('SchemaInspector / EnumInspector（含重建警告与 schema 下拉）/ ExtensionInspector / TableInspector 渲染', () => {
    const pub = emptyModel('pg');
    const s1 = createSchema(pub, 'public', 's1');
    const s2 = createSchema(pub, 'app', 's2');
    const en = createEnum(pub, s1, 'mood', ['happy', 'sad'], 'e1');
    const ext = createExtension(pub, s1, 'citext', '1.6', 'ext1');
    const t = createTable(pub, s1, 'notes', 't1');
    addColumn(pub, t, { id: 'c1', name: 'id', type: 'bigint', notNull: true });
    addColumn(pub, t, { id: 'c2', name: 'mood', type: '', typeRef: en });

    const draft = structuredClone(pub);
    setEnumValues(draft, en, ['sad', 'happy']);
    const versions: VersionInfo[] = [
      {
        id: 'v1',
        number: 1,
        name: 'v1',
        seq: 1,
        parentId: null,
        createdAt: '2026-01-01T00:00:00Z',
        createdBy: 'admin',
        verifiedAt: '2026-01-01T00:00:00Z',
        verifiedOn: [],
        edited: false,
        latest: true,
        retiredAt: null,
        retiredBy: null,
        executed: false,
        unretirable: false,
        restoredAt: null,
      },
    ];

    const schHtml = renderInspector({ model: draft, selected: s2, versions });
    expect(schHtml).toContain('schemaName');
    expect(schHtml).toContain('app');

    const enumHtml = renderInspector({
      model: draft,
      selected: en,
      versions,
      versionModels: { v1: pub },
    });
    expect(enumHtml).toContain('enumSchema');
    expect(enumHtml).toContain('enumInsertPosition');
    expect(enumHtml).toContain('重排或删除已发布枚举的值会在迁移时重建该类型');
    expect(enumHtml).toContain('notes.mood');

    const extHtml = renderInspector({ model: draft, selected: ext, versions });
    expect(extHtml).toContain('citext');
    expect(extHtml).toContain('1.6');
    expect(extHtml).toContain('extensionComment');

    const tblHtml = renderInspector({ model: draft, selected: t, versions });
    expect(tblHtml).toContain('tableSchema');
    expect(tblHtml).toContain('app');
  });
});
