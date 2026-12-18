// 环境行、版本链的读取，以及平台库里的执行状态缓存（当前版本、执行过哪些版本、漂移结果）。
// 事实来源是目标库里的 dowel 历史；这里的缓存让环境页、图标栏的警告、“版本是否执行过”的判断不用每次都连目标库。

import type {
  DriftInfo,
  DriftStatus,
  DriftSummary,
  EnvInfo,
  EnvPermissions,
  EnvVersion,
  EnvVersionRef,
  VerifyRecord,
} from '@dowel/api';
import { needsManualSchema } from '@dowel/api';
import {
  deriveTargetPgMajor,
  type Dialect,
  engineFullVersion,
  getDialect,
  type Model,
  type PlanOptions,
  publicMajorOf,
  verifiedForEngine,
} from '@dowel/core';
import { type Db, indexTree, pathFromRoot, type ScriptStep } from '@dowel/engines';
import { type ChainVersion, isNonTx, runTouched, runVersionId, type TargetState } from '@dowel/executor';
import { HTTPException } from 'hono/http-exception';

import { can, type Resource } from './authz.ts';
import { inList } from './db.ts';
import type { EnvAuth } from './policy.ts';
import type { Role } from './rooms.ts';
import { decrypt, maskUrl } from './secrets.ts';
import { loadVersionEngineDiffsMap } from './version-diffs.ts';

/** postgres.js 把 timestamptz 读成 Date，SQLite 是文本：统一成 ISO 字符串 */
export const iso = (v: unknown): string | null =>
  v === null || v === undefined
    ? null
    : v instanceof Date
      ? v.toISOString()
      : typeof v === 'string' || typeof v === 'number'
        ? String(v)
        : null;

export interface EnvRow {
  id: string;
  project_id: string;
  name: string;
  url_enc: string;
  production: boolean;
  allow_same_instance: boolean;
  shadow_url_enc: string | null;
  current_version_id: string | null;
  last_drift_check: unknown;
  drift_status: DriftStatus;
  drift_summary: DriftSummary | null;
  engine_version?: string | null;
  engine_version_num?: number | null;
}

/** 环境行缓存的目标库版本 → 数据库完整版本号（ADR 0017 决定 5）；尚未探测为 null */
export const envFullVersion = (
  dialect: Dialect,
  r: { engine_version?: string | null; engine_version_num?: number | null },
): string | null =>
  engineFullVersion(dialect, { version: r.engine_version ?? null, versionNum: r.engine_version_num ?? null });

/** 验证报告里通过的验证记录 → 去重的数据库完整版本号（ADR 0017 决定 5；没有记录为空） */
export const verifiedOnOf = (report: { records?: VerifyRecord[] } | null | undefined): string[] => {
  const out: string[] = [];
  for (const r of report?.records ?? [])
    if (r.ok && r.engineVersion !== null && !out.includes(r.engineVersion)) out.push(r.engineVersion);
  return out;
};

/**
 * 从版本号数值回退格式化简洁版本串（委托 DialectVersioning.formatVersionNum：
 * PG 160004 → "16.4"；MySQL 80413 → "8.4.13"；SQLite 3054001 → "3.54.1"）
 */
export const formatVersionNum = (versionNum: number, dialect: Dialect = 'pg'): string =>
  getDialect(dialect).versioning.formatVersionNum(versionNum);

/**
 * 更新环境记录的引擎版本。
 * 传入 `expectedUrlEnc` 时在 WHERE 中校验 `url_enc = $4`，防止与并发 PATCH 改连接串发生倒挂。
 */
export const updateEnvVersion = async (
  db: Db,
  envId: string,
  version: string | null,
  versionNum: number | null,
  expectedUrlEnc?: string,
): Promise<boolean> => {
  if (expectedUrlEnc !== undefined) {
    const rows = await db.query<{ id: string }>(
      'update environments set engine_version = $2, engine_version_num = $3 where id = $1 and url_enc = $4 returning id',
      [envId, version, versionNum, expectedUrlEnc],
    );
    return rows.length > 0;
  }
  const rows = await db.query<{ id: string }>(
    'update environments set engine_version = $2, engine_version_num = $3 where id = $1 returning id',
    [envId, version, versionNum],
  );
  return rows.length > 0;
};

/**
 * 汇总项目下全部环境的对外大版本（core publicMajorOf，去重升序）并推导目标最低版本。
 * 对外字段沿用 targetPgMajor / envPgMajors：只有 PG 的版本组是对外大版本，其余方言恒为 null / 空数组。
 */
export const projectPgVersionSummary = async (
  db: Db,
  projectId: string,
): Promise<{ targetPgMajor: number | null; envPgMajors: number[] }> => {
  const [proj] = await db.query<{ dialect: Dialect }>('select dialect from projects where id = $1', [
    projectId,
  ]);
  const dialect = proj?.dialect ?? 'pg';
  const rows = await db.query<{ engine_version_num: number | null }>(
    'select engine_version_num from environments where project_id = $1',
    [projectId],
  );
  const majors = new Set<number>();
  for (const r of rows) {
    const major = publicMajorOf(dialect, r.engine_version_num);
    if (major !== null) majors.add(major);
  }
  const envPgMajors = [...majors].sort((a, b) => a - b);
  return {
    targetPgMajor: deriveTargetPgMajor(envPgMajors),
    envPgMajors,
  };
};

/**
 * 推导项目规划器所需的方言版本选项（DialectVersioning.targetPlanOptions：PG 传最低 pgMajor，
 * MySQL 传最低 mysqlVersionNum，其余方言 undefined）。只统计确属 `dialect` 方言项目的环境。
 */
export const projectPlanOptions = async (
  db: Db,
  projectId: string,
  dialect: Dialect,
): Promise<PlanOptions | undefined> => {
  const rows = await db.query<{ engine_version_num: number | null }>(
    `select e.engine_version_num
       from environments e join projects p on p.id = e.project_id
      where e.project_id = $1 and p.dialect = $2`,
    [projectId, dialect],
  );
  return getDialect(dialect).versioning.targetPlanOptions(rows.map((r) => r.engine_version_num));
};

export const loadEnv = async (db: Db, pid: string, eid: string): Promise<EnvRow> => {
  const [r] = await db.query<EnvRow>('select * from environments where id = $1 and project_id = $2', [
    eid,
    pid,
  ]);
  if (!r) throw new HTTPException(404, { message: '环境不存在' });
  return r;
};

/** 版本概要（不含模型，状态页用） */
export interface VersionMeta {
  id: string;
  number: number;
  parentId: string | null;
  retired: boolean;
  name: string;
  verifiedAt: unknown;
  edited: boolean;
  upSteps: ScriptStep[];
  downSteps: ScriptStep[];
  verifyReport: {
    risks?: { level: 'low' | 'medium' | 'high'; note?: string }[];
    riskError?: string;
    records?: VerifyRecord[];
  } | null;
}

export const loadVersionMetas = async (db: Db, pid: string): Promise<VersionMeta[]> => {
  const rows = await db.query<Omit<VersionMeta, 'retired'> & { retiredAt: unknown }>(
    `select id, number, parent_id as "parentId", retired_at as "retiredAt", name,
            verified_at as "verifiedAt", edited, up_steps as "upSteps",
            down_steps as "downSteps", verify_report as "verifyReport"
       from versions where project_id = $1 order by number`,
    [pid],
  );
  return rows.map(({ retiredAt, ...rest }) => ({
    ...rest,
    retired: retiredAt !== null && retiredAt !== undefined,
  }));
};

/** 完整的版本链（含模型和冻结脚本，执行器 / 漂移检测用） */
export const loadChain = async (db: Db, pid: string): Promise<ChainVersion[]> => {
  const rows = await db.query<{
    id: string;
    number: number;
    parentId: string | null;
    retiredAt: unknown;
    name: string;
    model: Model;
    upSteps: ScriptStep[];
    downSteps: ScriptStep[];
    checksum: string;
    verifiedAt: unknown;
    verifyReport: { records?: VerifyRecord[] } | null;
    createdAt: unknown;
    createdBy: string | null;
    scope: string[] | null;
  }>(
    `select id, number, parent_id as "parentId", retired_at as "retiredAt", name, model,
            up_steps as "upSteps", down_steps as "downSteps", checksum,
            verified_at as "verifiedAt", verify_report as "verifyReport",
            created_at as "createdAt", created_by as "createdBy", scope
       from versions where project_id = $1 order by number`,
    [pid],
  );
  // ADR 0017 决定 5：需要外部影子库的方言按目标库的数据库完整版本号把关（执行器读目标库版本后比对 verifiedOn）；
  // SQLite 影子库与目标库是同一个内置库，视为恒等，不给 verifiedOn（只看 verified）
  const [proj] = await db.query<{ dialect: Dialect }>('select dialect from projects where id = $1', [pid]);
  const gated = getDialect(proj?.dialect ?? 'pg').capabilities.requiresExternalShadow;
  const diffsByVersion = gated
    ? await loadVersionEngineDiffsMap(
        db,
        rows.map((r) => r.id),
      )
    : new Map();
  return rows.map((r) => {
    const engineDiffs = diffsByVersion.get(r.id);
    return {
      id: r.id,
      number: r.number,
      parentId: r.parentId,
      name: r.name,
      model: r.model,
      upSteps: r.upSteps,
      downSteps: r.downSteps,
      checksum: r.checksum,
      verified: r.verifiedAt !== null && r.verifiedAt !== undefined,
      ...(gated ? { verifiedOn: verifiedOnOf(r.verifyReport) } : {}),
      ...(engineDiffs ? { engineDiffs } : {}),
      retired: r.retiredAt !== null && r.retiredAt !== undefined,
      publishedAt: iso(r.createdAt) ?? new Date(0).toISOString(),
      publishedBy: r.createdBy,
      scope: r.scope?.length ? r.scope : null,
    };
  });
};

// ───── 执行状态缓存 ─────

/** 版本执行过：第一次确认时写入，之后不再改（永久，见 versionExecutedAnywhere） */
export const markExecuted = async (db: Db, versionId: string, at = new Date().toISOString()) => {
  await db.query('update versions set executed_at = $2 where id = $1 and executed_at is null', [
    versionId,
    at,
  ]);
};

const upsertConfirmed = (db: Db, envId: string, versionId: string) =>
  db.query(
    `insert into environment_versions (environment_id, version_id, state) values ($1, $2, 'confirmed')
     on conflict (environment_id, version_id) do update set state = 'confirmed'`,
    [envId, versionId],
  );

/** 确认执行：永久写下 executed_at，并把这个环境上的登记改成 confirmed */
export const confirmVersion = async (db: Db, envId: string, versionId: string) => {
  await markExecuted(db, versionId);
  await upsertConfirmed(db, envId, versionId);
};

/** 撤销执行前的登记（只撤销 claimed；confirmed 的不动）：目标库没有被改动的失败 */
export const releaseClaim = async (db: Db, envId: string, versionId: string) => {
  await db.query(
    "delete from environment_versions where environment_id = $1 and version_id = $2 and state = 'claimed'",
    [envId, versionId],
  );
};

/**
 * 把目标库历史同步到平台库缓存，**完全对齐**：
 * - `environment_versions`：目标库历史里有的版本（含停在中途 / 读回失败的那个迁移）→ confirmed，同时写 `versions.executed_at`；
 *   历史里没有的**删掉**（claimed 的残留、换了连接串或目标库重建之后的旧行），所以 `executedHere` 是准确的；
 * - `environments.current_version_id` 更新成目标库的当前版本。
 * 删掉记录不会丢保护：“执行过”的永久事实在 `versions.executed_at`，只写不清。
 * **调用方必须在目标库的项目锁里读状态并调用它**（拿不到锁就跳过，见 syncTarget）：持锁时不可能有执行在进行，
 * 所以 claimed 的残留一定是进程崩溃留下的，可以安全清掉。
 * 先一次读出现有的行，只对需要变化的行写（已经对齐时一条写入都没有）。
 */
export const syncEnvCache = async (db: Db, envId: string, state: TargetState) => {
  // 目标库历史里“碰过”这个库的版本：版本行，加上**全部**执行记录里碰过目标库的那些（完成、做了一部分、读回失败）——
  // 不能只看最后一次：v2 读回失败（动过库）、手工修好后再来一次干净的失败，v2 仍然算执行过。只有完全干净的失败不算
  const inHistory = new Set(state.versions.map((v) => v.versionId));
  for (const r of state.runs) {
    const vid = runTouched(r) ? runVersionId(r) : null;
    if (vid) inHistory.add(vid);
  }

  const have = new Map(
    (
      await db.query<{ version_id: string; state: string }>(
        'select version_id, state from environment_versions where environment_id = $1',
        [envId],
      )
    ).map((r) => [r.version_id, r.state]),
  );
  // 平台库里确实有的版本，以及它们有没有 executed_at（一次查完）
  const known = new Map<string, boolean>();
  if (inHistory.size) {
    const ids = [...inHistory];
    for (const r of await db.query<{ id: string; executed_at: unknown }>(
      `select id, executed_at from versions where id in (${inList(ids)})`,
      ids,
    ))
      known.set(r.id, r.executed_at !== null && r.executed_at !== undefined);
  }
  for (const [id, hasExecutedAt] of known) {
    if (have.get(id) !== 'confirmed') await upsertConfirmed(db, envId, id);
    if (!hasExecutedAt) await markExecuted(db, id);
  }
  for (const id of have.keys())
    if (!known.has(id))
      await db.query('delete from environment_versions where environment_id = $1 and version_id = $2', [
        envId,
        id,
      ]);
  const [env] = await db.query<{ current_version_id: string | null }>(
    'select current_version_id from environments where id = $1',
    [envId],
  );
  if (env && env.current_version_id !== state.current)
    await db.query('update environments set current_version_id = $2 where id = $1', [envId, state.current]);
};

export const setDrift = async (
  db: Db,
  envId: string,
  status: DriftStatus,
  summary: DriftSummary | null,
  at = new Date().toISOString(),
) => {
  await db.query(
    'update environments set drift_status = $2, drift_summary = $3::text::jsonb, last_drift_check = $4 where id = $1',
    [envId, status, summary ? JSON.stringify(summary) : null, at],
  );
};

// ───── 映射成 API 的形状 ─────

/**
 * 读出缓存的漂移摘要。旧数据里 `needsManual` 可能是 `true`（早期格式），或者别的不合格式的值：
 * 用 `needsManualSchema.safeParse` 校验，不是合格的 `{ direction, versionId, … }` 对象就当作没有，不让界面渲染出空方向或问号。
 */
export const sanitizeSummary = (s: DriftSummary | null | undefined): DriftSummary | null => {
  if (!s) return null;
  const raw = (s as { needsManual?: unknown }).needsManual;
  if (raw === undefined) return s;
  const { needsManual: _drop, ...rest } = s;
  const parsed = needsManualSchema.safeParse(raw);
  return parsed.success ? { ...rest, needsManual: parsed.data } : rest;
};

export const driftInfo = (r: EnvRow): DriftInfo => ({
  status: r.drift_status,
  checkedAt: iso(r.last_drift_check),
  summary: sanitizeSummary(r.drift_summary),
});

/** 环境资源：生效的“谁能执行”和调用者是不是执行者由 policy.ts 算好（envAuthOf） */
export const envResource = (r: EnvRow, role: Role, auth: EnvAuth): Resource => ({
  kind: 'environment',
  role,
  production: r.production,
  execPolicy: auth.resolved.whoCanExecute.value,
  isExecutor: auth.isExecutor,
});

export const permissionsOf = (
  actor: Parameters<typeof can>[0],
  r: EnvRow,
  role: Role,
  auth: EnvAuth,
): EnvPermissions => {
  const res = envResource(r, role, auth);
  const approvalRequired = auth.resolved.approval.stages.length > 0;
  return {
    execute: can(actor, 'environment.execute', res),
    configure: can(actor, 'environment.change_connection', res),
    unmarkProduction: can(actor, 'environment.unmark_production', res),
    approvalRequired,
    request: can(actor, 'environment.request', res),
    emergency: approvalRequired && can(actor, 'instance.emergency_execute', { kind: 'instance' }),
  };
};

export const safeMask = (enc: string) => {
  try {
    return maskUrl(decrypt(enc));
  } catch {
    return '（无法解密）';
  }
};

export const versionRef = (m: { id: string; number: number; name: string }): EnvVersionRef => ({
  id: m.id,
  number: m.number,
  name: m.name,
});

/** 版本的轻量引用（id / 序号 / 名字），不读脚本、模型和验证报告 */
export type VersionRefRow = { id: string; number: number; name: string };

export const loadVersionRefs = async (db: Db, pid: string): Promise<Map<string, VersionRefRow>> =>
  new Map(
    (await db.query<VersionRefRow>('select id, number, name from versions where project_id = $1', [pid])).map(
      (v) => [v.id, v],
    ),
  );

/** 环境信息（列表、PATCH 的响应）：当前版本由调用方给（各自用最便宜的方式读） */
export const toEnvInfo = (
  r: EnvRow,
  actor: Parameters<typeof can>[0],
  role: Role,
  auth: EnvAuth,
  refs: { currentVersion: EnvVersionRef | null },
  dialect: Dialect = 'pg',
): EnvInfo => ({
  id: r.id,
  name: r.name,
  url: safeMask(r.url_enc),
  production: r.production,
  allowSameInstance: r.allow_same_instance,
  shadowUrl: r.shadow_url_enc ? safeMask(r.shadow_url_enc) : null,
  execPolicy: auth.resolved.whoCanExecute.own,
  effectiveExecPolicy: auth.resolved.whoCanExecute.value,
  policy: auth.resolved,
  currentVersion: refs.currentVersion,
  engineVersion: r.engine_version ?? null,
  engineVersionNum: r.engine_version_num ?? null,
  engineMajor: publicMajorOf(dialect, r.engine_version_num),
  engineFullVersion: envFullVersion(dialect, r),
  drift: driftInfo(r),
  permissions: permissionsOf(actor, r, role, auth),
});

const LEVELS = { low: 0, medium: 1, high: 2 } as const;

export type EnvVersionState = EnvVersion['state'];

/**
 * 按版本树计算各版本相对环境当前版本的状态（ADR 0013）：
 * - current：就是当前版本；
 * - applied：当前版本的严格祖先（沿 parent_id 到根，哪怕该祖先已作废）；
 * - retired：已作废且不是当前版本或其祖先；
 * - pending：活跃主链上（未作废）且不在当前版本祖先路径上的版本。
 */
export const versionStates = (
  versions: readonly { id: string; number: number; parentId: string | null; retired: boolean }[],
  currentId: string | null,
): Map<string, EnvVersionState> => {
  const out = new Map<string, EnvVersionState>();
  const byId = indexTree(versions);
  const ancestors = new Set<string>();
  if (currentId !== null) {
    const path = pathFromRoot(byId, currentId);
    if (path) {
      for (const n of path) if (n.id !== currentId) ancestors.add(n.id);
    }
  }
  for (const v of versions) {
    if (currentId !== null && v.id === currentId) out.set(v.id, 'current');
    else if (ancestors.has(v.id)) out.set(v.id, 'applied');
    else if (v.retired) out.set(v.id, 'retired');
    else out.set(v.id, 'pending');
  }
  return out;
};

/**
 * 版本能否执行到指定数据库完整版本的环境（Issue #200 / #207）：与执行前检查（executor preflight）同一条规则。
 * - 先要 verified（通过过闭环验证、脚本没被人工改过）；
 * - 需要外部影子库的方言（PostgreSQL / MySQL / SQL Server）：目标库完整版本号必须在 verifiedOn 里，读不到（null）一律 false；
 * - SQLite 影子库与目标库是同一个内置库，视为恒等：等于 verified（preflight 不给 SQLite 版本 verifiedOn，不比对）。
 */
export const isVerifiedHere = (
  dialect: Dialect,
  verified: boolean,
  verifiedOn: readonly string[],
  engineVersion: string | null,
): boolean =>
  verified &&
  (!getDialect(dialect).capabilities.requiresExternalShadow ||
    verifiedForEngine(dialect, verifiedOn, engineVersion));

/** 环境状态里的一个版本：相对环境当前版本是已执行 / 当前 / 待执行 / 已作废 */
export const toEnvVersion = (
  m: VersionMeta,
  current: VersionMeta | undefined,
  executed: Set<string>,
  dialect: Dialect = 'pg',
  states?: ReadonlyMap<string, EnvVersionState>,
  /** 环境的数据库完整版本号（envFullVersion）；不给按 verified 算 verifiedHere */
  envEngineVersion?: string | null,
): EnvVersion => {
  const state: EnvVersionState =
    states?.get(m.id) ??
    (current
      ? m.id === current.id
        ? 'current'
        : m.retired
          ? 'retired'
          : m.number < current.number
            ? 'applied'
            : 'pending'
      : versionStates([m], null).get(m.id)!);
  const risks = m.verifyReport?.risks ?? [];
  const analysed = risks.filter((r) => !r.note);
  const verified = m.verifiedAt !== null && m.verifiedAt !== undefined;
  return {
    id: m.id,
    number: m.number,
    name: m.name,
    state,
    parentId: m.parentId,
    retired: m.retired,
    verified,
    verifiedHere:
      envEngineVersion === undefined
        ? verified
        : isVerifiedHere(dialect, verified, verifiedOnOf(m.verifyReport), envEngineVersion),
    edited: m.edited,
    upSteps: m.upSteps.length,
    downSteps: m.downSteps.length,
    // 和执行器用同一条规则（冻结标记 + 语句文本）
    nonTransactional: m.upSteps.some((s) => isNonTx(s, dialect)),
    risk: analysed.length
      ? analysed.reduce(
          (a, r) => (LEVELS[r.level] > LEVELS[a] ? r.level : a),
          'low' as 'low' | 'medium' | 'high',
        )
      : null,
    riskError: m.verifyReport?.riskError ?? null,
    executedHere: executed.has(m.id),
  };
};
