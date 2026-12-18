// 接手（P4c H5 / P6.5 ADR 0012）：从目标库的 dowel 历史恢复出一个平台项目，写入平台前强制经本实例影子库闭环验证。
//
// 为什么能恢复：目标库里的 dowel.versions 存了每个版本的完整模型（含对象 ID）、冻结脚本、checksum、schema 范围、序号和 parent
// （ADR 0003）。恢复就是把这些原样写回平台库：对象 ID 不变，所以接手之后改名仍然是 RENAME，不是先删后加。
//
// 这个文件只放“读目标库 + 影子库验证 + 写平台库”的函数，路由（routes/takeover.ts / routes/claims.ts）负责权限、进度和审计。
import type { StoredVerifyReport, VerifyRecord, VerifyReport } from '@dowel/api';
import {
  type Dialect,
  getDialect,
  isVersionEngineDiffEmpty,
  type Model,
  type VersionEngineDiff,
} from '@dowel/core';
import { type Db, HistoryError, type HistoryVersionRow, ScopeError } from '@dowel/engines';
import { ExecutorError, type MergedHistory, readState, type TargetState } from '@dowel/executor';
import { HTTPException } from 'hono/http-exception';

import { chainFrom } from './chain.ts';
import { syncEnvCache } from './envs.ts';
import { classifyError } from './executions.ts';
import { SecretError, scrubSecrets } from './secrets.ts';
import {
  recordOf,
  type Shadow,
  ShadowConfigChangedError,
  ShadowError,
  ShadowShuttingDownError,
  type ShadowVerifyReport,
  storedReport,
} from './shadow.ts';
import { prepareShadow, type Shadows, type ShadowSource, type TrackedEphemeralShadow } from './shadows.ts';
import {
  CHECK_CONNECT_TIMEOUT,
  ConnectError,
  type ConnectionGuard,
  connectTarget,
  dropSameInstanceShadow,
  type PreparedShadow,
} from './targets.ts';
import { saveCollectedVersionDiffs } from './version-diffs.ts';
import { mergeRecords } from './versions.ts';

export type { PreparedShadow };

/** 接手 / 接入领先验证被拒绝：code 给界面分支（claim_required、claim_forbidden、shadow_unavailable、verify_failed、project_exists 等） */
export class TakeoverRejected extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'TakeoverRejected';
    this.code = code;
  }
}

/** 读一个环境的目标库历史（只读，不建任何东西）；错误带上环境名 */
export const readSource = async (
  name: string,
  url: string,
  projectId: string,
  guard: ConnectionGuard,
  dialect: Dialect = 'pg',
): Promise<TargetState> => {
  const c = connectTarget(dialect, url, CHECK_CONNECT_TIMEOUT, guard);
  try {
    return await readState(c.db, projectId, dialect);
  } catch (e) {
    if (e instanceof HTTPException) throw e;
    if (e instanceof ExecutorError && e.code !== 'unexpected') throw e;
    if (e instanceof HistoryError) throw new ExecutorError(e.code, `环境“${name}”：${e.message}`, {}, e);
    if (e instanceof ScopeError || e instanceof SecretError) throw e;
    const k = classifyError(e, url, dialect);
    if (k.kind === 'unexpected') throw e;
    throw new ConnectError(`环境“${name}”：${k.message}`);
  } finally {
    await c.close().catch(() => {});
  }
};

/**
 * 计算整条待验证版本链上全部版本 scope 的并集：任一版本为全量（null / 空）则返回 null（全部 schema），
 * 否则返回去重后的 schema 列表（避免链头 scope 窄于早期版本导致影子库未覆盖早期 schema）。
 */
export const unionScopes = (
  versions: { scope?: string[] | null }[],
  fallback: string[] | null = null,
): string[] | null => {
  if (!versions.length) return fallback?.length ? [...fallback] : null;
  const set = new Set<string>();
  for (const v of versions) {
    if (!v.scope?.length) return null;
    for (const s of v.scope) set.add(s);
  }
  return set.size ? [...set] : fallback?.length ? [...fallback] : null;
};

export interface PickedShadow extends PreparedShadow {
  tracked?: TrackedEphemeralShadow;
}

export interface VersionedShadowSource extends ShadowSource {
  /** 环境的数据库完整版本号（尚未探测为 null） */
  engineVersion: string | null;
  /** 环境的数值版本号（用于升序排序，未知为 null） */
  engineVersionNum: number | null;
}

export interface PickedVersionShadow extends PickedShadow {
  /** 选它时依据的环境完整版本号（验证时以影子库实测版本为准） */
  engineVersion: string | null;
}

/** 同版本组内候选环境选影优先级（与 Shadows.forProjectEngineVersions 一致）：显式 shadowUrl > 非生产 > 允许同实例生产 > 其余 */
const sourcePriority = (s: ShadowSource): number => {
  if (s.shadowUrl) return 0;
  if (!s.production) return 1;
  if (s.allowSameInstance) return 2;
  return 3;
};

/**
 * 按参与环境的**数据库完整版本号**分组挑选影子库（ADR 09 决定 7）：
 * - SQLite（内置影子库）：返回 1 个内存影子库；
 * - 外部方言：每个不同完整版本号按 `显式 shadowUrl > 非生产 > 允许同实例生产` 挑出 1 个代表影子库，按数值版本升序；
 *   某个完整版本组没有可用影子库时跳过该组（该环境留作未覆盖，后续可通过重新验证补齐），
 *   仅当所有组都拿不到可用影子库时抛 `TakeoverRejected('shadow_unavailable', …)`。
 * 若中途遇到配置变更 / 服务停机 / 非 ShadowError 异常，先关闭已建好的句柄并清理新建的同实例影子库再抛出。
 */
export const pickShadowsByEngineVersion = async (
  sources: VersionedShadowSource[],
  schemas: string[] | null,
  guard?: ConnectionGuard,
  dialect: Dialect = 'pg',
  shadows?: Shadows,
): Promise<PickedVersionShadow[]> => {
  if (!getDialect(dialect).capabilities.requiresExternalShadow) {
    const picked = await pickShadow([], schemas, guard, dialect, shadows);
    return [{ ...picked, engineVersion: null }];
  }
  if (!sources.length)
    throw new TakeoverRejected(
      'shadow_unavailable',
      '没有可用的影子库：请先为至少一个环境配置独立影子库连接串，或允许使用同实例影子库',
    );
  const groups = new Map<string | null, { num: number | null; rows: VersionedShadowSource[] }>();
  for (const s of sources) {
    const key = s.engineVersion;
    const g = groups.get(key);
    if (g) g.rows.push(s);
    else groups.set(key, { num: key === null ? null : s.engineVersionNum, rows: [s] });
  }
  const ordered = [...groups.entries()].sort(([ka, a], [kb, b]) => {
    if (ka === null || kb === null) return ka === null ? (kb === null ? 0 : 1) : -1;
    return (a.num ?? 0) - (b.num ?? 0) || ka.localeCompare(kb);
  });

  const picked: PickedVersionShadow[] = [];
  const reasons: string[] = [];
  try {
    for (const [engineVersion, g] of ordered) {
      const candidates = [...g.rows].sort((a, b) => sourcePriority(a) - sourcePriority(b));
      for (const env of candidates) {
        const token = shadows?.ephemeralToken();
        try {
          const prepared = await prepareShadow(env, schemas, guard, dialect);
          if (!shadows) {
            picked.push({ ...prepared, engineVersion });
          } else {
            const urls = env.shadowUrl ? [env.url, env.shadowUrl] : [env.url];
            const tracked = await shadows.trackEphemeral(prepared.shadow, { urls, token });
            picked.push({ ...prepared, shadow: tracked.shadow, tracked, engineVersion });
          }
          break;
        } catch (e) {
          if (!(e instanceof ShadowError) || e instanceof ShadowConfigChangedError) throw e;
          reasons.push(scrubSecrets(e.message));
        }
      }
    }
  } catch (e) {
    const skipDrop = e instanceof ShadowShuttingDownError || e instanceof ShadowConfigChangedError;
    for (const p of picked) {
      await (p.tracked ? p.tracked.close() : p.shadow.close()).catch(() => {});
      if (p.created && !skipDrop && !shadows?.isClosed) {
        await dropSameInstanceShadow(p.created.targetUrl, p.created.name, guard, dialect).catch(() => {});
      }
    }
    throw e;
  }

  if (!picked.length)
    throw new TakeoverRejected(
      'shadow_unavailable',
      `找不到可用的影子库，无法验证迁移版本链：${reasons[0] ?? '没有配置影子库'}`,
    );
  return picked;
};

/**
 * 从候选环境中挑选第一个可用的影子库：优先使用配置了独立 shadowUrl 的环境，其余按原顺序尝试。
 * 传入 `shadows` 时把构造出的临时私有句柄纳入 Shadows 生命周期失效跟踪（响应 forgetAll / close / 步骤间 guard 复查，不入缓存）。
 * 找不到可用影子库时抛 TakeoverRejected('shadow_unavailable', …)；白名单拒绝 / 密钥错误 / 配置已变更 / 服务停机等原样抛出。
 */
export const pickShadow = async (
  sources: ShadowSource[],
  schemas: string[] | null,
  guard?: ConnectionGuard,
  dialect: Dialect = 'pg',
  shadows?: Shadows,
): Promise<PickedShadow> => {
  if (!getDialect(dialect).capabilities.requiresExternalShadow) {
    const token = shadows?.ephemeralToken();
    const prepared = await prepareShadow(null, schemas, guard, dialect);
    if (!shadows) return prepared;
    const tracked = await shadows.trackEphemeral(prepared.shadow, { token });
    return { ...prepared, shadow: tracked.shadow, tracked };
  }
  if (!sources.length)
    throw new TakeoverRejected(
      'shadow_unavailable',
      '没有可用的影子库：请先为至少一个环境配置独立影子库连接串，或允许使用同实例影子库',
    );
  const ordered = [...sources.filter((s) => !!s.shadowUrl), ...sources.filter((s) => !s.shadowUrl)];
  const reasons: string[] = [];
  for (const env of ordered) {
    const token = shadows?.ephemeralToken();
    try {
      const prepared = await prepareShadow(env, schemas, guard, dialect);
      if (!shadows) return prepared;
      const urls = env.shadowUrl ? [env.url, env.shadowUrl] : [env.url];
      const tracked = await shadows.trackEphemeral(prepared.shadow, { urls, token });
      return { ...prepared, shadow: tracked.shadow, tracked };
    } catch (e) {
      if (!(e instanceof ShadowError) || e instanceof ShadowConfigChangedError) throw e;
      reasons.push(scrubSecrets(e.message));
    }
  }
  throw new TakeoverRejected(
    'shadow_unavailable',
    `找不到可用的影子库，无法验证迁移版本链：${reasons[0] ?? '没有配置影子库'}`,
  );
};

const formatVerifyFailure = (v: Pick<HistoryVersionRow, 'number' | 'name'>, report: VerifyReport): string => {
  const parts: string[] = [];
  if (report.error) parts.push(report.error.message);
  if (report.upDiff.length)
    parts.push(`升级后结构与模型不一致（${report.upDiff.length} 处差异，如：${report.upDiff[0]}）`);
  if (report.downDiff.length)
    parts.push(`回滚后结构与上一版本不一致（${report.downDiff.length} 处差异，如：${report.downDiff[0]}）`);
  if (report.readbackTotal) {
    const first = report.readbackDiff?.[0];
    parts.push(
      `读回核对不一致（${report.readbackTotal} 处写法差异${first ? `，如：${first.direction === 'down' ? '上一个版本的模型 ' : ''}${first.object} 的 ${first.property}：模型 ${first.modelValue ?? '（无）'}，数据库 ${first.liveValue ?? '（无）'}` : ''}）`,
    );
  }
  const reason = parts.join('；') || '验证未通过';
  return `版本 v${v.number}「${v.name}」在影子库闭环验证失败：${reason}`;
};

export interface VerifyChainTarget {
  shadow: Shadow;
  shadowLabel: string;
  /** 选影时依据的环境完整版本号（验证时优先使用影子库实测版本） */
  engineVersion?: string | null;
  /** 每个版本执行 verifyScripts 之前调用（用于复核临时影子库句柄配置 / 白名单 / 停机状态，Issue #182） */
  beforeVersion?: (v: HistoryVersionRow, index: number, total: number) => Promise<void> | void;
}

export interface VerifyVersionChainResult {
  reports: Map<string, StoredVerifyReport>;
  /** 影子库验证阶段采集到的版本增量差异：versionId → engineVersion → VersionEngineDiff */
  engineDiffs: Record<string, Record<string, VersionEngineDiff>>;
}

/**
 * 合并目标库历史里携带的版本差异与影子库验证采集到的差异：
 * 同一 `(versionId, engineVersion)` 以本实例影子库实测差异为准，其余版本的历史差异全部保留。
 */
export const mergeCollectedEngineDiffs = (
  historyDiffs: Readonly<Record<string, Readonly<Record<string, VersionEngineDiff>>>>,
  shadowDiffs: Readonly<Record<string, Readonly<Record<string, VersionEngineDiff>>>>,
): Record<string, Record<string, VersionEngineDiff>> => {
  const out: Record<string, Record<string, VersionEngineDiff>> = {};
  const put = (source: Readonly<Record<string, Readonly<Record<string, VersionEngineDiff>>>>) => {
    for (const [vid, byEngine] of Object.entries(source)) {
      for (const [ev, diff] of Object.entries(byEngine)) {
        if (isVersionEngineDiffEmpty(diff)) continue;
        out[vid] ??= {};
        out[vid]![ev] = diff;
      }
    }
  };
  put(historyDiffs);
  put(shadowDiffs);
  return out;
};

/**
 * 按 parentId 追溯父模型并在影子库中闭环验证版本树（ADR 0012 / 0013 / ADR 09）：
 * - 支持多目标影子库（每个不同完整数据库版本号一个代表），合并验证记录并收集各引擎版本的增量读回差异；
 * - 接手整棵版本树时 existingModels 为空（首版本按其 scope 建空库模型起跑）；
 * - 接入领先环境时 existingModels 传入原平台全部已有版本的模型映射（支持按 parentId 追溯分叉）；
 * - 按编号升序验证，确保父版本先于子版本进入 modelById；任意一个版本在任一影子库失败或影子库不可用立即拒绝。
 */
export const verifyVersionChain = async (o: {
  /** 多版本影子库列表（优先于 shadow / shadowLabel） */
  targets?: VerifyChainTarget[];
  shadow?: Shadow;
  shadowLabel?: string;
  versions: HistoryVersionRow[];
  existingModels?: ReadonlyMap<string, Model>;
  /** 每个版本执行 verifyScripts 之前调用（用于复核临时影子库句柄配置 / 白名单 / 停机状态，Issue #182） */
  beforeVersion?: (v: HistoryVersionRow, index: number, total: number) => Promise<void> | void;
  onVersion?: (v: HistoryVersionRow, index: number, total: number) => Promise<void> | void;
}): Promise<VerifyVersionChainResult> => {
  const targets: VerifyChainTarget[] =
    o.targets && o.targets.length > 0
      ? o.targets
      : o.shadow && o.shadowLabel !== undefined
        ? [{ shadow: o.shadow, shadowLabel: o.shadowLabel }]
        : [];
  const reports = new Map<string, StoredVerifyReport>();
  const engineDiffs: Record<string, Record<string, VersionEngineDiff>> = {};
  const modelById = new Map<string, Model>(o.existingModels ?? []);
  const ordered = [...o.versions].sort((a, b) => a.number - b.number);
  const identical =
    ordered.length > 0 && !getDialect(ordered[0]!.model.dialect).capabilities.requiresExternalShadow;

  for (let i = 0; i < ordered.length; i++) {
    const v = ordered[i]!;
    await o.onVersion?.(v, i, ordered.length);
    const parentModel = v.parentId ? modelById.get(v.parentId) : undefined;
    if (v.parentId && !parentModel)
      throw new TakeoverRejected(
        'verify_failed',
        `版本 v${v.number}「${v.name}」的父版本 ${v.parentId} 模型缺失，无法在影子库验证`,
      );
    const from = chainFrom(parentModel ? { model: parentModel } : null, v.model, v.scope);
    const checkDown = !(v.number === 0 && v.downSteps.length === 0);
    const at = new Date().toISOString();
    const freshRecords: VerifyRecord[] = [];
    const passed: { label: string; engineVersion: string | null }[] = [];
    let primary: ShadowVerifyReport | null = null;

    for (let tIdx = 0; tIdx < targets.length; tIdx++) {
      const target = targets[tIdx]!;
      await o.beforeVersion?.(v, i, ordered.length);
      await target.beforeVersion?.(v, i, ordered.length);
      let report: ShadowVerifyReport;
      try {
        // 与发布、重新验证同一套闭环验证（ADR 09）；多版本时只在首个影子库做风险分析
        report = await target.shadow.verifyScripts(from, v.model, v.upSteps, v.downSteps, {
          checkDown,
          skipRisk: tIdx > 0,
          scope: v.scope?.length ? v.scope : null,
        });
      } catch (e) {
        if (e instanceof ShadowConfigChangedError || e instanceof ShadowShuttingDownError) throw e;
        if (e instanceof ShadowError)
          throw new TakeoverRejected(
            'shadow_unavailable',
            `验证版本 v${v.number}「${v.name}」时影子库不可用：${scrubSecrets(e.message)}`,
          );
        throw e;
      }
      const engineVersion = identical
        ? (report.engineVersion ?? null)
        : (report.engineVersion ?? target.engineVersion ?? null);
      report = { ...report, engineVersion };
      if (!report.ok) {
        const prefix = engineVersion !== null && !identical ? `[${engineVersion}] ` : '';
        throw new TakeoverRejected('verify_failed', `${prefix}${formatVerifyFailure(v, report)}`);
      }
      primary ??= report;
      freshRecords.push(recordOf(report, target.shadowLabel, at));
      passed.push({ label: target.shadowLabel, engineVersion });
      if (!identical && engineVersion !== null) {
        const upDiff =
          report.capturedDiffs?.up && !isVersionEngineDiffEmpty(report.capturedDiffs.up)
            ? report.capturedDiffs.up
            : null;
        if (upDiff) {
          engineDiffs[v.versionId] ??= {};
          engineDiffs[v.versionId]![engineVersion] = upDiff;
        }
        const downDiff =
          v.parentId &&
          checkDown &&
          report.capturedDiffs?.down &&
          !isVersionEngineDiffEmpty(report.capturedDiffs.down)
            ? report.capturedDiffs.down
            : null;
        if (downDiff && v.parentId && !engineDiffs[v.parentId]?.[engineVersion]) {
          engineDiffs[v.parentId] ??= {};
          engineDiffs[v.parentId]![engineVersion] = downDiff;
        }
      }
    }

    if (primary) {
      const summary =
        passed.length === 1 && (identical || passed[0]!.engineVersion === null)
          ? passed[0]!.label
          : passed
              .map((p) => (p.engineVersion !== null ? `${p.label}（${p.engineVersion}）` : p.label))
              .join(' · ');
      reports.set(
        v.versionId,
        storedReport(primary, summary, { records: mergeRecords([], freshRecords), at }),
      );
    }
    modelById.set(v.versionId, v.model);
  }
  return { reports, engineDiffs };
};

/** 恢复版本并非由当前画布提交序列发布，seq 统一写哨兵值 -1（正常画布提交 seq >= 0） */
const RESTORED_VERSION_SEQ = -1;

/** 写入从目标库恢复并已验证通过的版本行（接手整棵版本树与接入领先版本共用） */
export const insertRestoredVersions = async (
  tx: Db,
  o: {
    pid: string;
    branch: string;
    versions: HistoryVersionRow[];
    verifiedReports: Map<string, StoredVerifyReport>;
    engineDiffs?: Readonly<Record<string, Readonly<Record<string, VersionEngineDiff>>>>;
    retiredIds?: ReadonlySet<string>;
    restoredAt?: string;
  },
) => {
  const restoredAt = o.restoredAt ?? new Date().toISOString();
  const insertedIds = new Set<string>();
  for (const v of o.versions) {
    insertedIds.add(v.versionId);
    const report = o.verifiedReports.get(v.versionId) ?? null;
    const verifiedAt = report?.ok ? report.at : null;
    const retiredAt = o.retiredIds?.has(v.versionId) ? restoredAt : null;
    await tx.query(
      `insert into versions (id, project_id, branch_id, seq, name, model, created_by, created_at, number, parent_id,
                             up_steps, down_steps, checksum, verified_at, verify_report, scope, restored_at,
                             retired_at, retired_by)
       values ($1, $2, $3, $4, $5, $6::text::jsonb, null, $7, $8, $9, $10::text::jsonb, $11::text::jsonb, $12,
               $13, $14::text::jsonb, $15::text::jsonb, $16, $17, null)`,
      [
        v.versionId,
        o.pid,
        o.branch,
        RESTORED_VERSION_SEQ,
        v.name,
        JSON.stringify(v.model),
        v.publishedAt,
        v.number,
        v.parentId,
        JSON.stringify(v.upSteps),
        JSON.stringify(v.downSteps),
        v.checksum,
        verifiedAt,
        report ? JSON.stringify(report) : null,
        v.scope?.length ? JSON.stringify(v.scope) : null,
        restoredAt,
        retiredAt,
      ],
    );
  }
  if (o.engineDiffs) {
    const filtered: Record<string, Readonly<Record<string, VersionEngineDiff>>> = {};
    for (const [vid, byEngine] of Object.entries(o.engineDiffs)) {
      if (insertedIds.has(vid)) filtered[vid] = byEngine;
    }
    await saveCollectedVersionDiffs(tx, filtered, restoredAt);
  }
};

export interface RestoreEnv {
  id: string;
  name: string;
  url_enc: string;
  production: boolean;
  allowSameInstance: boolean;
  shadow_url_enc: string | null;
  engineVersion?: string | null;
  engineVersionNum?: number | null;
  state: TargetState;
}

/**
 * 在一个平台库事务里恢复整个项目：项目、授权由调用方写；这里写 分支 / 工作副本 / 环境 / 版本链。
 * - 工作副本 = 链头版本的模型，同时作为派生数据的黄金基线。它是目标库 `dowel.history` 里冻结的链头版本模型，
 *   不是引擎刚读出的结构；直接拿它作黄金基线依赖严格的读回核对（#123，ADR 0016 / ADR 0017）：当前执行读回校验
 *   （executor `verifyAndRecord`）在记录历史前已对四种方言严格校验（MySQL 表达式纯格式容忍已于 #162 移除），
 *   恢复时闭环验证（`verifyVersionChain`）也做同一个读回核对（ADR 0017 决定 2 / 4）；放宽其中任何一道都要重新审视这里；
 * - 版本链原样恢复（id、序号、parent、模型、冻结脚本、checksum、schema 范围、发布时间），
 *   写入全部通过影子库闭环验证后的 verified_at 与 verify_report，并保留 restored_at 标明来源（ADR 0012）；
 * - 环境：当前版本 = 各自目标库历史里最后完成的版本；“执行过哪些版本”和 executed_at 由 syncEnvCache 按各环境的历史对齐
 *   （和读历史时的同步是同一份逻辑）。
 */
export const restoreChain = async (
  tx: Db,
  o: {
    pid: string;
    branch: string;
    merged: MergedHistory;
    envs: RestoreEnv[];
    verifiedReports: Map<string, StoredVerifyReport>;
    engineDiffs?: Readonly<Record<string, Readonly<Record<string, VersionEngineDiff>>>>;
    restoredAt?: string;
  },
) => {
  const headId = o.merged.active.at(-1);
  const head =
    (headId ? o.merged.versions.find((v) => v.versionId === headId) : undefined) ?? o.merged.versions.at(-1)!;
  await tx.query(
    "insert into branches (id, project_id, name, baseline) values ($1, $2, 'main', $3::text::jsonb)",
    [o.branch, o.pid, JSON.stringify(head.model)],
  );
  await tx.query(
    'insert into room_snapshots (branch_id, seq, model, versions) values ($1, 0, $2::text::jsonb, $3::text::jsonb)',
    [o.branch, JSON.stringify(head.model), '{}'],
  );
  await insertRestoredVersions(tx, {
    pid: o.pid,
    branch: o.branch,
    versions: o.merged.versions,
    verifiedReports: o.verifiedReports,
    engineDiffs: o.engineDiffs ?? o.merged.engineDiffs,
    retiredIds: new Set(o.merged.retired),
    restoredAt: o.restoredAt,
  });
  for (const e of o.envs) {
    await tx.query(
      `insert into environments (id, project_id, name, url_enc, production, allow_same_instance, shadow_url_enc,
                                 current_version_id, engine_version, engine_version_num)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        e.id,
        o.pid,
        e.name,
        e.url_enc,
        e.production,
        e.allowSameInstance,
        e.shadow_url_enc,
        e.state.current,
        e.engineVersion ?? null,
        e.engineVersionNum ?? null,
      ],
    );
    await syncEnvCache(tx, e.id, e.state);
  }
};
