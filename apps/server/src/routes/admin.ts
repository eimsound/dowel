// 实例管理：实例设置、邮件设置、用户管理、邀请链接。整个 /api/admin/* 先经过 requireUser + requireInstanceAdmin。
import {
  adminResetPasswordSchema,
  type AdminResetPasswordResult,
  type AdminUser,
  adminUserCreateSchema,
  adminUserPatchSchema,
  type ApiErrorBody,
  type EmailSettings,
  emailSettingsPatchSchema,
  emailTestSchema,
  type GrantInfo,
  grantCreateSchema,
  type InstanceSettings,
  type InviteCreated,
  type InviteListItem,
  instanceSettingsPatchSchema,
  inviteCreateSchema,
  type Ok,
  type ResetLink,
} from '@dowel/api';
import type { Context, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';

import { parseAllowlist, validAllowlistEntry } from '../allowlist.ts';
import { audit } from '../audit.ts';
import { hashPassword, revokeSessions } from '../auth.ts';
import { isEmailUniqueViolation, isUniqueViolation } from '../db.ts';
import {
  inviteEmailTemplate,
  isEmailConfiguredAndEnabled,
  readEmailSettings,
  readStoredEmailSettings,
  resolveSmtpConfig,
  testEmailTemplate,
  writeEmailSettings,
} from '../email.ts';
import { deleteGrant, grantById, insertGrant, listGrants, subjectExists } from '../grants.ts';
import { createInvite, deleteUnusedInvite, inviteById, listInvites, revokeInvite } from '../invites.ts';
import { revokeAllMcpTokens } from '../mcp-tokens.ts';
import { scrubSecrets, SecretError } from '../secrets.ts';
import { expectedOrigin } from '../security.ts';
import { hasOidcProvider, readSettings, writeSettings } from '../settings.ts';
import { generateTempPassword, removeInitialAdminPasswordFile } from '../setup.ts';
import { emailTaken, normalizeEmail, userById, usernameTaken } from '../users.ts';
import { type AppContext, body, createUserOrConflict, type Env } from './context.ts';
import { afterRevokeAllMcpTokens } from './mcp-tokens.ts';

/** 邀请默认 7 天，重置密码链接 24 小时 */
const INVITE_DAYS = 7;
const RESET_HOURS = 24;

const DAY_MS = 86400_000;

/** 归一化连接白名单集合：忽略空白、大小写、重复项与顺序（与 isAllowedHost 生效语义一致） */
const normalizeAllowlist = (items: string[]): string[] =>
  [...new Set(parseAllowlist(items).map((item) => item.toLowerCase()))].sort();

const sameAllowlist = (a: string[], b: string[]): boolean => {
  const na = normalizeAllowlist(a);
  const nb = normalizeAllowlist(b);
  return na.length === nb.length && na.every((item, i) => item === nb[i]);
};

export const registerAdmin = (app: Hono<Env>, ctx: AppContext) => {
  const { db } = ctx;
  const actorId = (c: Context<Env>) => c.get('user').id;

  // ───── 实例设置 ─────

  app.get('/api/admin/settings', async (c) => c.json<InstanceSettings>(await readSettings(db)));

  app.patch('/api/admin/settings', async (c) => {
    const b = await body(c, instanceSettingsPatchSchema);
    // 连接白名单写错一项就等于谁都连不上（或者拦不住）：保存前逐项校验
    if (b.connectionAllowlist) {
      const items = parseAllowlist(b.connectionAllowlist);
      const bad = items.filter((x) => !validAllowlistEntry(x));
      if (bad.length)
        throw new HTTPException(422, {
          message: `白名单里有不认识的写法：${bad.slice(0, 3).join('、')}（CIDR、IP 或主机名）`,
        });
      b.connectionAllowlist = items;
    }
    // Webhook 出站允许列表同样逐项校验（写错一项就放行不了想放行的内网接收端）
    if (b.webhookAllowlist) {
      const items = parseAllowlist(b.webhookAllowlist);
      const bad = items.filter((x) => !validAllowlistEntry(x));
      if (bad.length)
        throw new HTTPException(422, {
          message: `Webhook 出站允许列表里有不认识的写法：${bad.slice(0, 3).join('、')}（CIDR、IP 或主机名）`,
        });
      b.webhookAllowlist = items;
    }
    // 没有任何 OIDC 提供方时关闭密码登录会把所有人锁在外面，直接拒绝
    if (b.passwordLogin === false && !(await hasOidcProvider(db)))
      throw new HTTPException(422, {
        message: '还没有配置任何 OIDC 登录方式，不能关闭密码登录',
      });
    const prevAllowlist =
      b.connectionAllowlist !== undefined ? (await readSettings(db)).connectionAllowlist : undefined;
    const next = await writeSettings(db, b);
    // 仅在 SSRF 连接白名单实际变更时才失效全部缓存与临时影子库句柄，避免保存其他实例设置时误杀在途请求（Issue #182）
    if (
      prevAllowlist !== undefined &&
      (!sameAllowlist(prevAllowlist, b.connectionAllowlist!) ||
        !sameAllowlist(prevAllowlist, next.connectionAllowlist))
    ) {
      await ctx.shadows.forgetAll();
    }
    await audit(
      db,
      c,
      {
        action: 'instance.settings_update',
        actorKind: 'user',
        actorId: actorId(c),
        targetKind: 'instance',
        targetId: null,
        data: b,
      },
      ctx.security,
    );
    return c.json<InstanceSettings>(next);
  });

  // ───── 邮件服务（SMTP） ─────

  app.get('/api/admin/email', async (c) => c.json<EmailSettings>(await readEmailSettings(db)));

  app.patch('/api/admin/email', async (c) => {
    const b = await body(c, emailSettingsPatchSchema);
    const { settings, audit: auditData } = await writeEmailSettings(db, b);
    await audit(
      db,
      c,
      {
        action: 'email.settings_update',
        actorKind: 'user',
        actorId: actorId(c),
        targetKind: 'instance',
        targetId: null,
        data: auditData,
      },
      ctx.security,
    );
    return c.json<EmailSettings>(settings);
  });

  app.post('/api/admin/email/test', async (c) => {
    const b = await body(c, emailTestSchema);
    const stored = await readStoredEmailSettings(db);
    const config = resolveSmtpConfig(stored);
    const gate = ctx.emailTestLimiter.attempt(actorId(c));
    if (!gate.allowed) {
      c.header('Retry-After', String(gate.retryAfterSeconds));
      return c.json<ApiErrorBody>(
        { error: `发送测试邮件太频繁了，请 ${gate.retryAfterSeconds} 秒后再试` },
        429,
      );
    }
    const { name } = await readSettings(db);
    const tpl = testEmailTemplate(name);
    try {
      await ctx.mailer(config, { to: b.to, ...tpl });
    } catch (e) {
      if (e instanceof SecretError || e instanceof HTTPException) throw e;
      const reason = scrubSecrets(e instanceof Error ? e.message : String(e));
      throw new HTTPException(502, { message: `测试邮件发送失败：${reason}` });
    }
    await audit(
      db,
      c,
      {
        action: 'email.test',
        actorKind: 'user',
        actorId: actorId(c),
        targetKind: 'instance',
        targetId: null,
        data: { to: b.to },
      },
      ctx.security,
    );
    return c.json<Ok>({ ok: true });
  });

  // ───── 用户管理 ─────

  app.get('/api/admin/users', async (c) => {
    const q = c.req.query('q')?.trim().toLowerCase();
    // 两种方言都有 lower()；LIKE 在 SQLite 里对 ASCII 已经不区分大小写，统一小写更稳。
    // 搜索条件按 q 是否为空拼，避免 PG 推断不出 `$1 is null` 的参数类型。
    const where = q ? 'where lower(username) like $1 or lower(name) like $1 or lower(email) like $1' : '';
    const rows = await db.query<
      Omit<AdminUser, 'mustChangePassword'> & { mustChangePassword: boolean | number }
    >(
      `select id, username, name, email, role, status,
              created_at as "createdAt", last_login_at as "lastLoginAt",
              must_change_password as "mustChangePassword"
         from users ${where} order by created_at, username`,
      q ? [`%${q}%`] : [],
    );
    return c.json<AdminUser[]>(
      rows.map((r) => ({ ...r, mustChangePassword: Boolean(r.mustChangePassword) })),
    );
  });

  app.post('/api/admin/users', async (c) => {
    const b = await body(c, adminUserCreateSchema);
    if (await usernameTaken(db, b.username)) throw new HTTPException(409, { message: '用户名已被使用' });
    if (b.email && (await emailTaken(db, b.email))) throw new HTTPException(409, { message: '邮箱已被使用' });
    const user = await createUserOrConflict(db, {
      username: b.username,
      name: b.name,
      email: b.email,
      password: b.password,
      role: b.role ?? 'member',
      mustChangePassword: Boolean(b.password),
    });
    await audit(
      db,
      c,
      {
        action: 'user.create',
        actorKind: 'user',
        actorId: actorId(c),
        targetKind: 'user',
        targetId: user.id,
        data: { username: user.username, role: user.role, password: !!b.password },
      },
      ctx.security,
    );
    return c.json<AdminUser>(user, 201);
  });

  app.patch('/api/admin/users/:id', async (c) => {
    const id = c.req.param('id');
    const b = await body(c, adminUserPatchSchema);

    // 计数和更新必须在同一个事务里，否则两个管理员同时互相降级时会都以为自己不是最后一个。
    // PG 用 `for update` 锁住所有 active 管理员行（等锁的语句会重新判断行是否还符合条件）；
    // SQLite 不支持 for update，但适配器只有一个连接、事务串行，效果一样（见 db.ts 的注释）。
    let target: AdminUser;
    let revokedMcpTokens = 0;
    try {
      target = await db.transaction(async (tx) => {
        const current = await userById(tx, id);
        if (!current) throw new HTTPException(404, { message: '用户不存在' });
        // 不能把最后一个 active 的实例管理员停用或降级，否则没人能管理实例
        const demote = b.role === 'member' && current.role === 'admin';
        const disable = b.status === 'disabled' && current.status === 'active';
        if ((demote || disable) && current.role === 'admin' && current.status === 'active') {
          const admins = await tx.query<{ id: string }>(
            `select id from users where role = 'admin' and status = 'active' order by id${db.dialect === 'pg' ? ' for update' : ''}`,
          );
          if (admins.length <= 1)
            throw new HTTPException(422, {
              message: demote ? '不能降级最后一个实例管理员' : '不能停用最后一个实例管理员',
            });
        }
        const nextEmail = b.email === undefined ? current.email : normalizeEmail(b.email);
        if (b.email !== undefined && nextEmail && (await emailTaken(tx, nextEmail, id))) {
          throw new HTTPException(409, { message: '邮箱已被使用' });
        }
        await tx.query(
          'update users set name = coalesce($2, name), role = coalesce($3, role), status = coalesce($4, status), email = $5 where id = $1',
          [id, b.name ?? null, b.role ?? null, b.status ?? null, nextEmail],
        );
        if (disable) {
          revokedMcpTokens = await revokeAllMcpTokens(tx, id, 'user_disabled', actorId(c));
        }
        return current;
      });
    } catch (e) {
      if (isEmailUniqueViolation(e)) throw new HTTPException(409, { message: '邮箱已被使用' });
      throw e;
    }

    const disable = b.status === 'disabled' && target.status === 'active';

    // 停用：立即删掉他的会话并吊销全部 MCP 令牌
    if (disable) {
      await revokeSessions(db, id);
    }
    // 停用、降级 / 升级实例管理员都会改变生效角色：刷新所有已加载房间
    await ctx.rooms.refreshLoaded();
    await audit(
      db,
      c,
      {
        action: 'user.update',
        actorKind: 'user',
        actorId: actorId(c),
        targetKind: 'user',
        targetId: id,
        data: { ...b, username: target.username },
      },
      ctx.security,
    );
    if (disable) {
      await afterRevokeAllMcpTokens(c, ctx, {
        userId: id,
        username: target.username,
        actorId: actorId(c),
        reason: 'user_disabled',
        count: revokedMcpTokens,
      });
    }
    return c.json<AdminUser>((await userById(db, id))!);
  });

  /** 一次性重置密码链接：24 小时有效，设完新密码会吊销该用户的所有会话 */
  app.post('/api/admin/users/:id/reset-link', async (c) => {
    const id = c.req.param('id');
    const target = await userById(db, id);
    if (!target) throw new HTTPException(404, { message: '用户不存在' });
    const { token, url, invite } = await createInvite(db, {
      kind: 'reset',
      createdBy: actorId(c),
      userId: id,
      expiresInMs: RESET_HOURS * 3600_000,
    });
    await audit(
      db,
      c,
      {
        action: 'user.reset_link',
        actorKind: 'user',
        actorId: actorId(c),
        targetKind: 'user',
        targetId: id,
        data: { username: target.username, expiresAt: invite.expiresAt },
      },
      ctx.security,
    );
    return c.json<ResetLink>({ url, token, expiresAt: invite.expiresAt });
  });

  /** 管理员直接为用户设置或生成临时密码：立即吊销所有会话与协作连接，下次登录强制改密 */
  app.post('/api/admin/users/:id/reset-password', async (c) => {
    const id = c.req.param('id');
    const b = await body(c, adminResetPasswordSchema);
    if (id === actorId(c)) {
      throw new HTTPException(422, { message: '不能在此重置自己的密码，请前往个人设置修改' });
    }
    const pre = await userById(db, id);
    if (!pre) throw new HTTPException(404, { message: '用户不存在' });

    const generated = !b.password;
    const password = b.password ?? generateTempPassword();
    const hash = await hashPassword(password);

    let revokedMcpTokens = 0;
    const target = await db.transaction(async (tx) => {
      const current = await userById(tx, id);
      if (!current) throw new HTTPException(404, { message: '用户不存在' });
      await tx.query('update users set password_hash = $2, must_change_password = $3 where id = $1', [
        id,
        hash,
        true,
      ]);
      await tx.query('delete from sessions where user_id = $1', [id]);
      revokedMcpTokens = await revokeAllMcpTokens(tx, id, 'password_reset', actorId(c));
      return current;
    });

    await ctx.rooms.kickUser(id, '密码已重置，请重新登录并修改密码');
    if (target.username === ctx.bootstrapUsername) {
      await removeInitialAdminPasswordFile(ctx.initialAdminPasswordFile);
    }
    await audit(
      db,
      c,
      {
        action: 'user.password_reset_temp',
        actorKind: 'user',
        actorId: actorId(c),
        targetKind: 'user',
        targetId: id,
        data: { username: target.username, generated, mustChangePassword: true },
      },
      ctx.security,
    );
    await afterRevokeAllMcpTokens(c, ctx, {
      userId: id,
      username: target.username,
      actorId: actorId(c),
      reason: 'password_reset',
      count: revokedMcpTokens,
    });
    return c.json<AdminResetPasswordResult>({ password, mustChangePassword: true });
  });

  // ───── 实例级授权（scope=instance，只有实例管理员能管） ─────

  app.get('/api/admin/grants', async (c) => c.json<GrantInfo[]>(await listGrants(db, 'instance', '')));

  app.post('/api/admin/grants', async (c) => {
    const b = await body(c, grantCreateSchema);
    if (b.environmentId) throw new HTTPException(400, { message: '实例级授权不能指定环境' });
    if (!(await subjectExists(db, b.subjectKind, b.subjectId)))
      throw new HTTPException(404, { message: '用户或组不存在' });
    let id: string;
    try {
      id = await insertGrant(db, {
        subjectKind: b.subjectKind,
        subjectId: b.subjectId,
        role: b.role,
        // 只有实例管理员能到这里
        byInstanceAdmin: true,
        // 实例范围的 scope_id 固定为空串：唯一约束里 NULL 在 PG 不算冲突，空串更简单
        scopeKind: 'instance',
        scopeId: '',
        createdBy: actorId(c),
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new HTTPException(409, { message: '这个对象已经有了相同的授权' });
      throw e;
    }
    // 实例级授权影响所有项目：重新算每个在线用户的生效角色
    await ctx.rooms.refreshLoaded();
    await audit(
      db,
      c,
      {
        action: 'grant.create',
        actorKind: 'user',
        actorId: actorId(c),
        targetKind: 'instance',
        targetId: null,
        data: { subjectKind: b.subjectKind, subjectId: b.subjectId, role: b.role, scope: 'instance' },
      },
      ctx.security,
    );
    return c.json<GrantInfo>((await grantById(db, id))!, 201);
  });

  app.delete('/api/admin/grants/:id', async (c) => {
    const id = c.req.param('id')!;
    const grant = await grantById(db, id);
    if (grant?.scopeKind !== 'instance') throw new HTTPException(404, { message: '授权不存在' });
    await deleteGrant(db, id);
    await ctx.rooms.refreshLoaded();
    await audit(
      db,
      c,
      {
        action: 'grant.delete',
        actorKind: 'user',
        actorId: actorId(c),
        targetKind: 'instance',
        targetId: null,
        data: {
          grantId: id,
          subjectKind: grant.subject.kind,
          subjectId: grant.subject.id,
          role: grant.role,
        },
      },
      ctx.security,
    );
    return c.json<Ok>({ ok: true });
  });

  // ───── 邀请 ─────

  app.post('/api/admin/invites', async (c) => {
    const b = await body(c, inviteCreateSchema);
    const email = normalizeEmail(b.email);
    const sendEmail = b.sendEmail === true;
    if (email && (await emailTaken(db, email))) {
      throw new HTTPException(409, { message: '邮箱已被使用' });
    }
    let smtpConfig: ReturnType<typeof resolveSmtpConfig> | null = null;
    let origin = '';
    let instanceName = '';
    if (sendEmail) {
      if (!email) {
        throw new HTTPException(400, { message: '发送邀请邮件需要填写受邀人邮箱' });
      }
      const stored = await readStoredEmailSettings(db);
      if (!isEmailConfiguredAndEnabled(stored)) {
        throw new HTTPException(422, { message: '实例尚未启用邮件服务，请先在实例设置中配置并启用 SMTP' });
      }
      smtpConfig = resolveSmtpConfig(stored);
      const resolvedOrigin = expectedOrigin(c, ctx.security);
      if (!resolvedOrigin) {
        throw new HTTPException(422, { message: '无法确定对外访问地址，请设置 DOWEL_PUBLIC_URL' });
      }
      origin = resolvedOrigin;
      instanceName = (await readSettings(db)).name;
    }

    const expiresInDays = b.expiresInDays ?? INVITE_DAYS;
    const { invite, token, url } = await createInvite(db, {
      kind: 'invite',
      createdBy: actorId(c),
      expiresInMs: expiresInDays * DAY_MS,
      groupIds: b.groupIds,
      email,
    });

    if (sendEmail && smtpConfig && email) {
      const inviteUrl = `${origin}${url}`;
      const tpl = inviteEmailTemplate({ instanceName, inviteUrl, expiresInDays });
      try {
        await ctx.mailer(smtpConfig, { to: email, ...tpl });
      } catch (e) {
        await deleteUnusedInvite(db, invite.id).catch(() => {});
        const reason = scrubSecrets(e instanceof Error ? e.message : String(e));
        throw new HTTPException(502, { message: `邀请邮件发送失败：${reason}` });
      }
    }

    await audit(
      db,
      c,
      {
        action: 'user.invite',
        actorKind: 'user',
        actorId: actorId(c),
        targetKind: 'invite',
        targetId: invite.id,
        data: { expiresAt: invite.expiresAt, groupIds: b.groupIds ?? [], emailSent: sendEmail },
      },
      ctx.security,
    );
    return c.json<InviteCreated>(
      {
        id: invite.id,
        token,
        url,
        expiresAt: invite.expiresAt,
        email: invite.email,
        emailSent: sendEmail,
      },
      201,
    );
  });

  app.get('/api/admin/invites', async (c) => c.json<InviteListItem[]>(await listInvites(db)));

  app.delete('/api/admin/invites/:id', async (c) => {
    const id = c.req.param('id');
    const invite = await inviteById(db, id);
    if (invite?.kind !== 'invite') throw new HTTPException(404, { message: '邀请不存在' });
    // 已经用掉的邀请不能撤销（它本来也失效了），撤销过的不重复撤销
    if (invite.usedAt) throw new HTTPException(409, { message: '这个邀请已经被使用，不能撤销' });
    if (invite.revokedAt) throw new HTTPException(404, { message: '邀请不存在或已撤销' });
    if (!(await revokeInvite(db, id)))
      throw new HTTPException(409, { message: '这个邀请已经被使用，不能撤销' });
    await audit(
      db,
      c,
      {
        action: 'invite.revoke',
        actorKind: 'user',
        actorId: actorId(c),
        targetKind: 'invite',
        targetId: id,
      },
      ctx.security,
    );
    return c.json<Ok>({ ok: true });
  });
};
