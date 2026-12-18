// ADR 07 第 7 节前端展示与 SQL Server 选影单元测试：
// - EngineVersionDiffs 中性折叠展示（空时不渲染，非空时按版本渲染 <details>/<summary> 与属性对比表，支持截断提示）；
// - ReverifyUpgradeHint 在有 unverifiedEngineVersion 时渲染原地升级重新验证引导提示；
// - usableShadowEnv 对 SQL Server 按最低大版本优先（2019 < 2022 < 2025），与服务端一致。
import type { EngineVersionDiffSummary } from '@dowel/api';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, test } from 'vitest';

import { EngineVersionDiffs, ReverifyUpgradeHint } from '../src/components/VersionStatus.tsx';
import { usableShadowEnv } from '../src/envs.ts';
import i18n from '../src/i18n.ts';

const render = (node: ReactElement) => renderToStaticMarkup(createElement(I18nextProvider, { i18n }, node));

afterEach(async () => {
  await i18n.changeLanguage('zh');
});

describe('EngineVersionDiffs 与 ReverifyUpgradeHint（ADR 07 第 7 节）', () => {
  test('无差异时不渲染任何 DOM', () => {
    expect(render(createElement(EngineVersionDiffs, { diffs: undefined }))).toBe('');
    expect(render(createElement(EngineVersionDiffs, { diffs: [] }))).toBe('');
    expect(render(createElement(ReverifyUpgradeHint, { version: undefined }))).toBe('');
  });

  test('中英文下中性展示每个数据库完整版本的差异明细（含 null 与截断提示），不使用 danger 样式', async () => {
    const diffs: EngineVersionDiffSummary[] = [
      {
        engineVersion: '18.0',
        total: 3,
        items: [
          {
            object: 'public.orders.chk_qty',
            property: 'expr',
            baseValue: 'qty > 0',
            actualValue: '(qty > 0)',
          },
          {
            object: 'public.orders.note',
            property: 'comment',
            baseValue: 'memo',
            actualValue: null,
          },
        ],
      },
    ];

    await i18n.changeLanguage('zh');
    const zhHtml = render(createElement(EngineVersionDiffs, { diffs }));
    expect(zhHtml).toContain('data-testid="engine-version-diffs"');
    expect(zhHtml).toContain('<details');
    expect(zhHtml).toContain('18.0');
    expect(zhHtml).toContain('有 3 处数据库版本差异');
    expect(zhHtml).toContain('public.orders.chk_qty');
    expect(zhHtml).toContain('qty &gt; 0');
    expect(zhHtml).toContain('(qty &gt; 0)');
    expect(zhHtml).toContain('（无）');
    expect(zhHtml).toContain('仅显示前 2 / 3 处差异');
    expect(zhHtml).not.toContain('danger');

    await i18n.changeLanguage('en');
    const enHtml = render(createElement(EngineVersionDiffs, { diffs }));
    expect(enHtml).toContain('3 database version differences');
    expect(enHtml).toContain('Base model');
    expect(enHtml).toContain('Engine readback');
    expect(enHtml).toContain('(none)');
    expect(enHtml).toContain('Showing 2 of 3 differences');

    // 单数差异：英文使用单数 difference，中文保持自然表达
    const singleDiff: EngineVersionDiffSummary[] = [
      {
        engineVersion: '18.0',
        total: 1,
        items: [
          {
            object: 'public.orders.chk_qty',
            property: 'expr',
            baseValue: 'qty > 0',
            actualValue: '(qty > 0)',
          },
        ],
      },
    ];
    const enSingle = render(createElement(EngineVersionDiffs, { diffs: singleDiff }));
    expect(enSingle).toContain('1 database version difference');
    expect(enSingle).not.toContain('1 database version differences');
    await i18n.changeLanguage('zh');
    const zhSingle = render(createElement(EngineVersionDiffs, { diffs: singleDiff }));
    expect(zhSingle).toContain('有 1 处数据库版本差异');
  });

  test('ReverifyUpgradeHint 在中英文下正确提示重新验证', async () => {
    await i18n.changeLanguage('zh');
    const zhHtml = render(createElement(ReverifyUpgradeHint, { version: '18.0' }));
    expect(zhHtml).toContain('18.0');
    expect(zhHtml).toContain('重新验证');

    await i18n.changeLanguage('en');
    const enHtml = render(createElement(ReverifyUpgradeHint, { version: '18.0' }));
    expect(enHtml).toContain('18.0');
    expect(enHtml).toContain('re-verify');
  });

  test('usableShadowEnv 对 SQL Server 按最低大版本优先（2019 < 2022 < 2025）且不可用时回退', () => {
    const mk = (
      name: string,
      engineVersionNum: number | null,
      o?: { production?: boolean; shadowUrl?: string | null },
    ) => ({
      name,
      engineVersionNum,
      production: o?.production ?? false,
      allowSameInstance: false,
      shadowUrl: o?.shadowUrl ?? null,
    });

    const s2025 = mk('sql2025', 170000, { shadowUrl: 'mssql://x/s' });
    const s2022 = mk('sql2022', 160000);
    const s2019 = mk('sql2019', 150000);
    const s2019Prod = mk('sql2019-prod', 150000, { production: true });

    expect(usableShadowEnv([s2025, s2022, s2019], 'mssql')?.name).toBe('sql2019');
    expect(usableShadowEnv([s2025, s2022, s2019Prod], 'mssql')?.name).toBe('sql2022');
  });
});
