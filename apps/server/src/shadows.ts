// 为一次检查选影子库（共识 4.4）：
//   - 不需要外部影子库的方言（SQLite）：直接使用进程内 `:memory:` 影子库，免环境配置；
//   - 需要外部影子库的方言（PG / MySQL / MSSQL）：
//     1. 环境里显式配置的影子库实例；
//     2. 默认：目标实例上的 {原库名}_dowel（生产环境需要明确同意才用同一实例）。
import { createHash } from 'node:crypto';

import type { ShadowConfigState } from '@dowel/api';
import { type Dialect, engineFullVersion, getDialect, publicMajorOf } from '@dowel/core';
import { HTTPException } from 'hono/http-exception';

import type { ClusterEvent, ClusterEventPayload, EventBus } from './bus.ts';
import type { PlatformDb } from './db.ts';
import { decrypt, scrubSecrets } from './secrets.ts';
import { type Shadow, ShadowConfigChangedError, ShadowError, ShadowShuttingDownError } from './shadow.ts';
import {
  type ConnectionGuard,
  getTargetDriver,
  type PreparedShadow,
  type ShadowSource,
  sqliteMemoryShadow,
} from './targets.ts';

export type { ShadowSource };

export interface Env {
  id: string;
  name: string;
  dialect: Dialect;
  url: string;
  production: boolean;
  allowSameInstance: boolean;
  shadowUrl: string | null;
  /** 项目的 schema 范围（null 表示全部，dowel 永远排除） */
  schemas: string[] | null;
  /** 目标库版本号数值（尚未探测为 null） */
  engineVersionNum: number | null;
  /** 目标库对外大版本（core publicMajorOf：仅 PG 有值；尚未探测或非 PG 为 null） */
  engineMajor: number | null;
}

/** 项目里的一个环境与它的数据库完整版本号（ADR 0017 决定 5；尚未探测为 null） */
export interface ProjectEnvVersion {
  id: string;
  name: string;
  engineVersion: string | null;
}

export interface EngineVersionShadowEntry {
  /** 选它时依据的环境数据库完整版本号（实际版本以验证时读到的为准）；版本未知为 null */
  engineVersion: string | null;
  envId: string;
  shadow: Shadow;
  label: string;
}

export interface ProjectEngineShadows {
  /** 每个环境数据库完整版本号一个代表影子库（按数值版本号升序，未知版本在最后） */
  entries: EngineVersionShadowEntry[];
  /**
   * 拿不到可用影子库的版本及首个原因；preConnect：这一组的候选全部在连库之前就因配置前置条件失败
   * （如生产环境未允许同实例影子库），整体没有可用影子库时据此决定是否退回连库限速
   */
  skipped: { engineVersion: string | null; reason: string; preConnect?: boolean }[];
  /** 项目的全部环境（发布时据此判断覆盖了哪些环境） */
  environments: ProjectEnvVersion[];
  /** 影子库与目标库是同一个内置库（SQLite）：版本视为恒等 */
  identical: boolean;
  /**
   * 规范化首选影子库所属环境的数据库完整版本号（按 `forProjectTarget` 同口径推导：最低已知版本组内首个可用候选）；
   * 验证时用于同版本自检警告（ADR 07 第 6 节：发布时新增/修改对象在同版本仍出现非空 diff 记 console.warn，不阻塞发布）。
   */
  normalizationEngineVersion?: string | null;
}

/**
 * 选影期间发现项目行已不存在（请求通过鉴权后项目被并发删除，Issue #170）：与 accessIn 一致按“项目不存在”处理。
 * 是 HTTPException(404) 的子类：app.onError、按 404 精确退回限速的调用方（normalize）无需改动；
 * **不是** ShadowError，不会被“影子库不可用 → 422 shadow_unavailable / no_shadow”的分支吞掉。
 * MCP 映射为 project_not_found，OpaqueRefresher 的 shadowOf 映射为 'forgotten'。
 */
export class ProjectGoneError extends HTTPException {
  constructor() {
    super(404, { message: '项目不存在' });
  }
}

/**
 * 为一个环境准备影子库（共识 4.4）：按方言分派到对应目标库驱动。
 * SQLite 直接返回 `:memory:` 影子库（env 可为 null）；PG 等外部库优先用显式 shadowUrl，否则建同实例 `{原库名}_dowel`。
 */
export const prepareShadow = async (
  env: ShadowSource | null,
  schemas: string[] | null,
  guard?: ConnectionGuard,
  dialect: Dialect = 'pg',
): Promise<PreparedShadow> => getTargetDriver(dialect).prepareShadow(env, schemas, guard);

interface CacheEntry {
  shadow: Shadow;
  label: string;
  projectId: string;
  /** 环境影子库配置的完整 SHA-256 指纹（不保存明文连接串） */
  fingerprint: string;
}

/** 构造临时句柄之前捕获的失效代际，用于关闭 prepareShadow 期间的并发失效窗口 */
export interface EphemeralToken {
  readonly invalidationGen: number;
  readonly globalInvalidationGen: number;
}

/** 借用已有环境构造临时影子库时的配置快照（与 Shadows.cache 使用同一套指纹口径） */
export type EphemeralEnvSnapshot = Pick<
  Env,
  'name' | 'url' | 'shadowUrl' | 'production' | 'allowSameInstance' | 'schemas' | 'engineVersionNum'
>;

export interface TrackEphemeralOptions {
  /** 借用的已有环境 ID（仅 attach 借用项目已有环境时传入） */
  envId?: string;
  /** 所属项目 ID（attach 传入；takeover / wizard 新建项目尚未落库时不传） */
  projectId?: string;
  /** 借用已有环境建影时的配置快照（与 envId + projectId 配对，用于配置变更核对） */
  envSnapshot?: EphemeralEnvSnapshot;
  /** 所属项目的 schema 范围快照（attach 使用新环境无 envId 时用于跨副本复核） */
  projectSchemas?: string[] | null;
  /** 本临时句柄使用的外部连接地址（用于步骤间复查 SSRF 白名单 guard） */
  urls?: readonly string[];
  /** 在 prepareShadow 之前通过 ephemeralToken() 捕获的失效代际 */
  token?: EphemeralToken;
}

export interface TrackedEphemeralShadow {
  /** 受生命周期保护的包装句柄：被失效或停机关闭时按原因抛出 ShadowConfigChangedError 或 ShadowShuttingDownError */
  shadow: Shadow;
  /**
   * 在多步操作（如 verifyVersionChain 每个版本之前）复核句柄是否仍然有效：
   * 任一项不通过则立即关闭底层句柄、移出跟踪集并抛 ShadowShuttingDownError / ShadowConfigChangedError。
   */
  assertValid(): Promise<void>;
  /** 主动关闭底层句柄并从 Shadows 跟踪集移除（幂等，用于 finally 清理） */
  close(): Promise<void>;
  /** 仅从 Shadows 跟踪集解除跟踪（不关闭底层句柄；close() 已自动解除） */
  release(): void;
}

interface EphemeralEntry {
  shadow: Shadow;
  envId?: string;
  projectId?: string;
  fingerprint?: string;
  projectSchemasKey?: string;
  urls: string[];
  reason: 'config' | 'shutdown' | null;
  closing: Promise<void> | null;
}

/** 构造期间遇到并发失效时的最大重试次数 */
const MAX_PREPARE_ATTEMPTS = 3;

const schemasKey = (schemas: string[] | null | undefined): string => JSON.stringify(schemas ?? []);

const configFingerprint = (env: EphemeralEnvSnapshot): string =>
  createHash('sha256')
    .update(
      JSON.stringify({
        name: env.name,
        url: env.url,
        shadowUrl: env.shadowUrl,
        production: env.production,
        allowSameInstance: env.allowSameInstance,
        schemas: env.schemas ?? [],
        engineVersionNum: env.engineVersionNum,
      }),
    )
    .digest('hex');

/** 同版本组内候选环境选影优先级：显式 shadowUrl(0) > 非生产(1) > 允许同实例生产(2) > 其余(3) */
const candidatePriority = (r: {
  shadow_url_enc: string | null;
  production: boolean;
  allow_same_instance: boolean;
}): number => {
  if (r.shadow_url_enc) return 0;
  if (!r.production) return 1;
  if (r.allow_same_instance) return 2;
  return 3;
};

export class Shadows {
  private db: PlatformDb;
  /** 连接前的检查（SSRF 白名单），由 createApp 注入 */
  private guard?: ConnectionGuard;
  private bus?: EventBus;
  private unsubBus: (() => void)[] = [];
  /** 环境 ID → 影子库（每个环境一个连接） */
  private cache = new Map<string, CacheEntry>();
  /**
   * 仅作生命周期失效跟踪的临时私有句柄集合（attach / takeover / wizard，Issue #182）：
   * 绝不放入长生命周期复用缓存 `this.cache`，但统一响应 forget / forgetProject / forgetAll / 跨副本事件 / close。
   */
  private ephemerals = new Set<EphemeralEntry>();
  /** 失效代际计数：每次外部失效 / 重连 / 关闭时递增，防止并发 prepareShadow 把旧配置句柄回写缓存 */
  private invalidationGen = 0;
  /** 全局失效代际（forgetAll / 总线重连 / close 时递增），用于判定非 DB 临时句柄构造期间是否发生全局失效 */
  private globalInvalidationGen = 0;
  private closed = false;

  constructor(db: PlatformDb, guard?: ConnectionGuard, bus?: EventBus) {
    this.db = db;
    this.guard = guard;
    this.bus = bus;
    if (bus) {
      this.unsubBus.push(
        bus.onEvent((event) => this.handleClusterEvent(event)),
        bus.onReconnect(() => this.handleBusReconnect()),
      );
    }
  }

  async env(pid: string, eid: string): Promise<Env> {
    const [r] = await this.db.query<{
      id: string;
      name: string;
      dialect: Dialect;
      url_enc: string;
      production: boolean;
      allow_same_instance: boolean;
      shadow_url_enc: string | null;
      schemas: string[] | null;
      engine_version_num: number | null;
    }>(
      `select e.id, e.name, p.dialect, e.url_enc, e.production, e.allow_same_instance, e.shadow_url_enc, p.schemas,
              e.engine_version_num
         from environments e join projects p on p.id = e.project_id
        where e.id = $1 and e.project_id = $2`,
      [eid, pid],
    );
    if (!r) {
      // 环境行没了也可能是整个项目在并发窗口内被删了：报项目不存在，而不是环境不存在（Issue #170）
      if (!(await this.projectExists(pid))) throw new ProjectGoneError();
      throw new HTTPException(404, { message: '环境不存在' });
    }
    const engineVersionNum = r.engine_version_num ?? null;
    return {
      id: r.id,
      name: r.name,
      dialect: r.dialect,
      url: decrypt(r.url_enc),
      production: r.production,
      allowSameInstance: r.allow_same_instance,
      shadowUrl: r.shadow_url_enc ? decrypt(r.shadow_url_enc) : null,
      schemas: r.schemas ?? null,
      engineVersionNum,
      engineMajor: publicMajorOf(r.dialect, engineVersionNum),
    };
  }

  /** 项目的方言；项目行已不存在（通过鉴权后被并发删除）时抛 ProjectGoneError，不能回退成某个默认方言（Issue #170） */
  private async projectDialect(pid: string): Promise<Dialect> {
    const [p] = await this.db.query<{ dialect: Dialect }>('select dialect from projects where id = $1', [
      pid,
    ]);
    if (!p) throw new ProjectGoneError();
    return p.dialect;
  }

  private async projectExists(pid: string): Promise<boolean> {
    return (await this.db.query('select 1 from projects where id = $1', [pid])).length > 0;
  }

  /**
   * 查不到任何环境时该抛的错：先复查项目行——环境随项目级联删除，“没有环境”也可能是项目在并发窗口内被删了，
   * 此时报 ProjectGoneError（404），只有活项目才是“还没有配置环境”的 preConnect ShadowError（422，文案不变）。
   * 只在失败路径多一次查询。
   */
  private async noEnvironmentError(pid: string): Promise<Error> {
    if (this.closed) return new ShadowShuttingDownError();
    if (!(await this.projectExists(pid))) {
      return this.closed ? new ShadowShuttingDownError() : new ProjectGoneError();
    }
    if (this.closed) return new ShadowShuttingDownError();
    return new ShadowError(
      '项目还没有配置环境。导入 SQL、验证迁移都需要一个真实的数据库实例作影子库，请先在“环境”里添加项目要部署到的数据库',
      { preConnect: true },
    );
  }

  private async readValidatedEnv(pid: string, id: string): Promise<{ env: Env; fingerprint: string }> {
    let env: Env;
    try {
      env = await this.env(pid, id);
    } catch (e) {
      // 仅淘汰归属当前项目的缓存条目（Issue #190）：跨项目传入别的项目的 env ID 返回 404 时绝不能驱逐对方缓存
      if (e instanceof HTTPException && e.status === 404 && this.cache.get(id)?.projectId === pid) {
        await this.forgetLocal(id);
      }
      throw e;
    }

    const fingerprint = configFingerprint(env);
    // 每次取影子库 / 复核配置都重新过一遍白名单：缓存的连接可能是白名单收紧之前建立的，
    // 已经在用的连接不会自动重连，所以不能只靠连接层的检查（实例设置改严后要立刻生效）
    try {
      await this.guard?.(env.url);
      if (env.shadowUrl) await this.guard?.(env.shadowUrl);
    } catch (e) {
      const hit = this.cache.get(id);
      if (hit && (hit.projectId !== pid || hit.fingerprint === fingerprint)) {
        await this.forgetLocal(id);
      }
      throw e;
    }
    return { env, fingerprint };
  }

  /**
   * 选影前的缓存核对与过期淘汰（Issue #154）：`readValidatedEnv` 与 `evictCachedLocal` 都会 await，
   * 期间配置可能已被修改或有其他请求按新配置建好缓存条目。只要失效代际推进或缓存条目指纹不同，
   * 必须先重读最新配置再决定谁过期——且仅关闭重读之前就已经观察到的那个缓存条目（`stale === hit`），
   * 若重读期间条目已被并发替换或失效代际推进则回到循环开头重新核对。
   *
   * 精确保证：只要决策时刻可读配置是最新的、或缓存已有新条目、或失效事件已送达，绝不关闭指纹与最新配置一致的条目，
   * 也绝不用已知过期的快照调 `prepareShadow`。跨副本客观边界：若缓存为空、远端 `shadows.forget` 尚未送达且唯一一次
   * 读配置拿到的是旧快照，本副本此时无法得知变更，可能暂按旧配置建库，直至事件送达由 `revalidateLocal` 关闭。
   */
  private async resolveBeforePrepare(
    pid: string,
    id: string,
  ): Promise<
    { kind: 'hit'; entry: CacheEntry } | { kind: 'prepare'; env: Env; fingerprint: string; gen: number }
  > {
    if (this.closed) throw new ShadowShuttingDownError();
    let checked = this.invalidationGen;
    let current = await this.readValidatedEnv(pid, id);
    for (let round = 0; ; round++) {
      if (this.closed) throw new ShadowShuttingDownError();
      const hit = this.cache.get(id);
      if (this.invalidationGen === checked) {
        if (hit && hit.projectId === pid && hit.fingerprint === current.fingerprint) {
          return { kind: 'hit', entry: hit };
        }
        if (!hit) {
          return { kind: 'prepare', env: current.env, fingerprint: current.fingerprint, gen: checked };
        }
      }
      if (round >= MAX_PREPARE_ATTEMPTS) throw new ShadowConfigChangedError();
      checked = this.invalidationGen;
      const latest = await this.readValidatedEnv(pid, id);
      if (this.closed) throw new ShadowShuttingDownError();
      if (latest.fingerprint !== current.fingerprint) {
        current = latest;
        continue;
      }
      if (this.invalidationGen !== checked) continue;
      const stale = this.cache.get(id);
      if (stale && stale === hit && (stale.projectId !== pid || stale.fingerprint !== current.fingerprint)) {
        await this.evictCachedLocal(id);
      }
    }
  }

  /** 选影子库：SQLite 直接用内存影子库（无需环境）；PG 等指定了环境用它，没指定用项目的第一个环境 */
  async forProject(pid: string, eid?: string): Promise<{ shadow: Shadow; label: string }> {
    if (this.closed) throw new ShadowShuttingDownError();
    const dialect = await this.projectDialect(pid);
    if (this.closed) throw new ShadowShuttingDownError();
    if (!getDialect(dialect).capabilities.requiresExternalShadow) {
      return { shadow: sqliteMemoryShadow(), label: 'SQLite :memory:' };
    }
    for (let attempt = 0; attempt < MAX_PREPARE_ATTEMPTS; attempt++) {
      if (this.closed) throw new ShadowShuttingDownError();
      let id = eid;
      if (!id) {
        const observed = this.snapshotProjectCache(pid);
        const rows = await this.db.query<{ id: string }>(
          'select id from environments where project_id = $1 order by created_at',
          [pid],
        );
        if (this.closed) throw new ShadowShuttingDownError();
        const liveIds = new Set(rows.map((r) => r.id));
        await this.pruneRemovedForProject(observed, liveIds);
        if (this.closed) throw new ShadowShuttingDownError();
        const first = rows[0];
        if (!first) throw await this.noEnvironmentError(pid);
        id = first.id;
      }

      const resolved = await this.resolveBeforePrepare(pid, id);
      if (resolved.kind === 'hit') return resolved.entry;
      const { env, fingerprint, gen } = resolved;

      let prepared: PreparedShadow;
      try {
        prepared = await prepareShadow(env, env.schemas, this.guard, env.dialect);
      } catch (e) {
        if (this.closed) throw new ShadowShuttingDownError();
        throw e;
      }
      const { shadow, label } = prepared;
      const entry = await this.admit(pid, id, gen, { shadow, label, projectId: pid, fingerprint });
      if (entry) return entry;
    }

    throw new ShadowConfigChangedError();
  }

  /**
   * 把刚建好的句柄放进缓存，或者判定它已经过期（Issue #154）。**每一次 await 之后**都重新检查 `closed`
   * 与失效代际：复核最新配置、关掉缓存里过期的条目都要 await，期间可能又来一次失效事件、`Shadows.close()`
   * 或被其他请求按更新配置替换缓存条目。仅关闭重读之前就已经观察到的那个 `existing`（`stale === existing`）
   * 且重读期间代际未推进，绝不误关重读期间新入缓存的条目，也不会把旧配置或停机后建出的句柄放进缓存。
   * - 返回缓存条目（刚放进去的，或缓存里已有的、与最新配置一致的那个——此时关掉自己建的）；
   * - 返回 null：自己建的句柄相对最新配置已过期，已关闭，由 forProject 重试；
   * - 服务关闭、复核时读配置 / 白名单失败：关掉自己建的句柄并抛错。
   */
  private async admit(pid: string, id: string, gen: number, entry: CacheEntry): Promise<CacheEntry | null> {
    const drop = () => entry.shadow.close().catch(() => {});
    let checked = gen;
    for (let round = 0; ; round++) {
      if (this.closed) {
        await drop();
        throw new ShadowShuttingDownError();
      }
      const existing = this.cache.get(id);
      if (existing && existing.projectId === pid && existing.fingerprint === entry.fingerprint) {
        await drop();
        return existing;
      }
      // 期间收到过外部失效 / 重连事件，或缓存里出现了别的配置的条目（谁的配置才是最新的不知道）：复核最新配置
      if (this.invalidationGen !== checked || existing) {
        if (round >= MAX_PREPARE_ATTEMPTS) {
          await drop();
          throw new ShadowConfigChangedError();
        }
        checked = this.invalidationGen;
        let latest: string;
        try {
          latest = (await this.readValidatedEnv(pid, id)).fingerprint;
        } catch (e) {
          await drop();
          if (this.closed) throw new ShadowShuttingDownError();
          throw e;
        }
        if (this.closed) {
          await drop();
          throw new ShadowShuttingDownError();
        }
        if (latest !== entry.fingerprint) {
          // 自己建的是旧配置：关掉重来（缓存里若是按最新配置建的条目，重试时直接命中它，不会误关）
          await drop();
          return null;
        }
        if (this.invalidationGen !== checked) continue;
        // 自己的配置就是最新的，缓存里的条目才过期：只关重读之前观察到的那个 existing；
        // 若复核期间已被并发替换，不误关，回到循环开头重新核对
        const stale = this.cache.get(id);
        if (
          stale &&
          stale === existing &&
          (stale.projectId !== pid || stale.fingerprint !== entry.fingerprint)
        ) {
          await this.evictCachedLocal(id);
        }
        continue;
      }
      this.cache.set(id, entry);
      return entry;
    }
  }

  /**
   * 闭环验证选影（ADR 0017 决定 5）：按项目全部环境的**数据库完整版本号**分组（PG 两段、MySQL 三段、SQL Server 构建号；
   * 未探测的归为 null 组），每组按 显式 shadowUrl > 非生产 > 允许同实例的生产 选出 1 个代表影子库；该组都不可用时记入 skipped。
   * 验证结果按影子库实际读到的完整版本号记录，发布据 environments 判断覆盖了哪些环境。
   * SQLite 直接用内存影子库（identical）；兼容测试中直接覆写实例级 `forProject` 的场景（按第一个环境的版本算）。
   */
  async forProjectEngineVersions(pid: string): Promise<ProjectEngineShadows> {
    if (this.closed) throw new ShadowShuttingDownError();
    const dialect = await this.projectDialect(pid);
    if (this.closed) throw new ShadowShuttingDownError();
    const observed = this.snapshotProjectCache(pid);
    const rows = await this.db.query<{
      id: string;
      name: string;
      production: boolean;
      allow_same_instance: boolean;
      shadow_url_enc: string | null;
      engine_version: string | null;
      engine_version_num: number | null;
    }>(
      `select id, name, production, allow_same_instance, shadow_url_enc, engine_version, engine_version_num
         from environments where project_id = $1 order by created_at`,
      [pid],
    );
    if (this.closed) throw new ShadowShuttingDownError();
    const fullOf = (r: (typeof rows)[number]) =>
      engineFullVersion(dialect, { version: r.engine_version, versionNum: r.engine_version_num });
    const environments: ProjectEnvVersion[] = rows.map((r) => ({
      id: r.id,
      name: r.name,
      engineVersion: fullOf(r),
    }));
    const spec = getDialect(dialect);
    if (!spec.capabilities.requiresExternalShadow) {
      const s = this.forProject !== Shadows.prototype.forProject ? await this.forProject(pid) : null;
      if (this.closed) throw new ShadowShuttingDownError();
      return {
        entries: [
          {
            engineVersion: null,
            envId: '',
            shadow: s?.shadow ?? sqliteMemoryShadow(),
            label: s?.label ?? 'SQLite :memory:',
          },
        ],
        skipped: [],
        environments,
        identical: true,
      };
    }
    if (this.forProject !== Shadows.prototype.forProject) {
      const s = await this.forProject(pid);
      if (this.closed) throw new ShadowShuttingDownError();
      return {
        entries: [{ engineVersion: environments[0]?.engineVersion ?? null, envId: '', ...s }],
        skipped: [],
        environments,
        identical: false,
        normalizationEngineVersion: environments[0]?.engineVersion ?? null,
      };
    }
    await this.pruneRemovedForProject(observed, new Set(rows.map((r) => r.id)));
    if (this.closed) throw new ShadowShuttingDownError();
    if (!rows.length) throw await this.noEnvironmentError(pid);
    // 按 forProjectTarget 同口径推导规范化所用影子库的完整版本号（最低已知版本组内首个非禁同实例候选）
    const targetGroups = new Map<number | null, typeof rows>();
    for (const r of rows) {
      const key = spec.versioning.matrix?.groupKeyOf(r.engine_version_num) ?? null;
      const list = targetGroups.get(key);
      if (list) list.push(r);
      else targetGroups.set(key, [r]);
    }
    const targetKnown = [...targetGroups.keys()].filter((k): k is number => k !== null).sort((a, b) => a - b);
    const targetOrdered: (number | null)[] = targetGroups.has(null) ? [...targetKnown, null] : targetKnown;
    let normalizationEngineVersion: string | null = null;
    for (const gk of targetOrdered) {
      const eligible = [...(targetGroups.get(gk) ?? [])]
        .filter((r) => candidatePriority(r) < 3)
        .sort((a, b) => candidatePriority(a) - candidatePriority(b));
      if (eligible[0]) {
        normalizationEngineVersion = fullOf(eligible[0]);
        break;
      }
    }
    const groups = new Map<string | null, { num: number | null; rows: typeof rows }>();
    for (const r of rows) {
      const key = fullOf(r);
      const g = groups.get(key);
      if (g) g.rows.push(r);
      else groups.set(key, { num: key === null ? null : (r.engine_version_num ?? null), rows: [r] });
    }
    const ordered = [...groups.entries()].sort(([ka, a], [kb, b]) => {
      if (ka === null || kb === null) return ka === null ? (kb === null ? 0 : 1) : -1;
      return (a.num ?? 0) - (b.num ?? 0) || ka.localeCompare(kb);
    });
    const entries: EngineVersionShadowEntry[] = [];
    const skipped: ProjectEngineShadows['skipped'] = [];
    for (const [engineVersion, g] of ordered) {
      const candidates = [...g.rows].sort((a, b) => candidatePriority(a) - candidatePriority(b));
      let firstReason: string | null = null;
      let preConnect = true;
      let picked = false;
      for (const cand of candidates) {
        try {
          const s = await this.forProject(pid, cand.id);
          entries.push({ engineVersion, envId: cand.id, shadow: s.shadow, label: s.label });
          picked = true;
          break;
        } catch (e) {
          // 配置已变更是可重试的暂时状态：整体重试，不能把这个完整版本组当成“没有可用影子库”跳过
          if (!(e instanceof ShadowError) || e instanceof ShadowConfigChangedError) throw e;
          firstReason ??= scrubSecrets(e.message);
          preConnect &&= e.preConnect;
        }
      }
      if (!picked) skipped.push({ engineVersion, reason: firstReason ?? '没有可用的影子库', preConnect });
    }
    return { entries, skipped, environments, identical: false, normalizationEngineVersion };
  }

  /**
   * 为 OpaqueRefresher / 按需规范化等单影子库派生场景选影（发布与重新验证用 `forProjectEngineVersions` 按数据库完整版本号逐组验证）：
   * 按版本组（DialectVersionMatrix.groupKeyOf，PG 大版本、MySQL 主次版本）升序依次尝试，未知版本组最后；
   * 组内按 显式 shadowUrl > 非生产 > 允许同实例的生产 挑选。拿到**第一个**可用影子库立即返回，
   * 不再为其余版本组建连（Issue #202）；某组全部不可用（ShadowError）才回退下一组，全都不可用时报第一组的首个原因。
   * “配置已变更”（ShadowConfigChangedError，可整体重试）与非 ShadowError（如 ProjectGoneError）直接抛出，不当成该组不可用。
   * 兼容测试中直接覆写实例级 `forProject` 的场景。
   */
  async forProjectTarget(pid: string): Promise<{ shadow: Shadow; label: string }> {
    if (this.closed) throw new ShadowShuttingDownError();
    if (this.forProject !== Shadows.prototype.forProject) return this.forProject(pid);

    const spec = getDialect(await this.projectDialect(pid));
    if (this.closed) throw new ShadowShuttingDownError();
    if (!spec.capabilities.requiresExternalShadow) {
      return { shadow: sqliteMemoryShadow(), label: 'SQLite :memory:' };
    }

    const observed = this.snapshotProjectCache(pid);
    const rows = await this.db.query<{
      id: string;
      production: boolean;
      allow_same_instance: boolean;
      shadow_url_enc: string | null;
      engine_version_num: number | null;
    }>(
      `select id, production, allow_same_instance, shadow_url_enc, engine_version_num
         from environments where project_id = $1 order by created_at`,
      [pid],
    );
    if (this.closed) throw new ShadowShuttingDownError();
    await this.pruneRemovedForProject(observed, new Set(rows.map((r) => r.id)));
    if (this.closed) throw new ShadowShuttingDownError();
    if (!rows.length) throw await this.noEnvironmentError(pid);

    const groups = new Map<number | null, typeof rows>();
    for (const r of rows) {
      const key = spec.versioning.matrix?.groupKeyOf(r.engine_version_num) ?? null;
      const list = groups.get(key);
      if (list) list.push(r);
      else groups.set(key, [r]);
    }
    // 最低已知版本组优先（与 web 状态栏 usableShadowEnv 一致），未知版本组（null）最后
    const knownKeys = [...groups.keys()].filter((k): k is number => k !== null).sort((a, b) => a - b);
    const orderedKeys: (number | null)[] = groups.has(null) ? [...knownKeys, null] : knownKeys;

    let firstReason: string | null = null;
    let preConnect = true;
    let attempted = 0;
    for (const groupKey of orderedKeys) {
      const candidates = [...(groups.get(groupKey) ?? [])].sort(
        (a, b) => candidatePriority(a) - candidatePriority(b),
      );
      for (const cand of candidates) {
        attempted++;
        try {
          return await this.forProject(pid, cand.id);
        } catch (e) {
          // 配置已变更与服务停机等非普通 ShadowError：整体抛出，不能把这个版本组当成“没有可用影子库”回退到下一组
          if (!(e instanceof ShadowError) || e instanceof ShadowConfigChangedError) throw e;
          firstReason ??= scrubSecrets(e.message);
          preConnect &&= e.preConnect;
        }
      }
      // 这一组一个可用的都没有：回退到下一个版本组（每组至少一个候选，firstReason 记的就是最低版本组的首个原因）
    }
    // 所有候选都在连库前因前置条件被拒（未发生任何建连尝试）时保留 preConnect（Issue #208）
    throw new ShadowError(firstReason ?? '没有可用的影子库', {
      preConnect: attempted > 0 && preConnect,
    });
  }

  /**
   * 影子库的配置状态（纯平台库查询，不建任何影子库连接）：
   * - memory：不需要外部影子库的方言（SQLite 进程内 `:memory:`）；
   * - none：没有环境，或所有环境都是“生产且不允许同实例、也没配独立影子库”（candidatePriority 3）；
   * - configured：至少有一个可用的影子库来源（连不连得上要真正连了才知道）。
   */
  async configState(pid: string): Promise<ShadowConfigState> {
    const dialect = await this.projectDialect(pid);
    if (!getDialect(dialect).capabilities.requiresExternalShadow) return 'memory';
    const rows = await this.db.query<{
      production: boolean;
      allow_same_instance: boolean;
      shadow_url_enc: string | null;
    }>('select production, allow_same_instance, shadow_url_enc from environments where project_id = $1', [
      pid,
    ]);
    return rows.some((r) => candidatePriority(r) < 3) ? 'configured' : 'none';
  }

  /** 在调用 prepareShadow 构造临时私有句柄前调用：检查服务未停机并捕获当前失效代际 */
  ephemeralToken(): EphemeralToken {
    if (this.closed) throw new ShadowShuttingDownError();
    return {
      invalidationGen: this.invalidationGen,
      globalInvalidationGen: this.globalInvalidationGen,
    };
  }

  /**
   * 为 attach / takeover / wizard 创建的临时私有句柄挂载生命周期失效跟踪（Issue #182）：
   * - 不放入复用缓存 `this.cache`；
   * - `forget(envId)` / `forgetProject(pid)` / `forgetAll()` / 跨副本 `shadows.forget` / 总线重连 / `close()`
   *   会立即关闭匹配的临时句柄，并按原因抛出 `ShadowConfigChangedError` 或 `ShadowShuttingDownError`；
   * - 返回的 `assertValid()` 供多步验证（如 `verifyVersionChain`）在每个步骤前复查最新 DB 配置与 `guard`。
   */
  async trackEphemeral(shadow: Shadow, options: TrackEphemeralOptions = {}): Promise<TrackedEphemeralShadow> {
    if (this.closed) {
      await shadow.close().catch(() => {});
      throw new ShadowShuttingDownError();
    }
    const entry: EphemeralEntry = {
      shadow,
      envId: options.envId,
      projectId: options.projectId,
      fingerprint: options.envSnapshot ? configFingerprint(options.envSnapshot) : undefined,
      projectSchemasKey:
        !options.envId && options.projectId && options.projectSchemas !== undefined
          ? schemasKey(options.projectSchemas)
          : undefined,
      urls: options.urls ? [...new Set(options.urls.filter(Boolean))] : [],
      reason: null,
      closing: null,
    };
    this.ephemerals.add(entry);

    const abortError = (): ShadowConfigChangedError | ShadowShuttingDownError | null => {
      if (entry.reason === 'shutdown' || this.closed) return new ShadowShuttingDownError();
      if (entry.reason === 'config') return new ShadowConfigChangedError();
      return null;
    };

    const failConfig = async (): Promise<never> => {
      const reason = this.closed || entry.reason === 'shutdown' ? 'shutdown' : 'config';
      await this.invalidateEphemeral(entry, reason);
      throw reason === 'shutdown' ? new ShadowShuttingDownError() : new ShadowConfigChangedError();
    };

    const assertValid = async (): Promise<void> => {
      const pre = abortError();
      if (pre) {
        await this.invalidateEphemeral(entry, pre instanceof ShadowShuttingDownError ? 'shutdown' : 'config');
        throw pre;
      }
      if (entry.envId && entry.projectId) {
        let latest: Env;
        try {
          latest = await this.env(entry.projectId, entry.envId);
        } catch (e) {
          if (!(e instanceof HTTPException && e.status === 404)) {
            console.warn(
              `复核临时影子库环境配置失败，按配置变更中止（project=${entry.projectId}, env=${entry.envId}）`,
              e instanceof Error ? scrubSecrets(e.message) : e,
            );
          }
          return failConfig();
        }
        const mid = abortError();
        if (mid) {
          await this.invalidateEphemeral(
            entry,
            mid instanceof ShadowShuttingDownError ? 'shutdown' : 'config',
          );
          throw mid;
        }
        if (entry.fingerprint && configFingerprint(latest) !== entry.fingerprint) {
          return failConfig();
        }
        if (!latest.shadowUrl && latest.production && !latest.allowSameInstance) {
          return failConfig();
        }
        if (this.guard) {
          try {
            await this.guard(latest.url);
            if (latest.shadowUrl) await this.guard(latest.shadowUrl);
          } catch {
            return failConfig();
          }
        }
      } else {
        if (entry.projectId) {
          let row: { schemas: string[] | null } | undefined;
          try {
            [row] = await this.db.query<{ schemas: string[] | null }>(
              'select schemas from projects where id = $1',
              [entry.projectId],
            );
          } catch (e) {
            console.warn(
              `复核临时影子库项目配置失败，按配置变更中止（project=${entry.projectId}）`,
              e instanceof Error ? scrubSecrets(e.message) : e,
            );
            return failConfig();
          }
          if (!row) return failConfig();
          if (entry.projectSchemasKey !== undefined && schemasKey(row.schemas) !== entry.projectSchemasKey) {
            return failConfig();
          }
        }
        if (this.guard && entry.urls.length) {
          for (const url of entry.urls) {
            try {
              await this.guard(url);
            } catch {
              return failConfig();
            }
          }
        }
      }
      const post = abortError();
      if (post) {
        await this.invalidateEphemeral(
          entry,
          post instanceof ShadowShuttingDownError ? 'shutdown' : 'config',
        );
        throw post;
      }
    };

    if (options.token) {
      if (this.globalInvalidationGen !== options.token.globalInvalidationGen) {
        await failConfig();
      }
      if ((entry.envId || entry.projectId) && this.invalidationGen !== options.token.invalidationGen) {
        await assertValid();
      }
    }

    const release = () => {
      this.ephemerals.delete(entry);
    };
    const closeTracked = async () => {
      release();
      if (!entry.closing) {
        entry.closing = shadow.close().catch(() => {});
      }
      await entry.closing;
    };
    const guarded = async <T>(fn: () => Promise<T>): Promise<T> => {
      const pre = abortError();
      if (pre) throw pre;
      try {
        const res = await fn();
        const post = abortError();
        if (post) throw post;
        return res;
      } catch (e) {
        const post = abortError();
        if (post) throw post;
        throw e;
      }
    };

    const wrapped: Shadow = {
      importSql: (sql) => guarded(() => shadow.importSql(sql)),
      verify: (from, to, opts) => guarded(() => shadow.verify(from, to, opts)),
      verifyScripts: (from, to, up, down, opts) =>
        guarded(() => shadow.verifyScripts(from, to, up, down, opts)),
      canonicalize: (prev, next) => guarded(() => shadow.canonicalize(prev, next)),
      ...(shadow.probeMssqlNotNull
        ? {
            probeMssqlNotNull: (model, ids) => guarded(() => shadow.probeMssqlNotNull!(model, ids)),
          }
        : {}),
      close: closeTracked,
    };

    return { shadow: wrapped, assertValid, close: closeTracked, release };
  }

  /** 项目的 schema 范围变了或项目被删除：关闭并移除该项目下所有环境的影子库缓存及临时句柄，并广播给其他副本 */
  async forgetProject(pid: string) {
    const envIds = await this.forgetProjectLocal(pid);
    await this.publish({
      t: 'shadows.forget',
      projectId: pid,
      ...(envIds.length ? { envIds } : {}),
    });
  }

  /** 关闭并移除指定环境的影子库缓存及临时句柄，并广播给其他副本 */
  async forget(eid: string) {
    await this.forgetLocal(eid);
    await this.publish({ t: 'shadows.forget', envIds: [eid] });
  }

  /** 关闭并移除全部影子库缓存与跟踪中的临时句柄（如实例 SSRF 白名单变更），先广播给其他副本再等待本机关闭完成 */
  async forgetAll() {
    // clearLocal 同步推进代际、清空缓存并标记全部临时句柄失效；先广播让其他副本立刻止血，不被慢关句柄阻塞
    const closing = this.clearLocal('config');
    try {
      await this.publish({ t: 'shadows.forget', all: true });
    } finally {
      await closing;
    }
  }

  /** 测试和排查用：这个环境是否还缓存着影子库连接 */
  has(eid: string): boolean {
    return this.cache.has(eid);
  }

  /** 测试和排查用：当前缓存中的影子库连接数 */
  get size(): number {
    return this.cache.size;
  }

  /** 测试和排查用：当前正在跟踪的临时私有影子库句柄数（不在缓存中） */
  get ephemeralSize(): number {
    return this.ephemerals.size;
  }

  /** 服务是否正在停机（Shadows 已关闭） */
  get isClosed(): boolean {
    return this.closed;
  }

  async close() {
    this.closed = true;
    for (const off of this.unsubBus) off();
    this.unsubBus = [];
    await this.clearLocal('shutdown');
  }

  private async publish(event: ClusterEventPayload) {
    if (!this.bus) return;
    try {
      await this.bus.publish(event);
    } catch (e) {
      console.error(`发布影子库缓存失效事件失败（t=${event.t}）`, e);
    }
  }

  private async handleClusterEvent(event: ClusterEvent) {
    if (!this.bus || event.origin === this.bus.replicaId) return;
    if (event.t !== 'shadows.forget') return;
    if (event.all) {
      await this.clearLocal('config');
      return;
    }
    // 同步递增代际：事件到达时还在 prepareShadow 的 forProject / trackEphemeral 会复核最新配置
    this.invalidationGen++;
    const ids = new Set(event.envIds ?? []);
    if (event.projectId) {
      for (const [eid, entry] of this.cache.entries()) {
        if (entry.projectId === event.projectId) ids.add(eid);
      }
    }
    const matchingEphemerals: EphemeralEntry[] = [];
    for (const entry of this.ephemerals) {
      if ((entry.envId && ids.has(entry.envId)) || (event.projectId && entry.projectId === event.projectId)) {
        matchingEphemerals.push(entry);
      }
    }
    for (const eid of ids) {
      await this.revalidateLocal(eid);
    }
    for (const entry of matchingEphemerals) {
      await this.revalidateEphemeral(entry);
    }
  }

  /**
   * 远端失效事件 → 按平台库里的最新配置复核本地缓存条目：指纹一致说明本副本已经按变更后的配置重建过
   * （事件比本副本的下一次 forProject 晚到），保留它，不要关掉一个正在用的新连接；指纹不一致、环境 / 项目已删除、
   * 或者读配置失败，都按原来的做法关闭并移除。复核期间条目被并发替换或失效代际推进，就复核新条目（有界重试）。
   */
  private async revalidateLocal(eid: string) {
    for (let round = 0; ; round++) {
      const hit = this.cache.get(eid);
      if (!hit) return;
      const gen = this.invalidationGen;
      let fingerprint: string | null;
      try {
        fingerprint = configFingerprint(await this.env(hit.projectId, eid));
      } catch {
        fingerprint = null;
      }
      if (this.cache.get(eid) !== hit) {
        if (round >= MAX_PREPARE_ATTEMPTS) return;
        continue;
      }
      if (this.invalidationGen !== gen && round < MAX_PREPARE_ATTEMPTS) continue;
      if (fingerprint !== hit.fingerprint) await this.evictCachedLocal(eid);
      return;
    }
  }

  /** 远端失效事件 → 按平台库最新配置与 guard 复核本地跟踪的临时私有句柄 */
  private async revalidateEphemeral(entry: EphemeralEntry) {
    if (!this.ephemerals.has(entry)) return;
    const reason = () => (this.closed ? 'shutdown' : 'config');
    if (entry.envId && entry.projectId) {
      let latest: Env;
      try {
        latest = await this.env(entry.projectId, entry.envId);
      } catch {
        await this.invalidateEphemeral(entry, reason());
        return;
      }
      if (
        (entry.fingerprint && configFingerprint(latest) !== entry.fingerprint) ||
        (!latest.shadowUrl && latest.production && !latest.allowSameInstance)
      ) {
        await this.invalidateEphemeral(entry, reason());
        return;
      }
      if (this.guard) {
        try {
          await this.guard(latest.url);
          if (latest.shadowUrl) await this.guard(latest.shadowUrl);
        } catch {
          await this.invalidateEphemeral(entry, reason());
        }
      }
      return;
    }
    if (entry.projectId) {
      try {
        const [row] = await this.db.query<{ schemas: string[] | null }>(
          'select schemas from projects where id = $1',
          [entry.projectId],
        );
        if (
          !row ||
          (entry.projectSchemasKey !== undefined && schemasKey(row.schemas) !== entry.projectSchemasKey)
        ) {
          await this.invalidateEphemeral(entry, reason());
        }
      } catch {
        await this.invalidateEphemeral(entry, reason());
      }
    }
  }

  private async handleBusReconnect() {
    await this.clearLocal('config');
  }

  private invalidateEphemeral(entry: EphemeralEntry, reason: 'config' | 'shutdown'): Promise<void> {
    if (reason === 'shutdown' || entry.reason === null) {
      entry.reason = reason;
    }
    this.ephemerals.delete(entry);
    if (!entry.closing) {
      entry.closing = entry.shadow.close().catch((e) => {
        console.error(`关闭临时影子库连接失败（env=${entry.envId ?? 'ephemeral'}）`, e);
      });
    }
    return entry.closing;
  }

  private async evictCachedLocal(eid: string) {
    const hit = this.cache.get(eid);
    this.cache.delete(eid);
    if (hit) {
      await hit.shadow.close().catch((e) => {
        console.error(`关闭影子库连接失败（env=${eid}）`, e);
      });
    }
  }

  private async forgetLocal(eid: string) {
    this.invalidationGen++;
    const reason = this.closed ? 'shutdown' : 'config';
    const matchingEphemerals: EphemeralEntry[] = [];
    for (const entry of this.ephemerals) {
      if (entry.envId === eid) matchingEphemerals.push(entry);
    }
    await Promise.all([
      this.evictCachedLocal(eid),
      ...matchingEphemerals.map((entry) => this.invalidateEphemeral(entry, reason)),
    ]);
  }

  private async forgetProjectLocal(pid: string): Promise<string[]> {
    this.invalidationGen++;
    const reason = this.closed ? 'shutdown' : 'config';
    const ids = new Set<string>();
    const toClose: [string, CacheEntry][] = [];
    for (const [eid, entry] of this.cache.entries()) {
      if (entry.projectId === pid) {
        ids.add(eid);
        toClose.push([eid, entry]);
        this.cache.delete(eid);
      }
    }
    const matchingEphemerals: EphemeralEntry[] = [];
    for (const entry of this.ephemerals) {
      if (entry.projectId === pid) {
        if (entry.envId) ids.add(entry.envId);
        matchingEphemerals.push(entry);
      }
    }
    await Promise.all([
      ...toClose.map(([eid, entry]) =>
        entry.shadow.close().catch((e) => {
          console.error(`关闭影子库连接失败（env=${eid}）`, e);
        }),
      ),
      ...matchingEphemerals.map((entry) => this.invalidateEphemeral(entry, reason)),
    ]);
    const rows = await this.db
      .query<{ id: string }>('select id from environments where project_id = $1', [pid])
      .catch(() => []);
    for (const r of rows) ids.add(r.id);
    return [...ids];
  }

  private snapshotProjectCache(pid: string): Map<string, CacheEntry> {
    const observed = new Map<string, CacheEntry>();
    for (const [eid, entry] of this.cache.entries()) {
      if (entry.projectId === pid) observed.set(eid, entry);
    }
    return observed;
  }

  private async pruneRemovedForProject(observed: Map<string, CacheEntry>, liveIds: Set<string>) {
    for (const [eid, entry] of observed) {
      if (!liveIds.has(eid) && this.cache.get(eid) === entry) {
        await this.forgetLocal(eid);
      }
    }
  }

  private async clearLocal(reason: 'config' | 'shutdown' = 'config') {
    this.invalidationGen++;
    this.globalInvalidationGen++;
    const entries = [...this.cache.entries()];
    this.cache.clear();
    const ephemerals = [...this.ephemerals];
    const effectiveReason = this.closed ? 'shutdown' : reason;
    await Promise.all([
      ...entries.map(([eid, entry]) =>
        entry.shadow.close().catch((e) => {
          console.error(`关闭影子库连接失败（env=${eid}）`, e);
        }),
      ),
      ...ephemerals.map((entry) => this.invalidateEphemeral(entry, effectiveReason)),
    ]);
  }
}
