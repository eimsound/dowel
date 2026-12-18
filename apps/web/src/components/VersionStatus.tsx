// 版本的验证状态标记和验证报告：版本列表、详情、发布对话框共用。
// 术语见 GLOSSARY：版本、迁移、发布、影子库。
import type {
  EngineVersionDiffSummary,
  ReadbackDiffItem,
  StoredVerifyReport,
  UncoveredEnvironment,
  VerifyRecord,
  VerifyResponse,
  VersionInfo,
} from '@dowel/api';
import { BASELINE_VERSION_NAME } from '@dowel/api';
import type { Dialect } from '@dowel/core';
import type { TFunction } from 'i18next';
import { Archive, CircleCheck, CircleHelp, DatabaseBackup, Pencil } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { formatTime } from '../format.ts';
import { Banner } from './ui.tsx';

/** 版本在界面上的名字：v0 基线的名字本身已经带着 v0，这里换成“基线”，避免和 v0 标记重复 */
export const useVersionName = () => {
  const { t } = useTranslation();
  return (v: Pick<VersionInfo, 'name' | 'number'>) =>
    v.number === 0 && v.name === BASELINE_VERSION_NAME ? t('versions.baseline') : v.name;
};

/** `v3` 这样的序号标记 */
export const VersionNumber = ({ number }: { number: number }) => (
  <span className="chip shrink-0 font-mono">v{number}</span>
);

/**
 * 已作废（ADR 0013）的标记：文字 + 图标，不只靠颜色。title 说明谁什么时候作废的（接手时自动识别的没有作废人）
 */
export const RetiredBadge = ({
  v,
  id,
}: {
  v: { retiredAt: string | null; retiredBy?: string | null; restoredAt?: string | null };
  id?: string;
}) => {
  const { t } = useTranslation();
  if (!v.retiredAt) return null;
  // 归属说明对读屏可见（不只放在 title 里）：有作废人 / 接手时自动识别 / 作废人已删除
  const who = v.retiredBy
    ? t('vl.retiredBy', { name: v.retiredBy, time: formatTime(v.retiredAt) })
    : v.restoredAt
      ? t('vl.retiredAuto')
      : t('vl.retiredAt', { time: formatTime(v.retiredAt) });
  return (
    <span id={id} className="risk medium inline-flex items-center gap-1" title={who}>
      <Archive size={12} aria-hidden="true" />
      {t('vl.retiredBadge')}
      <span className="sr-only"> ({who})</span>
    </span>
  );
};

/** 已验证 / 未验证 / 人工编辑：脚本被人工改过时两个标记都显示（改过的脚本可能已重新验证）；链头 / 已作废 / 执行过（ADR 0013） */
export const VersionBadges = ({
  v,
  retiredId,
}: {
  /** 已作废标记的 id：版本链接用 aria-describedby 引用它 */
  retiredId?: string;
  v: Pick<VersionInfo, 'verifiedAt' | 'edited'> & {
    restoredAt?: string | null;
    latest?: boolean;
    retiredAt?: string | null;
    retiredBy?: string | null;
    executed?: boolean;
  };
}) => {
  const { t } = useTranslation();
  return (
    <span className="inline-flex shrink-0 flex-wrap items-center gap-1.5">
      {v.latest && <span className="chip">{t('vl.head')}</span>}
      {v.retiredAt && (
        <RetiredBadge
          id={retiredId}
          v={{ retiredAt: v.retiredAt, retiredBy: v.retiredBy ?? null, restoredAt: v.restoredAt ?? null }}
        />
      )}
      {v.verifiedAt ? (
        <span className="risk low inline-flex items-center gap-1">
          <CircleCheck size={12} aria-hidden="true" />
          {t('versions.verified')}
        </span>
      ) : (
        <span className="risk medium inline-flex items-center gap-1">
          <CircleHelp size={12} aria-hidden="true" />
          {t('versions.unverified')}
        </span>
      )}
      {v.edited && (
        <span className="risk low inline-flex items-center gap-1">
          <Pencil size={12} aria-hidden="true" />
          {t('versions.edited')}
        </span>
      )}
      {v.executed && (
        <span className="chip" title={t('vl.executedHint')}>
          {t('vl.executed')}
          <span className="sr-only"> ({t('vl.executedHint')})</span>
        </span>
      )}
      {v.restoredAt && (
        <span className="chip inline-flex items-center gap-1" title={t('tk.restoredHint')}>
          <DatabaseBackup size={12} aria-hidden="true" />
          {t('tk.restored')}
        </span>
      )}
    </span>
  );
};

type Report = Pick<
  StoredVerifyReport,
  'ok' | 'upDiff' | 'downDiff' | 'error' | 'risks' | 'riskError' | 'readbackDiff' | 'records'
> & {
  shadow?: string;
};

/**
 * 读回核对（ADR 0017 决定 2）的写法差异明细：对象 / 属性 / 模型里的值 / 数据库读回的值。
 * “回滚后”的差异是对上一个版本的模型，单独说明（要修正的是上一个版本，不是工作副本）。不做任何自动修复。
 */
export const ReadbackTable = ({ items }: { items: ReadbackDiffItem[] }) => {
  const { t } = useTranslation();
  if (!items.length) return null;
  const shown = (v: string | null) => (v === null ? t('dlg.readbackNull') : v);
  return (
    <div className="mt-1.5 space-y-1.5">
      <p className="m-0">{t('dlg.readbackBody')}</p>
      {items.some((x) => x.direction === 'down') && (
        <p className="m-0 font-medium">{t('dlg.readbackDownNote')}</p>
      )}
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-left font-mono text-xs">
          <caption className="text-left font-sans text-text-2">
            {t('dlg.readbackCaption', { count: items.length })}
          </caption>
          <thead>
            <tr>
              <th scope="col" className="pr-3 font-sans font-medium">
                {t('dlg.readbackDirection')}
              </th>
              <th scope="col" className="pr-3 font-sans font-medium">
                {t('dlg.readbackObject')}
              </th>
              <th scope="col" className="pr-3 font-sans font-medium">
                {t('dlg.readbackProperty')}
              </th>
              <th scope="col" className="pr-3 font-sans font-medium">
                {t('dlg.readbackModel')}
              </th>
              <th scope="col" className="font-sans font-medium">
                {t('dlg.readbackLive')}
              </th>
            </tr>
          </thead>
          <tbody>
            {items.map((x, i) => (
              <tr key={`${x.direction}:${x.object}:${x.property}:${i}`} className="align-top">
                <td className="pr-3 font-sans">
                  {t(x.direction === 'up' ? 'dlg.readbackUp' : 'dlg.readbackDown')}
                </td>
                <td className="pr-3 break-all">{x.object}</td>
                <td className="pr-3">{x.property}</td>
                <td className="pr-3 break-all whitespace-pre-wrap">{shown(x.modelValue)}</td>
                <td className="break-all whitespace-pre-wrap">{shown(x.liveValue)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};

/**
 * 数据库版本差异（ADR 07 第 7 节）：外部影子库方言在多版本 / 原地升级后读回与基准模型存在差异时中性展示，
 * 不作为错误也不阻止发布。每条完整引擎版本使用原生非互斥 <details>/<summary>，展开可核对基准值与引擎读回值。
 */
export const EngineVersionDiffs = ({ diffs }: { diffs: EngineVersionDiffSummary[] | undefined }) => {
  const { t } = useTranslation();
  if (!diffs?.length) return null;
  const shown = (v: string | null) => (v === null ? t('dlg.readbackNull') : v);
  return (
    <div className="space-y-1.5" data-testid="engine-version-diffs">
      {diffs.map((d) => (
        <details key={d.engineVersion} className="rounded-sm border border-border bg-panel">
          <summary className="flex cursor-pointer items-center gap-2 px-3 py-2 text-xs select-none">
            <span className="chip font-mono" style={{ fontVariantLigatures: 'none' }}>
              {d.engineVersion}
            </span>
            <span className="text-text-2">{t('dlg.engineDiffSummary', { count: d.total })}</span>
          </summary>
          <div className="border-t border-border px-3 py-2">
            <div className="overflow-x-auto">
              <table
                className="w-full border-collapse text-left font-mono text-xs"
                style={{ fontVariantLigatures: 'none' }}
              >
                <thead>
                  <tr className="border-b border-border text-text-2">
                    <th scope="col" className="pr-3 pb-1.5 font-sans font-medium">
                      {t('dlg.engineDiffObject')}
                    </th>
                    <th scope="col" className="pr-3 pb-1.5 font-sans font-medium">
                      {t('dlg.engineDiffProperty')}
                    </th>
                    <th scope="col" className="pr-3 pb-1.5 font-sans font-medium">
                      {t('dlg.engineDiffBase')}
                    </th>
                    <th scope="col" className="pb-1.5 font-sans font-medium">
                      {t('dlg.engineDiffActual')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {d.items.map((x, i) => (
                    <tr
                      key={`${x.object}:${x.property}:${i}`}
                      className="border-b border-border/60 align-top last:border-b-0"
                    >
                      <td className="py-1.5 pr-3 break-all">{x.object}</td>
                      <td className="py-1.5 pr-3">{x.property}</td>
                      <td className="py-1.5 pr-3 break-all whitespace-pre-wrap">{shown(x.baseValue)}</td>
                      <td className="py-1.5 break-all whitespace-pre-wrap">{shown(x.actualValue)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {d.total > d.items.length && (
              <p className="mt-1.5 mb-0 text-xs text-text-3">
                {t('dlg.engineDiffTruncated', { shown: d.items.length, total: d.total })}
              </p>
            )}
          </div>
        </details>
      ))}
    </div>
  );
};

/** 原地升级后尚未在该数据库完整版本上重新验证时的引导提示（ADR 07 第 7 节） */
export const ReverifyUpgradeHint = ({ version }: { version: string | undefined }) => {
  const { t } = useTranslation();
  if (!version) return null;
  return (
    <Banner kind="info" role="status">
      {t('dlg.reverifyUpgradeHint', { version })}
    </Banner>
  );
};

/** 环境列表（未覆盖的环境、版本对不上的环境）：名字 + 数据库完整版本号 */
export const EnvVersionList = ({ envs }: { envs: UncoveredEnvironment[] }) => {
  const { t } = useTranslation();
  return (
    <ul className="m-0 mt-1.5 list-disc pl-5 text-xs">
      {envs.map((e) => (
        <li key={e.id}>
          {e.engineVersion
            ? t('dlg.envVersion', { name: e.name, version: e.engineVersion })
            : t('dlg.envVersionUnknown', { name: e.name })}
        </li>
      ))}
    </ul>
  );
};

/** 验证记录（ADR 0017 决定 5）：按数据库完整版本号列出通过 / 没通过 */
export const recordsSummary = (records: VerifyRecord[] | undefined, t: TFunction) =>
  records?.length
    ? records
        .map((r) =>
          t(r.ok ? 'dlg.verifyRecordPassed' : 'dlg.verifyRecordFailed', {
            version: r.engineVersion ?? t('dlg.verifyRecordUnknown'),
          }),
        )
        .join(' · ')
    : null;

/**
 * 风险分析没有完成时，在风险列表的位置如实说明（不能让用户以为“没有风险”）。
 * 风险分析是附带信息，不影响验证结论，所以是提示（warn），不是失败。
 * riskError 只是原因本身，“风险分析没有完成”由横幅标题提供，正文不重复。
 */
export const RiskNote = ({ report }: { report: Pick<Report, 'riskError'> | null | undefined }) => {
  const { t } = useTranslation();
  return report?.riskError ? (
    <Banner kind="warn" title={t('dlg.riskFailedTitle')} role="status">
      {report.riskError}
    </Banner>
  ) : null;
};

/** 验证报告：通过（可能带高风险提示）或失败（出错的步骤和原因、结构差异、读回核对的写法差异），role=status */
export const VerifyBanner = ({
  report,
}: {
  report: Report | VerifyResponse;
  /** 保留参数位：调用方仍按方言传入 */
  dialect?: Dialect;
}) => {
  const { t } = useTranslation();
  const highs = report.risks.filter((x) => x.level === 'high').length;
  const diffs = [...report.upDiff, ...report.downDiff];
  const records = 'records' in report ? report.records : undefined;
  const summary = recordsSummary(records, t);
  const shadow = report.shadow ? (
    <span className="text-text-2"> {t('dlg.usedShadow', { s: report.shadow })}</span>
  ) : null;
  if (report.ok)
    return (
      <Banner kind={highs ? 'warn' : 'ok'} title={t('dlg.verifyOkTitle')} role="status">
        {t('dlg.verifyOk')}
        {summary && <span className="ml-1.5 font-mono text-xs text-text-2">{summary}</span>}
        {highs > 0 && ` ${t('dlg.highRisks', { count: highs })}`}
        {shadow}
      </Banner>
    );
  const readback = report.readbackDiff ?? [];
  return (
    <Banner kind="danger" title={t(readback.length ? 'dlg.readbackTitle' : 'dlg.verifyFail')} role="status">
      {summary && <span className="mr-1.5 font-mono text-xs text-text-2">{summary}</span>}
      {shadow}
      {report.error && (
        <pre className="mt-1.5 mb-0 font-mono text-xs whitespace-pre-wrap">
          {report.error.step?.sql}
          {report.error.step?.sql ? '\n' : ''}
          {report.error.message}
        </pre>
      )}
      {diffs.length > 0 && (
        <pre className="mt-1.5 mb-0 font-mono text-xs whitespace-pre-wrap">{diffs.join('\n')}</pre>
      )}
      <ReadbackTable items={readback} />
    </Banner>
  );
};
