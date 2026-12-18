import type { Me, ProjectInfo, VersionInfo, VersionModel } from '@dowel/api';
import {
  addColumn,
  analyzeSequenceMigrationGuard,
  buildModelIndex,
  createSchema,
  createSequence,
  createTable,
  emptyModel,
  type Model,
  type Sequence,
  type SequenceOptionError,
  updateSequence,
} from '@dowel/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, test } from 'vitest';

import { Inspector } from '../src/components/Inspector.tsx';
import i18n from '../src/i18n.ts';
import { ProjectProvider } from '../src/project.tsx';
import {
  activePublishedHeadVersionId,
  eligibleSequenceOwnerColumns,
  formatSequenceGuardIssue,
  formatSequenceOptionError,
  sequenceMigrationGuardIssues,
  sequenceOptionPlaceholders,
  sequenceTypeLabel,
  validateSequenceOptionField,
  validateSequenceTypeChange,
} from '../src/sequence-inspector.ts';
import { Workspace } from '../src/workspace.ts';

afterEach(async () => {
  await i18n.changeLanguage('zh');
});

describe('序列检查器辅助逻辑', () => {
  test('sequenceOptionPlaceholders 按方言与步长方向推导默认 min/max/start', () => {
    expect(
      sequenceOptionPlaceholders('pg', {
        type: 'integer',
        increment: '1',
        min: null,
        max: null,
        start: null,
        cache: '1',
        cycle: false,
      }),
    ).toEqual({ min: '1', max: '2147483647', start: '1' });

    expect(
      sequenceOptionPlaceholders('pg', {
        type: 'smallint',
        increment: '-1',
        min: null,
        max: null,
        start: null,
        cache: '1',
        cycle: false,
      }),
    ).toEqual({ min: '-32768', max: '-1', start: '-1' });

    // PG 升序显式填写 min=100 后，start 默认占位同步变为 100
    expect(
      sequenceOptionPlaceholders('pg', {
        type: 'integer',
        increment: '1',
        min: '100',
        max: null,
        start: null,
        cache: '1',
        cycle: false,
      }),
    ).toEqual({ min: '1', max: '2147483647', start: '100' });

    expect(
      sequenceOptionPlaceholders('mssql', {
        type: 'smallint',
        increment: '1',
        min: null,
        max: null,
        start: null,
        cache: '0',
        cycle: false,
      }),
    ).toEqual({ min: '-32768', max: '32767', start: '-32768' });
  });

  test('validateSequenceOptionField 处理清空默认与跨字段冲突', () => {
    const base = {
      type: 'integer' as const,
      increment: '1',
      min: '10',
      max: '100',
      start: '20',
      cache: '1',
      cycle: false,
    };

    // min / max / start 留空会恢复为 null 并校验通过
    const clearedMin = validateSequenceOptionField('pg', base, 'min', '   ');
    expect(clearedMin.error).toBeNull();
    expect(clearedMin.nextOptions.min).toBeNull();

    // increment / cache 留空报错
    expect(validateSequenceOptionField('pg', base, 'increment', '').error?.code).toBe('invalid_int');
    expect(validateSequenceOptionField('pg', base, 'cache', '').error?.code).toBe('invalid_int');

    // 将 min='10', max=null 的 PG 升序序列改为降序 -1 会触发跨字段冲突（min 10 >= 默认降序 max -1）
    const flipErr = validateSequenceOptionField('pg', { ...base, max: null, start: null }, 'increment', '-1');
    expect(flipErr.error?.code).toBe('min_gte_max');

    // MSSQL 允许 cache=0，PG 不允许；MSSQL cache 上限 int32，PG cache 上限 int64
    expect(validateSequenceOptionField('mssql', base, 'cache', '0').error).toBeNull();
    expect(validateSequenceOptionField('mssql', base, 'cache', '2147483647').error).toBeNull();
    expect(validateSequenceOptionField('mssql', base, 'cache', '2147483648').error?.code).toBe(
      'cache_max_mssql',
    );
    expect(validateSequenceOptionField('pg', base, 'cache', '0').error?.code).toBe('cache_min_pg');
    expect(validateSequenceOptionField('pg', base, 'cache', '2147483648').error).toBeNull();
    expect(validateSequenceOptionField('pg', base, 'cache', '9223372036854775808').error?.code).toBe(
      'cache_max_pg',
    );

    // MSSQL |increment| > effMax - effMin 报错；PG smallint 允许大步长
    expect(validateSequenceOptionField('mssql', base, 'increment', '90').error).toBeNull();
    expect(validateSequenceOptionField('mssql', base, 'increment', '91').error?.code).toBe(
      'increment_exceeds_span',
    );
    expect(
      validateSequenceOptionField('pg', { ...base, type: 'smallint' }, 'increment', '100000').error,
    ).toBeNull();
  });

  test('validateSequenceTypeChange 拦截与当前边界/起始值冲突的类型缩窄', () => {
    const opts = {
      type: 'bigint' as const,
      increment: '1',
      min: null,
      max: '100000',
      start: '50000',
      cache: '1',
      cycle: false,
    };

    expect(validateSequenceTypeChange('pg', opts, 'smallint')?.code).toBe('max_out_of_range');
    expect(validateSequenceTypeChange('pg', opts, 'integer')).toBeNull();
  });

  test('eligibleSequenceOwnerColumns 仅列出同 schema 的表列并按表名、列名排序', () => {
    const m = emptyModel('pg');
    const pub = createSchema(m, 'public', 'public');
    const billing = createSchema(m, 'billing', 'billing');
    const tUsers = createTable(m, pub, 'users');
    const tOrders = createTable(m, pub, 'orders');
    const tInvoices = createTable(m, billing, 'invoices');

    const cUserId = addColumn(m, tUsers, { name: 'id', type: 'integer' });
    const cOrderSeq = addColumn(m, tOrders, { name: 'seq_no', type: 'integer' });
    const cOrderId = addColumn(m, tOrders, { name: 'id', type: 'integer' });
    addColumn(m, tInvoices, { name: 'id', type: 'integer' });

    const seqId = createSequence(m, pub, 'shared_seq');
    const seq = m.objects[seqId] as Sequence;

    expect(eligibleSequenceOwnerColumns(m, seq)).toEqual([
      { id: cOrderId, tableName: 'orders', columnName: 'id', label: 'orders.id' },
      { id: cOrderSeq, tableName: 'orders', columnName: 'seq_no', label: 'orders.seq_no' },
      { id: cUserId, tableName: 'users', columnName: 'id', label: 'users.id' },
    ]);
  });

  test('sequenceTypeLabel 在 MSSQL 下将 integer 显示为 int，且错误/规划拦截守护文案覆盖 zh/en（对齐 #224）', async () => {
    expect(sequenceTypeLabel('integer', 'mssql')).toBe('int');
    expect(sequenceTypeLabel('integer', 'pg')).toBe('integer');

    const opts = {
      type: 'integer' as const,
      increment: '1',
      min: '10',
      max: '100',
      start: '5',
      cache: '1',
      cycle: false,
    };
    const sampleErr: SequenceOptionError = {
      field: 'start',
      code: 'start_out_of_range',
      message: 'raw',
    };
    const mssqlTypeGuards = analyzeSequenceMigrationGuard(
      'mssql',
      { ...opts, start: '10' },
      { ...opts, type: 'bigint', start: '10' },
    );
    const pgRollbackGuards = analyzeSequenceMigrationGuard(
      'pg',
      { ...opts, min: '10', start: null },
      { ...opts, min: '1', start: null },
    );

    const t = (key: string, params?: Record<string, string>) =>
      String(params ? i18n.t(key, params) : i18n.t(key));
    expect(formatSequenceOptionError(sampleErr, opts, 'pg', t)).toContain('[10, 100]');
    expect(
      formatSequenceOptionError(
        { field: 'increment', code: 'increment_exceeds_span', message: 'raw' },
        { ...opts, increment: '91', start: '10' },
        'mssql',
        t,
      ),
    ).toContain('90');
    expect(
      formatSequenceOptionError(
        { field: 'cache', code: 'cache_max_mssql', message: 'raw' },
        { ...opts, cache: '2147483648' },
        'mssql',
        t,
      ),
    ).toContain('2147483647');
    expect(
      formatSequenceOptionError(
        { field: 'increment', code: 'increment_out_of_range', message: 'raw' },
        { ...opts, type: 'smallint', increment: '9223372036854775808' },
        'pg',
        t,
      ),
    ).toContain('9223372036854775807');
    expect(t('insp.sequenceCachePlaceholderMssql')).toContain('0');

    // #224：SQL Server 修改数据类型必须是规划期直接拦截，而非"通过 DROP + CREATE 重建"
    const zhTypeMsg = formatSequenceGuardIssue(mssqlTypeGuards[0]!, t);
    expect(zhTypeMsg).toContain('SQL Server');
    expect(zhTypeMsg).toContain('迁移规划将直接拦截');
    expect(zhTypeMsg).not.toContain('迁移时会通过 DROP + CREATE 重建');
    expect(formatSequenceGuardIssue(pgRollbackGuards[0]!, t)).toContain('回滚');

    await i18n.changeLanguage('en');
    expect(formatSequenceOptionError(sampleErr, opts, 'pg', t)).toContain('[10, 100]');
    expect(
      formatSequenceOptionError(
        { field: 'increment', code: 'increment_exceeds_span', message: 'raw' },
        { ...opts, increment: '91', start: '10' },
        'mssql',
        t,
      ),
    ).toContain('90');
    expect(
      formatSequenceOptionError(
        { field: 'cache', code: 'cache_max_mssql', message: 'raw' },
        { ...opts, cache: '2147483648' },
        'mssql',
        t,
      ),
    ).toContain('2147483647');
    expect(t('insp.sequenceCachePlaceholderMssql')).toContain('Enter 0');
    const enTypeMsg = formatSequenceGuardIssue(mssqlTypeGuards[0]!, t);
    expect(enTypeMsg).toContain('SQL Server');
    expect(enTypeMsg).toContain('will reject the change');
    expect(enTypeMsg).not.toContain('rebuilds it via DROP + CREATE');
    expect(formatSequenceGuardIssue(pgRollbackGuards[0]!, t)).toContain('rollback');
  });
});

describe('SequenceInspector 活跃已发布链头基线守门（Finding 3）', () => {
  const makeVersion = (
    overrides: Partial<VersionInfo> & Pick<VersionInfo, 'id' | 'number'>,
  ): VersionInfo => ({
    name: `v${overrides.number}`,
    seq: overrides.number,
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

  const makeProjectCtx = (dialect: 'pg' | 'mssql') => {
    const project: ProjectInfo = {
      id: 'proj-seq',
      name: 'Seq',
      slug: 'seq',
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

  const renderSequenceInspector = (opts: {
    model: Model;
    seqId: string;
    versions: VersionInfo[];
    versionModels?: Record<string, Model>;
  }): string => {
    const dialect = opts.model.dialect === 'mssql' ? 'mssql' : 'pg';
    const ctx = makeProjectCtx(dialect);
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
    });
    qc.setQueryData<VersionInfo[]>(['versions', ctx.pid], opts.versions);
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
                selected: opts.seqId,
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

  test('activePublishedHeadVersionId 忽略已作废版本并准确选出活跃链头', () => {
    expect(activePublishedHeadVersionId(undefined)).toBeNull();
    expect(activePublishedHeadVersionId([])).toBeNull();
    expect(
      activePublishedHeadVersionId([makeVersion({ id: 'v1', number: 1, retiredAt: '2026-01-02T00:00:00Z' })]),
    ).toBeNull();
    expect(
      activePublishedHeadVersionId([
        makeVersion({ id: 'v2', number: 2, retiredAt: '2026-01-02T00:00:00Z', latest: false }),
        makeVersion({ id: 'v1', number: 1, retiredAt: null, latest: true }),
      ]),
    ).toBe('v1');
  });

  test('项目已有已发布版本时，新建未发布序列不触发已发布迁移守护提示', () => {
    const published = emptyModel('mssql');
    const sch = createSchema(published, 'dbo', 's1');
    createSequence(published, sch, 'existing_seq', { type: 'integer', cache: '0' }, 'seq-pub');

    const draft = structuredClone(published);
    const newSeqId = createSequence(draft, sch, 'brand_new_seq', { type: 'bigint', cache: '0' }, 'seq-new');

    expect(sequenceMigrationGuardIssues('mssql', published, draft.objects[newSeqId] as Sequence)).toEqual([]);

    const html = renderSequenceInspector({
      model: draft,
      seqId: newSeqId,
      versions: [makeVersion({ id: 'v1', number: 1, latest: true })],
      versionModels: { v1: published },
    });
    expect(html).not.toContain(i18n.t('insp.seqGuard.mssqlTypeChange'));
    expect(html).not.toContain(i18n.t('insp.seqGuard.mssqlStartChange'));
    expect(html).not.toContain(i18n.t('insp.seqGuard.boundsExcludeOriginStart'));
  });

  test('仅存在已作废版本时，不触发任何已发布迁移守护提示', () => {
    const retiredModel = emptyModel('pg');
    const sch = createSchema(retiredModel, 'public', 's1');
    const seqId = createSequence(retiredModel, sch, 'orders_seq', { min: '1', max: '100' }, 'seq-1');

    const draft = structuredClone(retiredModel);
    updateSequence(draft, seqId, { min: '10', start: '10' });

    const html = renderSequenceInspector({
      model: draft,
      seqId,
      versions: [makeVersion({ id: 'v1', number: 1, retiredAt: '2026-01-02T00:00:00Z', latest: false })],
      versionModels: { v1: retiredModel },
    });
    expect(html).not.toContain(i18n.t('insp.seqGuard.boundsExcludeOriginStart'));
  });

  test('修改已发布序列后即使重新挂载（取消选中再选中 / 刷新页面），仍持续基于活跃链头基线展示守护提示，新版本发布后自动消除', () => {
    const v1Model = emptyModel('mssql');
    const sch = createSchema(v1Model, 'dbo', 's1');
    const seqId = createSequence(
      v1Model,
      sch,
      'invoice_seq',
      { type: 'integer', min: '1', max: '1000', start: '1', cache: '0' },
      'seq-1',
    );

    // 草稿已把类型从 integer 改为 bigint（此时挂载 Inspector 时 sequence.options 已经是改完后的草稿态）
    const draft = structuredClone(v1Model);
    updateSequence(draft, seqId, { type: 'bigint' });

    // 首次挂载 & 模拟卸载后重新挂载（每次 renderToStaticMarkup 都是全新的组件实例）
    const firstMountHtml = renderSequenceInspector({
      model: draft,
      seqId,
      versions: [makeVersion({ id: 'v1', number: 1, latest: true })],
      versionModels: { v1: v1Model },
    });
    const remountHtml = renderSequenceInspector({
      model: draft,
      seqId,
      versions: [makeVersion({ id: 'v1', number: 1, latest: true })],
      versionModels: { v1: v1Model },
    });
    expect(firstMountHtml).toContain(i18n.t('insp.seqGuard.mssqlTypeChange'));
    expect(remountHtml).toContain(i18n.t('insp.seqGuard.mssqlTypeChange'));
    expect(firstMountHtml).toContain(i18n.t('insp.sequenceCachePlaceholderMssql'));

    // 发布 v2 后，活跃链头基线更新为 v2（与草稿一致），守护横幅自动消除
    const afterPublishHtml = renderSequenceInspector({
      model: draft,
      seqId,
      versions: [
        makeVersion({ id: 'v2', number: 2, parentId: 'v1', latest: true }),
        makeVersion({ id: 'v1', number: 1, latest: false }),
      ],
      versionModels: { v1: v1Model, v2: draft },
    });
    expect(afterPublishHtml).not.toContain(i18n.t('insp.seqGuard.mssqlTypeChange'));
  });
});
