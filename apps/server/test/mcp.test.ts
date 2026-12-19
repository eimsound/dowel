import {
  type CanvasSection,
  MCP_MAX_EXPANDED_OPS,
  MCP_PROMPTS,
  MCP_SUMMARY_MAX,
  MCP_TOOLS,
  type McpScope,
  type McpToolName,
} from '@dowel/api';
import {
  addCheck,
  addColumn,
  all,
  BATCH_OPS_LIMIT,
  BATCH_SUMMARY_MAX,
  createSchema,
  createTable,
  derivedNameStats,
  getDialect,
  newId,
  resetDerivedNameStats,
  SQLITE_COLUMN_TYPE_NOTE,
  type Column,
  type Opaque,
  type Table,
} from '@dowel/core';
import type { Commit, ToClient } from '@dowel/sync';
// M3-C MCP 服务集成测试（ADR 0014）：
// 在 SQLite 与 PostgreSQL 两种平台库下通过真实 app.request 测试完整的 JSON-RPC 传输（2025-11-25 与 2026-07-28）、
// 15 个工具（含 manage_sections 增量板块与只读对象上下文 / 画布历史）、6 个资源/模板、4 个 Prompts、scope ∩ 生效角色 ∩ 白名单鉴权、Rooms.applyMcpOps（$ref / baseSeq / dryRun / 冲突回滚 / 历史 / 审计）、
// 影子库 verify_migration 与用户级限流、list_environments 仅读平台缓存以及 HTTP 安全守卫（405 / 415 / 413 / 403）。
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from '@modelcontextprotocol/server';
import { afterAll, describe, expect, test, vi } from 'vitest';

import { createTestDb, PG_URL } from '../../../test/pg.ts';
import { createApp } from '../src/app.ts';
import type { User } from '../src/auth.ts';
import { openPlatformDb, type PlatformDb } from '../src/db.ts';
import { newMcpToken } from '../src/mcp-tokens.ts';
import { KeyedLimiter, LoginLimiter } from '../src/rate-limit.ts';
import type { Extra, Peer } from '../src/rooms.ts';
import { encrypt } from '../src/secrets.ts';
import { type Shadow, ShadowConfigChangedError, ShadowUnavailableError } from '../src/shadow.ts';
import { pgShadow } from '../src/targets/pg.ts';
import { addTable, editModel, makeUser, PASSWORD, stubPassingShadow } from './support.ts';

const SECTION_ID_RE = /^sec-[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

process.env.DOWEL_SECRET ??= 'mcp-test-secret-key-0123456789abcdef';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const parseRpc = async (res: Response) => {
  const text = await res.text();
  const ct = res.headers.get('content-type') ?? '';
  if (ct.includes('text/event-stream')) {
    const lines = text
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
      .filter(Boolean);
    const last = lines.at(-1);
    if (!last) throw new Error(`SSE 响应为空: ${text}`);
    return JSON.parse(last) as {
      jsonrpc: string;
      id: number | string | null;
      result?: Record<string, unknown>;
      error?: { code: number; message: string; data?: unknown };
    };
  }
  return JSON.parse(text) as {
    jsonrpc: string;
    id: number | string | null;
    result?: Record<string, unknown>;
    error?: { code: number; message: string; data?: unknown };
  };
};

interface ToolCallEnvelope {
  isError?: boolean;
  content?: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
  resultType?: string;
}

const makePeer = (user: User, role: Peer['role'] = 'editor') => {
  const sent: (ToClient | Extra)[] = [];
  const peer: Peer = {
    user,
    role,
    send: (msg) => sent.push(structuredClone(msg)),
    close: () => {},
  };
  return { peer, sent };
};

test('MCP 批量上限与 core batch 上限保持一致', () => {
  expect(MCP_MAX_EXPANDED_OPS).toBe(BATCH_OPS_LIMIT);
  expect(MCP_SUMMARY_MAX).toBe(BATCH_SUMMARY_MAX);
});

describe.each([
  { platform: 'sqlite', skip: false },
  { platform: 'pg', skip: !PG_URL },
])('MCP 服务端集成（平台库：$platform）', ({ platform, skip }) => {
  const cleanups: (() => Promise<void>)[] = [];

  afterAll(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  const setupEnv = async (opts?: { connectionLimiter?: KeyedLimiter }) => {
    let pg: Awaited<ReturnType<typeof createTestDb>> | undefined;
    let db: PlatformDb;
    if (platform === 'pg') {
      pg = await createTestDb('mcp_srv');
      db = await openPlatformDb(pg.url);
    } else {
      db = await openPlatformDb(':memory:');
    }
    const created = createApp(db, {
      loginLimiter: new LoginLimiter({ limit: 10_000, ipLimit: 10_000 }),
      connectionLimiter: opts?.connectionLimiter,
      mailer: async () => {},
    });
    // 发布必须经影子库验证（ADR 0017）：这里的发布只为得到已发布版本，用影子库替身；
    // verify_migration 与发布同一套选影（Issue #199），要看真实选影的用例先 restoreShadowStub()
    const restoreShadowStub = stubPassingShadow(created.shadows);
    const close = async () => {
      created.refresher.stop();
      await created.refresher.drain();
      created.rooms.close();
      await created.rooms.flush();
      await created.shadows.close();
      await created.bus.close();
      await db.close();
      await pg?.close();
    };
    cleanups.push(close);

    const callHttp = async (method: string, path: string, json?: unknown, cookie = '') => {
      const headers: Record<string, string> = {};
      if (json !== undefined) headers['content-type'] = 'application/json';
      if (cookie) headers.cookie = cookie;
      const r = await created.app.request(path, {
        method,
        headers,
        body: json === undefined ? undefined : JSON.stringify(json),
      });
      const text = await r.text();
      let data: unknown = text;
      try {
        data = JSON.parse(text);
      } catch {}
      return {
        status: r.status,
        data: data as Record<string, unknown>,
        cookie: r.headers.get('set-cookie')?.split(';')[0] ?? '',
      };
    };

    const admin = await makeUser(db, 'admin', { name: '管理员', role: 'admin' });
    const alice = await makeUser(db, 'alice', { name: '爱丽丝' });
    const bob = await makeUser(db, 'bob', { name: '鲍勃' });
    const outsider = await makeUser(db, 'outsider', { name: '局外人' });

    const adminLogin = await callHttp('POST', '/api/auth/login', { username: 'admin', password: PASSWORD });
    expect(adminLogin.status).toBe(200);
    const adminCookie = adminLogin.cookie;

    const grp = await callHttp(
      'POST',
      '/api/groups',
      { slug: 'acme', name: 'Acme', defaultRole: 'none' },
      adminCookie,
    );
    expect(grp.status).toBe(201);
    const groupId = grp.data.id as string;

    const p1Res = await callHttp(
      'POST',
      '/api/projects',
      { name: 'Orders', groupId, dialect: 'pg' },
      adminCookie,
    );
    expect(p1Res.status).toBe(201);
    const p1Id = p1Res.data.id as string;

    const p2Res = await callHttp(
      'POST',
      '/api/projects',
      { name: 'Billing', groupId, dialect: 'sqlite' },
      adminCookie,
    );
    expect(p2Res.status).toBe(201);
    const p2Id = p2Res.data.id as string;

    // 爱丽丝是 p1/p2 编辑者；鲍勃是 p1/p2 查看者；局外人没有任何项目权限
    for (const pid of [p1Id, p2Id]) {
      expect(
        (
          await callHttp(
            'POST',
            `/api/projects/${pid}/grants`,
            { subjectKind: 'user', subjectId: alice.id, role: 'editor' },
            adminCookie,
          )
        ).status,
      ).toBe(201);
      expect(
        (
          await callHttp(
            'POST',
            `/api/projects/${pid}/grants`,
            { subjectKind: 'user', subjectId: bob.id, role: 'viewer' },
            adminCookie,
          )
        ).status,
      ).toBe(201);
    }

    const [b1] = await db.query<{ id: string }>(
      "select id from branches where project_id = $1 and name = 'main'",
      [p1Id],
    );
    const [b2] = await db.query<{ id: string }>(
      "select id from branches where project_id = $1 and name = 'main'",
      [p2Id],
    );
    const branch1 = b1!.id;
    const branch2 = b2!.id;

    const issueToken = async (
      userId: string,
      scopes: McpScope[],
      projectIds: string[] | null = null,
      name = 'tok',
    ) => {
      const t = newMcpToken();
      const id = newId();
      await db.query(
        `insert into mcp_tokens (id, user_id, kind, name, prefix, token_hash, scopes, project_ids, expires_at)
         values ($1, $2, 'personal', $3, $4, $5, $6::text::jsonb, $7::text::jsonb, $8)`,
        [
          id,
          userId,
          name,
          t.prefix,
          t.hash,
          JSON.stringify(scopes),
          projectIds ? JSON.stringify(projectIds) : null,
          new Date(Date.now() + 86_400_000).toISOString(),
        ],
      );
      return { id, name, ...t };
    };

    const mcpPost = (token: string, body: unknown, headers: Record<string, string> = {}) =>
      created.app.request('/api/mcp', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...headers,
        },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      });

    const callTool = async (
      token: string,
      name: string,
      args: Record<string, unknown> = {},
      era: '2025' | '2026' = '2025',
    ) => {
      const params: Record<string, unknown> = { name, arguments: args };
      const extraHeaders: Record<string, string> = {};
      if (era === '2026') {
        params._meta = {
          [PROTOCOL_VERSION_META_KEY]: '2026-07-28',
          [CLIENT_INFO_META_KEY]: { name: 'test-2026', version: '1.0' },
          [CLIENT_CAPABILITIES_META_KEY]: {},
        };
        extraHeaders['MCP-Protocol-Version'] = '2026-07-28';
        extraHeaders['Mcp-Method'] = 'tools/call';
        extraHeaders['Mcp-Name'] = name;
      }
      const res = await mcpPost(
        token,
        {
          jsonrpc: '2.0',
          id: Math.floor(Math.random() * 1_000_000) + 1,
          method: 'tools/call',
          params,
        },
        extraHeaders,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get('mcp-session-id')).toBeNull();
      const parsed = await parseRpc(res);
      return parsed.result as ToolCallEnvelope;
    };

    return {
      db,
      created,
      restoreShadowStub,
      admin,
      alice,
      bob,
      outsider,
      adminCookie,
      groupId,
      p1Id,
      p2Id,
      branch1,
      branch2,
      callHttp,
      issueToken,
      mcpPost,
      callTool,
    };
  };

  test.skipIf(skip)('协议握手（2025-11-25 与 2026-07-28）、HTTP 守卫与 tools/list scope 过滤', async () => {
    const f = await setupEnv();
    const tokRead = await f.issueToken(f.alice.id, ['read']);
    const tokVerify = await f.issueToken(f.alice.id, ['read', 'verify']);
    const tokAll = await f.issueToken(f.alice.id, ['read', 'verify', 'write']);

    // 1. 2025-11-25 initialize / notifications/initialized / ping
    const initRes = await f.mcpPost(tokRead.token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'vitest', version: '1.0' },
      },
    });
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get('mcp-session-id')).toBeNull();
    const initBody = await parseRpc(initRes);
    expect(initBody.result?.serverInfo).toMatchObject({ name: 'dowel' });
    expect(initBody.result?.instructions as string).toContain('get_model');
    expect(initBody.result?.instructions as string).toContain('apply_changes');

    const notifRes = await f.mcpPost(tokRead.token, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    expect(notifRes.status).toBe(202);

    const pingRes = await f.mcpPost(tokRead.token, { jsonrpc: '2.0', id: 2, method: 'ping' });
    expect(pingRes.status).toBe(200);
    expect((await parseRpc(pingRes)).result).toEqual({});

    // 2. 2026-07-28 风格请求：tools/list 与 tools/call
    const list2026Res = await f.mcpPost(
      tokRead.token,
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/list',
        params: {
          _meta: {
            [PROTOCOL_VERSION_META_KEY]: '2026-07-28',
            [CLIENT_INFO_META_KEY]: { name: 'test-2026', version: '1.0' },
            [CLIENT_CAPABILITIES_META_KEY]: {},
          },
        },
      },
      {
        'MCP-Protocol-Version': '2026-07-28',
        'Mcp-Method': 'tools/list',
      },
    );
    expect(list2026Res.status).toBe(200);
    expect(list2026Res.headers.get('content-type')).toContain('application/json');
    expect(list2026Res.headers.get('mcp-session-id')).toBeNull();
    const list2026 = await parseRpc(list2026Res);
    const readToolNames = ((list2026.result?.tools as { name: string }[]) ?? []).map((t) => t.name).sort();
    expect(readToolNames).toEqual(
      (Object.keys(MCP_TOOLS) as McpToolName[]).filter((n) => MCP_TOOLS[n].scope === 'read').sort(),
    );

    // 2026-07-28 tools/call 返回 resultType: 'complete'
    const call2026 = await f.callTool(tokRead.token, 'list_projects', {}, '2026');
    expect(call2026.resultType).toBe('complete');
    expect((call2026.structuredContent!.projects as unknown[]).length).toBe(2);

    // 3. scope 过滤 + annotations 校验
    const listVerify = await parseRpc(
      await f.mcpPost(tokVerify.token, { jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} }),
    );
    expect(((listVerify.result?.tools as { name: string }[]) ?? []).map((t) => t.name)).toContain(
      'verify_migration',
    );
    expect(((listVerify.result?.tools as { name: string }[]) ?? []).map((t) => t.name)).not.toContain(
      'apply_changes',
    );

    const listAll = await parseRpc(
      await f.mcpPost(tokAll.token, { jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} }),
    );
    const toolsAll = listAll.result?.tools as {
      name: string;
      inputSchema: { type: string };
      annotations: { openWorldHint: boolean; readOnlyHint: boolean };
    }[];
    expect(toolsAll.map((t) => t.name).sort()).toEqual(Object.keys(MCP_TOOLS).sort());
    for (const t of toolsAll) {
      expect(t.inputSchema.type).toBe('object');
      expect(t.annotations.openWorldHint).toBe(false);
    }

    // 缺少 scope 时 tools/call 返回结构化 scope_required 错误
    const deniedWrite = await f.callTool(tokRead.token, 'apply_changes', {
      project: f.p1Id,
      baseSeq: 0,
      ops: [{ name: 'createSchema', args: { id: newId(), name: 'x' } }],
    });
    expect(deniedWrite.isError).toBe(true);
    expect(deniedWrite.structuredContent?.code).toBe('scope_required');

    // 4. HTTP 守卫：405 / 415 / 413 / 403
    const getRes = await f.created.app.request('/api/mcp', {
      method: 'GET',
      headers: { authorization: `Bearer ${tokRead.token}` },
    });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('allow')).toBe('POST');

    const delRes = await f.created.app.request('/api/mcp', {
      method: 'DELETE',
      headers: { authorization: `Bearer ${tokRead.token}` },
    });
    expect(delRes.status).toBe(405);
    expect(delRes.headers.get('allow')).toBe('POST');

    const ctRes = await f.created.app.request('/api/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokRead.token}`,
        'content-type': 'text/plain',
      },
      body: 'hello',
    });
    expect(ctRes.status).toBe(415);

    const bigBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 9,
      method: 'ping',
      pad: 'x'.repeat(1024 * 1024 + 32),
    });
    const bigRes = await f.mcpPost(tokRead.token, bigBody);
    expect(bigRes.status).toBe(413);

    const originRes = await f.mcpPost(
      tokRead.token,
      { jsonrpc: '2.0', id: 10, method: 'ping' },
      { origin: 'https://evil.example' },
    );
    expect(originRes.status).toBe(403);
  });

  test.skipIf(skip)('只读工具、重定向路径、项目白名单、角色鉴权、资源模板与 >200 表截断', async () => {
    const f = await setupEnv();
    await addTable(f.created.rooms, f.db, f.p1Id, 'orders');

    // 发布 v1
    const pub = await f.callHttp(
      'POST',
      `/api/projects/${f.p1Id}/versions`,
      { name: 'init orders' },
      f.adminCookie,
    );
    expect(pub.status).toBe(201);
    const v1Id = pub.data.id as string;

    // 制造工作副本未发布变更（再加一张 items 表）
    await addTable(f.created.rooms, f.db, f.p1Id, 'items');

    // 给 p1 加一条 project_redirect（模拟曾经改过 slug: old-acme/legacy-orders -> p1）
    await f.db.query(
      'insert into project_redirects (owner_slug, project_slug, project_id) values ($1, $2, $3)',
      ['old-acme', 'legacy-orders', f.p1Id],
    );

    const tokAlice = await f.issueToken(f.alice.id, ['read', 'verify', 'write']);
    const tokAliceOnlyP1 = await f.issueToken(f.alice.id, ['read', 'write'], [f.p1Id], 'p1-only');
    const tokBobViewer = await f.issueToken(f.bob.id, ['read', 'write']);
    const tokOutsider = await f.issueToken(f.outsider.id, ['read']);

    // list_projects（含白名单与 group 过滤）
    const lp = await f.callTool(tokAliceOnlyP1.token, 'list_projects', { group: 'acme' });
    expect(lp.isError).toBeFalsy();
    const lpProjects = lp.structuredContent?.projects as {
      id: string;
      latestVersion: { number: number } | null;
    }[];
    expect(lpProjects.map((p) => p.id)).toEqual([f.p1Id]);
    expect(lpProjects[0]!.latestVersion?.number).toBe(1);

    // 白名单拦截 p2（返回 project_not_found，不泄露存在性）
    const p2Denied = await f.callTool(tokAliceOnlyP1.token, 'get_model', { project: 'acme/billing' });
    expect(p2Denied.isError).toBe(true);
    expect(p2Denied.structuredContent?.code).toBe('project_not_found');

    // 局外人不可见（project_not_found）
    const outsiderDenied = await f.callTool(tokOutsider.token, 'get_model', { project: f.p1Id });
    expect(outsiderDenied.isError).toBe(true);
    expect(outsiderDenied.structuredContent?.code).toBe('project_not_found');

    // 查看者鲍勃无法 apply_changes（forbidden）
    const viewerDenied = await f.callTool(tokBobViewer.token, 'apply_changes', {
      project: f.p1Id,
      baseSeq: 2,
      ops: [{ name: 'createSchema', args: { id: newId(), name: 'nope' } }],
    });
    expect(viewerDenied.isError).toBe(true);
    expect(viewerDenied.structuredContent?.code).toBe('forbidden');

    // 通过旧重定向路径与 full detail 读模型
    const gmRedirect = await f.callTool(tokAlice.token, 'get_model', {
      project: 'old-acme/legacy-orders',
      detail: 'full',
    });
    expect(gmRedirect.isError).toBeFalsy();
    expect(gmRedirect.structuredContent?.seq).toBe(2);
    expect(gmRedirect.structuredContent?.truncated).toBe(false);
    const gmObjs = gmRedirect.structuredContent?.objects as Record<
      string,
      { kind: string; name: string; ver: number }
    >;
    expect(
      Object.values(gmObjs)
        .filter((o) => o.kind === 'table')
        .map((o) => o.name)
        .sort(),
    ).toEqual(['items', 'orders']);

    // get_table 支持 name / schema.name / id
    const gt = await f.callTool(tokAlice.token, 'get_table', {
      project: 'acme/orders',
      table: 'public.orders',
    });
    expect(gt.isError).toBeFalsy();
    expect(gt.structuredContent?.seq).toBe(2);
    expect((gt.structuredContent!.table as { id: string; ver: number }).id).toBeTruthy();
    expect((gt.structuredContent!.columns as { name: string }[]).map((c) => c.name)).toEqual(['id']);

    const gtMiss = await f.callTool(tokAlice.token, 'get_table', { project: f.p1Id, table: 'no_such_table' });
    expect(gtMiss.isError).toBe(true);
    expect(gtMiss.structuredContent?.code).toBe('table_not_found');

    // get_ddl 支持 head / v1 / id
    const ddlV1 = await f.callTool(tokAlice.token, 'get_ddl', { project: f.p1Id, version: 'v1' });
    expect(ddlV1.isError).toBeFalsy();
    expect(ddlV1.structuredContent?.sql as string).toContain('public.orders');
    expect(ddlV1.structuredContent?.sql as string).not.toContain('public.items');

    const ddlHead = await f.callTool(tokAlice.token, 'get_ddl', { project: f.p1Id, version: 'head' });
    expect(ddlHead.isError).toBeFalsy();
    expect(ddlHead.structuredContent?.sql as string).toContain('public.items');

    // list_versions & get_version
    const lv = await f.callTool(tokAlice.token, 'list_versions', { project: f.p1Id, limit: 10 });
    expect((lv.structuredContent!.versions as { id: string }[]).map((v) => v.id)).toEqual([v1Id]);

    const gv = await f.callTool(tokAlice.token, 'get_version', { project: f.p1Id, version: 'latest' });
    expect(gv.isError).toBeFalsy();
    expect((gv.structuredContent!.version as { checksum: string; upSteps: unknown[] }).checksum).toBeTruthy();

    // preview_migration（默认 latest -> head：只建 items 表）
    const pm = await f.callTool(tokAlice.token, 'preview_migration', { project: f.p1Id });
    expect(pm.isError).toBeFalsy();
    expect(pm.structuredContent?.from).toBe('v1');
    expect(pm.structuredContent?.to).toBe('head');
    expect(pm.structuredContent?.upSql as string).toContain('public.items');
    expect(pm.structuredContent?.downSql as string).toContain('DROP TABLE');

    // list_mutators
    const lm = await f.callTool(tokAlice.token, 'list_mutators', { names: ['createTable', 'addColumn'] });
    expect(lm.isError).toBeFalsy();
    expect((lm.structuredContent!.mutators as { name: string }[]).map((m) => m.name)).toEqual([
      'createTable',
      'addColumn',
    ]);

    // >200 表截断保护：在 p2 插入 205 张表后不传 schema 请求 detail='full'
    await editModel(f.created.rooms, f.db, f.p2Id, (m) => {
      const schemaId = all(m, 'schema')[0]?.id;
      const sid = schemaId ?? newId();
      if (!schemaId) m.objects[sid] = { id: sid, kind: 'schema', name: 'main', comment: null };
      for (let i = 0; i < 205; i++) {
        const tid = newId();
        m.objects[tid] = {
          id: tid,
          kind: 'table',
          parent: sid,
          name: `tbl_${i}`,
          partitionBy: null,
          partitionOf: null,
          comment: null,
        };
      }
    });
    const fullLarge = await f.callTool(tokAlice.token, 'get_model', { project: f.p2Id, detail: 'full' });
    expect(fullLarge.isError).toBeFalsy();
    expect(fullLarge.structuredContent?.truncated).toBe(true);
    expect(fullLarge.structuredContent?.totalTables).toBe(205);

    // 传入 schema 过滤仍按 205 判断？不，单 schema 也超过 200 时若未过滤才截断，传了 schema 则返回完整 objects
    const fullScoped = await f.callTool(tokAlice.token, 'get_model', {
      project: f.p2Id,
      schema: 'main',
      detail: 'full',
    });
    expect(fullScoped.isError).toBeFalsy();
    expect(fullScoped.structuredContent?.truncated).toBe(false);

    // MCP Resources & Templates
    const resList = await parseRpc(
      await f.mcpPost(tokAlice.token, { jsonrpc: '2.0', id: 20, method: 'resources/list', params: {} }),
    );
    expect(((resList.result?.resources as { uri: string }[]) ?? []).map((r) => r.uri).sort()).toEqual([
      'dowel://mutators',
      'dowel://projects',
    ]);

    const tplList = await parseRpc(
      await f.mcpPost(tokAlice.token, {
        jsonrpc: '2.0',
        id: 21,
        method: 'resources/templates/list',
        params: {},
      }),
    );
    expect(
      ((tplList.result?.resourceTemplates as { uriTemplate: string }[]) ?? [])
        .map((r) => r.uriTemplate)
        .sort(),
    ).toEqual([
      'dowel://projects/{owner}/{project}/ddl',
      'dowel://projects/{owner}/{project}/environments',
      'dowel://projects/{owner}/{project}/model',
      'dowel://projects/{owner}/{project}/versions',
    ]);

    for (const uri of [
      'dowel://projects',
      'dowel://mutators',
      'dowel://projects/acme/orders/model',
      'dowel://projects/acme/orders/ddl',
      'dowel://projects/acme/orders/versions',
      'dowel://projects/acme/orders/environments',
    ]) {
      const readRes = await parseRpc(
        await f.mcpPost(tokAlice.token, {
          jsonrpc: '2.0',
          id: 22,
          method: 'resources/read',
          params: { uri },
        }),
      );
      expect(readRes.error).toBeUndefined();
      const contents = readRes.result?.contents as { text: string; mimeType: string }[];
      expect(contents.length).toBe(1);
      expect(contents[0]!.text.length).toBeGreaterThan(0);
    }

    // 局外人读取受限资源返回 JSON-RPC 错误
    const deniedRead = await parseRpc(
      await f.mcpPost(tokOutsider.token, {
        jsonrpc: '2.0',
        id: 23,
        method: 'resources/read',
        params: { uri: 'dowel://projects/acme/orders/model' },
      }),
    );
    expect(deniedRead.error).toBeDefined();
  });

  test.skipIf(skip)(
    'apply_changes 原子批处理、$ref 展开、dryRun、并发冲突/删除不污染拒绝表、WS 广播与画布历史标记 via=mcp',
    async () => {
      const f = await setupEnv();
      const tokAlice = await f.issueToken(f.alice.id, ['read', 'verify', 'write'], null, 'cursor-dev');
      const peerHuman = makePeer(f.admin, 'admin');
      await f.created.rooms.join(f.branch1, peerHuman.peer);
      await f.created.rooms.message(f.branch1, peerHuman.peer, {
        t: 'hello',
        client: 'ws-admin',
        lastSeq: 0,
      });

      const baseModel = (await f.created.rooms.model(f.branch1)).model;
      const publicSchemaId = all(baseModel, 'schema')[0]!.id;

      // 1. dryRun: true 不修改 seq，不写审计，返回 refs 和 changed
      const dryRes = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: 0,
        dryRun: true,
        ops: [
          { name: 'createSchema', args: { id: '$ref:s_dry', name: 'dry_schema' } },
          { name: 'createTable', args: { id: '$ref:t_dry', schema: '$ref:s_dry', name: 'dry_tbl' } },
        ],
      });
      expect(dryRes.isError).toBeFalsy();
      expect(dryRes.structuredContent?.dryRun).toBe(true);
      expect(dryRes.structuredContent?.seq).toBe(1);
      expect(dryRes.structuredContent?.opCount).toBe(2);
      expect(dryRes.structuredContent?.diagnostics).toMatchObject({
        target: null,
        validation: { total: 0, items: [] },
        compatibility: { errors: { total: 0 }, warnings: { total: 0 } },
        blocksPublish: false,
      });
      expect(dryRes.structuredContent?.refs).toMatchObject({
        s_dry: expect.stringMatching(UUID_RE),
        t_dry: expect.stringMatching(UUID_RE),
      });
      expect((await f.created.rooms.model(f.branch1)).seq).toBe(0);
      expect(await f.db.query("select id from audit_events where action = 'model.mutate'")).toEqual([]);

      // 2. baseSeq 超过当前 seq -> base_seq_ahead
      const aheadRes = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: 99,
        ops: [{ name: 'createSchema', args: { id: '$ref:s', name: 'x' } }],
      });
      expect(aheadRes.isError).toBe(true);
      expect(aheadRes.structuredContent?.code).toBe('base_seq_ahead');
      expect(aheadRes.structuredContent?.currentSeq).toBe(0);

      // 3. $ref 一批建表 + 多列 + 主键 + 外键：整批 1 个 seq / 1 次 WS 广播 / 1 条画布历史（via='mcp' + opSummary）
      const batchRes = await f.callTool(tokAlice.token, 'apply_changes', {
        project: 'acme/orders',
        baseSeq: 0,
        summary: '  新增 users / orders 表与外键  ',
        ops: [
          { name: 'createTable', args: { id: '$ref:users', schema: publicSchemaId, name: 'users' } },
          {
            name: 'addColumn',
            args: {
              table: '$ref:users',
              column: { id: '$ref:u_id', name: 'id', type: 'bigint', notNull: true },
            },
          },
          { name: 'setPrimaryKey', args: { id: '$ref:u_pk', table: '$ref:users', columns: ['$ref:u_id'] } },
          { name: 'createTable', args: { id: '$ref:orders', schema: publicSchemaId, name: 'orders' } },
          {
            name: 'addColumn',
            args: {
              table: '$ref:orders',
              column: { id: '$ref:o_id', name: 'id', type: 'bigint', notNull: true },
            },
          },
          {
            name: 'addColumn',
            args: {
              table: '$ref:orders',
              column: { id: '$ref:o_uid', name: 'user_id', type: 'bigint', notNull: true },
            },
          },
          { name: 'setPrimaryKey', args: { id: '$ref:o_pk', table: '$ref:orders', columns: ['$ref:o_id'] } },
          {
            name: 'addForeignKey',
            args: {
              id: '$ref:o_fk',
              table: '$ref:orders',
              columns: ['$ref:o_uid'],
              refTable: '$ref:users',
              refColumns: ['$ref:u_id'],
            },
          },
        ],
      });
      expect(batchRes.isError).toBeFalsy();
      expect(batchRes.structuredContent?.dryRun).toBe(false);
      expect(batchRes.structuredContent?.seq).toBe(1);
      expect(batchRes.structuredContent?.opCount).toBe(8);
      expect(batchRes.structuredContent).not.toHaveProperty('committed');
      expect(batchRes.structuredContent?.noop).toBeUndefined();
      expect(batchRes.structuredContent?.diagnostics).toMatchObject({ blocksPublish: false });
      const refs = batchRes.structuredContent?.refs as Record<string, string>;
      expect(Object.keys(refs).sort()).toEqual([
        'o_fk',
        'o_id',
        'o_pk',
        'o_uid',
        'orders',
        'u_id',
        'u_pk',
        'users',
      ]);
      for (const v of Object.values(refs)) expect(v).toMatch(UUID_RE);

      // WS peer 只收到 1 个 commit 广播（含整批净变化），且署名人为人类用户名“爱丽丝”
      const wsCommits = peerHuman.sent.filter((m): m is Commit => m.t === 'commit');
      expect(wsCommits.map((c) => c.seq)).toEqual([1]);
      expect(wsCommits[0]!.changes.map((c) => c.id).sort()).toEqual(Object.values(refs).sort());
      expect(wsCommits.every((c) => c.user === f.alice.name)).toBe(true);

      // 画布历史条目（含 HTTP 接口）包含 via: 'mcp' 与 mcpTokenPrefix
      const hist = await f.created.rooms.listHistory(f.branch1, { limit: 20 });
      const mcpEntries = hist.entries.filter((e) => e.seq > 0);
      expect(mcpEntries).toHaveLength(1);
      for (const e of mcpEntries) {
        expect(e.user).toBe(f.alice.name);
        expect(e.via).toBe('mcp');
        expect(e.mcpTokenPrefix).toBe(tokAlice.prefix);
        expect(e.opName).toBe('batch');
        expect(e.opSummary).toBe('新增 users / orders 表与外键');
        expect(e.changeCount).toBe(8);
      }
      const detailEntry = await f.created.rooms.historyEntry(f.branch1, 1);
      expect(detailEntry.opSummary).toBe('新增 users / orders 表与外键');
      const histHttp = await f.callHttp(
        'GET',
        `/api/projects/${f.p1Id}/history?limit=20`,
        undefined,
        f.adminCookie,
      );
      expect(histHttp.status).toBe(200);
      const httpEntries = histHttp.data.entries as {
        seq: number;
        via?: string;
        mcpTokenPrefix?: string;
        opSummary?: string;
      }[];
      const httpEntry1 = httpEntries.find((e) => e.seq === 1);
      expect(httpEntry1?.via).toBe('mcp');
      expect(httpEntry1?.mcpTokenPrefix).toBe(tokAlice.prefix);
      expect(httpEntry1?.opSummary).toBe('新增 users / orders 表与外键');

      // 审计表写入 model.mutate，包含 via='mcp' 与 mcpToken
      const mutateAudits = await f.db.query<{
        actor_kind: string;
        actor_id: string;
        data: Record<string, unknown>;
      }>("select actor_kind, actor_id, data from audit_events where action = 'model.mutate'");
      expect(mutateAudits).toHaveLength(1);
      expect(mutateAudits[0]!.actor_kind).toBe('user');
      expect(mutateAudits[0]!.actor_id).toBe(f.alice.id);
      expect(mutateAudits[0]!.data).toMatchObject({
        via: 'mcp',
        mcpToken: { id: tokAlice.id, name: tokAlice.name, prefix: tokAlice.prefix },
        projectId: f.p1Id,
        seq: 1,
        opCount: 8,
        summary: '新增 users / orders 表与外键',
      });
      expect(mutateAudits[0]!.data.ops).toHaveLength(8);

      // 4. 批内中途非法操作：第 0 步有效 createTable，第 1 步重复列名失败 -> 整批回滚，0 提交
      const badMidRes = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: 1,
        ops: [
          { name: 'createTable', args: { id: '$ref:tmp', schema: publicSchemaId, name: 'should_rollback' } },
          {
            name: 'addColumn',
            args: { table: refs.users, column: { id: '$ref:dup', name: 'id', type: 'text' } },
          },
        ],
      });
      expect(badMidRes.isError).toBe(true);
      expect(badMidRes.structuredContent?.code).toBe('invalid');
      expect(badMidRes.structuredContent?.index).toBe(1);
      expect((await f.created.rooms.model(f.branch1)).seq).toBe(1);
      expect(all((await f.created.rooms.model(f.branch1)).model, 'table').map((t) => t.name)).not.toContain(
        'should_rollback',
      );

      // 5. 人类通过 WS 修改 users.id（seq 1 -> 2），AI 用旧 baseSeq=1 修改同一列 -> 报告最早冲突的子操作，且不写 room_rejections
      const seqBeforeHuman = (await f.created.rooms.model(f.branch1)).seq;
      await f.created.rooms.message(f.branch1, peerHuman.peer, {
        t: 'op',
        op: {
          client: 'ws-admin',
          n: 1,
          name: 'renameColumn',
          args: { id: refs.u_id, name: 'uid' },
          reads: [[refs.u_id!, seqBeforeHuman]],
        },
      });
      expect((await f.created.rooms.model(f.branch1)).seq).toBe(2);

      const conflictEditRes = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: 1,
        ops: [
          {
            name: 'createTable',
            args: { id: '$ref:unrelated', schema: publicSchemaId, name: 'not_committed' },
          },
          { name: 'setComment', args: { id: refs.u_id, comment: 'stale edit' } },
        ],
      });
      expect(conflictEditRes.isError).toBe(true);
      expect(conflictEditRes.structuredContent?.code).toBe('conflict');
      expect(conflictEditRes.structuredContent?.index).toBe(1);
      expect(conflictEditRes.structuredContent?.message).toContain('已被');
      expect(conflictEditRes.structuredContent?.currentSeq).toBe(2);
      expect((await f.created.rooms.model(f.branch1)).seq).toBe(2);

      // 6. 人类通过 WS 删除 orders 表（seq 2 -> 3），AI 用 baseSeq=1 给 orders 加列 -> conflict
      await f.created.rooms.message(f.branch1, peerHuman.peer, {
        t: 'op',
        op: {
          client: 'ws-admin',
          n: 2,
          name: 'dropTable',
          args: { id: refs.orders },
          reads: [[refs.orders!, 1]],
        },
      });
      expect((await f.created.rooms.model(f.branch1)).seq).toBe(3);

      const conflictDelRes = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: 1,
        ops: [
          {
            name: 'addColumn',
            args: { table: refs.orders, column: { id: '$ref:newc', name: 'note', type: 'text' } },
          },
        ],
      });
      expect(conflictDelRes.isError).toBe(true);
      expect(conflictDelRes.structuredContent?.code).toBe('conflict');
      expect(conflictDelRes.structuredContent?.index).toBe(0);
      expect(conflictDelRes.structuredContent?.currentSeq).toBe(3);

      // 7. 无净变化（建表后又删掉）：noop，不产生提交、不记审计、不广播
      const wsBeforeNoop = peerHuman.sent.length;
      const noopRes = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: 3,
        ops: [
          { name: 'createTable', args: { id: '$ref:tmp_noop', schema: publicSchemaId, name: 'tmp_noop' } },
          { name: 'dropTable', args: { id: '$ref:tmp_noop' } },
        ],
      });
      expect(noopRes.isError).toBeFalsy();
      expect(noopRes.structuredContent).toMatchObject({ noop: true, seq: 3, opCount: 2, changed: [] });
      expect(noopRes.structuredContent?.diagnostics).toBeDefined();
      expect((await f.created.rooms.model(f.branch1)).seq).toBe(3);
      expect(peerHuman.sent.length).toBe(wsBeforeNoop);
      expect(await f.db.query("select id from audit_events where action = 'model.mutate'")).toHaveLength(1);

      // 8. batch / paste 不能经 apply_changes 直接调用
      for (const name of ['batch', 'paste']) {
        const nested = await f.callTool(tokAlice.token, 'apply_changes', {
          project: f.p1Id,
          baseSeq: 3,
          ops: [{ name, args: { ops: [{ name: 'createSchema', args: { id: '$ref:x', name: 'x' } }] } }],
        });
        expect(nested.isError).toBe(true);
        expect(nested.structuredContent).toMatchObject({ code: 'invalid', index: 0 });
      }

      // 确保冲突与中途回滚均未污染 room_rejections 表
      const rejRows = await f.db.query('select * from room_rejections where branch_id = $1', [f.branch1]);
      expect(rejRows).toEqual([]);
    },
  );

  test.skipIf(skip)(
    'list_environments 仅读平台缓存（目标库不可达仍成功且含缓存时间戳与脱敏）与 verify_migration',
    async () => {
      const f = await setupEnv();
      const tokAlice = await f.issueToken(f.alice.id, ['read', 'verify', 'write']);

      // 在 PG 项目下插入一个目标库 URL 完全不可达（端口 1 + 含高危密码）的缓存环境
      const secretUrl = 'postgres://dbadmin:UltraSecretPassword999@127.0.0.1:1/unreachable_db';
      const envId = newId();
      const checkedAt = '2026-10-01T12:00:00.000Z';
      await f.db.query(
        `insert into environments (id, project_id, name, url_enc, production, allow_same_instance,
                                 drift_status, drift_summary, last_drift_check, engine_version, engine_version_num)
       values ($1, $2, $3, $4, $5, $6, $7, $8::text::jsonb, $9, $10, $11)`,
        [
          envId,
          f.p1Id,
          'prod-unreachable',
          encrypt(secretUrl),
          true,
          false,
          'drifted',
          JSON.stringify({ extras: ['legacy_table'] }),
          checkedAt,
          'PostgreSQL 16.4',
          160004,
        ],
      );

      // list_environments 必须不连目标库、返回 source: 'platform_cache' 与缓存时间戳，且绝不泄露密码/URL
      const envsRes = await f.callTool(tokAlice.token, 'list_environments', { project: f.p1Id });
      expect(envsRes.isError).toBeFalsy();
      expect(envsRes.structuredContent?.source).toBe('platform_cache');
      const envList = envsRes.structuredContent?.environments as {
        id: string;
        name: string;
        lastDriftCheck: string | null;
        createdAt: string | null;
        drift: { status: string; checkedAt: string | null; summary: unknown };
      }[];
      expect(envList).toHaveLength(1);
      expect(envList[0]!.name).toBe('prod-unreachable');
      expect(envList[0]!.lastDriftCheck).toBeTruthy();
      expect(envList[0]!.drift.checkedAt).toBeTruthy();
      expect(envList[0]!.drift.status).toBe('drifted');
      expect(envList[0]!.createdAt).toBeTruthy();
      const rawJson = JSON.stringify(envsRes);
      expect(rawJson).not.toContain('UltraSecretPassword999');
      expect(rawJson).not.toContain('127.0.0.1:1');

      // verify_migration：p2 是 SQLite 方言项目（内置内存影子库可闭环验证，固定 schema 为 main）
      await editModel(f.created.rooms, f.db, f.p2Id, (m) => {
        const sid = all(m, 'schema')[0]?.id ?? createSchema(m, 'main');
        const tid = createTable(m, sid, 'billing_items');
        addColumn(m, tid, { name: 'id', type: 'integer', notNull: true });
      });
      const verifySqlite = await f.callTool(tokAlice.token, 'verify_migration', {
        project: f.p2Id,
        from: 'empty',
        to: 'head',
      });
      expect(verifySqlite.isError).toBeFalsy();
      expect(verifySqlite.structuredContent?.ok).toBe(true);
      expect(verifySqlite.structuredContent?.from).toBe('empty');
      expect(verifySqlite.structuredContent?.to).toBe('head');

      // verify_migration：p1 是 PG 方言项目且未配置独立影子库 → 返回 shadow_unavailable，并记录 ok: false 的 model.verify 审计
      f.restoreShadowStub();
      await addTable(f.created.rooms, f.db, f.p1Id, 'pg_orders');
      const verifyPg = await f.callTool(tokAlice.token, 'verify_migration', {
        project: f.p1Id,
        from: 'empty',
        to: 'head',
      });
      expect(verifyPg.isError).toBe(true);
      expect(verifyPg.structuredContent?.code).toBe('shadow_unavailable');

      const verifyAudits = await f.db.query<{
        actor_kind: string;
        actor_id: string;
        data: { via: string; ok: boolean };
      }>("select actor_kind, actor_id, data from audit_events where action = 'model.verify' order by at asc");
      expect(verifyAudits.length).toBeGreaterThanOrEqual(2);
      expect(verifyAudits.some((a) => a.data.via === 'mcp' && a.data.ok === true)).toBe(true);
      expect(verifyAudits.some((a) => a.data.via === 'mcp' && a.data.ok === false)).toBe(true);
    },
  );

  test.skipIf(platform !== 'sqlite')(
    'verify_migration 对 SQLite 与前置配置类 ShadowError 不消耗配额，外部验证与界面共用用户限流桶',
    async () => {
      // 1. SQLite（内存影子库）与未配置环境 / 生产禁止同实例等 preConnect ShadowError 不消耗连接配额
      const limiter = new KeyedLimiter({ limit: 2, windowMs: 60_000 });
      const f = await setupEnv({ connectionLimiter: limiter });
      f.restoreShadowStub();
      const tok = await f.issueToken(f.admin.id, ['read', 'verify'], null, 'tok-pre');
      await editModel(f.created.rooms, f.db, f.p2Id, (m) => {
        const sid = all(m, 'schema')[0]?.id ?? createSchema(m, 'main');
        const tid = createTable(m, sid, 'rate_sqlite_tbl');
        addColumn(m, tid, { name: 'id', type: 'integer', notNull: true });
      });
      await addTable(f.created.rooms, f.db, f.p1Id, 'rate_pg_tbl');

      for (let i = 0; i < 4; i++) {
        const res = await f.callTool(tok.token, 'verify_migration', {
          project: f.p2Id,
          from: 'empty',
          to: 'head',
        });
        expect(res.isError).toBeFalsy();
      }
      expect(limiter.keyCount).toBe(0);

      for (let i = 0; i < 4; i++) {
        const res = await f.callTool(tok.token, 'verify_migration', {
          project: f.p1Id,
          from: 'empty',
          to: 'head',
        });
        expect(res.isError).toBe(true);
        expect(res.structuredContent?.code).toBe('shadow_unavailable');
      }
      expect(limiter.keyCount).toBe(0);

      await f.db.query(
        `insert into environments (id, project_id, name, url_enc, production, allow_same_instance)
         values ($1, $2, $3, $4, $5, $6)`,
        [newId(), f.p1Id, 'prod-no-same', encrypt('postgres://u:p@127.0.0.1:5432/prod'), true, false],
      );
      for (let i = 0; i < 4; i++) {
        const res = await f.callTool(tok.token, 'verify_migration', {
          project: f.p1Id,
          from: 'empty',
          to: 'head',
        });
        expect(res.isError).toBe(true);
        expect(res.structuredContent?.code).toBe('shadow_unavailable');
      }
      expect(limiter.keyCount).toBe(0);

      // 2. 外部影子库验证按同一用户（跨 MCP 令牌 + 与界面 connectionLimit 共用桶）扣减配额
      const sharedLimiter = new KeyedLimiter({ limit: 2, windowMs: 60_000 });
      const fShared = await setupEnv({ connectionLimiter: sharedLimiter });
      fShared.restoreShadowStub();
      const tok1 = await fShared.issueToken(fShared.admin.id, ['read', 'verify'], null, 'tok-1');
      const tok2 = await fShared.issueToken(fShared.admin.id, ['read', 'verify'], null, 'tok-2');
      await addTable(fShared.created.rooms, fShared.db, fShared.p1Id, 'shared_rate_tbl');

      const fakeShadow: Shadow = {
        importSql: async () => {
          throw new Error('not used');
        },
        verify: async () => {
          throw new Error('not used');
        },
        // 与发布同一套验证（Issue #199）：执行冻结脚本
        verifyScripts: async () => ({
          ok: true,
          up: [],
          down: [],
          upDiff: [],
          downDiff: [],
          risks: [],
          error: null,
          engineVersion: '16.4',
        }),
        canonicalize: async () => [],
        close: async () => {},
      };
      fShared.created.shadows.forProject = async () => ({ shadow: fakeShadow, label: 'pg-shadow' });

      const r1 = await fShared.callTool(tok1.token, 'verify_migration', {
        project: fShared.p1Id,
        from: 'empty',
        to: 'head',
      });
      expect(r1.isError).toBeFalsy();

      const r2 = await fShared.callTool(tok2.token, 'verify_migration', {
        project: fShared.p1Id,
        from: 'empty',
        to: 'head',
      });
      expect(r2.isError).toBeFalsy();

      const r3 = await fShared.callTool(tok1.token, 'verify_migration', {
        project: fShared.p1Id,
        from: 'empty',
        to: 'head',
      });
      expect(r3.isError).toBe(true);
      expect(r3.structuredContent?.code).toBe('rate_limited');

      const uiCheck = await fShared.callHttp(
        'POST',
        '/api/connection-check',
        { groupId: fShared.groupId, dialect: 'pg', url: 'postgres://u:p@127.0.0.1:1/db' },
        fShared.adminCookie,
      );
      expect(uiCheck.status).toBe(429);

      // 3. 真实连库类的 ShadowUnavailableError（非 preConnect）仍消耗配额
      const errLimiter = new KeyedLimiter({ limit: 1, windowMs: 60_000 });
      const fErr = await setupEnv({ connectionLimiter: errLimiter });
      fErr.restoreShadowStub();
      const tokErr = await fErr.issueToken(fErr.admin.id, ['read', 'verify'], null, 'tok-err');
      await addTable(fErr.created.rooms, fErr.db, fErr.p1Id, 'err_rate_tbl');
      fErr.created.shadows.forProject = async () => {
        throw new ShadowUnavailableError('连接被拒绝');
      };

      const e1 = await fErr.callTool(tokErr.token, 'verify_migration', {
        project: fErr.p1Id,
        from: 'empty',
        to: 'head',
      });
      expect(e1.isError).toBe(true);
      expect(e1.structuredContent?.code).toBe('shadow_unavailable');

      const e2 = await fErr.callTool(tokErr.token, 'verify_migration', {
        project: fErr.p1Id,
        from: 'empty',
        to: 'head',
      });
      expect(e2.isError).toBe(true);
      expect(e2.structuredContent?.code).toBe('rate_limited');
    },
  );

  test.skipIf(platform !== 'sqlite')(
    'verify_migration：影子库句柄因配置变更被关闭（#154）返回可重试的 shadow_config_changed',
    async () => {
      const f = await setupEnv();
      f.restoreShadowStub();
      const tok = await f.issueToken(f.admin.id, ['read', 'verify'], null, 'tok-changed');
      await addTable(f.created.rooms, f.db, f.p1Id, 'changed_tbl');

      // 拿到的句柄在验证前已被缓存淘汰关闭（真实的 PG 影子库句柄，不会连库）
      const closed = pgShadow('postgres://u:p@127.0.0.1:1/app_dowel');
      await closed.close();
      f.created.shadows.forProject = async () => ({ shadow: closed, label: 'stale' });
      const r1 = await f.callTool(tok.token, 'verify_migration', {
        project: f.p1Id,
        from: 'empty',
        to: 'head',
      });
      expect(r1.isError).toBe(true);
      expect(r1.structuredContent).toMatchObject({
        code: 'shadow_config_changed',
        message: '影子库配置已变更，请重试',
      });

      // 选影阶段就因为配置一直在变而放弃
      f.created.shadows.forProject = async () => {
        throw new ShadowConfigChangedError();
      };
      const r2 = await f.callTool(tok.token, 'verify_migration', {
        project: f.p1Id,
        from: 'empty',
        to: 'head',
      });
      expect(r2.isError).toBe(true);
      expect(r2.structuredContent?.code).toBe('shadow_config_changed');
    },
  );

  test.skipIf(platform !== 'sqlite')(
    'verify_migration：服务正在停机（#181，Shadows.close）返回可重试的 shutting_down、退回限速且不写失败审计',
    async () => {
      const limiter = new KeyedLimiter({ limit: 1, windowMs: 60_000 });
      const f = await setupEnv({ connectionLimiter: limiter });
      f.restoreShadowStub();
      const tok = await f.issueToken(f.admin.id, ['read', 'verify'], null, 'tok-shutdown');
      await addTable(f.created.rooms, f.db, f.p1Id, 'shutdown_tbl');
      const eid = newId();
      await f.db.query(
        `insert into environments (id, project_id, name, url_enc, production, allow_same_instance)
         values ($1, $2, 'dev-shutdown', $3, false, false)`,
        [eid, f.p1Id, encrypt('postgres://u:p@127.0.0.1:1/app')],
      );

      await f.created.shadows.close();

      // 未指定 env 与指定 env 均返回可重试 shutting_down，且额度精确退回（限额 1 连续调用不触发 rate_limited）
      const r1 = await f.callTool(tok.token, 'verify_migration', {
        project: f.p1Id,
        from: 'empty',
        to: 'head',
      });
      expect(r1.isError).toBe(true);
      expect(r1.structuredContent).toMatchObject({
        code: 'shutting_down',
        message: '服务正在关闭，请稍后重试',
      });

      const r2 = await f.callTool(tok.token, 'verify_migration', {
        project: f.p1Id,
        from: 'empty',
        to: 'head',
        env: eid,
      });
      expect(r2.isError).toBe(true);
      expect(r2.structuredContent).toMatchObject({
        code: 'shutting_down',
        message: '服务正在关闭，请稍后重试',
      });

      expect(limiter.keyCount).toBe(0);
      const audits = await f.db.query<{ id: string }>(
        "select id from audit_events where action = 'model.verify' and project_id = $1",
        [f.p1Id],
      );
      expect(audits).toHaveLength(0);
    },
  );

  test.skipIf(platform !== 'sqlite')(
    'verify_migration 与发布同一把尺子（Issue #199）：按完整版本号逐组验证冻结脚本，读回不一致报 readback_mismatch；指定 env 只用它的影子库',
    async () => {
      const limiter = new KeyedLimiter({ limit: 10, windowMs: 60_000 });
      const f = await setupEnv({ connectionLimiter: limiter });
      f.restoreShadowStub();
      const tok = await f.issueToken(f.admin.id, ['read', 'verify'], null, 'tok-align');
      await addTable(f.created.rooms, f.db, f.p1Id, 'align_tbl');
      const item = {
        direction: 'up',
        object: 'public.align_tbl.id',
        property: 'type',
        modelValue: 'int',
        liveValue: 'integer',
      };
      const labels: string[] = [];
      const shadowOf = (label: string, engineVersion: string, readback: boolean): Shadow => ({
        importSql: async () => {
          throw new Error('not used');
        },
        verify: async () => {
          throw new Error('不应重新规划：应执行冻结脚本');
        },
        verifyScripts: async () => {
          labels.push(label);
          return {
            ok: !readback,
            up: [],
            down: [],
            upDiff: [],
            downDiff: [],
            risks: [],
            error: null,
            engineVersion,
            ...(readback ? { readbackTotal: 1, readbackDiff: [item as never] } : {}),
          };
        },
        canonicalize: async () => [],
        close: async () => {},
      });
      const environments = [
        { id: 'env-a', name: 'dev', engineVersion: '16.4' },
        { id: 'env-b', name: 'staging', engineVersion: '17.2' },
      ];
      f.created.shadows.forProjectEngineVersions = async () => ({
        entries: [
          {
            engineVersion: '16.4',
            envId: 'env-a',
            label: 'dev-shadow',
            shadow: shadowOf('dev', '16.4', false),
          },
          {
            engineVersion: '17.2',
            envId: 'env-b',
            label: 'staging-shadow',
            shadow: shadowOf('staging', '17.2', true),
          },
        ],
        skipped: [],
        environments,
        identical: false,
      });
      // 读回不一致和发布一样记服务端日志
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      const r = await f.callTool(tok.token, 'verify_migration', {
        project: f.p1Id,
        from: 'empty',
        to: 'head',
      });
      expect(logged).toHaveBeenCalled();
      logged.mockRestore();
      expect(r.isError).toBeFalsy();
      expect(labels).toEqual(['dev', 'staging']);
      expect(r.structuredContent).toMatchObject({
        ok: false,
        code: 'readback_mismatch',
        verifiedOn: ['16.4'],
        uncovered: [environments[1]],
        report: { ok: false, readbackTotal: 1, readbackDiff: [item] },
      });
      // 验证真的连了影子库：限速额度不退
      expect(limiter.keyCount).toBe(1);
      const audits = await f.db.query<{ data: { ok: boolean; shadow: string | null } }>(
        "select data from audit_events where action = 'model.verify' order by at desc limit 1",
      );
      expect(audits[0]!.data).toMatchObject({ ok: false, shadow: 'staging-shadow（17.2）' });

      // 指定 env：只在这个环境的影子库上验证，其余环境列为未覆盖
      await f.db.query(
        `insert into environments (id, project_id, name, url_enc, production, engine_version, engine_version_num)
         values ('env-only', $1, 'only', $2, false, '16.4', 160004)`,
        [f.p1Id, encrypt('postgres://u:p@127.0.0.1:1/app')],
      );
      f.created.shadows.forProjectEngineVersions = async () => {
        throw new Error('指定 env 时不应按版本分组选影');
      };
      const seen: (string | undefined)[] = [];
      f.created.shadows.forProject = async (_pid: string, eid?: string) => {
        seen.push(eid);
        return { label: 'only-shadow', shadow: shadowOf('only', '16.4', false) };
      };
      labels.length = 0;
      const r2 = await f.callTool(tok.token, 'verify_migration', {
        project: f.p1Id,
        from: 'empty',
        to: 'head',
        env: 'only',
      });
      expect(r2.isError).toBeFalsy();
      expect(seen).toEqual(['env-only']);
      expect(labels).toEqual(['only']);
      expect(r2.structuredContent).toMatchObject({
        ok: true,
        code: null,
        verifiedOn: ['16.4'],
        uncovered: [],
      });
    },
  );

  test.skipIf(platform !== 'sqlite')(
    'Issue #210：resolveModelRef 遇到 flush skipped(forgotten) 统一报 project_not_found / ResourceNotFound，verify_migration 遇到待规范化跳过报 normalize_pending / shadow_unavailable / shutting_down',
    async () => {
      const limiter = new KeyedLimiter({ limit: 2, windowMs: 60_000 });
      const f = await setupEnv({ connectionLimiter: limiter });
      f.restoreShadowStub();
      const tok = await f.issueToken(f.admin.id, ['read', 'verify'], null, 'tok-210');
      await editModel(f.created.rooms, f.db, f.p1Id, (m) => {
        const sid = all(m, 'schema')[0]!.id;
        const tid = createTable(m, sid, 'pending_tbl');
        addColumn(m, tid, { name: 'id', type: 'integer', notNull: true });
        addColumn(m, tid, { name: 'qty', type: 'integer', default: { expr: '(1 + 1)' } });
        addCheck(m, tid, '  qty > 0  ');
      });

      const forProjectEngineVersions = vi.spyOn(f.created.shadows, 'forProjectEngineVersions');

      // 1. flush skipped('forgotten') → get_ddl / preview_migration / verify_migration 统一返回 project_not_found，project-ddl 资源报找不到
      const mockForgotten = () =>
        vi.spyOn(f.created.refresher, 'flush').mockImplementationOnce(async (b) => {
          const { model, seq } = await f.created.rooms.model(b);
          return { kind: 'skipped', skippedReason: 'forgotten', seq, model };
        });

      mockForgotten();
      const ddlRes = await f.callTool(tok.token, 'get_ddl', { project: f.p1Id, version: 'head' });
      expect(ddlRes.isError).toBe(true);
      expect(ddlRes.structuredContent?.code).toBe('project_not_found');

      mockForgotten();
      const migRes = await f.callTool(tok.token, 'preview_migration', {
        project: f.p1Id,
        from: 'empty',
        to: 'head',
      });
      expect(migRes.isError).toBe(true);
      expect(migRes.structuredContent?.code).toBe('project_not_found');

      mockForgotten();
      const verForgotten = await f.callTool(tok.token, 'verify_migration', {
        project: f.p1Id,
        from: 'empty',
        to: 'head',
      });
      expect(verForgotten.isError).toBe(true);
      expect(verForgotten.structuredContent?.code).toBe('project_not_found');
      // 退回限速、不写审计
      expect(limiter.keyCount).toBe(0);

      mockForgotten();
      const ddlResource = await parseRpc(
        await f.mcpPost(tok.token, {
          jsonrpc: '2.0',
          id: 99,
          method: 'resources/read',
          params: { uri: 'dowel://projects/acme/orders/ddl' },
        }),
      );
      expect(ddlResource.error).toBeDefined();
      expect(ddlResource.error?.message).toContain('项目不存在');

      // 2. flush skipped('no_shadow') 且有待规范化对象 → shadow_unavailable + 退回限速，不连影子库
      vi.spyOn(f.created.refresher, 'flush').mockImplementationOnce(async (b) => {
        const { model, seq } = await f.created.rooms.model(b);
        return { kind: 'skipped', skippedReason: 'no_shadow', seq, model };
      });
      const verNoShadow = await f.callTool(tok.token, 'verify_migration', {
        project: f.p1Id,
        from: 'empty',
        to: 'head',
      });
      expect(verNoShadow.isError).toBe(true);
      expect(verNoShadow.structuredContent).toMatchObject({
        code: 'shadow_unavailable',
        pendingCount: 2,
      });
      expect(limiter.keyCount).toBe(0);
      expect(forProjectEngineVersions).not.toHaveBeenCalled();

      // 3. flush skipped('canonicalize_failed') 且有待规范化对象 → normalize_pending（带 pending 清单），不连影子库
      vi.spyOn(f.created.refresher, 'flush').mockImplementationOnce(async (b) => {
        const { model, seq } = await f.created.rooms.model(b);
        return { kind: 'skipped', skippedReason: 'canonicalize_failed', seq, model };
      });
      const verPending = await f.callTool(tok.token, 'verify_migration', {
        project: f.p1Id,
        from: 'empty',
        to: 'head',
      });
      expect(verPending.isError).toBe(true);
      expect(verPending.structuredContent).toMatchObject({
        code: 'normalize_pending',
        pendingCount: 2,
      });
      expect(forProjectEngineVersions).not.toHaveBeenCalled();

      // 4. refresher.stop() 且有待规范化对象（Shadows 仍未关闭）→ shutting_down，退回限速且不写审计
      const auditsBeforeStop = await f.db.query<{ id: string }>(
        "select id from audit_events where action = 'model.verify' and project_id = $1",
        [f.p1Id],
      );
      const limiterBeforeStop = limiter.keyCount;
      f.created.refresher.stop();
      const verStopped = await f.callTool(tok.token, 'verify_migration', {
        project: f.p1Id,
        from: 'empty',
        to: 'head',
      });
      expect(verStopped.isError).toBe(true);
      expect(verStopped.structuredContent).toMatchObject({
        code: 'shutting_down',
        message: '服务正在关闭，请稍后重试',
      });
      expect(limiter.keyCount).toBe(limiterBeforeStop);
      const auditsAfterStop = await f.db.query<{ id: string }>(
        "select id from audit_events where action = 'model.verify' and project_id = $1",
        [f.p1Id],
      );
      expect(auditsAfterStop).toHaveLength(auditsBeforeStop.length);
      expect(forProjectEngineVersions).not.toHaveBeenCalled();
    },
  );

  test.skipIf(platform !== 'sqlite')(
    'Issue #211：verify_migration 遇到 PlanError 退回限速且不写审计；混合失败（一组 preConnect、另一组连库失败）不退回限速；SQLite 不存在的 env 返回 environment_not_found',
    async () => {
      // 1. PlanError（发生在连接影子库之前）：退回限速额度，不写 model.verify 审计
      const planLimiter = new KeyedLimiter({ limit: 1, windowMs: 60_000 });
      const fPlan = await setupEnv({ connectionLimiter: planLimiter });
      fPlan.restoreShadowStub();
      const tokPlan = await fPlan.issueToken(fPlan.admin.id, ['read', 'verify'], null, 'tok-plan');
      let planTblId = '';
      let planColId = '';
      await editModel(fPlan.created.rooms, fPlan.db, fPlan.p1Id, (m) => {
        const sid = all(m, 'schema')[0]!.id;
        planTblId = createTable(m, sid, 'plan_err_tbl');
        planColId = addColumn(m, planTblId, { name: 'id', type: 'integer', notNull: true });
      });
      const v1Model = (await fPlan.created.rooms.model(fPlan.branch1)).model;
      await fPlan.db.query(
        `insert into versions (id, project_id, branch_id, seq, name, model, number, up_steps, down_steps, checksum)
         values ($1, $2, $3, 1, 'v1', $4::text::jsonb, 1, '[]'::text::jsonb, '[]'::text::jsonb, 'chk')`,
        [newId(), fPlan.p1Id, fPlan.branch1, JSON.stringify(v1Model)],
      );
      // 在 head 上把普通表改成范围分区表：plan(v1, head) 必然抛真实 PlanError（暂不支持将普通表与分区表互转）
      await editModel(fPlan.created.rooms, fPlan.db, fPlan.p1Id, (m) => {
        (m.objects[planTblId] as Table).partitionBy = {
          strategy: 'range',
          keys: [{ column: planColId, expr: null, opclass: null, collation: null }],
        };
      });
      await fPlan.created.refresher.reset(
        fPlan.branch1,
        (await fPlan.created.rooms.model(fPlan.branch1)).model,
      );
      const spyShadow = vi.spyOn(fPlan.created.shadows, 'forProjectEngineVersions');

      for (let i = 0; i < 3; i++) {
        const res = await fPlan.callTool(tokPlan.token, 'verify_migration', {
          project: fPlan.p1Id,
          from: 'v1',
          to: 'head',
        });
        expect(res.isError).toBe(true);
        expect(res.structuredContent?.code).toBe('invalid');
      }
      expect(planLimiter.keyCount).toBe(0);
      expect(spyShadow).not.toHaveBeenCalled();
      const planAudits = await fPlan.db.query<{ id: string }>(
        "select id from audit_events where action = 'model.verify' and project_id = $1",
        [fPlan.p1Id],
      );
      expect(planAudits).toHaveLength(0);

      // 2a. 混合失败（选影阶段一组 preConnect 失败，另一组连库失败）：不退回限速额度
      const mixedLimiterA = new KeyedLimiter({ limit: 1, windowMs: 60_000 });
      const fMixA = await setupEnv({ connectionLimiter: mixedLimiterA });
      fMixA.restoreShadowStub();
      const tokMixA = await fMixA.issueToken(fMixA.admin.id, ['read', 'verify'], null, 'tok-mix-a');
      await addTable(fMixA.created.rooms, fMixA.db, fMixA.p1Id, 'mix_a_tbl');
      fMixA.created.shadows.forProjectEngineVersions = async () => ({
        entries: [],
        skipped: [
          { engineVersion: '16.4', reason: '生产环境不允许使用同实例影子库', preConnect: true },
          { engineVersion: '17.2', reason: '影子库不可用：连接被拒绝', preConnect: false },
        ],
        environments: [
          { id: 'e1', name: 'prod', engineVersion: '16.4' },
          { id: 'e2', name: 'dev', engineVersion: '17.2' },
        ],
        identical: false,
      });
      const mixA1 = await fMixA.callTool(tokMixA.token, 'verify_migration', {
        project: fMixA.p1Id,
        from: 'empty',
        to: 'head',
      });
      expect(mixA1.isError).toBe(true);
      expect(mixA1.structuredContent?.code).toBe('shadow_unavailable');
      expect(mixedLimiterA.keyCount).toBe(1);
      const mixA2 = await fMixA.callTool(tokMixA.token, 'verify_migration', {
        project: fMixA.p1Id,
        from: 'empty',
        to: 'head',
      });
      expect(mixA2.isError).toBe(true);
      expect(mixA2.structuredContent?.code).toBe('rate_limited');

      // 2b. 混合失败（一组 preConnect 跳过，另一组已建连但在 verifyScripts 中失败）：同样不退回限速额度
      const mixedLimiterB = new KeyedLimiter({ limit: 1, windowMs: 60_000 });
      const fMixB = await setupEnv({ connectionLimiter: mixedLimiterB });
      fMixB.restoreShadowStub();
      const tokMixB = await fMixB.issueToken(fMixB.admin.id, ['read', 'verify'], null, 'tok-mix-b');
      await addTable(fMixB.created.rooms, fMixB.db, fMixB.p1Id, 'mix_b_tbl');
      fMixB.created.shadows.forProjectEngineVersions = async () => ({
        entries: [
          {
            engineVersion: '17.2',
            envId: 'e2',
            label: 'dev-shadow',
            shadow: {
              importSql: async () => {
                throw new Error('not used');
              },
              verify: async () => {
                throw new Error('not used');
              },
              verifyScripts: async () => {
                throw new ShadowUnavailableError('连接断开');
              },
              canonicalize: async () => [],
              close: async () => {},
            },
          },
        ],
        skipped: [{ engineVersion: '16.4', reason: '生产环境不允许使用同实例影子库', preConnect: true }],
        environments: [
          { id: 'e1', name: 'prod', engineVersion: '16.4' },
          { id: 'e2', name: 'dev', engineVersion: '17.2' },
        ],
        identical: false,
      });
      const mixB1 = await fMixB.callTool(tokMixB.token, 'verify_migration', {
        project: fMixB.p1Id,
        from: 'empty',
        to: 'head',
      });
      expect(mixB1.isError).toBe(true);
      expect(mixB1.structuredContent?.code).toBe('shadow_unavailable');
      expect(mixedLimiterB.keyCount).toBe(1);
      const mixB2 = await fMixB.callTool(tokMixB.token, 'verify_migration', {
        project: fMixB.p1Id,
        from: 'empty',
        to: 'head',
      });
      expect(mixB2.isError).toBe(true);
      expect(mixB2.structuredContent?.code).toBe('rate_limited');

      // 3. SQLite 项目指定不存在或属于其他项目的 env → environment_not_found（不静默返回 ok）
      const foreignEnvId = newId();
      await fMixA.db.query(
        `insert into environments (id, project_id, name, url_enc, production, allow_same_instance)
         values ($1, $2, 'pg-env', $3, false, false)`,
        [foreignEnvId, fMixA.p1Id, encrypt('postgres://u:p@127.0.0.1:5432/app')],
      );
      await editModel(fMixA.created.rooms, fMixA.db, fMixA.p2Id, (m) => {
        const sid = all(m, 'schema')[0]?.id ?? createSchema(m, 'main');
        const tid = createTable(m, sid, 'env_check_tbl');
        addColumn(m, tid, { name: 'id', type: 'INTEGER', notNull: true });
      });
      const sqliteMissingEnv = await fMixA.callTool(tokMixA.token, 'verify_migration', {
        project: fMixA.p2Id,
        from: 'empty',
        to: 'head',
        env: 'nonexistent-env',
      });
      expect(sqliteMissingEnv.isError).toBe(true);
      expect(sqliteMissingEnv.structuredContent?.code).toBe('environment_not_found');

      const sqliteForeignEnv = await fMixA.callTool(tokMixA.token, 'verify_migration', {
        project: fMixA.p2Id,
        from: 'empty',
        to: 'head',
        env: foreignEnvId,
      });
      expect(sqliteForeignEnv.isError).toBe(true);
      expect(sqliteForeignEnv.structuredContent?.code).toBe('environment_not_found');
    },
  );

  test.skipIf(platform !== 'sqlite')(
    'apply_changes 审计写入失败时与提交原子回滚，不广播且重试不会重复创建对象',
    async () => {
      const f = await setupEnv();
      const tokAlice = await f.issueToken(f.alice.id, ['read', 'write']);
      const { peer, sent } = makePeer(f.alice);
      await f.created.rooms.join(f.branch1, peer);

      const publicSchemaId = all((await f.created.rooms.model(f.branch1)).model, 'schema')[0]!.id;
      const ops = [
        {
          name: 'createTable',
          args: { id: '$ref:t1', schema: publicSchemaId, name: 'audit_rollback_tbl' },
        },
      ];

      await f.db.exec(`
        create trigger fail_mcp_mutate_audit
        before insert on audit_events
        when new.action = 'model.mutate'
        begin
          select raise(abort, 'simulated audit failure');
        end
      `);
      try {
        const failRes = await f.callTool(tokAlice.token, 'apply_changes', {
          project: f.p1Id,
          baseSeq: 0,
          ops,
        });
        expect(failRes.isError).toBe(true);
        expect(failRes.structuredContent?.code).toBe('internal');

        const commitsAfterFail = await f.db.query<{ seq: number }>(
          'select seq from room_commits where branch_id = $1',
          [f.branch1],
        );
        expect(commitsAfterFail).toHaveLength(0);

        const stateAfterFail = await f.created.rooms.model(f.branch1);
        expect(stateAfterFail.seq).toBe(0);
        expect(all(stateAfterFail.model, 'table').map((t) => t.name)).not.toContain('audit_rollback_tbl');

        expect(sent.filter((m) => m.t === 'commit')).toHaveLength(0);

        const auditsAfterFail = await f.db.query<{ id: string }>(
          "select id from audit_events where action = 'model.mutate'",
        );
        expect(auditsAfterFail).toHaveLength(0);
      } finally {
        await f.db.exec('drop trigger if exists fail_mcp_mutate_audit');
      }

      // 审计恢复后重试同批操作：仅提交一次、仅生成一张表、审计写入一条
      const okRes = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: 0,
        ops,
      });
      expect(okRes.isError).toBeFalsy();
      expect(okRes.structuredContent?.seq).toBe(1);

      const stateAfterRetry = await f.created.rooms.model(f.branch1);
      expect(stateAfterRetry.seq).toBe(1);
      expect(all(stateAfterRetry.model, 'table').filter((t) => t.name === 'audit_rollback_tbl')).toHaveLength(
        1,
      );

      const commitsAfterRetry = await f.db.query<{ seq: number }>(
        'select seq from room_commits where branch_id = $1',
        [f.branch1],
      );
      expect(commitsAfterRetry).toHaveLength(1);

      const auditsAfterRetry = await f.db.query<{ id: string }>(
        "select id from audit_events where action = 'model.mutate'",
      );
      expect(auditsAfterRetry).toHaveLength(1);
    },
  );

  // #90：mutator 名恰好是 Object.prototype 上的属性名时按未知 mutator 处理
  test.skipIf(skip)('list_mutators / apply_changes 把原型属性名当作未知 mutator', async () => {
    const f = await setupEnv();
    const tokAlice = await f.issueToken(f.alice.id, ['read', 'write']);
    const protoNames = ['toString', 'constructor', 'valueOf', 'hasOwnProperty', '__proto__'];

    const lm = await f.callTool(tokAlice.token, 'list_mutators', { names: [...protoNames, 'createTable'] });
    expect(lm.isError).toBeFalsy();
    expect((lm.structuredContent!.mutators as { name: string }[]).map((m) => m.name)).toEqual([
      'createTable',
    ]);
    expect(lm.structuredContent!.unknown).toEqual(protoNames);

    const publicSchemaId = all((await f.created.rooms.model(f.branch1)).model, 'schema')[0]!.id;
    for (const name of protoNames) {
      const res = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: 0,
        ops: [
          { name: 'createTable', args: { id: '$ref:t', schema: publicSchemaId, name: 'should_rollback' } },
          { name, args: {} },
        ],
      });
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({
        code: 'invalid',
        message: `未知的操作：${name}`,
        index: 1,
        currentSeq: 0,
      });
    }
    const state = await f.created.rooms.model(f.branch1);
    expect(state.seq).toBe(0);
    expect(all(state.model, 'table').map((t) => t.name)).not.toContain('should_rollback');
  });

  test.skipIf(skip)(
    'apply_changes 响应附带 diagnostics：按缓存的最低环境版本做静态兼容性检查（dryRun 与提交一致，不连目标库）',
    async () => {
      const f = await setupEnv();
      const tokAlice = await f.issueToken(f.alice.id, ['read', 'write']);
      // 两个环境：PG 15 与 PG 17（目标库不可达，确保诊断只读平台缓存）
      for (const [name, num] of [
        ['diag-15', 150004],
        ['diag-17', 170002],
      ] as const) {
        await f.db.query(
          `insert into environments (id, project_id, name, url_enc, production, allow_same_instance, engine_version_num)
           values ($1, $2, $3, $4, $5, $6, $7)`,
          [newId(), f.p1Id, name, encrypt('postgres://u:p@127.0.0.1:1/db'), false, false, num],
        );
      }
      const publicSchemaId = all((await f.created.rooms.model(f.branch1)).model, 'schema')[0]!.id;
      const ops = [
        { name: 'createTable', args: { id: '$ref:t', schema: publicSchemaId, name: 'diag_t' } },
        {
          name: 'addColumn',
          args: {
            table: '$ref:t',
            column: { id: '$ref:v', name: 'v', type: 'integer', generated: { expr: '1 + 1', stored: false } },
          },
        },
        {
          name: 'addColumn',
          args: {
            table: '$ref:t',
            column: { id: '$ref:u', name: 'u', type: 'uuid', default: { expr: 'uuidv7()' } },
          },
        },
      ];
      for (const dryRun of [true, false]) {
        const res = await f.callTool(tokAlice.token, 'apply_changes', {
          project: f.p1Id,
          baseSeq: 0,
          dryRun,
          ops,
        });
        expect(res.isError).toBeFalsy();
        const diag = res.structuredContent?.diagnostics as {
          target: string | null;
          blocksPublish: boolean;
          compatibility: {
            errors: { total: number; items: { code: string; objectId?: string; minVersion?: string }[] };
            warnings: { total: number; items: { code: string }[] };
          };
        };
        const refs = res.structuredContent?.refs as Record<string, string>;
        expect(diag.target).toBe('PG 15');
        expect(diag.compatibility.errors.total).toBe(1);
        expect(diag.compatibility.errors.items[0]).toMatchObject({
          code: 'virtual_generated',
          objectId: refs.v,
          minVersion: 'PG 18',
        });
        expect(diag.compatibility.warnings.items.map((w) => w.code)).toEqual(['uuidv7_expr']);
        // 兼容性问题不阻塞提交，也不阻塞发布判断（只有 validate 错误才算 blocksPublish）
        expect(diag.blocksPublish).toBe(false);
      }
      expect((await f.created.rooms.model(f.branch1)).seq).toBe(1);
    },
  );

  test.skipIf(skip)(
    'list_mutators 排除 paste / batch 且 apply_changes 拒绝 paste 以防止绕过批量上限',
    async () => {
      const f = await setupEnv();
      const tokAlice = await f.issueToken(f.alice.id, ['read', 'write']);

      const lmAll = await f.callTool(tokAlice.token, 'list_mutators', {});
      expect(lmAll.isError).toBeFalsy();
      const allNames = (lmAll.structuredContent!.mutators as { name: string }[]).map((m) => m.name);
      expect(allNames).not.toContain('paste');
      expect(allNames).not.toContain('batch');

      const lmFilter = await f.callTool(tokAlice.token, 'list_mutators', {
        names: ['paste', 'batch', 'createTable'],
      });
      expect(lmFilter.isError).toBeFalsy();
      expect((lmFilter.structuredContent!.mutators as { name: string }[]).map((m) => m.name)).toEqual([
        'createTable',
      ]);
      expect(lmFilter.structuredContent!.unknown).toEqual(['paste', 'batch']);

      const resList = await parseRpc(
        await f.mcpPost(tokAlice.token, {
          jsonrpc: '2.0',
          id: 90,
          method: 'resources/read',
          params: { uri: 'dowel://mutators' },
        }),
      );
      const catalog = JSON.parse(((resList.result?.contents as { text: string }[]) ?? [])[0]!.text) as {
        mutators: { name: string }[];
      };
      expect(catalog.mutators.map((m) => m.name)).not.toContain('paste');
      expect(catalog.mutators.map((m) => m.name)).not.toContain('batch');

      const publicSchemaId = all((await f.created.rooms.model(f.branch1)).model, 'schema')[0]!.id;
      for (const dryRun of [true, false]) {
        const res = await f.callTool(tokAlice.token, 'apply_changes', {
          project: f.p1Id,
          baseSeq: 0,
          dryRun,
          ops: [
            { name: 'createTable', args: { id: '$ref:t', schema: publicSchemaId, name: 'should_rollback' } },
            {
              name: 'paste',
              args: {
                ops: [
                  {
                    name: 'createTable',
                    args: { id: '$ref:p_tbl', schema: publicSchemaId, name: 'via_paste' },
                  },
                ],
              },
            },
          ],
        });
        expect(res.isError).toBe(true);
        expect(res.structuredContent).toMatchObject({
          code: 'invalid',
          index: 1,
          currentSeq: 0,
        });
        expect(res.structuredContent?.message).toContain('paste');
      }

      const state = await f.created.rooms.model(f.branch1);
      expect(state.seq).toBe(0);
      expect(all(state.model, 'table').map((t) => t.name)).toEqual([]);
      expect(await f.db.query('select * from room_rejections where branch_id = $1', [f.branch1])).toEqual([]);
      expect(await f.db.query("select id from audit_events where action = 'model.mutate'")).toEqual([]);
    },
  );
  test.skipIf(skip)(
    '复合宏：list_mutators / dowel://mutators 暴露宏在前，apply_changes 错误透传 path / mutator，审计记外层 op 名',
    async () => {
      const f = await setupEnv();
      const tokAlice = await f.issueToken(f.alice.id, ['read', 'write']);

      const lm = await f.callTool(tokAlice.token, 'list_mutators', {});
      expect(lm.isError).toBeFalsy();
      const items = lm.structuredContent!.mutators as {
        name: string;
        kind: string;
        description: string;
        argsSchema: { properties?: Record<string, unknown> };
      }[];
      expect(items.slice(0, 2).map((m) => [m.name, m.kind])).toEqual([
        ['defineTable', 'macro'],
        ['alterColumn', 'macro'],
      ]);
      expect(items.slice(2).every((m) => m.kind === 'mutator' && m.description.length > 0)).toBe(true);
      expect(items[0]!.description).toContain('addForeignKey');
      expect(Object.keys(items[0]!.argsSchema.properties ?? {})).toContain('foreignKeys');
      expect(items.map((m) => m.name)).not.toContain('batch');
      const filtered = await f.callTool(tokAlice.token, 'list_mutators', {
        names: ['alterColumn', 'createTable'],
      });
      expect((filtered.structuredContent!.mutators as { name: string }[]).map((m) => m.name)).toEqual([
        'alterColumn',
        'createTable',
      ]);

      const resList = await parseRpc(
        await f.mcpPost(tokAlice.token, {
          jsonrpc: '2.0',
          id: 91,
          method: 'resources/read',
          params: { uri: 'dowel://mutators' },
        }),
      );
      const catalog = JSON.parse(((resList.result?.contents as { text: string }[]) ?? [])[0]!.text) as {
        mutators: { name: string; kind: string }[];
      };
      expect(catalog.mutators.slice(0, 2).map((m) => m.name)).toEqual(['defineTable', 'alterColumn']);

      const ops = [
        {
          name: 'defineTable',
          args: {
            name: 'mac_users',
            columns: [
              { id: '$ref:uid', name: 'id', type: 'bigint' },
              { id: '$ref:email', name: 'email', type: 'text' },
            ],
            primaryKey: { columns: ['id'] },
          },
        },
        { name: 'alterColumn', args: { id: '$ref:email', notNull: true, comment: '邮箱' } },
      ];
      const dry = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: 0,
        dryRun: true,
        ops,
      });
      expect(dry.isError).toBeFalsy();
      expect(dry.structuredContent).toMatchObject({ dryRun: true, opCount: 6 });
      expect(await f.db.query("select id from audit_events where action = 'model.mutate'")).toEqual([]);

      const res = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: 0,
        summary: '宏建表',
        ops,
      });
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent).toMatchObject({ dryRun: false, seq: 1, opCount: 6 });
      const refs = res.structuredContent!.refs as Record<string, string>;
      expect(Object.keys(refs).sort()).toEqual(['email', 'uid']);
      const audits = await f.db.query<{ data: Record<string, unknown> }>(
        "select data from audit_events where action = 'model.mutate'",
      );
      expect(audits).toHaveLength(1);
      expect(audits[0]!.data).toMatchObject({ seq: 1, opCount: 6, ops: ['defineTable', 'alterColumn'] });

      // 再次执行同一个 alterColumn：全幂等 → noop，不提交、不审计
      const again = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: 1,
        ops: [{ name: 'alterColumn', args: { id: refs.email, notNull: true, comment: '邮箱' } }],
      });
      expect(again.isError).toBeFalsy();
      expect(again.structuredContent).toMatchObject({ noop: true, opCount: 0, seq: 1 });
      expect(await f.db.query("select id from audit_events where action = 'model.mutate'")).toHaveLength(1);

      // 错误：structuredContent 透传 code / index / path / mutator / currentSeq
      const bad = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: 1,
        ops: [
          { name: 'alterColumn', args: { id: 'email', comment: 'x' } },
          {
            name: 'defineTable',
            args: { name: 'mac_t', columns: [{ name: 'a', type: 'int' }], checks: [{ expr: 'nope > 0' }] },
          },
        ],
      });
      expect(bad.isError).toBe(true);
      expect(bad.structuredContent).toMatchObject({
        code: 'invalid',
        index: 0,
        path: 'alterColumn(email).id',
        currentSeq: 1,
      });
      expect(bad.structuredContent).not.toHaveProperty('mutator');
      const bad2 = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: 1,
        ops: [
          {
            name: 'defineTable',
            args: { name: 'mac_t', columns: [{ name: 'a', type: 'int' }], checks: [{ expr: 'nope > 0' }] },
          },
        ],
      });
      expect(bad2.structuredContent).toMatchObject({
        code: 'invalid',
        index: 0,
        path: 'defineTable(mac_t).checks[0]',
        mutator: 'addCheck',
        currentSeq: 1,
      });
      expect(
        String(bad2.structuredContent!.message).startsWith('ops[0] defineTable(mac_t).checks[0] addCheck：'),
      ).toBe(true);
      expect((await f.created.rooms.model(f.branch1)).seq).toBe(1);
    },
  );
  test.skipIf(skip)(
    'SQLite 类型说明与 apply_changes addColumn 空类型在非 STRICT / STRICT 表的行为',
    async () => {
      const f = await setupEnv();
      const tokAlice = await f.issueToken(f.alice.id, ['read', 'write']);

      const lm = await f.callTool(tokAlice.token, 'list_mutators', {
        names: ['defineTable', 'alterColumn', 'addColumn', 'setColumnType'],
      });
      expect(lm.isError).toBeFalsy();
      const mutatorList = lm.structuredContent!.mutators as { name: string; description: string }[];
      expect(mutatorList.map((m) => m.name)).toEqual([
        'defineTable',
        'alterColumn',
        'addColumn',
        'setColumnType',
      ]);
      for (const item of mutatorList) {
        expect(item.description, item.name).toContain(SQLITE_COLUMN_TYPE_NOTE);
      }

      // 在 SQLite 项目 f.p2Id 分别建非 STRICT 表与 STRICT 表
      const initRes = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p2Id,
        baseSeq: 0,
        ops: [
          {
            name: 'defineTable',
            args: { id: '$ref:loose', name: 'loose_tbl', columns: [{ name: 'id', type: 'bigint' }] },
          },
          {
            name: 'defineTable',
            args: {
              id: '$ref:strict',
              name: 'strict_tbl',
              ext: { sqlite: { strict: true } },
              columns: [{ name: 'id', type: 'INTEGER' }],
            },
          },
        ],
      });
      expect(initRes.isError).toBeFalsy();
      const refs = initRes.structuredContent!.refs as Record<string, string>;
      const seq1 = initRes.structuredContent!.seq as number;

      // 非 STRICT 表 addColumn type: "" 成功并写为 ''
      const okEmpty = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p2Id,
        baseSeq: seq1,
        ops: [
          {
            name: 'addColumn',
            args: { table: refs.loose!, column: { id: newId(), name: 'untyped', type: '' } },
          },
        ],
      });
      expect(okEmpty.isError).toBeFalsy();
      const { model } = await f.created.rooms.model(f.branch2);
      expect(all(model, 'column').find((c) => c.name === 'untyped')?.type).toBe('');

      // STRICT 表 addColumn type: "" 返回错误
      const seq2 = okEmpty.structuredContent!.seq as number;
      const badStrict = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p2Id,
        baseSeq: seq2,
        ops: [
          {
            name: 'addColumn',
            args: { table: refs.strict!, column: { id: newId(), name: 'untyped', type: '' } },
          },
        ],
      });
      expect(badStrict.isError).toBe(true);
      expect(badStrict.structuredContent?.message).toEqual(expect.stringContaining('STRICT'));
    },
  );
  test.skipIf(skip)(
    'manage_sections：scope / 角色鉴权、6 种动作与 $ref、错误码、坐标拒绝、审计与 noop / dryRun',
    async () => {
      const f = await setupEnv();
      await addTable(f.created.rooms, f.db, f.p1Id, 'orders');
      await addTable(f.created.rooms, f.db, f.p1Id, 'items');
      await addTable(f.created.rooms, f.db, f.p1Id, 'users');
      const { model, seq } = await f.created.rooms.model(f.branch1);
      const idOf = (name: string) => all(model, 'table').find((t) => t.name === name)!.id;
      const [orders, items, users] = [idOf('orders'), idOf('items'), idOf('users')];
      const tokRead = await f.issueToken(f.alice.id, ['read']);
      const tokAlice = await f.issueToken(f.alice.id, ['read', 'write']);
      const tokBob = await f.issueToken(f.bob.id, ['read', 'write']);
      const peer = makePeer(f.alice);
      await f.created.rooms.join(f.branch1, peer.peer);

      // tools/list：write scope 可见，annotations 与 apply_changes 同为破坏性写入
      const list = await parseRpc(
        await f.mcpPost(tokAlice.token, { jsonrpc: '2.0', id: 70, method: 'tools/list', params: {} }),
      );
      const tool = (list.result!.tools as { name: string; annotations: Record<string, boolean> }[]).find(
        (t) => t.name === 'manage_sections',
      );
      expect(tool?.annotations).toEqual({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      });

      const deniedScope = await f.callTool(tokRead.token, 'manage_sections', {
        project: f.p1Id,
        actions: [{ action: 'create', name: 'x' }],
      });
      expect(deniedScope.structuredContent?.code).toBe('scope_required');
      const deniedRole = await f.callTool(tokBob.token, 'manage_sections', {
        project: f.p1Id,
        actions: [{ action: 'create', name: 'x' }],
      });
      expect(deniedRole.structuredContent?.code).toBe('forbidden');

      // 坐标 / 未知字段一律 invalid_arguments
      for (const action of [
        { action: 'create', name: 'x', x: 1, y: 2 },
        { action: 'add_tables', section: 'sec-x', tables: [orders], positions: { [orders]: { x: 1, y: 1 } } },
        { action: 'rename', section: 'sec-x', name: 'n', width: 100, height: 50 },
      ]) {
        const res = await f.callTool(tokAlice.token, 'manage_sections', {
          project: f.p1Id,
          actions: [action],
        });
        expect(res.structuredContent?.code, JSON.stringify(action)).toBe('invalid_arguments');
      }

      // 6 种动作 + $ref（同批创建后引用）
      const created = await f.callTool(tokAlice.token, 'manage_sections', {
        project: 'acme/orders',
        actions: [
          { action: 'create', ref: 'sales', name: '销售', tables: [orders, items] },
          { action: 'create', ref: 'crm', name: '客户', color: 'peer-5' },
          { action: 'add_tables', section: '$ref:crm', tables: [users, items] },
          { action: 'rename', section: '$ref:sales', name: '订单中心' },
          { action: 'recolor', section: '$ref:sales', color: 'peer-7' },
        ],
      });
      expect(created.isError).toBeFalsy();
      const refs = created.structuredContent?.refs as Record<string, string>;
      expect(refs.sales).toMatch(SECTION_ID_RE);
      expect(refs.crm).toMatch(SECTION_ID_RE);
      expect(created.structuredContent).toMatchObject({
        dryRun: false,
        sectionsVer: 1,
        moved: [{ tableId: items, from: refs.sales, to: refs.crm }],
        sections: [
          { id: refs.sales, name: '订单中心', color: 'peer-7', tables: [orders] },
          { id: refs.crm, name: '客户', color: 'peer-5', tables: [users, items] },
        ],
      });
      expect(created.structuredContent?.noop).toBeUndefined();
      // 纯布局层：不产生画布修改历史 / seq；在线 peer 实时收到
      expect((await f.created.rooms.model(f.branch1)).seq).toBe(seq);
      expect(peer.sent.at(-1)).toEqual({
        t: 'sections',
        sections: created.structuredContent?.sections as CanvasSection[],
      });

      const removed = await f.callTool(tokAlice.token, 'manage_sections', {
        project: f.p1Id,
        actions: [
          { action: 'remove_tables', section: refs.crm, tables: [users] },
          { action: 'delete', section: refs.sales },
        ],
      });
      expect(removed.structuredContent).toMatchObject({
        sectionsVer: 2,
        sections: [{ id: refs.crm, tables: [items] }],
      });

      // 错误码与 index
      const errCases: [Record<string, unknown>[], Record<string, unknown>][] = [
        [[{ action: 'rename', section: 'sec-missing', name: 'n' }], { code: 'section_not_found', index: 0 }],
        [
          [
            { action: 'create', ref: 'a', name: 'A' },
            { action: 'delete', section: '$ref:undefined_alias' },
          ],
          { code: 'section_not_found', index: 1 },
        ],
        [
          [{ action: 'add_tables', section: refs.crm, tables: [orders, 'no-such-table'] }],
          { code: 'table_not_found', index: 0, tableIds: ['no-such-table'] },
        ],
        [
          [
            { action: 'create', ref: 'dup', name: 'A' },
            { action: 'create', ref: 'dup', name: 'B' },
          ],
          { code: 'invalid', index: 1 },
        ],
      ];
      for (const [actions, expected] of errCases) {
        const res = await f.callTool(tokAlice.token, 'manage_sections', { project: f.p1Id, actions });
        expect(res.isError, JSON.stringify(actions)).toBe(true);
        expect(res.structuredContent).toMatchObject(expected);
      }

      // noop 与 dryRun：不写库、不记审计
      const noop = await f.callTool(tokAlice.token, 'manage_sections', {
        project: f.p1Id,
        actions: [{ action: 'remove_tables', section: refs.crm, tables: [users] }],
      });
      expect(noop.structuredContent).toMatchObject({ noop: true, sectionsVer: 2 });
      const dry = await f.callTool(tokAlice.token, 'manage_sections', {
        project: f.p1Id,
        dryRun: true,
        actions: [{ action: 'create', ref: 'preview', name: '预演' }],
      });
      expect(dry.structuredContent).toMatchObject({ dryRun: true, sectionsVer: 3 });
      expect((dry.structuredContent!.sections as CanvasSection[]).map((x) => x.name)).toEqual([
        '客户',
        '预演',
      ]);
      const [b] = await f.db.query<{ sections: CanvasSection[]; sections_ver: number | string }>(
        'select sections, sections_ver from branches where id = $1',
        [f.branch1],
      );
      expect(Number(b!.sections_ver)).toBe(2);
      expect(b!.sections.map((x) => x.id)).toEqual([refs.crm]);

      // 审计：仅两次真实提交各 1 条（via: 'mcp'），dryRun / noop / 失败不记
      const auditRows = await f.db.query<{ actor_id: string; data: Record<string, unknown> | string }>(
        "select actor_id, data from audit_events where action = 'sections.update'",
      );
      expect(auditRows).toHaveLength(2);
      expect(auditRows.every((row) => row.actor_id === f.alice.id)).toBe(true);
      const datas = auditRows
        .map(
          (row) =>
            (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) as Record<string, unknown>,
        )
        .sort((a, b) => Number(a.sectionsVer) - Number(b.sectionsVer));
      expect(datas[0]).toMatchObject({
        via: 'mcp',
        mcpToken: { id: tokAlice.id, name: tokAlice.name },
        projectId: f.p1Id,
        sectionsVer: 1,
        opCount: 5,
        actions: ['create', 'create', 'add_tables', 'rename', 'recolor'],
        created: 2,
        deleted: 0,
        moved: 1,
      });
      expect(datas[1]).toMatchObject({ sectionsVer: 2, opCount: 2, created: 0, deleted: 1, moved: 0 });
      expect(await f.db.query("select id from audit_events where action = 'model.mutate'")).toEqual([]);
    },
  );

  test.skipIf(skip)('manage_sections：审计写入失败时整次板块写入原子回滚', async () => {
    const f = await setupEnv();
    const tokAlice = await f.issueToken(f.alice.id, ['read', 'write']);
    await f.db.query('alter table audit_events rename to audit_events_off');
    let res: ToolCallEnvelope;
    try {
      res = await f.callTool(tokAlice.token, 'manage_sections', {
        project: f.p1Id,
        actions: [{ action: 'create', name: '会回滚' }],
      });
    } finally {
      await f.db.query('alter table audit_events_off rename to audit_events');
    }
    expect(res.isError).toBe(true);
    expect(res.structuredContent?.code).toBe('internal');
    const [b] = await f.db.query<{ sections: CanvasSection[]; sections_ver: number | string }>(
      'select sections, sections_ver from branches where id = $1',
      [f.branch1],
    );
    expect(b!.sections).toEqual([]);
    expect(Number(b!.sections_ver)).toBe(0);
    expect((await f.created.rooms.canvasState(f.branch1)).sections).toEqual([]);
  });

  test.skipIf(skip)(
    'get_model 全分支附带 sections / sectionId / capabilities / target（只读平台缓存，环境 URL 不可达也成功）',
    async () => {
      const f = await setupEnv();
      const tokAlice = await f.issueToken(f.alice.id, ['read', 'write']);
      let parent = '';
      let child = '';
      let loose = '';
      let ghostless = '';
      await editModel(f.created.rooms, f.db, f.p1Id, (m) => {
        const schema = all(m, 'schema').find((x) => x.name === 'public')?.id ?? createSchema(m, 'public');
        parent = createTable(m, schema, 'events');
        const p = m.objects[parent]!;
        if (p.kind === 'table') p.partitionBy = 'RANGE (id)';
        child = createTable(m, schema, 'events_2026');
        const c = m.objects[child]!;
        if (c.kind === 'table') c.partitionOf = { parent, bound: 'DEFAULT' };
        loose = createTable(m, schema, 'loose');
        ghostless = createTable(m, schema, 'to_drop');
      });
      const created = await f.callTool(tokAlice.token, 'manage_sections', {
        project: f.p1Id,
        actions: [
          { action: 'create', ref: 'ev', name: '事件', color: 'peer-2', tables: [parent, ghostless] },
        ],
      });
      const secId = (created.structuredContent!.refs as Record<string, string>).ev;
      // 删表后板块里留下孤儿 ID：get_model 只展示存活的顶层表
      await editModel(f.created.rooms, f.db, f.p1Id, (m) => {
        delete m.objects[ghostless];
      });

      // 无环境：target 全为 null
      const none = await f.callTool(tokAlice.token, 'get_model', { project: f.p1Id });
      expect(none.structuredContent).toMatchObject({
        dialect: 'pg',
        capabilities: getDialect('pg').capabilities,
        target: {
          label: null,
          features: null,
          source: 'platform_cache',
          environments: { total: 0, withCachedVersion: 0 },
        },
      });

      // 环境 URL 指向不可达地址：只读平台缓存的数值版本，绝不连目标库
      for (const [name, num] of [
        ['ctx-16', 160004],
        ['ctx-17', 170002],
        ['ctx-unknown', null],
      ] as const) {
        await f.db.query(
          `insert into environments (id, project_id, name, url_enc, production, allow_same_instance, engine_version_num)
           values ($1, $2, $3, $4, $5, $6, $7)`,
          [newId(), f.p1Id, name, encrypt('postgres://u:p@127.0.0.1:1/unreachable'), false, false, num],
        );
      }

      const summary = await f.callTool(tokAlice.token, 'get_model', { project: f.p1Id });
      expect(summary.isError).toBeFalsy();
      const sc = summary.structuredContent!;
      expect(sc.dialect).toBe('pg');
      expect(sc.capabilities).toEqual(getDialect('pg').capabilities);
      expect(sc.target).toMatchObject({
        label: 'PG 16',
        source: 'platform_cache',
        environments: { total: 3, withCachedVersion: 2 },
      });
      expect((sc.target as { features: Record<string, boolean> }).features).toMatchObject({
        nullsNotDistinct: true,
        virtualGenerated: false,
      });
      expect(sc.sections).toEqual([{ id: secId, name: '事件', color: 'peer-2', tableCount: 1 }]);
      const sectionIdOf = (name: string) =>
        (sc.tables as { name: string; sectionId: string | null }[]).find((t) => t.name === name)?.sectionId;
      expect(sectionIdOf('events')).toBe(secId);
      expect(sectionIdOf('events_2026')).toBe(secId);
      expect(sectionIdOf('loose')).toBeNull();
      expect(loose).not.toBe('');

      // 与 apply_changes.diagnostics.target 完全一致
      const dry = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: sc.seq as number,
        dryRun: true,
        ops: [{ name: 'createSchema', args: { id: '$ref:s', name: 'ctx_s' } }],
      });
      expect((dry.structuredContent!.diagnostics as { target: string }).target).toBe('PG 16');

      // full：sections 带存活表列表，objects 仍是纯 IR 对象
      const full = await f.callTool(tokAlice.token, 'get_model', { project: f.p1Id, detail: 'full' });
      expect(full.structuredContent).toMatchObject({
        truncated: false,
        target: { label: 'PG 16' },
        capabilities: getDialect('pg').capabilities,
        sections: [{ id: secId, name: '事件', color: 'peer-2', tables: [parent] }],
      });
      const objects = full.structuredContent?.objects as Record<string, Record<string, unknown>>;
      expect(objects[parent]).not.toHaveProperty('sectionId');
      expect(Object.values(objects).some((o) => o.kind === 'section')).toBe(false);

      // schema 过滤不存在：sections 为空数组，但上下文字段仍在
      const missing = await f.callTool(tokAlice.token, 'get_model', { project: f.p1Id, schema: 'nope' });
      expect(missing.structuredContent).toMatchObject({
        sections: [],
        target: { label: 'PG 16' },
        capabilities: getDialect('pg').capabilities,
      });

      // truncated（> 200 表且未过滤 schema）：sections 为摘要，表摘要带 sectionId；SQLite 项目 target 为 null
      let firstBig = '';
      await editModel(f.created.rooms, f.db, f.p2Id, (m) => {
        const schemaId = all(m, 'schema')[0]?.id ?? createSchema(m, 'main');
        for (let i = 0; i < 205; i++) {
          const tid = createTable(m, schemaId, `big_${i}`);
          if (i === 0) firstBig = tid;
        }
      });
      await f.callTool(tokAlice.token, 'manage_sections', {
        project: f.p2Id,
        actions: [{ action: 'create', ref: 'big', name: '大', tables: [firstBig] }],
      });
      const truncated = await f.callTool(tokAlice.token, 'get_model', { project: f.p2Id, detail: 'full' });
      expect(truncated.structuredContent).toMatchObject({
        truncated: true,
        dialect: 'sqlite',
        capabilities: getDialect('sqlite').capabilities,
        target: { label: null, features: null, source: 'platform_cache' },
      });
      expect((truncated.structuredContent!.sections as { tableCount: number }[])[0]!.tableCount).toBe(1);
      expect(
        (truncated.structuredContent!.tables as { id: string; sectionId: string | null }[]).find(
          (t) => t.id === firstBig,
        )?.sectionId,
      ).toMatch(SECTION_ID_RE);

      // 资源模板同样附带
      const resModel = await parseRpc(
        await f.mcpPost(tokAlice.token, {
          jsonrpc: '2.0',
          id: 71,
          method: 'resources/read',
          params: { uri: 'dowel://projects/acme/orders/model' },
        }),
      );
      const resData = JSON.parse(((resModel.result?.contents as { text: string }[]) ?? [])[0]!.text) as {
        sections: unknown[];
        target: { label: string | null };
        capabilities: unknown;
      };
      expect(resData.sections).toEqual([{ id: secId, name: '事件', color: 'peer-2', tableCount: 1 }]);
      expect(resData.target.label).toBe('PG 16');
      expect(resData.capabilities).toEqual(getDialect('pg').capabilities);
    },
  );

  // ───── ADR 0015 第 6 节（A5）：只读对象上下文、只读画布历史与 MCP Prompts ─────

  /** p1（pg 方言）：跨 schema 分区、枚举 / 序列 / 扩展、schema 级与表级不透明对象、超大函数 DDL */
  const seedContextModel = async (f: Awaited<ReturnType<typeof setupEnv>>) => {
    const ids = {
      publicId: '',
      auditId: newId(),
      bulkId: newId(),
      orders: newId(),
      ordersIdCol: newId(),
      ordersEmailCol: newId(),
      ordersStatusCol: newId(),
      events: newId(),
      eventsAtCol: newId(),
      evChild: newId(),
      evChildAtCol: newId(),
      notes: newId(),
      notesBodyCol: newId(),
      orderStatus: newId(),
      orderSeq: newId(),
      citext: newId(),
      pgcrypto: newId(),
      orderView: newId(),
      trgOrders: newId(),
      trgChild: newId(),
      fnA: newId(),
      fnB: newId(),
    };
    await editModel(f.created.rooms, f.db, f.p1Id, (m) => {
      ids.publicId = all(m, 'schema').find((s) => s.name === 'public')?.id ?? createSchema(m, 'public');
      m.objects[ids.auditId] = { id: ids.auditId, kind: 'schema', name: 'audit', comment: null };
      m.objects[ids.bulkId] = { id: ids.bulkId, kind: 'schema', name: 'bulk', comment: null };
      m.objects[ids.orderStatus] = {
        id: ids.orderStatus,
        kind: 'enum',
        parent: ids.publicId,
        name: 'order_status',
        values: ['new', 'paid'],
        comment: '订单状态',
      };
      m.objects[ids.orderSeq] = {
        id: ids.orderSeq,
        kind: 'sequence',
        parent: ids.publicId,
        name: 'order_seq',
        nameMode: 'explicit',
        ownedBy: ids.ordersIdCol,
        options: {
          type: 'bigint',
          increment: '1',
          min: null,
          max: null,
          start: null,
          cache: '1',
          cycle: false,
        },
        comment: null,
      };
      m.objects[ids.citext] = {
        id: ids.citext,
        kind: 'extension',
        parent: ids.publicId,
        name: 'citext',
        version: null,
        comment: null,
      };
      m.objects[ids.pgcrypto] = {
        id: ids.pgcrypto,
        kind: 'extension',
        parent: ids.auditId,
        name: 'pgcrypto',
        version: null,
        comment: '加密函数',
      };
      const table = (id: string, parent: string, name: string, extra: Record<string, unknown> = {}) => {
        m.objects[id] = {
          id,
          kind: 'table',
          parent,
          name,
          partitionBy: null,
          partitionOf: null,
          comment: null,
          ...extra,
        } as Table;
      };
      table(ids.orders, ids.publicId, 'orders', { comment: '客户订单' });
      table(ids.events, ids.publicId, 'events', {
        partitionBy: {
          strategy: 'range',
          keys: [{ column: ids.eventsAtCol, expr: null, opclass: null, collation: null }],
        },
      });
      // 跨 schema 的分区子表：名字不含 events，只能经父表连带保留 / 继承板块
      table(ids.evChild, ids.auditId, 'ev_p2026', {
        partitionOf: { parent: ids.events, bound: "FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')" },
      });
      table(ids.notes, ids.publicId, 'notes');
      addColumn(m, ids.orders, {
        id: ids.ordersIdCol,
        name: 'id',
        type: 'bigint',
        notNull: true,
        default: { nextval: ids.orderSeq },
      });
      addColumn(m, ids.orders, { id: ids.ordersEmailCol, name: 'customer_email', type: 'text' });
      addColumn(m, ids.orders, {
        id: ids.ordersStatusCol,
        name: 'status',
        type: '',
        typeRef: ids.orderStatus,
      });
      addColumn(m, ids.events, { id: ids.eventsAtCol, name: 'at', type: 'timestamp with time zone' });
      // 分区子表不能直接 addColumn：按父表的列复制一份
      m.objects[ids.evChildAtCol] = {
        ...(m.objects[ids.eventsAtCol] as Column),
        id: ids.evChildAtCol,
        parent: ids.evChild,
      };
      addColumn(m, ids.notes, { id: ids.notesBodyCol, name: 'body', type: 'text' });
      const opaque = (
        id: string,
        objType: Opaque['objType'],
        parent: string,
        name: string,
        ddl: string[],
        deps: string[] = [],
      ) => {
        m.objects[id] = {
          id,
          kind: 'opaque',
          objType,
          parent,
          name,
          ddl,
          drop: `DROP ${objType} ${name}`,
          deps,
          order: 0,
          comment: null,
        };
      };
      opaque(
        ids.orderView,
        'view',
        ids.publicId,
        'order_view',
        ['CREATE VIEW public.order_view AS SELECT id FROM public.orders'],
        [ids.orders, ids.ordersIdCol],
      );
      opaque(ids.trgOrders, 'trigger', ids.orders, 'trg_orders', [
        'CREATE TRIGGER trg_orders BEFORE INSERT ON public.orders FOR EACH ROW EXECUTE FUNCTION f()',
      ]);
      opaque(ids.trgChild, 'trigger', ids.evChild, 'trg_ev', [
        'CREATE TRIGGER trg_ev BEFORE INSERT ON audit.ev_p2026 FOR EACH ROW EXECUTE FUNCTION f()',
      ]);
      const bigBody = `SELECT ${'1 + '.repeat(30_000)}1`;
      opaque(ids.fnA, 'function', ids.bulkId, 'fn_a()', [`CREATE FUNCTION bulk.fn_a() AS $$ ${bigBody} $$`]);
      opaque(ids.fnB, 'function', ids.bulkId, 'fn_b()', [`CREATE FUNCTION bulk.fn_b() AS $$ ${bigBody} $$`]);
    });
    return ids;
  };

  test.skipIf(skip)(
    'get_model 过滤（schema / section / $none / q / diagnostics）与 opaque / extension 回归、get_objects、get_table 上下文',
    async () => {
      const f = await setupEnv();
      const ids = await seedContextModel(f);
      const tokWrite = await f.issueToken(f.alice.id, ['read', 'write']);
      const tokRead = await f.issueToken(f.bob.id, ['read']);
      const peer = makePeer(f.alice);
      await f.created.rooms.join(f.branch1, peer.peer);

      // 板块：Sales（orders + events，分区子表随父表）、两个大小写不同的同名板块
      const secRes = await f.callTool(tokWrite.token, 'manage_sections', {
        project: f.p1Id,
        actions: [
          { action: 'create', ref: 'sales', name: 'Sales', tables: [ids.orders, ids.events] },
          { action: 'create', ref: 'd1', name: 'Dup' },
          { action: 'create', ref: 'd2', name: 'dup' },
        ],
      });
      expect(secRes.isError).toBeFalsy();
      const refs = secRes.structuredContent!.refs as Record<string, string>;
      const salesId = refs.sales!;

      type TableSummary = { id: string; name: string; sectionId: string | null; matchedColumns?: string[] };
      type OpaqueSummary = {
        id: string;
        schemaId: string;
        schema: string;
        parentKind: string;
        tableId: string | null;
        table: string | null;
      };
      const getModel = async (args: Record<string, unknown>) => {
        const res = await f.callTool(tokRead.token, 'get_model', { project: f.p1Id, ...args });
        return res;
      };
      const names = (items: unknown) => (items as { name: string }[]).map((t) => t.name).sort();

      // 向后兼容：不传新参数时没有 filter / diagnostics 字段
      const plain = await getModel({});
      expect(plain.isError).toBeFalsy();
      const plainData = plain.structuredContent!;
      expect(plainData).not.toHaveProperty('filter');
      expect(plainData).not.toHaveProperty('diagnostics');
      expect(names(plainData.tables)).toEqual(['ev_p2026', 'events', 'notes', 'orders']);
      const plainOpaques = plainData.opaques as OpaqueSummary[];
      // 缺陷 1：表级 opaque 的 schemaId 是所在表的 schema，不再错填成表 ID
      expect(plainOpaques.find((o) => o.id === ids.trgOrders)).toMatchObject({
        schemaId: ids.publicId,
        schema: 'public',
        parentKind: 'table',
        tableId: ids.orders,
        table: 'orders',
      });
      expect(plainOpaques.find((o) => o.id === ids.orderView)).toMatchObject({
        schemaId: ids.publicId,
        parentKind: 'schema',
        tableId: null,
        table: null,
      });
      expect((plainData.enums as { id: string; values: string[]; valueCount: number }[])[0]).toMatchObject({
        id: ids.orderStatus,
        values: ['new', 'paid'],
        valueCount: 2,
        comment: '订单状态',
      });
      expect((plainData.sequences as Record<string, unknown>[])[0]).toMatchObject({
        id: ids.orderSeq,
        nameMode: 'explicit',
        ownedBy: ids.ordersIdCol,
        options: { type: 'bigint' },
      });
      expect(
        (plainData.extensions as { name: string; schema: string; schemaId: string }[]).find(
          (x) => x.name === 'pgcrypto',
        ),
      ).toMatchObject({ schemaId: ids.auditId, schema: 'audit', comment: '加密函数' });
      const plainTables = plainData.tables as TableSummary[];
      expect(plainTables.find((t) => t.name === 'ev_p2026')!.sectionId).toBe(salesId);

      // 缺陷 1 + 2 + 跨 schema 板块继承：按 schema 过滤不丢表级 opaque 与 extension
      const audit = (await getModel({ schema: 'audit' })).structuredContent!;
      expect(names(audit.tables)).toEqual(['ev_p2026']);
      expect((audit.tables as TableSummary[])[0]!.sectionId).toBe(salesId);
      expect((audit.opaques as OpaqueSummary[]).map((o) => o.id)).toEqual([ids.trgChild]);
      expect((audit.opaques as OpaqueSummary[])[0]).toMatchObject({
        schemaId: ids.auditId,
        schema: 'audit',
        tableId: ids.evChild,
        table: 'ev_p2026',
      });
      expect(names(audit.extensions)).toEqual(['pgcrypto']);
      const pub = (await getModel({ schema: 'public' })).structuredContent!;
      expect(names(pub.extensions)).toEqual(['citext']);
      expect((pub.opaques as OpaqueSummary[]).map((o) => o.id).sort()).toEqual(
        [ids.orderView, ids.trgOrders].sort(),
      );

      // q：列名命中带 matchedColumns；顶层分区父表命中时连带保留分区子表
      const qEmail = (await getModel({ q: 'EMAIL' })).structuredContent!;
      expect(qEmail.filter).toEqual({ schema: null, section: null, q: 'EMAIL' });
      expect((qEmail.tables as TableSummary[]).map((t) => [t.name, t.matchedColumns])).toEqual([
        ['orders', ['customer_email']],
      ]);
      expect((qEmail.counts as { tables: number }).tables).toBe(1);
      const qEvents = (await getModel({ q: 'events' })).structuredContent!;
      expect(names(qEvents.tables)).toEqual(['ev_p2026', 'events']);
      const qOrder = (await getModel({ q: 'order' })).structuredContent!;
      expect(names(qOrder.enums)).toEqual(['order_status']);
      expect(names(qOrder.sequences)).toEqual(['order_seq']);
      // 表级 opaque 也按 schema.table.name 匹配
      expect(names(qOrder.opaques)).toEqual(['order_view', 'trg_orders']);

      // section：大小写不敏感唯一名称；summary 不返回无关 schema 级对象，只保留命中表上的表级 opaque
      const sales = (await getModel({ section: 'sales' })).structuredContent!;
      expect(sales.filter).toEqual({ schema: null, section: salesId, q: null });
      expect(names(sales.tables)).toEqual(['ev_p2026', 'events', 'orders']);
      expect(sales.enums).toEqual([]);
      expect(sales.sequences).toEqual([]);
      expect(sales.extensions).toEqual([]);
      expect((sales.opaques as OpaqueSummary[]).map((o) => o.id).sort()).toEqual(
        [ids.trgOrders, ids.trgChild].sort(),
      );
      expect((sales.sections as { id: string }[]).map((s) => s.id)).toEqual([salesId]);
      // 精确板块 ID + full：自动保留被列引用的枚举 / 序列，200 表上限豁免
      const salesFull = (await getModel({ section: salesId, detail: 'full' })).structuredContent!;
      expect(salesFull.truncated).toBe(false);
      const fullObjs = salesFull.objects as Record<string, { kind: string }>;
      expect(fullObjs[ids.orderStatus]?.kind).toBe('enum');
      expect(fullObjs[ids.orderSeq]?.kind).toBe('sequence');
      expect(fullObjs[ids.citext]).toBeUndefined();
      expect(fullObjs[ids.orderView]).toBeUndefined();
      expect(fullObjs[ids.trgOrders]?.kind).toBe('opaque');
      expect(fullObjs[ids.notes]).toBeUndefined();
      // $none：未分配板块的表；sections 为空
      const none = (await getModel({ section: '$none' })).structuredContent!;
      expect(names(none.tables)).toEqual(['notes']);
      expect(none.sections).toEqual([]);
      expect(none.filter).toEqual({ schema: null, section: '$none', q: null });
      // 三者取交集
      const inter = (await getModel({ section: 'Sales', schema: 'audit', q: 'ev' })).structuredContent!;
      expect(names(inter.tables)).toEqual(['ev_p2026']);
      // 同名板块歧义 / 不存在
      const ambiguous = await getModel({ section: 'DUP' });
      expect(ambiguous.isError).toBe(true);
      expect(ambiguous.structuredContent?.code).toBe('invalid_arguments');
      expect(ambiguous.structuredContent?.message as string).toContain(refs.d1!);
      expect(ambiguous.structuredContent?.message as string).toContain(refs.d2!);
      const noSection = await getModel({ section: 'nope' });
      expect(noSection.structuredContent?.code).toBe('section_not_found');

      // diagnostics：只读平台库缓存，绝不连影子库 / 目标库（与不带 diagnostics 的读取相比不多任何影子库调用）
      const shadowSpy = vi.spyOn(f.created.shadows, 'forProject');
      await getModel({});
      const baseCalls = shadowSpy.mock.calls.length;
      const withDiag = (await getModel({ diagnostics: true })).structuredContent!;
      expect(withDiag).toHaveProperty('diagnostics');
      expect(withDiag.diagnostics ?? withDiag.diagnosticsError).toBeTruthy();
      expect(shadowSpy.mock.calls.length - baseCalls).toBe(baseCalls);
      shadowSpy.mockRestore();

      // ───── get_objects ─────
      const flushSpy = vi.spyOn(f.created.refresher, 'flush');
      const getObjects = (args: Record<string, unknown>) =>
        f.callTool(tokRead.token, 'get_objects', { project: f.p1Id, ...args });
      expect((await getObjects({})).structuredContent?.code).toBe('invalid_arguments');
      expect((await getObjects({ kind: 'enum', objType: 'view' })).structuredContent?.code).toBe(
        'invalid_arguments',
      );
      expect((await getObjects({ kind: 'enum', extra: 1 })).structuredContent?.code).toBe(
        'invalid_arguments',
      );
      expect(flushSpy).not.toHaveBeenCalled();

      type ObjOut = {
        id: string;
        kind: string;
        name: string;
        ver: number;
        schema: string | null;
        ddl?: string[];
        ddlOmitted?: boolean;
        parentKind?: string;
        tableId?: string | null;
        table?: string | null;
        deps?: { id: string; kind: string | null; name: string | null }[];
      };
      const byIds = (
        await getObjects({ ids: [ids.orderView, ids.trgOrders, 'no-such-id', ids.orders, ids.orderView] })
      ).structuredContent!;
      expect(flushSpy).toHaveBeenCalledWith(f.branch1);
      expect((byIds.objects as ObjOut[]).map((o) => o.id)).toEqual([ids.orderView, ids.trgOrders]);
      expect(byIds.missing).toEqual(['no-such-id', ids.orders]);
      const view = (byIds.objects as ObjOut[])[0]!;
      expect(view).toMatchObject({ kind: 'opaque', schema: 'public', parentKind: 'schema', tableId: null });
      expect(view.ddl).toEqual(['CREATE VIEW public.order_view AS SELECT id FROM public.orders']);
      expect(view.deps).toEqual([
        { id: ids.orders, kind: 'table', name: 'public.orders' },
        { id: ids.ordersIdCol, kind: 'column', name: 'public.orders.id' },
      ]);
      expect(typeof view.ver).toBe('number');
      expect((byIds.objects as ObjOut[])[1]).toMatchObject({
        parentKind: 'table',
        tableId: ids.orders,
        table: 'orders',
        schema: 'public',
      });

      const enumsOut = (await getObjects({ kind: 'enum' })).structuredContent!;
      expect(enumsOut).toMatchObject({ total: 1, nextOffset: null, truncated: false });
      expect((enumsOut.objects as (ObjOut & { values: string[] })[])[0]!.values).toEqual(['new', 'paid']);
      const triggers = (await getObjects({ objType: 'trigger' })).structuredContent!;
      expect((triggers.objects as ObjOut[]).map((o) => [o.schema, o.table, o.name])).toEqual([
        ['audit', 'ev_p2026', 'trg_ev'],
        ['public', 'orders', 'trg_orders'],
      ]);
      const auditExt = (await getObjects({ kind: 'extension', schema: 'audit' })).structuredContent!;
      expect((auditExt.objects as ObjOut[]).map((o) => o.name)).toEqual(['pgcrypto']);
      const qOut = (await getObjects({ q: 'ORDER' })).structuredContent!;
      expect((qOut.objects as ObjOut[]).map((o) => o.name)).toEqual([
        'order_status',
        'order_seq',
        'order_view',
        'trg_orders',
      ]);
      // 分页：确定性排序 + nextOffset
      const page1 = (await getObjects({ kind: 'opaque', limit: 2 })).structuredContent!;
      expect(page1).toMatchObject({ total: 5, offset: 0, nextOffset: 2 });
      const page3 = (await getObjects({ kind: 'opaque', limit: 2, offset: 4 })).structuredContent!;
      expect(page3).toMatchObject({ total: 5, nextOffset: null });
      expect((page3.objects as ObjOut[]).length).toBe(1);
      // 200k DDL 预算：第二个超大函数省略 ddl
      const fns = (await getObjects({ objType: 'function', schema: 'bulk' })).structuredContent!;
      expect(fns.truncated).toBe(true);
      const [fa, fb] = fns.objects as ObjOut[];
      expect(fa!.ddl?.[0]?.length).toBeGreaterThan(100_000);
      expect(fa!.ddlOmitted).toBeUndefined();
      expect(fb!.ddl).toBeUndefined();
      expect(fb!.ddlOmitted).toBe(true);
      // 单独按 ID 读取时完整返回
      const fbOnly = (await getObjects({ ids: [ids.fnB] })).structuredContent!;
      expect((fbOnly.objects as ObjOut[])[0]!.ddl?.length).toBe(1);
      flushSpy.mockRestore();

      // ───── get_table：sectionId、表级 opaques 与 dependentOpaques ─────
      const gt = (await f.callTool(tokRead.token, 'get_table', { project: f.p1Id, table: 'public.orders' }))
        .structuredContent!;
      expect(gt.sectionId).toBe(salesId);
      expect((gt.opaques as ObjOut[]).map((o) => [o.id, typeof o.ver])).toEqual([[ids.trgOrders, 'number']]);
      expect(gt.dependentOpaques).toEqual([
        {
          id: ids.orderView,
          schemaId: ids.publicId,
          schema: 'public',
          objType: 'view',
          name: 'order_view',
          ver: expect.any(Number),
        },
      ]);
      const gtChild = (await f.callTool(tokRead.token, 'get_table', { project: f.p1Id, table: ids.evChild }))
        .structuredContent!;
      expect(gtChild.sectionId).toBe(salesId);
      expect((gtChild.opaques as ObjOut[]).map((o) => o.id)).toEqual([ids.trgChild]);
      const gtNotes = (await f.callTool(tokRead.token, 'get_table', { project: f.p1Id, table: 'notes' }))
        .structuredContent!;
      expect(gtNotes).toMatchObject({ sectionId: null, opaques: [], dependentOpaques: [] });
    },
  );

  test.skipIf(skip)(
    'get_model：q 过滤后 ≤ 200 张表时 full 不截断，截断分支同样返回非表对象摘要',
    async () => {
      const f = await setupEnv();
      await editModel(f.created.rooms, f.db, f.p2Id, (m) => {
        const sid = all(m, 'schema')[0]?.id ?? newId();
        if (!m.objects[sid]) m.objects[sid] = { id: sid, kind: 'schema', name: 'main', comment: null };
        for (let i = 0; i < 205; i++) {
          const tid = newId();
          const name = i < 3 ? `special_${i}` : `tbl_${i}`;
          m.objects[tid] = {
            id: tid,
            kind: 'table',
            parent: sid,
            name,
            partitionBy: null,
            partitionOf: null,
            comment: null,
          };
        }
      });
      const tok = await f.issueToken(f.alice.id, ['read']);
      const truncated = (await f.callTool(tok.token, 'get_model', { project: f.p2Id, detail: 'full' }))
        .structuredContent!;
      expect(truncated.truncated).toBe(true);
      for (const key of ['enums', 'sequences', 'extensions', 'opaques']) expect(truncated[key]).toEqual([]);
      const scoped = (
        await f.callTool(tok.token, 'get_model', { project: f.p2Id, detail: 'full', q: 'special' })
      ).structuredContent!;
      expect(scoped.truncated).toBe(false);
      expect((scoped.counts as { tables: number }).tables).toBe(3);
      expect(
        Object.values(scoped.objects as Record<string, { kind: string; name: string }>)
          .filter((o) => o.kind === 'table')
          .map((o) => o.name)
          .sort(),
      ).toEqual(['special_0', 'special_1', 'special_2']);
    },
  );

  test.skipIf(skip)(
    'list_history / get_history_diff：归组、净差异、截断、区间校验、history_not_found，绝不 flush、不写审计',
    async () => {
      const f = await setupEnv();
      const tokWrite = await f.issueToken(f.alice.id, ['read', 'write']);
      const tokRead = await f.issueToken(f.bob.id, ['read']);
      const { peer } = makePeer(f.alice);
      await f.created.rooms.join(f.branch1, peer);
      await f.created.rooms.message(f.branch1, peer, { t: 'hello', client: 'c1', lastSeq: 0 });
      const publicId = all((await f.created.rooms.model(f.branch1)).model, 'schema').find(
        (s) => s.name === 'public',
      )!.id;
      const orders = newId();
      const sendOp = (n: number, name: string, args: unknown) =>
        f.created.rooms.message(f.branch1, peer, {
          t: 'op',
          op: { client: 'c1', n, name, args, reads: [] },
        });
      // #1–#3：同一人的连续单步 → 一个编辑会话
      await sendOp(1, 'createTable', { id: orders, schema: publicId, name: 'orders' });
      await sendOp(2, 'addColumn', {
        table: orders,
        column: { id: newId(), name: 'id', type: 'bigint', notNull: true },
      });
      await sendOp(3, 'addColumn', {
        table: orders,
        column: { id: newId(), name: 'total', type: 'integer', notNull: false },
      });
      await f.created.rooms.leave(f.branch1, peer);
      // #4：MCP batch，超长 opSummary 与超长注释 SQL
      const longSummary = `重构订单表：${'说明'.repeat(150)}`;
      const batch = await f.callTool(tokWrite.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: 3,
        summary: longSummary,
        ops: [
          {
            name: 'addColumn',
            args: { table: orders, column: { id: '$ref:note', name: 'note', type: 'text' } },
          },
          { name: 'setComment', args: { id: orders, comment: 'c'.repeat(2500) } },
        ],
      });
      expect(batch.isError).toBeFalsy();
      expect(batch.structuredContent?.seq).toBe(4);

      const flushSpy = vi.spyOn(f.created.refresher, 'flush');
      const shadowSpy = vi.spyOn(f.created.shadows, 'forProject');
      const auditCount = async () =>
        Number((await f.db.query<{ n: number | string }>('select count(*) as n from audit_events'))[0]!.n);
      const auditBefore = await auditCount();

      type Entry = {
        seq: number;
        seqFrom: number;
        stepCount: number;
        opName: string;
        via?: string;
        opSummary?: string;
        opSummaryTruncated?: boolean;
      };
      // 默认归组
      const grouped = (await f.callTool(tokRead.token, 'list_history', { project: 'acme/orders' }))
        .structuredContent!;
      expect(grouped).toMatchObject({
        project: 'acme/orders',
        grouped: true,
        currentSeq: 4,
        nextBeforeSeq: null,
      });
      const gEntries = grouped.entries as Entry[];
      expect(gEntries.map((e) => [e.seqFrom, e.seq, e.opName])).toEqual([
        [4, 4, 'batch'],
        [1, 3, 'editSession'],
        [0, 0, 'init'],
      ]);
      expect(gEntries[0]).toMatchObject({ via: 'mcp', opSummaryTruncated: true });
      expect(gEntries[0]!.opSummary!.length).toBe(200);
      expect(gEntries[0]!.opSummary!.endsWith('…')).toBe(true);
      expect(gEntries[1]!.opSummary).toBeUndefined();
      // 原始单步 + 分页
      const raw = (
        await f.callTool(tokRead.token, 'list_history', { project: f.p1Id, grouped: false, limit: 2 })
      ).structuredContent!;
      expect((raw.entries as Entry[]).map((e) => e.seq)).toEqual([4, 3]);
      expect(raw).toMatchObject({ grouped: false, nextBeforeSeq: 3 });
      const raw2 = (
        await f.callTool(tokRead.token, 'list_history', { project: f.p1Id, grouped: false, beforeSeq: 3 })
      ).structuredContent!;
      expect((raw2.entries as Entry[]).map((e) => e.seq)).toEqual([2, 1, 0]);
      // 严格参数与上限
      for (const bad of [{ limit: 51 }, { limit: 0 }, { beforeSeq: -1 }, { extra: true }]) {
        const r = await f.callTool(tokRead.token, 'list_history', { project: f.p1Id, ...bad });
        expect(r.structuredContent?.code, JSON.stringify(bad)).toBe('invalid_arguments');
      }

      type DiffOut = {
        currentSeq: number;
        entry: Entry;
        objects: {
          total: number;
          truncated: boolean;
          items: { id: string; kind: string; label: string; change: string }[];
        };
        diff: {
          total: number;
          truncated: boolean;
          items: { kind: string; target: string; sql?: string; sqlTruncated?: boolean }[];
        };
        steps?: Entry[];
      };
      const diffOf = async (args: Record<string, unknown>) =>
        (await f.callTool(tokRead.token, 'get_history_diff', { project: f.p1Id, ...args }))
          .structuredContent as unknown as DiffOut & { code?: string };

      // 整组净差异
      const group = await diffOf({ seq: 3, from: 1, includeSteps: true });
      expect(group.entry).toMatchObject({ seq: 3, seqFrom: 1, stepCount: 3, opName: 'editSession' });
      expect(group.objects.items.map((i) => `${i.label}:${i.change}`).sort()).toEqual([
        'orders.id:added',
        'orders.total:added',
        'orders:added',
      ]);
      expect(group.diff.total).toBeGreaterThan(0);
      expect(group.diff.items[0]!.sql).toContain('CREATE TABLE');
      expect(group.steps!.map((s) => s.seq)).toEqual([3, 2, 1]);
      expect(group).not.toHaveProperty('model');
      expect(group).not.toHaveProperty('diffToCurrent');
      // 单步 MCP batch：完整 opSummary、SQL 截断、maxItems
      const step = await diffOf({ seq: 4 });
      expect(step.entry.opSummary).toBe(longSummary);
      expect(step).not.toHaveProperty('steps');
      expect(step.objects.items.map((i) => `${i.label}:${i.change}`).sort()).toEqual([
        'orders.note:added',
        'orders:modified',
      ]);
      const longSql = step.diff.items.find((i) => i.sqlTruncated);
      expect(longSql?.sql?.length).toBe(2001);
      expect(longSql?.sql?.endsWith('…')).toBe(true);
      const noSql = await diffOf({ seq: 4, includeSql: false, maxItems: 1 });
      expect(noSql.diff.items).toHaveLength(1);
      expect(noSql.diff.items[0]).not.toHaveProperty('sql');
      expect(noSql.diff.truncated).toBe(noSql.diff.total > 1);
      // seq = 0：没有前一个状态，diff 为空，steps 为空
      const init = await diffOf({ seq: 0, includeSteps: true });
      expect(init.diff).toEqual({ total: 0, truncated: false, items: [] });
      expect(init.steps).toEqual([]);
      expect(init.entry).toMatchObject({ seq: 0, opName: 'init' });

      // 区间越界：查库前直接 invalid_arguments（项目不存在也一样，不触发任何查询）
      for (const bad of [
        { seq: 3, from: 4 },
        { seq: 0, from: 1 },
        { seq: 60, from: 1 },
        { seq: 1, from: 0 },
      ]) {
        const r = await f.callTool(tokRead.token, 'get_history_diff', { project: 'nope/nope', ...bad });
        expect(r.structuredContent?.code, JSON.stringify(bad)).toBe('invalid_arguments');
      }
      const missing = await diffOf({ seq: 99 });
      expect(missing).toMatchObject({ code: 'history_not_found', currentSeq: 4 });

      // 只读：绝不 flush、绝不连影子库、不写审计
      expect(flushSpy).not.toHaveBeenCalled();
      expect(shadowSpy).not.toHaveBeenCalled();
      expect(await auditCount()).toBe(auditBefore);
      flushSpy.mockRestore();
      shadowSpy.mockRestore();
    },
  );

  test.skipIf(skip)(
    'MCP Prompts（2025-11-25 与 2026-07-28）：能力声明、按 scope 列出、verify 段落、原型键与越权拒绝、零项目查询；工具红线',
    async () => {
      const f = await setupEnv();
      const tokRead = await f.issueToken(f.bob.id, ['read']);
      const tokVerify = await f.issueToken(f.alice.id, ['read', 'verify']);
      const tokAll = await f.issueToken(f.alice.id, ['read', 'verify', 'write']);
      const meta2026 = {
        [PROTOCOL_VERSION_META_KEY]: '2026-07-28',
        [CLIENT_INFO_META_KEY]: { name: 'test-2026', version: '1.0' },
        [CLIENT_CAPABILITIES_META_KEY]: {},
      };
      const rpc = async (
        token: string,
        method: string,
        params: Record<string, unknown>,
        era: '2025' | '2026' = '2025',
      ) => {
        const headers: Record<string, string> = {};
        let p = params;
        if (era === '2026') {
          p = { ...params, _meta: meta2026 };
          headers['MCP-Protocol-Version'] = '2026-07-28';
          headers['Mcp-Method'] = method;
          if (typeof params.name === 'string') headers['Mcp-Name'] = params.name;
        }
        const res = await f.mcpPost(token, { jsonrpc: '2.0', id: 1, method, params: p }, headers);
        return parseRpc(res);
      };

      // 能力声明
      const init = await rpc(tokRead.token, 'initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'vitest', version: '1.0' },
      });
      expect((init.result!.capabilities as Record<string, unknown>).prompts).toBeDefined();
      expect(init.result?.instructions as string).toContain('list_history');
      const discover = await rpc(tokRead.token, 'server/discover', {}, '2026');
      expect(discover.error).toBeUndefined();
      expect((discover.result!.capabilities as Record<string, unknown>).prompts).toBeDefined();

      type PromptInfo = {
        name: string;
        arguments?: { name: string; required: boolean; description?: string }[];
      };
      for (const era of ['2025', '2026'] as const) {
        const readList = await rpc(tokRead.token, 'prompts/list', {}, era);
        expect(readList.error).toBeUndefined();
        expect(((readList.result?.prompts as PromptInfo[]) ?? []).map((p) => p.name).sort()).toEqual([
          'review_canvas_history',
          'review_unpublished_changes',
        ]);
        const allList = await rpc(tokAll.token, 'prompts/list', {}, era);
        const allPrompts = (allList.result?.prompts as PromptInfo[]) ?? [];
        expect(allPrompts.map((p) => p.name).sort()).toEqual(MCP_PROMPTS.map((p) => p.name).sort());
        const design = allPrompts.find((p) => p.name === 'design_tables')!;
        expect(design.arguments?.map((a) => [a.name, a.required])).toEqual([
          ['project', true],
          ['requirements', true],
          ['section', false],
        ]);
        expect(design.arguments?.every((a) => (a.description ?? '').length > 0)).toBe(true);
      }

      const textOf = (r: Awaited<ReturnType<typeof rpc>>) =>
        ((r.result?.messages as { content: { type: string; text: string } }[]) ?? [])[0]?.content.text ?? '';

      // verify 段落随 scope 变化；永远声明人工边界；未知项目不报错（零数据库查询，不做存在性 Oracle）
      for (const era of ['2025', '2026'] as const) {
        const readOnly = await rpc(
          tokRead.token,
          'prompts/get',
          { name: 'review_unpublished_changes', arguments: { project: 'nobody/nothing' } },
          era,
        );
        expect(readOnly.error).toBeUndefined();
        const t = textOf(readOnly);
        expect(t).toContain('"nobody/nothing"');
        expect(t).toContain('preview_migration');
        expect(t).not.toContain('verify_migration');
        expect(t).toContain('reserved for humans');
        const withVerify = await rpc(
          tokVerify.token,
          'prompts/get',
          { name: 'review_unpublished_changes', arguments: { project: 'acme/orders' } },
          era,
        );
        expect(textOf(withVerify)).toContain('verify_migration');
      }

      const history = await rpc(tokRead.token, 'prompts/get', {
        name: 'review_canvas_history',
        arguments: { project: f.p1Id, limit: '10', beforeSeq: '42' },
      });
      expect(textOf(history)).toContain('limit: 10');
      expect(textOf(history)).toContain('beforeSeq: 42');
      for (const args of [{ project: f.p1Id, limit: 'abc' }, { project: f.p1Id, limit: '500' }, {}]) {
        const bad = await rpc(tokRead.token, 'prompts/get', {
          name: 'review_canvas_history',
          arguments: args,
        });
        expect(bad.error?.code, JSON.stringify(args)).toBe(-32602);
      }

      // 写类 prompt：write 令牌可渲染；只读令牌越权、原型属性名、未知名称一律 InvalidParams
      const designed = await rpc(tokAll.token, 'prompts/get', {
        name: 'design_tables',
        arguments: { project: 'acme/orders', requirements: 'customers and invoices', section: 'Billing' },
      });
      expect(designed.error).toBeUndefined();
      expect(textOf(designed)).toContain('customers and invoices');
      expect(textOf(designed)).toContain('defineTable');
      expect(textOf(designed)).toContain('"Billing"');
      expect(textOf(designed)).toContain('verify_migration');
      const refactor = await rpc(tokAll.token, 'prompts/get', {
        name: 'refactor_column',
        arguments: {
          project: 'acme/orders',
          table: 'public.orders',
          column: 'email',
          change: 'rename to mail',
        },
      });
      expect(textOf(refactor)).toContain('alterColumn');
      for (const era of ['2025', '2026'] as const) {
        for (const name of [
          'design_tables',
          'refactor_column',
          'toString',
          '__proto__',
          'constructor',
          'nope',
        ]) {
          const denied = await rpc(
            tokRead.token,
            'prompts/get',
            {
              name,
              arguments: { project: 'acme/orders', requirements: 'x', table: 't', column: 'c', change: 'x' },
            },
            era,
          );
          expect(denied.result, `${era} ${name}`).toBeUndefined();
          expect(denied.error?.code, `${era} ${name}`).toBe(-32602);
        }
      }

      // 工具红线：tools/list 永远不含恢复历史 / 回滚 / 发布 / 执行迁移
      const tools = await rpc(tokAll.token, 'tools/list', {});
      const toolNames = ((tools.result?.tools as { name: string }[]) ?? []).map((t) => t.name);
      expect(toolNames).toEqual(expect.arrayContaining(['get_objects', 'list_history', 'get_history_diff']));
      for (const name of [
        'restore_history',
        'revert_history',
        'rollback',
        'publish_version',
        'execute_migration',
      ]) {
        expect(toolNames).not.toContain(name);
        expect(Object.keys(MCP_TOOLS)).not.toContain(name);
      }
    },
  );

  test.skipIf(skip)(
    'apply_changes 预演阶段共享推导名工作量预算（previewBudget），超限后拒绝且模型不变',
    async () => {
      const f = await setupEnv();
      const tokAlice = await f.issueToken(f.alice.id, ['read', 'verify', 'write']);

      let bigId = '';
      await editModel(f.created.rooms, f.db, f.p1Id, (m) => {
        const schema = all(m, 'schema').find((x) => x.name === 'public')?.id ?? createSchema(m, 'public');
        bigId = createTable(m, schema, 'big');
        addColumn(m, bigId, { name: 'a', type: 'integer' });
        addColumn(m, bigId, { name: 'b', type: 'integer' });
        for (let i = 0; i < 1500; i++) {
          const cid = newId();
          m.objects[cid] = {
            id: cid,
            kind: 'check',
            parent: bigId,
            name: i === 0 ? 'big_check' : `big_check${i}`,
            nameMode: 'derived',
            expr: `a + b > ${i}`,
            noInherit: false,
            comment: null,
          };
        }
      });

      const before = await f.created.rooms.model(f.branch1);
      const beforeSeq = before.seq;
      const beforeJson = JSON.stringify(before.model);

      // 1. 100 步改表名（均在 MCP_MAX_OPS=100 上限内），预演阶段提前在预算耗尽处停止
      resetDerivedNameStats();
      const res = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: beforeSeq,
        ops: Array.from({ length: 100 }, (_, i) => ({
          name: 'renameTable',
          args: { id: bigId, name: `big_${i}` },
        })),
      });
      expect(res.isError).toBe(true);
      expect(res.structuredContent?.code).toBe('invalid');
      expect(res.content?.[0]?.text).toContain('推导名重算工作量超出上限');
      expect(typeof res.structuredContent?.index).toBe('number');
      expect(res.structuredContent?.index as number).toBeLessThan(99);
      expect(derivedNameStats.passes).toBeLessThan(60);

      const after1 = await f.created.rooms.model(f.branch1);
      expect(after1.seq).toBe(beforeSeq);
      expect(JSON.stringify(after1.model)).toBe(beforeJson);

      // 2. 99 步改表名 + 末尾 1 步不存在的 dropTable：有 previewBudget 会在前 99 步内先触发预算超限，
      //    若移除 previewBudget 则预演跑完前 99 步并在 index=99 报“表不存在”
      const res2 = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: beforeSeq,
        ops: [
          ...Array.from({ length: 99 }, (_, i) => ({
            name: 'renameTable',
            args: { id: bigId, name: `big_b_${i}` },
          })),
          { name: 'dropTable', args: { id: newId() } },
        ],
      });
      expect(res2.isError).toBe(true);
      expect(res2.structuredContent?.code).toBe('invalid');
      expect(res2.content?.[0]?.text).toContain('推导名重算工作量超出上限');
      expect(typeof res2.structuredContent?.index).toBe('number');
      expect(res2.structuredContent?.index as number).toBeLessThan(99);

      const after2 = await f.created.rooms.model(f.branch1);
      expect(after2.seq).toBe(beforeSeq);
      expect(JSON.stringify(after2.model)).toBe(beforeJson);
    },
  );

  test.skipIf(skip)(
    'setGenerated 与 alterColumn.generated 通过 list_mutators 暴露并在 apply_changes 中原子生效（#189）',
    async () => {
      const f = await setupEnv();
      const tokAlice = await f.issueToken(f.alice.id, ['read', 'write']);

      const lm = await f.callTool(tokAlice.token, 'list_mutators', {
        names: ['setGenerated', 'alterColumn'],
      });
      expect(lm.isError).toBeFalsy();
      const mutatorList = lm.structuredContent!.mutators as {
        name: string;
        kind: string;
        description: string;
        argsSchema: { properties?: Record<string, unknown> };
      }[];
      expect(mutatorList.map((m) => [m.name, m.kind])).toEqual([
        ['setGenerated', 'mutator'],
        ['alterColumn', 'macro'],
      ]);
      expect(mutatorList[0]!.description).toContain('generated/computed');
      expect(mutatorList[0]!.argsSchema.properties).toHaveProperty('generated');
      expect(mutatorList[1]!.argsSchema.properties).toHaveProperty('generated');

      const init = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: 0,
        ops: [
          {
            name: 'defineTable',
            args: {
              id: '$ref:orders',
              name: 'orders_gen',
              columns: [
                { id: '$ref:price', name: 'price', type: 'integer', notNull: true },
                { id: '$ref:qty', name: 'qty', type: 'integer', notNull: true },
                { id: '$ref:total', name: 'total', type: 'integer', default: { expr: '0' } },
              ],
            },
          },
          {
            name: 'alterColumn',
            args: {
              id: '$ref:total',
              default: null,
              generated: { expr: 'price * qty', stored: true },
            },
          },
        ],
      });
      expect(init.isError).toBeFalsy();
      const seq1 = init.structuredContent!.seq as number;
      const refs = init.structuredContent!.refs as Record<string, string>;
      const totalId = refs.total!;

      const after1 = await f.created.rooms.model(f.branch1);
      expect((after1.model.objects[totalId] as { generated?: unknown; default?: unknown }).generated).toEqual(
        { expr: 'price * qty', stored: true },
      );
      expect((after1.model.objects[totalId] as { default?: unknown }).default).toBeNull();

      // 原语 setGenerated 修改表达式与 stored，再用 alterColumn 清除并恢复默认值
      const edit = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: seq1,
        ops: [
          {
            name: 'setGenerated',
            args: { id: totalId, generated: { expr: 'price * qty + 1', stored: false } },
          },
        ],
      });
      expect(edit.isError).toBeFalsy();
      const seq2 = edit.structuredContent!.seq as number;
      const after2 = await f.created.rooms.model(f.branch1);
      expect((after2.model.objects[totalId] as { generated?: unknown }).generated).toEqual({
        expr: 'price * qty + 1',
        stored: false,
      });

      const clear = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: seq2,
        ops: [
          {
            name: 'alterColumn',
            args: { id: totalId, generated: null, default: { expr: '0' } },
          },
        ],
      });
      expect(clear.isError).toBeFalsy();
      const after3 = await f.created.rooms.model(f.branch1);
      expect((after3.model.objects[totalId] as { generated?: unknown }).generated).toBeNull();
      expect((after3.model.objects[totalId] as { default?: unknown }).default).toEqual({ expr: '0' });
    },
  );

  test.skipIf(skip)(
    'setCollation / setIdentity(完整选项 + #169 解绑) / renameNotNull / resetNotNullName 通过 MCP 暴露并原子生效（#169 / #225）',
    async () => {
      const f = await setupEnv();
      const tokAlice = await f.issueToken(f.alice.id, ['read', 'write']);

      const lm = await f.callTool(tokAlice.token, 'list_mutators', {
        names: ['setCollation', 'setIdentity', 'renameNotNull', 'resetNotNullName', 'alterColumn'],
      });
      expect(lm.isError).toBeFalsy();
      const mutatorList = lm.structuredContent!.mutators as {
        name: string;
        kind: string;
        description: string;
        argsSchema: { properties?: Record<string, unknown> };
      }[];
      expect(mutatorList.map((m) => [m.name, m.kind])).toEqual([
        ['setCollation', 'mutator'],
        ['setIdentity', 'mutator'],
        ['renameNotNull', 'mutator'],
        ['resetNotNullName', 'mutator'],
        ['alterColumn', 'macro'],
      ]);
      expect(mutatorList[0]!.argsSchema.properties).toHaveProperty('collation');
      expect(mutatorList[1]!.argsSchema.properties).toHaveProperty('identity');
      expect(mutatorList[2]!.argsSchema.properties).toHaveProperty('name');
      expect(mutatorList[4]!.argsSchema.properties).toHaveProperty('collation');
      expect(mutatorList[4]!.argsSchema.properties).toHaveProperty('notNullName');

      // 1. defineTable 建带 serial 列与普通文本列的表，再用 alterColumn 一步转 IDENTITY（#169 自动解绑序列）
      const init = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: 0,
        ops: [
          {
            name: 'defineTable',
            args: {
              id: '$ref:tbl',
              name: 'adv_items',
              columns: [
                { id: '$ref:id', name: 'id', type: 'serial' },
                { id: '$ref:code', name: 'code', type: 'text', notNull: true, notNullName: 'nn_adv_code' },
              ],
              primaryKey: { columns: ['id'] },
            },
          },
          {
            name: 'alterColumn',
            args: {
              id: '$ref:id',
              identity: {
                always: true,
                options: { start: '50', increment: '2', cache: '4' },
                sequenceName: 'adv_items_custom_seq',
              },
            },
          },
        ],
      });
      expect(init.isError).toBeFalsy();
      const seq1 = init.structuredContent!.seq as number;
      const refs = init.structuredContent!.refs as Record<string, string>;
      const idCol = refs.id!;
      const codeCol = refs.code!;

      const after1 = await f.created.rooms.model(f.branch1);
      const seqObjs = Object.values(after1.model.objects).filter((o) => o.kind === 'sequence');
      expect(seqObjs).toHaveLength(1);
      expect(seqObjs[0]!.ownedBy).toBeNull();
      expect(after1.model.objects[idCol]).toMatchObject({
        default: null,
        identity: {
          always: true,
          sequenceName: 'adv_items_custom_seq',
          sequenceNameMode: 'explicit',
          options: { type: 'integer', start: '50', increment: '2', cache: '4' },
        },
      });
      expect(after1.model.objects[codeCol]).toMatchObject({
        notNullName: 'nn_adv_code',
        notNullNameMode: 'explicit',
      });

      // 2. 原语 setCollation / setIdentity(重置序列名) / resetNotNullName / renameNotNull
      const edit = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: seq1,
        ops: [
          { name: 'setCollation', args: { id: codeCol, collation: '"C"' } },
          {
            name: 'setIdentity',
            args: {
              id: idCol,
              identity: { always: false, sequenceNameMode: 'derived', options: { cycle: true } },
            },
          },
          { name: 'resetNotNullName', args: { id: codeCol } },
          { name: 'renameNotNull', args: { id: idCol, name: 'nn_adv_id_custom' } },
        ],
      });
      expect(edit.isError).toBeFalsy();
      const after2 = await f.created.rooms.model(f.branch1);
      expect(after2.model.objects[codeCol]).toMatchObject({
        collation: '"C"',
        notNullName: 'adv_items_code_not_null',
        notNullNameMode: 'derived',
      });
      expect(after2.model.objects[idCol]).toMatchObject({
        notNullName: 'nn_adv_id_custom',
        notNullNameMode: 'explicit',
        identity: {
          always: false,
          sequenceName: 'adv_items_id_seq1',
          sequenceNameMode: 'derived',
          options: { start: '50', increment: '2', cache: '4', cycle: true },
        },
      });
    },
  );

  test.skipIf(skip)(
    'Wave 5 (#226)：list_mutators 暴露扩展/枚举值/跨 schema 移动，apply_changes 与 get_model 完整往返',
    async () => {
      const f = await setupEnv();
      const tokAlice = await f.issueToken(f.alice.id, ['read', 'write']);

      // 1. list_mutators 暴露 createExtension / dropExtension / setEnumValues / moveToSchema
      const catalog = await f.callTool(tokAlice.token, 'list_mutators', {
        names: ['createExtension', 'dropExtension', 'setEnumValues', 'moveToSchema', 'dropSchema'],
      });
      expect(catalog.isError).toBeFalsy();
      const listed = (catalog.structuredContent!.mutators as { name: string }[]).map((x) => x.name);
      expect(listed).toEqual([
        'createExtension',
        'dropExtension',
        'setEnumValues',
        'moveToSchema',
        'dropSchema',
      ]);

      const head0 = await f.callTool(tokAlice.token, 'get_model', { project: f.p1Id });
      const seq0 = head0.structuredContent!.seq as number;
      const pubId = (head0.structuredContent!.schemas as { id: string; name: string }[]).find(
        (s) => s.name === 'public',
      )!.id;

      // 2. apply_changes：新建 schema、扩展（带版本与注释）、枚举、表、序列，再移动表/枚举/序列并重排枚举值
      const step1 = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: seq0,
        summary: 'Add extension, enum, schema and move objects',
        ops: [
          { name: 'createSchema', args: { id: '$ref:app', name: 'app' } },
          {
            name: 'createExtension',
            args: { id: '$ref:trgm', schema: pubId, name: 'pg_trgm', version: '1.6' },
          },
          { name: 'setComment', args: { id: '$ref:trgm', comment: 'trigram' } },
          {
            name: 'createEnum',
            args: { id: '$ref:status', schema: pubId, name: 'status', values: ['a', 'b', 'c'] },
          },
          { name: 'createSequence', args: { id: '$ref:seq', schema: pubId, name: 'order_seq' } },
          { name: 'createTable', args: { id: '$ref:tbl', schema: pubId, name: 'orders' } },
          {
            name: 'addColumn',
            args: { table: '$ref:tbl', column: { id: '$ref:id', name: 'id', type: 'serial' } },
          },
          { name: 'moveToSchema', args: { id: '$ref:tbl', schema: '$ref:app' } },
          { name: 'moveToSchema', args: { id: '$ref:status', schema: '$ref:app' } },
          { name: 'moveToSchema', args: { id: '$ref:seq', schema: '$ref:app' } },
          { name: 'setEnumValues', args: { id: '$ref:status', values: ['c', 'a'] } },
        ],
      });
      expect(step1.isError).toBeFalsy();
      const refs = step1.structuredContent!.refs as Record<string, string>;
      const seq1 = step1.structuredContent!.seq as number;

      // 3. get_model 返回 extension version 与更新后的 schema 归属与枚举值
      const after1 = await f.callTool(tokAlice.token, 'get_model', { project: f.p1Id });
      const exts = after1.structuredContent!.extensions as {
        id: string;
        name: string;
        version: string | null;
        comment: string | null;
      }[];
      expect(exts).toContainEqual(
        expect.objectContaining({ id: refs.trgm, name: 'pg_trgm', version: '1.6', comment: 'trigram' }),
      );
      const enums = after1.structuredContent!.enums as {
        id: string;
        schema: string;
        values: string[];
      }[];
      expect(enums).toContainEqual(
        expect.objectContaining({ id: refs.status, schema: 'app', values: ['c', 'a'] }),
      );

      // 4. dropExtension & dropSchema 干净清理
      const step2 = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: seq1,
        ops: [
          { name: 'dropExtension', args: { id: refs.trgm! } },
          { name: 'dropSchema', args: { id: refs.app! } },
        ],
      });
      expect(step2.isError).toBeFalsy();
      const after2 = await f.callTool(tokAlice.token, 'get_model', { project: f.p1Id });
      expect((after2.structuredContent!.extensions as unknown[]).length).toBe(0);
      expect((after2.structuredContent!.schemas as { name: string }[]).map((s) => s.name)).toEqual([
        'public',
      ]);
    },
  );

  test.skipIf(skip)(
    'Wave 6 (#227)：list_mutators 暴露 updateIndex，apply_changes 支持高级 addIndex 与原地 updateIndex',
    async () => {
      const f = await setupEnv();
      const tokAlice = await f.issueToken(f.alice.id, ['read', 'write']);

      // 1. list_mutators 暴露 addIndex 与 updateIndex
      const catalog = await f.callTool(tokAlice.token, 'list_mutators', {
        names: ['addIndex', 'updateIndex'],
      });
      expect(catalog.isError).toBeFalsy();
      const listed = (catalog.structuredContent!.mutators as { name: string }[]).map((x) => x.name);
      expect(listed).toEqual(['addIndex', 'updateIndex']);

      const head0 = await f.callTool(tokAlice.token, 'get_model', { project: f.p1Id });
      const seq0 = head0.structuredContent!.seq as number;
      const pubId = (head0.structuredContent!.schemas as { id: string; name: string }[]).find(
        (s) => s.name === 'public',
      )!.id;

      // 2. 通过 addIndex 创建带高级选项的 PG 索引（表达式 + DESC + NULLS + opclass + collation + INCLUDE + WHERE + NULLS NOT DISTINCT）
      const step1 = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: seq0,
        summary: 'Add table and advanced PG index',
        ops: [
          { name: 'createTable', args: { id: '$ref:tbl', schema: pubId, name: 'accounts' } },
          {
            name: 'addColumn',
            args: {
              table: '$ref:tbl',
              column: { id: '$ref:email', name: 'email', type: 'text', notNull: true },
            },
          },
          {
            name: 'addColumn',
            args: { table: '$ref:tbl', column: { id: '$ref:code', name: 'code', type: 'text' } },
          },
          {
            name: 'addIndex',
            args: {
              id: '$ref:ix',
              table: '$ref:tbl',
              elements: [
                {
                  column: '$ref:email',
                  desc: true,
                  nullsFirst: false,
                  opclass: 'pg_catalog.text_pattern_ops',
                  collation: 'pg_catalog."C"',
                },
              ],
              unique: true,
              method: 'btree',
              include: ['$ref:code'],
              where: 'code IS NOT NULL',
              nullsNotDistinct: true,
            },
          },
          { name: 'setComment', args: { id: '$ref:ix', comment: 'unique email lookup' } },
        ],
      });
      expect(step1.isError).toBeFalsy();
      const refs = step1.structuredContent!.refs as Record<string, string>;
      const seq1 = step1.structuredContent!.seq as number;

      // 3. 原地 updateIndex：改为表达式索引、取消 unique（PG 保留显式传入的 nullsNotDistinct）并刷新推导名，同时保留 comment
      const step2 = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: seq1,
        summary: 'Update index to expression index',
        ops: [
          {
            name: 'updateIndex',
            args: {
              id: refs.ix!,
              elements: [{ expr: 'lower(email)', desc: false }],
              unique: false,
              method: 'btree',
              include: [],
              where: null,
              nullsNotDistinct: true,
            },
          },
        ],
      });
      expect(step2.isError).toBeFalsy();
      const seq2 = step2.structuredContent!.seq as number;

      const tbl = await f.callTool(tokAlice.token, 'get_table', {
        project: f.p1Id,
        table: refs.tbl!,
      });
      expect(tbl.isError).toBeFalsy();
      const indexes = tbl.structuredContent!.indexes as {
        id: string;
        name: string;
        unique: boolean;
        nullsNotDistinct: boolean;
        where: string | null;
        include: string[];
        comment: string | null;
        elements: { column: string | null; expr: string | null; desc: boolean }[];
      }[];
      expect(indexes).toHaveLength(1);
      expect(indexes[0]).toMatchObject({
        id: refs.ix,
        name: 'accounts_lower_idx',
        unique: false,
        nullsNotDistinct: true,
        where: null,
        include: [],
        comment: 'unique email lookup',
      });
      expect(indexes[0]!.elements[0]).toMatchObject({ column: null, expr: 'lower(email)', desc: false });

      // 4. 非法方言选项（如 hash + unique）被原子拒绝
      const bad = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: seq2,
        ops: [
          {
            name: 'updateIndex',
            args: {
              id: refs.ix!,
              elements: [{ column: refs.email! }],
              method: 'hash',
              unique: true,
            },
          },
        ],
      });
      expect(bad.isError).toBe(true);
      expect(bad.structuredContent!.code).toBe('invalid');
    },
  );

  test.skipIf(skip)(
    'Wave 7 (#228)：list_mutators 暴露约束原地编辑操作，apply_changes 支持复合 FK、高级约束选项与 PK 重排',
    async () => {
      const f = await setupEnv();
      const tokAlice = await f.issueToken(f.alice.id, ['read', 'write']);

      // 1. list_mutators 暴露 updateUnique / updateCheck / updateForeignKey / setPrimaryKey
      const catalog = await f.callTool(tokAlice.token, 'list_mutators', {
        names: [
          'setPrimaryKey',
          'addUnique',
          'updateUnique',
          'addCheck',
          'updateCheck',
          'addForeignKey',
          'updateForeignKey',
        ],
      });
      expect(catalog.isError).toBeFalsy();
      const listed = (catalog.structuredContent!.mutators as { name: string }[]).map((x) => x.name);
      expect(listed).toEqual([
        'setPrimaryKey',
        'addUnique',
        'updateUnique',
        'addCheck',
        'updateCheck',
        'addForeignKey',
        'updateForeignKey',
      ]);

      const head0 = await f.callTool(tokAlice.token, 'get_model', { project: f.p1Id });
      const seq0 = head0.structuredContent!.seq as number;
      const pubId = (head0.structuredContent!.schemas as { id: string; name: string }[]).find(
        (s) => s.name === 'public',
      )!.id;

      // 2. 原子建表 + 复合 PK + UNIQUE NULLS NOT DISTINCT + CHECK NO INHERIT + 复合 FK（ON UPDATE + MATCH FULL + DEFERRABLE）
      const step1 = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: seq0,
        summary: 'Add composite constraints with advanced PG options',
        ops: [
          { name: 'createTable', args: { id: '$ref:parent', schema: pubId, name: 'tenants' } },
          {
            name: 'addColumn',
            args: {
              table: '$ref:parent',
              column: { id: '$ref:p_a', name: 'region', type: 'text', notNull: true },
            },
          },
          {
            name: 'addColumn',
            args: {
              table: '$ref:parent',
              column: { id: '$ref:p_b', name: 'code', type: 'text', notNull: true },
            },
          },
          {
            name: 'addColumn',
            args: { table: '$ref:parent', column: { id: '$ref:p_c', name: 'ext_id', type: 'text' } },
          },
          {
            name: 'setPrimaryKey',
            args: { id: '$ref:p_pk', table: '$ref:parent', columns: ['$ref:p_a', '$ref:p_b'] },
          },
          {
            name: 'addUnique',
            args: {
              id: '$ref:p_uq',
              table: '$ref:parent',
              name: 'uq_tenants_ext',
              columns: ['$ref:p_c'],
              nullsNotDistinct: true,
              deferrable: true,
              initiallyDeferred: true,
            },
          },
          { name: 'setComment', args: { id: '$ref:p_uq', comment: 'unique ext' } },
          {
            name: 'addCheck',
            args: {
              id: '$ref:p_ck',
              table: '$ref:parent',
              name: 'ck_tenants_code',
              expr: "code <> ''",
              noInherit: true,
            },
          },
          { name: 'setComment', args: { id: '$ref:p_ck', comment: 'non-empty code' } },
          { name: 'createTable', args: { id: '$ref:child', schema: pubId, name: 'members' } },
          {
            name: 'addColumn',
            args: {
              table: '$ref:child',
              column: { id: '$ref:c_id', name: 'id', type: 'bigint', notNull: true },
            },
          },
          {
            name: 'addColumn',
            args: { table: '$ref:child', column: { id: '$ref:c_a', name: 'region', type: 'text' } },
          },
          {
            name: 'addColumn',
            args: { table: '$ref:child', column: { id: '$ref:c_b', name: 'code', type: 'text' } },
          },
          { name: 'setPrimaryKey', args: { id: '$ref:c_pk', table: '$ref:child', columns: ['$ref:c_id'] } },
          {
            name: 'addForeignKey',
            args: {
              id: '$ref:c_fk',
              table: '$ref:child',
              name: 'fk_members_tenant',
              columns: ['$ref:c_a', '$ref:c_b'],
              refTable: '$ref:parent',
              refColumns: ['$ref:p_a', '$ref:p_b'],
              onDelete: 'cascade',
              onUpdate: 'restrict',
              match: 'full',
              deferrable: true,
              initiallyDeferred: true,
            },
          },
          { name: 'setComment', args: { id: '$ref:c_fk', comment: 'tenant ref' } },
        ],
      });
      expect(step1.isError).toBeFalsy();
      const refs = step1.structuredContent!.refs as Record<string, string>;
      const seq1 = step1.structuredContent!.seq as number;

      // 3. 原地 updateUnique / updateCheck / updateForeignKey / 复合 PK 重排（均保留显式名与注释）
      const step2 = await f.callTool(tokAlice.token, 'apply_changes', {
        project: f.p1Id,
        baseSeq: seq1,
        summary: 'Update constraints in place and reorder composite PK',
        ops: [
          {
            name: 'setPrimaryKey',
            args: { table: refs.parent!, columns: [refs.p_b!, refs.p_a!] },
          },
          {
            name: 'updateUnique',
            args: {
              id: refs.p_uq!,
              columns: [refs.p_a!, refs.p_c!],
              nullsNotDistinct: false,
              deferrable: true,
              initiallyDeferred: false,
            },
          },
          {
            name: 'updateCheck',
            args: {
              id: refs.p_ck!,
              expr: 'length(code) > 1',
              noInherit: false,
            },
          },
          {
            name: 'updateForeignKey',
            args: {
              id: refs.c_fk!,
              columns: [refs.c_b!, refs.c_a!],
              refTable: refs.parent!,
              refColumns: [refs.p_b!, refs.p_a!],
              onDelete: 'setNull',
              onUpdate: 'cascade',
              match: 'simple',
              deferrable: false,
              initiallyDeferred: false,
            },
          },
        ],
      });
      expect(step2.isError).toBeFalsy();

      const parentTbl = await f.callTool(tokAlice.token, 'get_table', {
        project: f.p1Id,
        table: refs.parent!,
      });
      expect(parentTbl.isError).toBeFalsy();
      expect((parentTbl.structuredContent!.primaryKey as { columns: string[] }).columns).toEqual([
        refs.p_b,
        refs.p_a,
      ]);
      const uniques = parentTbl.structuredContent!.uniques as {
        id: string;
        name: string;
        nullsNotDistinct: boolean;
        deferrable: boolean;
        initiallyDeferred: boolean;
        comment: string | null;
      }[];
      expect(uniques[0]).toMatchObject({
        id: refs.p_uq,
        name: 'uq_tenants_ext',
        nullsNotDistinct: false,
        deferrable: true,
        initiallyDeferred: false,
        comment: 'unique ext',
      });
      const checks = parentTbl.structuredContent!.checks as {
        id: string;
        name: string;
        expr: string;
        noInherit: boolean;
        comment: string | null;
      }[];
      expect(checks[0]).toMatchObject({
        id: refs.p_ck,
        name: 'ck_tenants_code',
        expr: 'length(code) > 1',
        noInherit: false,
        comment: 'non-empty code',
      });

      const childTbl = await f.callTool(tokAlice.token, 'get_table', {
        project: f.p1Id,
        table: refs.child!,
      });
      expect(childTbl.isError).toBeFalsy();
      const fks = childTbl.structuredContent!.foreignKeys as {
        id: string;
        name: string;
        onDelete: string;
        onUpdate: string;
        match: string;
        deferrable: boolean;
        comment: string | null;
      }[];
      expect(fks[0]).toMatchObject({
        id: refs.c_fk,
        name: 'fk_members_tenant',
        onDelete: 'setNull',
        onUpdate: 'cascade',
        match: 'simple',
        deferrable: false,
        comment: 'tenant ref',
      });
    },
  );
});
