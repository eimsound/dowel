// 按需规范化（ADR 0016）：编辑期间不在后台调影子库；模型页状态栏查询待规范化状态，编辑者显式触发规范化。
// - GET  /api/projects/:pid/normalize：只读状态（0 影子库 I/O、不拿 derive 锁），查看者即可；
// - POST /api/projects/:pid/normalize：在影子库里重放并写回规范形式、推进黄金基线，编辑者以上。
//   派生写回已经以 op_name = 'derive' 记入 room_commits（画布修改历史可见），这里不再写 audit_events。
import {
  type ApiErrorBody,
  type NormalizeResult,
  type NormalizeStatus,
  normalizeRequestSchema,
} from '@dowel/api';
import { getDialect, PlanError, validate } from '@dowel/core';
import { InstanceLevelStatementError, StepError } from '@dowel/verifier';
import type { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';

import {
  BranchForgottenError,
  DeriveBusyError,
  NormalizeConflictError,
  RefresherStoppedError,
  type ShadowHandle,
} from '../derive.ts';
import { scrubSecrets } from '../secrets.ts';
import {
  SHADOW_SHUTTING_DOWN,
  ShadowConfigChangedError,
  ShadowError,
  ShadowShuttingDownError,
} from '../shadow.ts';
import { type AppContext, access, type Env } from './context.ts';

export const registerNormalize = (app: Hono<Env>, ctx: AppContext) => {
  const { rooms, shadows, refresher } = ctx;

  app.get('/api/projects/:pid/normalize', async (c) => {
    const a = await access(c, ctx, 'project.read');
    const [st, shadow] = await Promise.all([refresher.status(a.branch), shadows.configState(a.pid)]);
    return c.json<NormalizeStatus>({
      seq: st.seq,
      pending: st.pendingCount > 0,
      pendingCount: st.pendingCount,
      objects: st.objects,
      truncated: st.truncated,
      baseline: st.baseline,
      shadow,
    });
  });

  app.post('/api/projects/:pid/normalize', async (c) => {
    const a = await access(c, ctx, 'model.normalize');
    // 请求体可省略（等同 {}）；给了就必须严格符合 schema
    const text = await c.req.text();
    let raw: unknown = {};
    if (text.trim() !== '') {
      try {
        raw = JSON.parse(text);
      } catch {
        throw new HTTPException(400, { message: '请求不合法' });
      }
    }
    const parsed = normalizeRequestSchema.safeParse(raw);
    if (!parsed.success) {
      throw new HTTPException(400, { message: parsed.error.issues[0]?.message ?? '请求不合法' });
    }
    const b = parsed.data;
    const fail = (status: 409 | 422 | 503, message: string, code: string, extra?: Record<string, unknown>) =>
      c.json<ApiErrorBody & Record<string, unknown>>(
        { error: scrubSecrets(message), code, ...(extra ?? {}) },
        status,
      );

    // 外部影子库（PG / MySQL / MSSQL）要替用户连库：和其他连库入口共用连接限速（#15），没真正连库的失败精确退回（#9）
    const gate = getDialect(a.dialect).capabilities.requiresExternalShadow
      ? ctx.connectionLimiter.attempt(c.get('user').id)
      : null;
    if (gate && !gate.allowed) {
      c.header('Retry-After', String(gate.retryAfterSeconds));
      throw new HTTPException(429, { message: `影子库请求太频繁了，请 ${gate.retryAfterSeconds} 秒后再试` });
    }
    const refund = () => {
      if (gate?.allowed) gate.refund();
    };

    /**
     * 解析影子库句柄：没真正连库就失败的（ShadowError.preConnect：没有环境、生产环境不允许同实例；指定的环境不存在 404）
     * 精确退回限速额度（#9）。refund 幂等，后面再退一次也不会多退。
     */
    let resolved = false;
    const resolveHandle = async (): Promise<ShadowHandle> => {
      try {
        const h = b.env ? await shadows.forProject(a.pid, b.env) : await shadows.forProjectTarget(a.pid);
        resolved = true;
        return h;
      } catch (e) {
        if ((e instanceof ShadowError && e.preConnect) || (e instanceof HTTPException && e.status === 404)) {
          refund();
        }
        throw e;
      }
    };

    try {
      // 静态校验先于连库：模型本身不合法（引用缺失等），影子库里一定建不出来
      const { model: cur } = await rooms.model(a.branch);
      const problems = validate(cur);
      if (problems.length) {
        refund();
        return fail(422, `模型校验未通过，无法规范化：${problems[0]}`, 'model_invalid');
      }

      // 指定了环境：先解析（校验环境存在、确实用它的影子库）；没指定：交给 normalize 在锁内按需解析，
      // 基线就是当前模型（clean）时根本不碰影子库
      const handle = b.env ? await resolveHandle() : resolveHandle;
      const out = await refresher.normalize(a.branch, handle);
      if (!resolved) refund();
      return c.json<NormalizeResult>(out);
    } catch (e) {
      // 规范化期间项目被删（分支被 forget）：由全局 app.onError 统一映射为 404（与 accessIn 一致）；
      // 还没解析到影子库句柄（例如排队中或 loadGood 期间被删、未指定 env）则精确退回限速额度
      if (e instanceof BranchForgottenError) {
        if (!resolved) refund();
        throw e;
      }
      // 没做成任何规范化的停机 / 忙：已有明确语义，退回限速额度（Issue #181：Shadows 关闭与 Refresher 停机统一 503 shutting_down）
      if (e instanceof RefresherStoppedError || e instanceof ShadowShuttingDownError) {
        refund();
        return fail(503, e.message, SHADOW_SHUTTING_DOWN);
      }
      if (e instanceof DeriveBusyError) {
        refund();
        throw e;
      }
      // 404（环境不存在）等 HTTPException 原样抛出
      if (e instanceof HTTPException) throw e;
      // 兜底复查分支是否仍存在（先于所有类型化映射，覆盖 PG 跨连接窗口、跨副本删除，以及请求停在
      // rooms.model 尚未入队时删除路由已执行 forget 未打标记的窗口）：
      // 已消失则与 accessIn 一致返回 404（未解析影子库时退回限速），避免误报 422 / 409 / 500；
      // 平台库查询失败保守视作仍存在，按原始错误继续映射，以免吞掉真实数据库故障。
      const [branch] = await ctx.db
        .query<{ id: string }>('select id from branches where id = $1', [a.branch])
        .catch(() => [{ id: a.branch }]);
      if (!branch) {
        if (!resolved) refund();
        throw new HTTPException(404, { message: '项目不存在' });
      }
      // 影子库配置在规范化途中变了（Issue #154）：可重试，不是“影子库不可用”
      if (e instanceof ShadowConfigChangedError) return fail(503, e.message, e.code);
      if (e instanceof ShadowError) return fail(422, e.message, 'shadow_unavailable');
      if (e instanceof StepError || e instanceof PlanError || e instanceof InstanceLevelStatementError) {
        const reason = e instanceof StepError ? e.reason : e.message;
        return fail(422, `规范化失败（工作副本保持原样）：${reason}`, 'canonicalize_failed');
      }
      if (e instanceof NormalizeConflictError) {
        return fail(409, e.message, 'working_changed', { currentSeq: e.currentSeq });
      }
      throw e;
    }
  });
};
