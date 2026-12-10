import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import jwt from 'jsonwebtoken';
import { RequestContext, MASTRA_RESOURCE_ID_KEY } from '@mastra/core/request-context';

import {
  createServerAuthMiddleware,
  isLocalDev,
  isPublicRoute,
  verifyUserToken,
} from './server-auth.js';

const SECRET = 'unit-test-secret';
const USER = 'user-from-token';

function mint(
  claims: Record<string, unknown> = {},
  options: { secret?: string; audience?: string; issuer?: string; expiresIn?: number } = {},
): string {
  return jwt.sign({ userId: USER, sub: USER, ...claims }, options.secret ?? SECRET, {
    audience: options.audience ?? 'mastra-agents',
    issuer: options.issuer ?? 'todo-app',
    expiresIn: options.expiresIn ?? 300,
  });
}

/**
 * A server shaped like the deployer's: a context middleware that merges the
 * body's `requestContext` (as Mastra does), then ours, then routes that
 * report what the handler would see.
 */
function buildApp(
  env: Record<string, string | undefined>,
  logger?: { warn: (message: string) => void; error: (message: string) => void },
) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    const requestContext = new RequestContext();
    if (c.req.method === 'POST') {
      const body = (await c.req.json().catch(() => ({}))) as { requestContext?: Record<string, unknown> };
      for (const [key, value] of Object.entries(body.requestContext ?? {})) {
        requestContext.set(key, value);
      }
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (c as any).set('requestContext', requestContext);
    await next();
  });
  app.use('*', createServerAuthMiddleware({ env, logger }));
  const report = (c: any) => {
    const ctx = c.get('requestContext') as RequestContext;
    return c.json({
      userId: ctx.get('userId') ?? null,
      resourceId: ctx.get(MASTRA_RESOURCE_ID_KEY) ?? null,
      authToken: ctx.get('authToken') ?? null,
      workspaceId: ctx.get('workspaceId') ?? null,
    });
  };
  app.get('/health', (c) => c.json({ ok: true }));
  app.get('/api/agents', report);
  app.get('/api/agents/:id', report);
  app.post('/api/agents/:id/generate', report);
  app.post('/api/agents/:id/tools/:tool/execute', report);
  app.get('/api/memory/threads', report);
  app.post('/api/proactive/trigger', report);
  app.post('/api/ops/tool-canary', report);
  return app;
}

const PROD = { AUTH_SECRET: SECRET, RAILWAY_ENVIRONMENT_NAME: 'production' };

function post(app: Hono, path: string, body: unknown, token?: string) {
  return app.request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
}

describe('server auth middleware', () => {
  it('answers 401 with no token', async () => {
    const app = buildApp(PROD);
    expect((await post(app, '/api/agents/zoeAgent/generate', { messages: [] })).status).toBe(401);
    expect((await post(app, '/api/agents/zoeAgent/tools/x/execute', {})).status).toBe(401);
    expect((await app.request('/api/memory/threads')).status).toBe(401);
    expect((await app.request('/api/agents/zoeAgent')).status).toBe(401);
  });

  it('answers 401 for a token signed with another secret', async () => {
    const app = buildApp(PROD);
    const forged = mint({ userId: 'victim', sub: 'victim' }, { secret: 'not-the-secret' });
    const res = await post(app, '/api/agents/zoeAgent/generate', {}, forged);
    expect(res.status).toBe(401);
  });

  it('answers 401 for an unsigned token, a wrong audience, a wrong issuer and an expired token', async () => {
    const app = buildApp(PROD);
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({ userId: 'victim', aud: 'mastra-agents', iss: 'todo-app' }),
    ).toString('base64url');
    const tokens = [
      `${header}.${payload}.`,
      mint({}, { audience: 'whatsapp-gateway' }),
      mint({}, { issuer: 'someone-else' }),
      mint({}, { expiresIn: -10 }),
      'not-a-jwt',
    ];
    for (const token of tokens) {
      expect((await post(app, '/api/agents/zoeAgent/generate', {}, token)).status).toBe(401);
    }
  });

  it('lets a valid token through and takes the user from it', async () => {
    const app = buildApp(PROD);
    const token = mint();
    const res = await post(app, '/api/agents/zoeAgent/generate', { messages: [] }, token);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ userId: USER, resourceId: USER, authToken: token });
  });

  it('ignores identity keys in the request body', async () => {
    const app = buildApp(PROD);
    const token = mint();
    const res = await post(
      app,
      '/api/agents/zoeAgent/generate',
      {
        requestContext: {
          userId: 'victim',
          authToken: 'someone-elses-token',
          [MASTRA_RESOURCE_ID_KEY]: 'victim',
          workspaceId: 'ws-1',
        },
      },
      token,
    );
    expect(res.status).toBe(200);
    // Page context still comes from the caller; identity does not.
    expect(await res.json()).toEqual({ userId: USER, resourceId: USER, authToken: token, workspaceId: 'ws-1' });
  });

  it('does not keep a body userId on a request it rejects or on a public route', async () => {
    const app = buildApp(PROD);
    const rejected = await post(app, '/api/agents/zoeAgent/generate', { requestContext: { userId: 'victim' } });
    expect(rejected.status).toBe(401);

    const open = await post(app, '/api/proactive/trigger', { requestContext: { userId: 'victim' } });
    expect(open.status).toBe(200);
    expect(await open.json()).toMatchObject({ userId: null, resourceId: null, authToken: null });
  });

  it('leaves the public routes open', async () => {
    const app = buildApp(PROD);
    expect((await app.request('/health')).status).toBe(200);
    expect((await app.request('/api/agents')).status).toBe(200);
    expect((await post(app, '/api/proactive/trigger', {})).status).toBe(200);
    expect((await post(app, '/api/ops/tool-canary', {})).status).toBe(200);
    expect((await app.request('/api/agents', { method: 'OPTIONS' })).status).not.toBe(401);
  });

  it('refuses everything when AUTH_SECRET is missing outside local dev', async () => {
    const app = buildApp({ RAILWAY_ENVIRONMENT_NAME: 'production' });
    expect((await post(app, '/api/agents/zoeAgent/generate', {}, mint())).status).toBe(503);
  });

  it('logs the missing AUTH_SECRET once, not on every request', async () => {
    const errors: string[] = [];
    const app = buildApp(
      { RAILWAY_ENVIRONMENT_NAME: 'production' },
      { warn: () => {}, error: (message) => errors.push(message) },
    );
    for (let i = 0; i < 3; i++) {
      expect((await post(app, '/api/agents/zoeAgent/generate', {}, mint())).status).toBe(503);
    }
    expect(errors).toHaveLength(1);
  });

  it('never uses the test token on a deployed server', async () => {
    const testJwt = mint();
    // Railway sets no NODE_ENV; a self-hosted image sets it to production.
    for (const env of [
      { ...PROD, EXPONENTIAL_TEST_JWT: testJwt },
      { ...PROD, EXPONENTIAL_TEST_JWT: testJwt, MASTRA_DEV: 'true' },
      { AUTH_SECRET: SECRET, NODE_ENV: 'production', MASTRA_DEV: 'true', EXPONENTIAL_TEST_JWT: testJwt },
      { AUTH_SECRET: SECRET, EXPONENTIAL_TEST_JWT: testJwt },
    ]) {
      expect((await post(buildApp(env), '/api/agents/zoeAgent/generate', {})).status).toBe(401);
    }
  });

  it('under `mastra dev`, falls back to the test token and the test page context', async () => {
    const testJwt = mint();
    const app = buildApp({
      AUTH_SECRET: SECRET,
      MASTRA_DEV: 'true',
      EXPONENTIAL_TEST_JWT: testJwt,
      EXPONENTIAL_TEST_WORKSPACE_ID: 'dev-ws',
    });
    const res = await post(app, '/api/agents/zoeAgent/generate', { requestContext: { userId: 'victim' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ userId: USER, resourceId: USER, authToken: testJwt, workspaceId: 'dev-ws' });
  });

  it('under `mastra dev` with no token, goes on with no identity, and still rejects a bad token', async () => {
    const app = buildApp({ AUTH_SECRET: SECRET, MASTRA_DEV: 'true' });
    const anonymous = await post(app, '/api/agents/zoeAgent/generate', { requestContext: { userId: 'victim' } });
    expect(anonymous.status).toBe(200);
    expect(await anonymous.json()).toMatchObject({ userId: null, resourceId: null });

    const forged = mint({}, { secret: 'not-the-secret' });
    expect((await post(app, '/api/agents/zoeAgent/generate', {}, forged)).status).toBe(401);
  });
});

describe('helpers', () => {
  it('isPublicRoute matches method and exact path only', () => {
    expect(isPublicRoute('GET', '/api/agents')).toBe(true);
    expect(isPublicRoute('GET', '/api/agents/')).toBe(true);
    expect(isPublicRoute('POST', '/api/agents')).toBe(false);
    expect(isPublicRoute('GET', '/api/agents/zoeAgent')).toBe(false);
    expect(isPublicRoute('GET', '/api/proactive/trigger')).toBe(false);
  });

  it('isLocalDev needs the dev CLI flag and no deployment marker', () => {
    expect(isLocalDev({ MASTRA_DEV: 'true' })).toBe(true);
    expect(isLocalDev({})).toBe(false);
    expect(isLocalDev({ MASTRA_DEV: 'true', NODE_ENV: 'production' })).toBe(false);
    expect(isLocalDev({ MASTRA_DEV: 'true', RAILWAY_ENVIRONMENT_NAME: 'production' })).toBe(false);
  });

  it('verifyUserToken reads sub when userId is absent', () => {
    const token = jwt.sign({ sub: 'only-sub' }, SECRET, { audience: 'mastra-agents', issuer: 'todo-app' });
    expect(verifyUserToken(token, { AUTH_SECRET: SECRET })).toEqual({ ok: true, userId: 'only-sub' });
    expect(verifyUserToken(undefined, { AUTH_SECRET: SECRET })).toEqual({ ok: false, reason: 'missing' });
  });
});
