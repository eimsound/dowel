// 版本查询、模型引用解析、DDL 生成、迁移预览与跨版本影子库验证辅助函数。
// 供 HTTP 路由（routes/versions.ts）与 MCP 工具（mcp-server.ts）共同复用，避免两套实现分叉。
import type {
  EngineVersionDiffSummary,
  MigrationVerifyResponse,
  StoredVerifyReport,
  UncoveredEnvironment,
  VerifyRecord,
  VerifyReport,
  VerifyResponse,
  VersionDetail,
  VersionInfo,
} from '@dowel/api';
import {
  createAll,
  deepEqual,
  type Dialect,
  engineFullVersion,
  formatScript,
  getDialect,
  inspectVersionEngineDiff,
  isVersionEngineDiffEmpty,
  type Model,
  plan,
  type PlanOptions,
  type Step,
  validate,
  verifiedForEngine,
  type VersionEngineDiff,
} from '@dowel/core';
import {
  type Db,
  getEngine,
  indexTree,
  isNontransactionalSql,
  maxNumberNode,
  type ScriptStep,
} from '@dowel/engines';
import { HTTPException } from 'hono/http-exception';

import { emptyBase, freezeScripts, versionExecutedAnywhere } from './chain.ts';
import {
  BranchForgottenError,
  type DerivedObjectRef,
  type FlushSkipReason,
  type OpaqueRefresher,
} from './derive.ts';
import { iso, projectPlanOptions, verifiedOnOf } from './envs.ts';
import { scrubSecrets } from './secrets.ts';
import {
  recordOf,
  ShadowConfigChangedError,
  ShadowError,
  ShadowShuttingDownError,
  type ShadowVerifyReport,
  storedReport,
} from './shadow.ts';
import { type ProjectEngineShadows, ProjectGoneError, type Shadows } from './shadows.ts';
import {
  type CapturedEngineDiffPair,
  formatEngineDiffs,
  loadVersionEngineDiffRows,
} from './version-diffs.ts';

/** 概要字段：版本列表用 */
export interface InfoRow {
  id: string;
  name: string;
  seq: number;
  number: number;
  parentId: string | null;
  verifiedAt: string | null;
  edited: boolean;
  createdAt: string;
  createdBy: string | null;
  retiredAt: unknown;
  retiredBy: string | null;
  executedAt: unknown;
  restoredAt: unknown;
  /** 验证报告（列表只用它的 records 算 verifiedOn） */
  verifyReport: StoredVerifyReport | null;
}

/** 详情字段：模型、冻结脚本和验证报告 */
export interface Detail {
  model: Model;
  upSteps: ScriptStep[];
  downSteps: ScriptStep[];
  checksum: string;
  /** 冻结时项目的 schema 范围（null 表示全部）：第一个版本的 from（空库模型）由它决定 */
  scope: string[] | null;
}

export type VersionRow = InfoRow & Detail;

/** 列表只要概要：不读模型和冻结脚本（模型可能很大，版本又多） */
export const INFO_COLUMNS = `v.id, v.name, v.seq, v.number, v.parent_id as "parentId", v.verified_at as "verifiedAt", v.edited,
  v.created_at as "createdAt", u.name as "createdBy", v.retired_at as "retiredAt", ru.name as "retiredBy",
  v.executed_at as "executedAt", v.restored_at as "restoredAt", v.verify_report as "verifyReport"`;
export const ROW_COLUMNS = `${INFO_COLUMNS}, v.model, v.up_steps as "upSteps", v.down_steps as "downSteps", v.checksum,
  v.scope`;

/** 取项目里的一个版本（带冻结脚本和验证报告）；不存在抛 404 */
export const loadVersion = async (db: Db, pid: string, vid: string): Promise<VersionRow> => {
  const [v] = await db.query<VersionRow>(
    `select ${ROW_COLUMNS}
       from versions v
       left join users u on u.id = v.created_by
       left join users ru on ru.id = v.retired_by
      where v.id = $1 and v.project_id = $2`,
    [vid, pid],
  );
  if (!v) throw new HTTPException(404, { message: '版本不存在' });
  return v;
};

/** 按版本号、'latest'（活跃链头）或 ID 查找版本；不存在返回 null */
export const findVersion = async (db: Db, pid: string, ref: string): Promise<VersionRow | null> => {
  if (ref === 'latest') {
    return (
      (
        await db.query<VersionRow>(
          `select ${ROW_COLUMNS}
             from versions v
             left join users u on u.id = v.created_by
             left join users ru on ru.id = v.retired_by
            where v.project_id = $1 and v.retired_at is null
            order by v.number desc limit 1`,
          [pid],
        )
      )[0] ?? null
    );
  }
  const numMatch = /^v(\d+)$/i.exec(ref);
  if (numMatch) {
    const num = Number(numMatch[1]);
    if (!Number.isSafeInteger(num)) return null;
    return (
      (
        await db.query<VersionRow>(
          `select ${ROW_COLUMNS}
             from versions v
             left join users u on u.id = v.created_by
             left join users ru on ru.id = v.retired_by
            where v.project_id = $1 and v.number = $2`,
          [pid, num],
        )
      )[0] ?? null
    );
  }
  return (
    (
      await db.query<VersionRow>(
        `select ${ROW_COLUMNS}
           from versions v
           left join users u on u.id = v.created_by
           left join users ru on ru.id = v.retired_by
          where v.id = $1 and v.project_id = $2`,
        [ref, pid],
      )
    )[0] ?? null
  );
};

/** 活跃链头概要：未作废且 number 最大的版本。检查并发、判断“是不是活跃最新”只需要它，不读模型 */
export const activeHead = async (db: Db, pid: string) =>
  (
    await db.query<{ id: string; number: number }>(
      'select id, number from versions where project_id = $1 and retired_at is null order by number desc limit 1',
      [pid],
    )
  )[0] ?? null;

/** 活跃链头连同模型：只有发布时算 parent / from 才需要 */
export const activeHeadWithModel = async (db: Db, pid: string) =>
  (
    await db.query<{ id: string; number: number; model: Model }>(
      'select id, number, model from versions where project_id = $1 and retired_at is null order by number desc limit 1',
      [pid],
    )
  )[0] ?? null;

/** 全局最大版本号（包含已作废的版本，ADR 0013 版本号只增不重用） */
export const globalMaxNumber = async (db: Db, pid: string): Promise<number | null> => {
  const [row] = await db.query<{ max: number | string | null }>(
    'select max(number) as max from versions where project_id = $1',
    [pid],
  );
  return row?.max == null ? null : Number(row.max);
};

/** 项目内存在进行中执行（state = 'claimed'）的版本 ID 集合（集合查询，避免列表 N+1） */
export const claimedVersionIds = async (db: Db, pid: string): Promise<Set<string>> =>
  new Set(
    (
      await db.query<{ versionId: string }>(
        `select distinct ev.version_id as "versionId"
           from environment_versions ev
           join environments e on e.id = ev.environment_id
          where e.project_id = $1 and ev.state = 'claimed'`,
        [pid],
      )
    ).map((r) => r.versionId),
  );

export interface VersionTreeNode {
  id: string;
  number: number;
  parentId: string | null;
  retired: boolean;
}

export interface UnretireAnalysis<T extends VersionTreeNode> {
  globalMax: T | null;
  activeHead: T | null;
  /** (activeHead, globalMax] 沿 parent_id 的整条待恢复路径（编号升序）；不可恢复时为空 */
  path: T[];
  /** path 上所有版本的 id 集合 */
  ids: Set<string>;
}

/**
 * 计算当前项目唯一允许一键取消作废的路径 (activeHead, globalMax]（ADR 0013）：
 * 仅当全局最大编号版本已作废，且从它沿 parent_id 回溯能连续穿过已作废节点到达当前活跃链头时才成立。
 * 列表 / 详情的 `unretirable` 标记与 `POST .../unretire` 共用同一判定函数。
 */
export const analyzeUnretire = <T extends VersionTreeNode>(nodes: readonly T[]): UnretireAnalysis<T> => {
  const globalMax = maxNumberNode(nodes);
  let head: T | null = null;
  for (const n of nodes) if (!n.retired && (!head || n.number > head.number)) head = n;
  if (!globalMax || !head || !globalMax.retired) {
    return { globalMax, activeHead: head, path: [], ids: new Set() };
  }
  const byId = indexTree(nodes);
  const reversed: T[] = [];
  const seen = new Set<string>();
  let cur: T | undefined = globalMax;
  let reachedHead = false;
  while (cur) {
    if (cur.id === head.id) {
      reachedHead = true;
      break;
    }
    if (seen.has(cur.id) || !cur.retired) break;
    seen.add(cur.id);
    reversed.push(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  const path = reachedHead ? reversed.reverse() : [];
  return { globalMax, activeHead: head, path, ids: new Set(path.map((n) => n.id)) };
};

export const loadVersionTree = async (db: Db, pid: string): Promise<VersionTreeNode[]> => {
  const rows = await db.query<{
    id: string;
    number: number;
    parentId: string | null;
    retiredAt: unknown;
  }>(
    'select id, number, parent_id as "parentId", retired_at as "retiredAt" from versions where project_id = $1',
    [pid],
  );
  return rows.map((r) => ({
    id: r.id,
    number: r.number,
    parentId: r.parentId,
    retired: r.retiredAt !== null && r.retiredAt !== undefined,
  }));
};

export interface InfoFlags {
  latest: boolean;
  executed: boolean;
  unretirable: boolean;
}

export const toVersionInfo = (v: InfoRow, flags: InfoFlags): VersionInfo => ({
  id: v.id,
  name: v.name,
  seq: v.seq,
  number: v.number,
  parentId: v.parentId,
  createdAt: v.createdAt,
  createdBy: v.createdBy,
  verifiedAt: v.verifiedAt,
  verifiedOn: verifiedOnOf(v.verifyReport),
  edited: v.edited,
  latest: flags.latest,
  retiredAt: iso(v.retiredAt),
  retiredBy: v.retiredBy ?? null,
  executed: flags.executed,
  unretirable: flags.unretirable,
  restoredAt: iso(v.restoredAt),
});

export const toVersionDetail = (
  v: VersionRow,
  flags: InfoFlags,
  engineDiffs?: EngineVersionDiffSummary[],
): VersionDetail => ({
  ...toVersionInfo(v, flags),
  upSteps: v.upSteps,
  downSteps: v.downSteps,
  checksum: v.checksum,
  verifyReport: v.verifyReport,
  ...(engineDiffs?.length ? { engineDiffs } : {}),
});

export const versionDetailOf = async (db: Db, pid: string, v: VersionRow): Promise<VersionDetail> => {
  const analysis = analyzeUnretire(await loadVersionTree(db, pid));
  const executed =
    (v.executedAt !== null && v.executedAt !== undefined) || (await versionExecutedAnywhere(db, v.id));
  const diffRows = await loadVersionEngineDiffRows(db, v.id);
  const engineDiffs = formatEngineDiffs(v.model, diffRows);
  return toVersionDetail(
    v,
    {
      latest: v.id === (analysis.activeHead?.id ?? null),
      executed,
      unretirable: analysis.ids.has(v.id),
    },
    engineDiffs,
  );
};

/** 列出项目的版本列表（按 number 倒序），可限制条数 */
export const listProjectVersions = async (db: Db, pid: string, limit?: number): Promise<VersionInfo[]> => {
  const rows =
    limit !== undefined
      ? await db.query<InfoRow>(
          `select ${INFO_COLUMNS}
             from versions v
             left join users u on u.id = v.created_by
             left join users ru on ru.id = v.retired_by
            where v.project_id = $1
            order by v.number desc limit $2`,
          [pid, limit],
        )
      : await db.query<InfoRow>(
          `select ${INFO_COLUMNS}
             from versions v
             left join users u on u.id = v.created_by
             left join users ru on ru.id = v.retired_by
            where v.project_id = $1
            order by v.number desc`,
          [pid],
        );
  const claimedIds = await claimedVersionIds(db, pid);
  const tree =
    limit === undefined
      ? rows.map((r) => ({
          id: r.id,
          number: r.number,
          parentId: r.parentId,
          retired: r.retiredAt !== null && r.retiredAt !== undefined,
        }))
      : await loadVersionTree(db, pid);
  const analysis = analyzeUnretire(tree);
  const activeHeadId = analysis.activeHead?.id ?? null;
  return rows.map((v) =>
    toVersionInfo(v, {
      latest: v.id === activeHeadId,
      executed: (v.executedAt !== null && v.executedAt !== undefined) || claimedIds.has(v.id),
      unretirable: analysis.ids.has(v.id),
    }),
  );
};

/** 合并验证记录（ADR 0017 决定 5）：同一个数据库完整版本号以新的为准，其余保留；读不到版本的记录不合并、只保留最新一批 */
export const mergeRecords = (
  previous: readonly VerifyRecord[],
  fresh: readonly VerifyRecord[],
): VerifyRecord[] => {
  const freshKeys = new Set(fresh.map((r) => r.engineVersion).filter((v): v is string => v !== null));
  return [...previous.filter((r) => r.engineVersion !== null && !freshKeys.has(r.engineVersion)), ...fresh];
};

export type ShadowVerifyOutcome =
  /** 通过：verifiedOn 是合并后通过的完整版本号，uncovered 是还没有覆盖到的环境 */
  | {
      kind: 'ok';
      stored: StoredVerifyReport;
      verifiedOn: string[];
      uncovered: UncoveredEnvironment[];
      capturedDiffs: Map<string, CapturedEngineDiffPair>;
    }
  /** 某个可用影子库验证失败（脚本失败、结构不一致，或 SQLite 读回核对发现写法差异 readback = true） */
  | {
      kind: 'failed';
      report: VerifyResponse;
      stored: StoredVerifyReport;
      readback: boolean;
      engineVersion: string | null;
      verifiedOn: string[];
      uncovered: UncoveredEnvironment[];
      capturedDiffs: Map<string, CapturedEngineDiffPair>;
    }
  /** 都通过了，但没有一个影子库与项目环境的数据库完整版本号一致（或环境的版本还未知） */
  | {
      kind: 'unmatched';
      stored: StoredVerifyReport;
      reason: string;
      verifiedOn: string[];
      uncovered: UncoveredEnvironment[];
      capturedDiffs: Map<string, CapturedEngineDiffPair>;
    };

/**
 * 读回核对发现的写法差异（要求 upDiff 与 downDiff 均为空，既不是脚本失败也不是两份影子库快照不一致）；
 * 若同一份报告里同时存在快照差异（upDiff / downDiff）和读回差异，按常规 verify_failed 处理，不单独归为读回差异并打印服务端日志。
 */
const isReadbackOnly = (r: VerifyReport) =>
  !r.ok && !r.error && !r.upDiff.length && !r.downDiff.length && (r.readbackTotal ?? 0) > 0;

/**
 * 过滤出在 `from → to` 中新增或修改的对象对应的读回差异，用于发布期的同版本规范化自检警告：
 * 原地升级后未触碰的历史对象仍保留旧版本规范写法，读回出现 diff 属于预期行为，不应误报规范化缺陷。
 */
const filterChangedObjectDiff = (
  from: Model,
  to: Model,
  up: VersionEngineDiff,
  down: VersionEngineDiff | null,
): VersionEngineDiff | null => {
  const changedInTransition = (id: string): boolean =>
    !Object.hasOwn(from.objects, id) || !deepEqual(from.objects[id], to.objects[id]);

  const patch: NonNullable<VersionEngineDiff['patch']> = {};
  if (up.patch) {
    for (const [id, entry] of Object.entries(up.patch)) {
      if (changedInTransition(id)) patch[id] = entry;
    }
  }
  const removed = (up.removed ?? []).filter(changedInTransition);
  const added: NonNullable<VersionEngineDiff['added']> = {};
  if (up.added) {
    for (const [id, obj] of Object.entries(up.added)) {
      if (Object.hasOwn(to.objects, id)) {
        if (changedInTransition(id)) added[id] = obj;
      } else if (!(down?.added && Object.hasOwn(down.added, id))) {
        added[id] = obj;
      }
    }
  }
  const out: VersionEngineDiff = {};
  if (Object.keys(patch).length > 0) out.patch = patch;
  if (Object.keys(added).length > 0) out.added = added;
  if (removed.length > 0) out.removed = removed;
  return isVersionEngineDiffEmpty(out) ? null : out;
};

/**
 * 闭环验证冻结脚本，发布、重新验证共用（ADR 07 第 6 / 7 / 8 节）：
 * - 按项目环境的**数据库完整版本号**分组选影子库（Shadows.forProjectEngineVersions），逐个验证（含读回核对），
 *   风险分析只在第一个可用的影子库上做一次；每个影子库按它实际读到的完整版本号记一条验证记录，与 previous 合并；
 * - 任何一个可用影子库验证失败 → failed（发布拒绝；重新验证如实记下）；
 * - 只有与某个环境的完整版本号一致、且通过的记录才算验证依据：一条都没有 → unmatched；SQLite 内置库视为恒等；
 * - 没有任何可用影子库（没有环境、全部连不上）→ 抛 ShadowError（发布拒绝、稍后重试）；
 * - 任一影子库句柄因配置变更被关闭（ShadowConfigChangedError）→ 原样抛出（可重试），不当成该版本组不可用。
 * 原先“最低目标版本组必须有影子库”的规则已删除：每个环境由自己的数据库版本把关（执行器按目标库完整版本号检查）。
 */
export const verifyOnShadows = async (
  shadows: Shadows,
  pid: string,
  dialect: Dialect,
  o: {
    from: Model;
    to: Model;
    up: ScriptStep[];
    down: ScriptStep[];
    checkDown: boolean;
    planOpts?: PlanOptions;
    /** 冻结时的 schema 范围：读回核对只读范围内的 schema */
    scope: string[] | null;
    /** 已有的验证记录（重新验证时合并；发布为空） */
    previous?: readonly VerifyRecord[];
    /** 指定选影结果（迁移预览验证指定了环境时只用它的影子库）；缺省按完整版本号分组选影 */
    selection?: ProjectEngineShadows;
    /** 仅在发布新版本时启用同版本规范化自检警告（历史版本重新验证不触发，且只针对本次新增或修改的对象） */
    checkNormalizationSelfTest?: boolean;
  },
): Promise<ShadowVerifyOutcome> => {
  const selection = o.selection ?? (await shadows.forProjectEngineVersions(pid));
  if (!selection.entries.length) {
    // 每一组都是在连库之前就因配置前置条件拿不到影子库：保留 preConnect（MCP 据此退回连库限速）
    throw new ShadowError(selection.skipped[0]?.reason ?? '没有可用的影子库', {
      preConnect: selection.skipped.length > 0 && selection.skipped.every((x) => x.preConnect === true),
    });
  }
  const at = new Date().toISOString();
  const fresh: VerifyRecord[] = [];
  const passed: { label: string; engineVersion: string | null }[] = [];
  const capturedDiffs = new Map<string, CapturedEngineDiffPair>();
  const runtimeSkipped: string[] = [];
  let primary: { report: ShadowVerifyReport; label: string } | null = null;

  const coverage = (records: readonly VerifyRecord[]) => {
    const merged = mergeRecords(o.previous ?? [], records);
    const verifiedOn = verifiedOnOf({ records: merged });
    const uncovered = selection.environments.filter(
      (e) =>
        !(selection.identical
          ? verifiedOn.length > 0
          : verifiedForEngine(dialect, verifiedOn, e.engineVersion)),
    );
    return { merged, verifiedOn, uncovered };
  };

  for (const entry of selection.entries) {
    let report: ShadowVerifyReport;
    try {
      report = await entry.shadow.verifyScripts(o.from, o.to, o.up, o.down, {
        checkDown: o.checkDown,
        skipRisk: primary !== null,
        scope: o.scope,
        ...(o.planOpts?.mysqlVersionNum !== undefined ? { mysqlVersionNum: o.planOpts.mysqlVersionNum } : {}),
      });
    } catch (e) {
      // 配置已变更：旧影子库上的结论不能用，也不能当成“这个版本组运行时不可用”跳过（会少验证一组），整体抛给调用方重试
      if (!(e instanceof ShadowError) || e instanceof ShadowConfigChangedError) throw e;
      runtimeSkipped.push(scrubSecrets(e.message));
      continue;
    }
    // 记录按影子库实际读到的完整版本号；读不到（测试替身等）时沿用选它时依据的环境版本
    const engineVersion = selection.identical
      ? (report.engineVersion ?? null)
      : (report.engineVersion ?? entry.engineVersion);
    report = { ...report, engineVersion };
    fresh.push(recordOf(report, entry.label, at));
    primary ??= { report, label: entry.label };
    const shadowLabel =
      engineVersion !== null && !selection.identical ? `${entry.label}（${engineVersion}）` : entry.label;
    if (!report.ok) {
      const cov = coverage(fresh);
      const { capturedDiffs: _dropDiffs, ...cleanReport } = report;
      const withPrefix =
        engineVersion !== null && !selection.identical && cleanReport.error
          ? {
              ...cleanReport,
              error: {
                ...cleanReport.error,
                message: `${engineVersion} 验证失败：${cleanReport.error.message}`,
              },
            }
          : cleanReport;
      return {
        kind: 'failed',
        readback: isReadbackOnly(cleanReport),
        engineVersion,
        report: { ...withPrefix, shadow: shadowLabel, records: cov.merged },
        stored: storedReport(withPrefix, shadowLabel, { records: cov.merged, at }),
        verifiedOn: cov.verifiedOn,
        uncovered: cov.uncovered,
        capturedDiffs,
      };
    }
    if (!selection.identical && engineVersion !== null) {
      const up =
        report.capturedDiffs?.up && !isVersionEngineDiffEmpty(report.capturedDiffs.up)
          ? report.capturedDiffs.up
          : null;
      const down =
        report.capturedDiffs?.down && !isVersionEngineDiffEmpty(report.capturedDiffs.down)
          ? report.capturedDiffs.down
          : null;
      capturedDiffs.set(engineVersion, { up, down });
      // 同版本自检告警（ADR 07 第 6 节）：仅发布新版本时检查本次新增/修改的对象在规范化首选影子库同版本上是否仍有非空 diff，
      // 原地升级后未触碰的历史对象或历史版本重新验证不告警；告警不阻塞发布
      if (o.checkNormalizationSelfTest && up && selection.normalizationEngineVersion === engineVersion) {
        const changedDiff = filterChangedObjectDiff(o.from, o.to, up, down);
        if (changedDiff) {
          const sample = inspectVersionEngineDiff(o.to, changedDiff, 10).items;
          console.warn(
            `同版本读回自检发现非空差异（项目 ${pid}，引擎版本 ${engineVersion}，共 ${sample.length}+ 处）：规范化或写入层可能存在缺陷`,
            JSON.stringify(sample),
          );
        }
      }
    }
    passed.push({ label: entry.label, engineVersion });
  }

  if (!primary) {
    throw new ShadowError(runtimeSkipped[0] ?? selection.skipped[0]?.reason ?? '影子库不可用');
  }
  const cov = coverage(fresh);
  const summary =
    passed.length === 1 && (selection.identical || passed[0]!.engineVersion === null)
      ? passed[0]!.label
      : passed
          .map((p) => (p.engineVersion !== null ? `${p.label}（${p.engineVersion}）` : p.label))
          .join(' · ');
  const stored = storedReport(primary.report, summary, { records: cov.merged, at });
  const matched = selection.identical
    ? cov.verifiedOn.length > 0
    : selection.environments.some(
        (e) => e.engineVersion !== null && cov.verifiedOn.includes(e.engineVersion),
      );
  if (!matched) {
    const envVersions = [...new Set(selection.environments.map((e) => e.engineVersion ?? '未知'))].join('、');
    const shadowVersions = passed.map((p) => p.engineVersion ?? '未知').join('、');
    const extra =
      runtimeSkipped.length || selection.skipped.length
        ? `（另有影子库不可用：${runtimeSkipped[0] ?? selection.skipped[0]!.reason}）`
        : '';
    return {
      kind: 'unmatched',
      reason:
        `通过验证的影子库版本（${shadowVersions}）与项目环境的数据库版本（${envVersions}）都不一致${extra}。` +
        '发布需要至少一个与环境数据库版本一致的影子库：请为环境配置版本相同的独立影子库，或允许使用同实例影子库',
      stored,
      verifiedOn: cov.verifiedOn,
      uncovered: cov.uncovered,
      capturedDiffs,
    };
  }
  return { kind: 'ok', stored, verifiedOn: cov.verifiedOn, uncovered: cov.uncovered, capturedDiffs };
};

/** flush 被跳过的原因 → 给用户看的一句话 */
export const flushSkipReasonText = (reason: FlushSkipReason | undefined): string => {
  switch (reason) {
    case 'no_shadow':
    case 'shadow_unavailable':
      return '影子库不可用';
    case 'canonicalize_failed':
      return '影子库规范化报错';
    case 'write_conflict':
    case 'round_limit':
      return '期间一直有人在改这些对象';
    case 'stopped':
      return '服务正在停机';
    case 'forgotten':
      return '项目已被删除';
    default:
      return '平台库读写失败';
  }
};

export interface PendingNormalizationRejection {
  code: 'shadow_unavailable' | 'normalize_pending';
  /** flush 跳过是否属于连库前的配置前置失败（no_shadow）：MCP 据此退回连接限速额度 */
  preConnect: boolean;
  error: string;
  pending: DerivedObjectRef[];
  pendingCount: number;
}

/** 验证前的规范化被跳过且仍有待规范化对象（与发布流水线 422 normalize_pending / shadow_unavailable 一致，Issue #210） */
export class PendingNormalizationError extends Error {
  readonly code: 'shadow_unavailable' | 'normalize_pending';
  readonly preConnect: boolean;
  readonly pending: DerivedObjectRef[];
  readonly pendingCount: number;
  constructor(rej: PendingNormalizationRejection) {
    super(rej.error);
    this.code = rej.code;
    this.preConnect = rej.preConnect;
    this.pending = rej.pending;
    this.pendingCount = rej.pendingCount;
  }
}

/**
 * 工作副本（head）的 flush 被跳过时，复查待规范化对象（ADR 0017 决定 1，Issue #181 / #210）：
 * - 仍有待规范化对象且因停机跳过（stopped 或 Shadows 已关闭）→ 抛 ShadowShuttingDownError（503 / MCP shutting_down）；
 * - 仍有待规范化对象且跳过原因是 no_shadow / shadow_unavailable → 返回 shadow_unavailable（保留 preConnect = skippedReason === 'no_shadow'）；
 * - 仍有待规范化对象且其他跳过原因（canonicalize_failed / write_conflict / round_limit / store_failed）→ 返回 normalize_pending；
 * - 没有待规范化对象 → 返回 null，可继续验证 / 发布。
 */
export const checkPendingNormalization = async (
  refresher: OpaqueRefresher,
  shadows: Shadows,
  o: {
    branch: string;
    model: Model;
    skippedReason: FlushSkipReason | undefined;
    action: 'publish' | 'verify';
  },
): Promise<PendingNormalizationRejection | null> => {
  if (!o.skippedReason) return null;
  const pending = await refresher.pendingIn(o.branch, o.model);
  if (pending.pendingCount === 0) return null;
  if (o.skippedReason === 'stopped' || shadows.isClosed) {
    throw new ShadowShuttingDownError();
  }
  const noShadow = o.skippedReason === 'no_shadow' || o.skippedReason === 'shadow_unavailable';
  const preConnect = o.skippedReason === 'no_shadow';
  const error =
    o.action === 'publish'
      ? noShadow
        ? `没有可用的影子库，发布前的规范化与闭环验证都做不了（还有 ${pending.pendingCount} 处待规范化），版本没有发布。请为环境配置影子库或允许使用同实例影子库；影子库暂时连不上时请稍后重试`
        : `发布前的规范化没有完成（${flushSkipReasonText(o.skippedReason)}），还有 ${pending.pendingCount} 处待规范化，版本没有发布。请稍后重试，或先在模型页点“规范化”`
      : noShadow
        ? `没有可用的影子库，验证前的规范化与闭环验证都做不了（还有 ${pending.pendingCount} 处待规范化）。请为环境配置影子库或允许使用同实例影子库；影子库暂时连不上时请稍后重试`
        : `验证前的规范化没有完成（${flushSkipReasonText(o.skippedReason)}），还有 ${pending.pendingCount} 处待规范化。请稍后重试，或先在模型页点“规范化”`;
  return {
    code: noShadow ? 'shadow_unavailable' : 'normalize_pending',
    preConnect,
    error,
    pending: pending.objects,
    pendingCount: pending.pendingCount,
  };
};

/**
 * 指定环境的选影结果：只用这个环境的影子库（环境不存在 → 404；项目已删 → ProjectGoneError；
 * 影子库拿不到 → ShadowError，preConnect 原样保留），覆盖情况仍对照项目的全部环境计算。
 * 内置影子库的方言（SQLite）同样校验环境归属，存在时返回 undefined 交给默认内存影子库（Issue #211）。
 */
const environmentSelection = async (
  db: Db,
  shadows: Shadows,
  pid: string,
  dialect: Dialect,
  envId: string,
): Promise<ProjectEngineShadows | undefined> => {
  if (!getDialect(dialect).capabilities.requiresExternalShadow) return undefined;
  const s = await shadows.forProject(pid, envId);
  const rows = await db.query<{
    id: string;
    name: string;
    engine_version: string | null;
    engine_version_num: number | null;
  }>(
    'select id, name, engine_version, engine_version_num from environments where project_id = $1 order by created_at',
    [pid],
  );
  const environments = rows.map((r) => ({
    id: r.id,
    name: r.name,
    engineVersion: engineFullVersion(dialect, {
      version: r.engine_version,
      versionNum: r.engine_version_num,
    }),
  }));
  return {
    entries: [
      {
        engineVersion: environments.find((e) => e.id === envId)?.engineVersion ?? null,
        envId,
        shadow: s.shadow,
        label: s.label,
      },
    ],
    skipped: [],
    environments,
    identical: false,
  };
};

/**
 * 迁移预览验证（POST /api/projects/:pid/verify 与 MCP verify_migration 共用，Issue #199）：与发布同一把尺子——
 * 按项目规划选项冻结出发布时会冻结的同一份 up / down（freezeScripts），交给 verifyOnShadows 闭环验证
 * （按数据库完整版本号选影、读回核对只读项目的 schema 范围）。envId 指定时校验归属并只在该环境的影子库上验证。
 * 若工作副本（head）的 flush 被跳过且仍有待规范化对象，在连接影子库验证之前抛 PendingNormalizationError（或停机时抛 ShadowShuttingDownError），
 * 与发布流水线一致（Issue #210）。结论用发布被拒绝的同名代码表达（code 为 null 即通过）；不写任何验证记录。
 * 影子库不可用（ShadowError）、配置已变更（ShadowConfigChangedError）、项目已删（ProjectGoneError）原样抛给调用方。
 */
export const verifyMigration = async (
  db: Db,
  shadows: Shadows,
  o: {
    pid: string;
    dialect: Dialect;
    schemas: string[] | null | undefined;
    from: Model;
    to: Model;
    envId?: string | undefined;
    /** 若解析 head 时 flush 被跳过，验证前复查待规范化对象（与发布流水线一致） */
    skippedHead?: {
      refresher: OpaqueRefresher;
      branch: string;
      model: Model;
      skippedReason: FlushSkipReason;
    };
  },
): Promise<MigrationVerifyResponse> => {
  const planOpts = await projectPlanOptions(db, o.pid, o.dialect);
  // 规划不出来（PlanError）与发布一样原样抛出（HTTP 422）
  const frozen = freezeScripts(o.from, o.to, planOpts);
  // 显式指定了 envId 时校验环境存在且属于本项目（覆盖 SQLite 与外部方言，Issue #211；停机中优先报 shutting_down）
  if (o.envId) {
    if (shadows.isClosed) throw new ShadowShuttingDownError();
    const [exists] = await db.query<{ id: string }>(
      'select id from environments where id = $1 and project_id = $2',
      [o.envId, o.pid],
    );
    if (!exists) {
      const [proj] = await db.query<{ id: string }>('select id from projects where id = $1', [o.pid]);
      if (!proj) throw new ProjectGoneError();
      throw new HTTPException(404, { message: '环境不存在' });
    }
  }
  // 规范化被跳过且仍有待规范化对象：在连接影子库验证之前拒绝，不误报 readback_mismatch（Issue #210）
  if (o.skippedHead) {
    const rej = await checkPendingNormalization(o.skippedHead.refresher, shadows, {
      branch: o.skippedHead.branch,
      model: o.skippedHead.model,
      skippedReason: o.skippedHead.skippedReason,
      action: 'verify',
    });
    if (rej) throw new PendingNormalizationError(rej);
  }
  // env 为空串与省略同义：按完整版本号分组
  const selection = o.envId ? await environmentSelection(db, shadows, o.pid, o.dialect, o.envId) : undefined;
  const outcome = await verifyOnShadows(shadows, o.pid, o.dialect, {
    from: o.from,
    to: o.to,
    up: frozen.up,
    down: frozen.down,
    checkDown: true,
    planOpts,
    scope: o.schemas?.length ? o.schemas : null,
    ...(selection ? { selection } : {}),
  });
  const coverage = { verifiedOn: outcome.verifiedOn, uncovered: outcome.uncovered };
  const engineDiffs = formatEngineDiffs(
    o.to,
    [...outcome.capturedDiffs.entries()].map(([engineVersion, pair]) => ({
      engineVersion,
      diff: pair.up,
    })),
  );
  const diffField = engineDiffs.length ? { engineDiffs } : {};
  // 报告里的步骤沿用规划器的 kind / target（与 GET /migration 一致），带上冻结时的 transactional
  const withTx = (planned: Step[], script: ScriptStep[]) =>
    planned.map((x, i) => ({ ...x, transactional: script[i]!.transactional }));
  const steps = { up: withTx(frozen.planned.up, frozen.up), down: withTx(frozen.planned.down, frozen.down) };
  const { at: _at, ...stored } = outcome.stored;
  switch (outcome.kind) {
    case 'ok':
      return { ...stored, ...steps, code: null, ...coverage, ...diffField };
    case 'failed':
      if (outcome.readback)
        // 读回不一致说明写入层 / 规范化有缺陷（ADR 0017 决定 3）：和发布一样记日志便于定位，不自动修复
        console.error(
          `迁移预览验证被读回核对拒绝（项目 ${o.pid}）：模型里的写法与数据库读回的不一致，规范化可能有缺陷`,
          JSON.stringify((outcome.report.readbackDiff ?? []).slice(0, 10)),
        );
      return {
        ...outcome.report,
        ...steps,
        code: outcome.readback ? 'readback_mismatch' : 'verify_failed',
        ...coverage,
        ...diffField,
      };
    case 'unmatched':
      // 影子库都通过了，但发布会被拒绝：ok 为 false，只看 ok 的调用方不会把它当成可以发布（记录里仍是各影子库的真实结论）
      return {
        ...stored,
        ...steps,
        ok: false,
        code: 'no_matching_shadow',
        reason: outcome.reason,
        ...coverage,
        ...diffField,
      };
  }
};

export interface ResolveModelRefOptions {
  pid: string;
  branch: string;
  schemas: string[] | null;
  ref: string | undefined;
  like?: Model;
  defaultRef?: 'head' | 'empty' | 'latest_or_empty';
}

export type ResolvedModelRef =
  | {
      ok: true;
      model: Model;
      label: string;
      version?: VersionRow;
      seq?: number;
      /** 仅 ref 解析为 head 且本次 flush 被跳过时带出跳过原因（forgotten 已直接抛 BranchForgottenError） */
      skippedReason?: FlushSkipReason;
    }
  | { ok: false; code: 'version_not_found'; message: string };

/**
 * 解析模型引用：支持 `'head'`、`'empty'`、`'latest'`、`'vN'` 与版本 ID（含 pitfall #17 预刷新）。
 * flush 返回 `skipped('forgotten')` 时统一抛 BranchForgottenError（所有调用方映射为 404 / project_not_found，Issue #210）；
 * 解析为 `'head'` 且 flush 被跳过时透出 `skippedReason`，供预览验证在连影前检查待规范化对象。
 */
export const resolveModelRef = async (
  db: Db,
  refresher: OpaqueRefresher,
  opts: ResolveModelRefOptions,
): Promise<ResolvedModelRef> => {
  const effective = opts.ref ?? opts.defaultRef ?? 'head';
  const flushBranch = async () => {
    const flushed = await refresher.flush(opts.branch);
    if (flushed.kind === 'skipped' && flushed.skippedReason === 'forgotten') {
      throw new BranchForgottenError(opts.branch);
    }
    return flushed;
  };
  if (effective === 'head') {
    const flushed = await flushBranch();
    return {
      ok: true,
      model: flushed.model,
      label: 'head',
      seq: flushed.seq,
      ...(flushed.kind === 'skipped' && flushed.skippedReason
        ? { skippedReason: flushed.skippedReason }
        : {}),
    };
  }
  if (effective === 'empty') {
    const like = opts.like ?? (await flushBranch()).model;
    return { ok: true, model: emptyBase(like, opts.schemas), label: 'empty' };
  }
  if (effective === 'latest_or_empty') {
    const headVer = await findVersion(db, opts.pid, 'latest');
    if (headVer) return { ok: true, model: headVer.model, label: `v${headVer.number}`, version: headVer };
    const like = opts.like ?? (await flushBranch()).model;
    return { ok: true, model: emptyBase(like, opts.schemas), label: 'empty' };
  }
  const v = await findVersion(db, opts.pid, effective);
  if (!v) return { ok: false, code: 'version_not_found', message: `版本不存在：${effective}` };
  return { ok: true, model: v.model, label: `v${v.number}`, version: v };
};

/** 生成完整建库 DDL SQL */
export const buildDdlSql = async (
  db: Db,
  opts: { pid: string; dialect: Model['dialect']; model: Model },
): Promise<string> => {
  const planOpts = await projectPlanOptions(db, opts.pid, opts.dialect);
  return `${formatScript(createAll(opts.model, planOpts), opts.dialect)}\n`;
};

/** 规划两个模型之间的升级/回滚脚本，生成完整 SQL 与安全提示 */
export const buildMigrationPreview = async (
  db: Db,
  opts: { pid: string; dialect: Model['dialect']; from: Model; to: Model },
): Promise<{
  up: Step[];
  down: Step[];
  upSql: string;
  downSql: string;
  warnings: string[];
}> => {
  const planOpts = await projectPlanOptions(db, opts.pid, opts.dialect);
  const up = plan(opts.from, opts.to, planOpts);
  const down = plan(opts.to, opts.from, planOpts);
  const header = getEngine(opts.dialect).sessionHeader();
  const formatSql = (steps: Step[]) => {
    const body = formatScript(steps, opts.dialect);
    return `${header ? `${header}\n\n` : ''}${body}\n`;
  };
  const warnings: string[] = [];
  for (const msg of validate(opts.to)) {
    warnings.push(`model validation: ${msg}`);
  }
  for (const step of up) {
    const nontx =
      step.transactional !== undefined ? !step.transactional : isNontransactionalSql(step.sql, opts.dialect);
    if (nontx) warnings.push(`nontransactional step (${step.kind}): ${step.target}`);
    if (step.kind === 'dropTable' || step.kind === 'dropColumn' || step.kind === 'dropSchema') {
      warnings.push(`destructive step (${step.kind}): ${step.target}`);
    }
  }
  return { up, down, upSql: formatSql(up), downSql: formatSql(down), warnings };
};
