/**
 * The Matrix gateway's side of the app's `/api/matrix-gateway/*` routes.
 * Configuration is read at call time (not module load) so env set after
 * import (tests, late dotenv) is honored.
 */

export function appBaseUrl(): string {
  return process.env.TODO_APP_BASE_URL || 'http://localhost:3000';
}

export function gatewaySecret(): string | undefined {
  return process.env.GATEWAY_SECRET || process.env.WHATSAPP_GATEWAY_SECRET;
}

/** The app answered with an error status, or could not be asked at all (`status: null`). */
export class AppRequestError extends Error {
  constructor(
    readonly path: string,
    readonly status: number | null,
  ) {
    super(`${path} failed: ${status ?? 'not configured'}`);
    this.name = 'AppRequestError';
  }

  /** A 4xx says the request itself is wrong: sending it again changes nothing. */
  get isPermanent(): boolean {
    return this.status !== null && this.status >= 400 && this.status < 500 && this.status !== 429;
  }
}

/**
 * One JSON request with the gateway secret. Always ends: the relay's outbox
 * loop runs one read at a time, so a request that hung would stop the relay.
 */
export async function appRequest<T>(
  path: string,
  options: { body?: unknown; timeoutMs?: number } = {},
): Promise<T> {
  const secret = gatewaySecret();
  if (!secret) throw new AppRequestError(path, null);
  const hasBody = options.body !== undefined;
  const response = await fetch(`${appBaseUrl()}${path}`, {
    method: hasBody ? 'POST' : 'GET',
    headers: {
      'X-Gateway-Secret': secret,
      ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(hasBody ? { body: JSON.stringify(options.body) } : {}),
    signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
  });
  if (!response.ok) throw new AppRequestError(path, response.status);
  return (await response.json()) as T;
}
