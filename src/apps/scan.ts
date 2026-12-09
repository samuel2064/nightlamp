import * as dns from 'dns';
import * as net from 'net';
import {
  assertPublicHost,
  validateHttpUrl,
  validateTcpTarget,
  type ValidationResult,
} from './ssrf';

/**
 * NOC-479: scan execution for connected applications.
 *
 * Every scan is a real, measured probe — nothing here fabricates a result.
 * A probe that cannot run (bad target, private address, timeout) returns an
 * explicit error outcome, and a check that needs credentials we do not hold
 * is reported as not configured / not tested instead of a synthetic pass.
 *
 * All network access goes through injectable dependencies so tests can run
 * hermetically without touching the network or the real clock.
 */

export type ScanStatus = 'pass' | 'fail' | 'error' | 'not_tested' | 'not_configured';

export interface ScanOutcome {
  status: ScanStatus;
  statusCode: number | null;
  latencyMs: number | null;
  errorType: string | null;
  errorDetail: string | null;
}

export interface AppScanConfig {
  checkType: 'http' | 'tcp' | 'keyword';
  url: string;
  checkTarget: string;
  keyword?: string | null;
  checkTimeoutSec: number;
}

export interface ScanDeps {
  fetchFn?: (input: string, init?: {
    method?: string;
    redirect?: 'manual' | 'follow';
    signal?: AbortSignal;
    headers?: Record<string, string>;
  }) => Promise<{
    status: number;
    headers: { get(name: string): string | null };
    text(): Promise<string>;
    arrayBuffer(): Promise<ArrayBuffer>;
  }>;
  lookup?: (hostname: string) => Promise<dns.LookupAddress[]>;
  connectTcp?: (host: string, port: number, timeoutMs: number) => Promise<void>;
  now?: () => number;
}

export const MAX_REDIRECTS = 3;
export const MAX_BODY_BYTES = 1024 * 1024;
export const MAX_KEYWORD_LENGTH = 512;

/** Headers we attach: none. A monitoring probe never carries credentials. */
const SAFE_HEADERS: Record<string, string> = {
  'user-agent': 'nightlamp-connect-app-scan/1.0',
  accept: '*/*',
};

function errorOutcome(errorType: string, errorDetail: string, statusCode: number | null = null): ScanOutcome {
  return { status: 'error', statusCode, latencyMs: null, errorType, errorDetail };
}

function failOutcome(errorType: string, errorDetail: string, statusCode: number | null = null): ScanOutcome {
  return { status: 'fail', statusCode, latencyMs: null, errorType, errorDetail };
}

function elapsedMs(startedAt: number, now: () => number): number {
  return Math.max(0, Math.round(now() - startedAt));
}

/** Read at most MAX_BODY_BYTES of a response body as text. */
async function readBoundedText(
  res: { arrayBuffer(): Promise<ArrayBuffer> },
): Promise<string | null> {
  const buffer = await res.arrayBuffer();
  if (buffer.byteLength > MAX_BODY_BYTES) return null;
  return Buffer.from(buffer).toString('utf8');
}

function classifyNetworkError(err: any): ScanOutcome {
  const code: string | undefined = err?.cause?.code || err?.code;
  const name: string = typeof err?.name === 'string' ? err.name : '';
  if (name === 'AbortError' || code === 'ABORT_ERR') {
    return errorOutcome('timeout', 'the target did not answer within the configured timeout');
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return errorOutcome('dns_failure', 'the target host could not be resolved');
  }
  if (code === 'ECONNREFUSED') {
    return errorOutcome('connection_refused', 'the target refused the connection');
  }
  if (code === 'ECONNRESET') {
    return errorOutcome('connection_reset', 'the target reset the connection');
  }
  if (code === 'ETIMEDOUT' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
    return errorOutcome('unreachable', 'the target could not be reached');
  }
  return errorOutcome('scan_failed', 'the scan could not be completed');
}

type FetchOutcome =
  | { ok: true; status: number; body: string | null }
  | { ok: false; outcome: ScanOutcome };

async function fetchWithGuardedRedirects(
  startUrl: URL,
  timeoutMs: number,
  deps: ScanDeps,
): Promise<FetchOutcome> {
  const fetchFn = deps.fetchFn ?? defaultFetch;
  let current = startUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Awaited<ReturnType<typeof fetchFn>>;
    try {
      res = await fetchFn(current.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: SAFE_HEADERS,
      });
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        return { ok: false, outcome: errorOutcome('timeout', 'the target did not answer within the configured timeout') };
      }
      return { ok: false, outcome: classifyNetworkError(err) };
    } finally {
      clearTimeout(timer);
    }

    const location = res.headers?.get?.('location') ?? null;
    const isRedirect = res.status >= 300 && res.status < 400 && Boolean(location);
    if (!isRedirect) {
      const body = await readBoundedText(res as any).catch(() => null);
      return { ok: true, status: res.status, body };
    }

    // Every redirect hop is re-validated: a public 302 must not be able to
    // bounce the scan into loopback, link-local or RFC1918 space.
    let next: URL;
    try {
      next = new URL(location as string, current);
    } catch {
      return { ok: false, outcome: errorOutcome('invalid_redirect', 'the target returned an unusable redirect') };
    }
    const hopValidation = validateHttpUrl(next.toString());
    if (!hopValidation.ok) {
      return { ok: false, outcome: errorOutcome('redirect_not_allowed', hopValidation.error) };
    }
    const hopHost = await assertPublicHost(next.hostname, deps.lookup);
    if (!hopHost.ok) {
      return { ok: false, outcome: errorOutcome('redirect_not_allowed', hopHost.error || 'redirect target is not allowed') };
    }
    current = next;
  }

  return {
    ok: false,
    outcome: errorOutcome('too_many_redirects', `the target redirected more than ${MAX_REDIRECTS} times`),
  };
}

async function defaultFetch(input: string, init?: any): Promise<any> {
  return fetch(input, init as RequestInit);
}

async function defaultConnect(host: string, port: number, timeoutMs: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('connect timeout'));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.destroy();
      resolve();
    });
    socket.once('error', (err: any) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/**
 * Execute one scan for an app. Returns an explicit outcome; never throws for
 * target-side failures.
 */
export async function runAppScan(config: AppScanConfig, deps: ScanDeps = {}): Promise<ScanOutcome> {
  const now = deps.now ?? (() => Date.now());
  const timeoutMs = Math.min(Math.max(config.checkTimeoutSec, 1), 60) * 1000;

  if (config.checkType === 'tcp') {
    const validation = validateTcpTarget(config.checkTarget);
    if (!validation.ok) {
      return errorOutcome('invalid_target', validation.error);
    }
    const hostCheck = await assertPublicHost(validation.host, deps.lookup);
    if (!hostCheck.ok) {
      return errorOutcome('target_not_allowed', hostCheck.error || 'target is not allowed');
    }
    const startedAt = now();
    try {
      await (deps.connectTcp ?? defaultConnect)(validation.host, validation.port, timeoutMs);
      return { status: 'pass', statusCode: null, latencyMs: elapsedMs(startedAt, now), errorType: null, errorDetail: null };
    } catch (err: any) {
      if (err?.message === 'connect timeout') {
        return errorOutcome('timeout', 'the target did not accept the connection within the configured timeout');
      }
      return { ...classifyNetworkError(err), latencyMs: elapsedMs(startedAt, now) };
    }
  }

  // http and keyword checks share the guarded fetch path.
  const targetRaw = config.checkType === 'keyword' ? config.checkTarget : (config.checkTarget || config.url);
  const urlValidation: ValidationResult = validateHttpUrl(targetRaw);
  if (!urlValidation.ok) {
    return errorOutcome('invalid_target', urlValidation.error);
  }

  const keyword = typeof config.keyword === 'string' ? config.keyword.trim() : '';
  if (config.checkType === 'keyword' && !keyword) {
    return errorOutcome('invalid_target', 'a keyword is required for keyword checks');
  }
  if (keyword.length > MAX_KEYWORD_LENGTH) {
    return errorOutcome('invalid_target', `keyword must be at most ${MAX_KEYWORD_LENGTH} characters`);
  }

  const hostCheck = await assertPublicHost(urlValidation.url.hostname, deps.lookup);
  if (!hostCheck.ok) {
    return errorOutcome('target_not_allowed', hostCheck.error || 'target is not allowed');
  }

  const startedAt = now();
  const fetched = await fetchWithGuardedRedirects(urlValidation.url, timeoutMs, deps);
  if (!fetched.ok) {
    return fetched.outcome;
  }

  const latencyMs = elapsedMs(startedAt, now);
  const res = fetched;

  if (config.checkType === 'keyword') {
    if (res.body === null) {
      return errorOutcome('body_too_large', `the response body exceeded ${MAX_BODY_BYTES} bytes`, res.status);
    }
    if (res.body.includes(keyword)) {
      return { status: 'pass', statusCode: res.status, latencyMs, errorType: null, errorDetail: null };
    }
    return failOutcome('keyword_not_found', 'the configured keyword was not present in the response body', res.status);
  }

  if (res.status >= 400) {
    return failOutcome('http_error', `the target answered with status ${res.status}`, res.status);
  }
  return { status: 'pass', statusCode: res.status, latencyMs, errorType: null, errorDetail: null };
}

/** Cooldown between two test-check runs for the same app. */
export const TEST_CHECK_COOLDOWN_MS = 10_000;

/**
 * A provider integration (Vercel/Railway/...) has no server-side credentials
 * configured, so anything that would need that API is not configured rather
 * than silently skipped or fabricated.
 */
export function platformIntegrationConfigured(platform: string): boolean {
  const normalized = platform.toLowerCase();
  if (normalized === 'custom') return true;
  const envKey = `NIGHTLAMP_${normalized.toUpperCase()}_TOKEN`;
  const value = process.env[envKey];
  return typeof value === 'string' && value.trim().length > 0 && !isPlaceholder(value);
}

function isPlaceholder(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return normalized === 'placeholder' || normalized.startsWith('your_') || normalized.startsWith('changeme');
}