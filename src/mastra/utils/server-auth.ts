import jwt from 'jsonwebtoken';
import { MASTRA_RESOURCE_ID_KEY } from '@mastra/core/request-context';

/**
 * Who may call this server.
 *
 * Every request needs a bearer token that verifies against `AUTH_SECRET`
 * (the agent JWT the Exponential app mints for a user's turn). The user id
 * comes from that token and from nowhere else: Mastra merges a request
 * body's `requestContext` into the context before this runs, so identity
 * keys a caller put there are removed first.
 *
 * Kept out of `index.ts` so it can be tested without booting Mastra and the
 * gateways.
 */

/** Context keys that only this middleware may set. */
export const IDENTITY_CONTEXT_KEYS = ['userId', 'authToken', MASTRA_RESOURCE_ID_KEY] as const;

interface PublicRoute {
  method: string;
  path: string;
}

/**
 * Routes that answer without a user token.
 *
 * - `/health`: liveness probe.
 * - `GET /api/agents`: the agent list. The app reads it with no user in hand
 *   (agent routing, the agent picker), and `docker/boot-check.sh` uses it as
 *   the boot probe. It returns what the source already shows.
 * - The proactive trigger and the tool canary check their own shared secret
 *   and fail closed without one.
 */
export const PUBLIC_ROUTES: readonly PublicRoute[] = [
  { method: 'GET', path: '/health' },
  { method: 'GET', path: '/api/agents' },
  { method: 'POST', path: '/api/proactive/trigger' },
  { method: 'POST', path: '/api/ops/tool-canary' },
];

export function isPublicRoute(method: string, path: string): boolean {
  const normalized = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
  return PUBLIC_ROUTES.some((route) => route.method === method && route.path === normalized);
}

type Env = Record<string, string | undefined>;

/**
 * True only under `mastra dev` on a developer's machine. The CLI sets
 * `MASTRA_DEV`; a built server (`node .mastra/output/index.mjs`) never has
 * it. `NODE_ENV` alone cannot tell: Railway does not set it.
 */
export function isLocalDev(env: Env = process.env): boolean {
  return (
    env.MASTRA_DEV === 'true' &&
    env.NODE_ENV !== 'production' &&
    !env.RAILWAY_ENVIRONMENT_NAME
  );
}

export type TokenCheck =
  | { ok: true; userId: string }
  | { ok: false; reason: 'missing' | 'invalid' | 'not_configured' };

/** Verify a bearer token and read the user it was minted for. */
export function verifyUserToken(token: string | undefined, env: Env = process.env): TokenCheck {
  if (!token) return { ok: false, reason: 'missing' };
  const secret = env.AUTH_SECRET;
  if (!secret) return { ok: false, reason: 'not_configured' };
  try {
    const payload = jwt.verify(token, secret, {
      algorithms: ['HS256'],
      audience: env.JWT_AUDIENCE ?? 'mastra-agents',
      issuer: env.JWT_ISSUER ?? 'todo-app',
    }) as { userId?: unknown; sub?: unknown };
    const userId = payload.userId || payload.sub;
    if (typeof userId !== 'string' || !userId) return { ok: false, reason: 'invalid' };
    return { ok: true, userId };
  } catch {
    return { ok: false, reason: 'invalid' };
  }
}

function bearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || undefined;
}

interface ContextLike {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  delete(key: string): unknown;
}

interface AuthLogger {
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

/**
 * The server middleware. `env` is read per request so tests can vary it.
 */
export function createServerAuthMiddleware(options: { logger?: AuthLogger; env?: Env } = {}) {
  const { logger } = options;
  // Logged once, not per request: retries would flood the log while it is down.
  let loggedNotConfigured = false;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return async (c: any, next: () => Promise<void>) => {
    const env = options.env ?? process.env;
    const requestContext = c.get('requestContext') as ContextLike | undefined;

    // Identity never comes from the caller's body or query string.
    if (requestContext) {
      for (const key of IDENTITY_CONTEXT_KEYS) requestContext.delete(key);
    }

    const method: string = c.req.method;
    if (method === 'OPTIONS' || isPublicRoute(method, c.req.path)) {
      return next();
    }

    const localDev = isLocalDev(env);
    const token =
      bearerToken(c.req.header('Authorization')) ??
      (localDev ? env.EXPONENTIAL_TEST_JWT || undefined : undefined);

    const check = verifyUserToken(token, env);

    if (check.ok) {
      requestContext?.set('authToken', token);
      requestContext?.set('userId', check.userId);
      requestContext?.set(MASTRA_RESOURCE_ID_KEY, check.userId);
    } else if (localDev && check.reason !== 'invalid') {
      // `mastra dev` only: the Studio sends no token, and a machine may have
      // no AUTH_SECRET. The request goes on with no identity, as before.
      if (token) requestContext?.set('authToken', token);
    } else {
      if (check.reason === 'not_configured') {
        if (!loggedNotConfigured) {
          loggedNotConfigured = true;
          logger?.error('AUTH_SECRET is not set: refusing every request');
        }
        return c.json({ error: 'Server authentication is not configured' }, 503);
      }
      return c.json({ error: 'Unauthorized' }, 401);
    }

    // In local dev, inject the page context that Exponential normally sends.
    if (localDev && requestContext) {
      if (env.EXPONENTIAL_TEST_WORKSPACE_ID && !requestContext.get('workspaceId')) {
        requestContext.set('workspaceId', env.EXPONENTIAL_TEST_WORKSPACE_ID);
      }
      if (env.EXPONENTIAL_TEST_PROJECT_ID && !requestContext.get('projectId')) {
        requestContext.set('projectId', env.EXPONENTIAL_TEST_PROJECT_ID);
      }
    }

    return next();
  };
}
