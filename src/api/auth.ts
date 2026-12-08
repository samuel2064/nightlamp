import * as crypto from 'crypto';
import { IncomingHttpHeaders, IncomingMessage } from 'http';
import { Database } from 'sql.js';
import { v4 as uuidv4 } from 'uuid';
import { isProduction } from '../db';

export type TeamRole = 'owner' | 'admin' | 'member';

export interface AuthContext {
  userId: string;
  email: string;
  teamId: string | null;
  role: TeamRole | null;
  token: string;
}

export interface VerifiedTokenClaims {
  sub: string;
  exp: number;
  iat?: number;
  nbf?: number;
  email?: string;
  name?: string;
  orgId?: string;
  issuer?: string;
  audience?: string | string[];
}

export class ApiAuthError extends Error {
  constructor(
    message: string,
    public readonly statusCode: 401 | 403 | 503,
    public readonly code: 'UNAUTHORIZED' | 'FORBIDDEN' | 'AUTH_NOT_CONFIGURED',
  ) {
    super(message);
    this.name = 'ApiAuthError';
  }
}

interface JwtHeader {
  alg: string;
  typ?: string;
  kid?: string;
}

interface JwtVerificationConfig {
  secret?: string;
  publicKey?: crypto.KeyObject;
  issuer?: string;
  audience?: string;
}

interface ParsedToken {
  header: JwtHeader;
  claims: Record<string, any>;
  signingInput: string;
  signature: Buffer;
}

const JWKS_CACHE_TTL_MS = 10 * 60 * 1000;

const JWKS_FETCH_TIMEOUT_MS = 5000;

const JWKS_NEGATIVE_CACHE_TTL_MS = 10 * 60 * 1000;

const jwksKeySets = new Map<string, { keys: Map<string, crypto.KeyObject>; fetchedAt: number }>();

const jwksNegativeCache = new Map<string, number>();

function decodeJsonPart(value: string): Record<string, any> {
  try {
    const decoded = Buffer.from(value, 'base64url').toString('utf8');
    const parsed = JSON.parse(decoded);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid JSON');
    }
    return parsed;
  } catch {
    throw new ApiAuthError('Invalid authentication token', 401, 'UNAUTHORIZED');
  }
}

function loadPublicKey(pem: string): crypto.KeyObject | undefined {
  try {
    return crypto.createPublicKey({ key: pem, format: 'pem' });
  } catch {
    return undefined;
  }
}

function getVerificationConfig(): JwtVerificationConfig {
  const secret = process.env.CLERK_JWT_SECRET?.trim();
  const publicKeyPem = process.env.CLERK_JWT_PUBLIC_KEY?.trim().replace(/\\n/g, '\n');
  const publicKey = publicKeyPem ? loadPublicKey(publicKeyPem) : undefined;
  const issuer = process.env.CLERK_JWT_ISSUER?.trim() || undefined;
  if (!secret && !publicKey && !issuer) {
    throw new ApiAuthError('Authentication is not configured', 503, 'AUTH_NOT_CONFIGURED');
  }
  // HS256 test authentication must never be enabled in production.
  if (secret && isProduction()) {
    throw new ApiAuthError(
      'HS256 Clerk authentication is disabled in production. Use RS256 with CLERK_JWT_PUBLIC_KEY instead.',
      503,
      'AUTH_NOT_CONFIGURED'
    );
  }
  return {
    secret: secret || undefined,
    publicKey,
    issuer,
    audience: process.env.CLERK_JWT_AUDIENCE?.trim() || undefined,
  };
}

export function warnIfClerkJwtAudienceConfigured(
  warn: (message: string) => void = console.warn,
): void {
  if (!process.env.CLERK_JWT_AUDIENCE?.trim()) return;
  warn(
    '[Nightlamp] WARNING: CLERK_JWT_AUDIENCE is set; the configured Clerk instance issues tokens without an "aud" claim, so every authenticated request will be rejected with 401. Keep it unset.',
  );
}

function verifyHs256(signingInput: string, signature: Buffer, secret: string): boolean {
  const expected = crypto.createHmac('sha256', secret).update(signingInput).digest();
  return signature.length === expected.length && crypto.timingSafeEqual(signature, expected);
}

function verifyRs256(signingInput: string, signature: Buffer, publicKey: string | crypto.KeyObject): boolean {
  return crypto.verify('RSA-SHA256', Buffer.from(signingInput), publicKey, signature);
}

function audienceMatches(actual: string | string[] | undefined, expected: string): boolean {
  if (actual === undefined) return false;
  return Array.isArray(actual) ? actual.includes(expected) : actual === expected;
}

function parseToken(token: string): ParsedToken {
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((part) => !part)) {
    throw new ApiAuthError('Invalid authentication token', 401, 'UNAUTHORIZED');
  }

  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  const header = decodeJsonPart(encodedHeader) as JwtHeader;
  const claims = decodeJsonPart(encodedPayload);
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  let signature: Buffer;
  try {
    signature = Buffer.from(encodedSignature, 'base64url');
  } catch {
    throw new ApiAuthError('Invalid authentication token', 401, 'UNAUTHORIZED');
  }

  return { header, claims, signingInput, signature };
}

async function fetchJwksKeySet(issuer: string): Promise<Map<string, crypto.KeyObject>> {
  const url = `${issuer.replace(/\/+$/, '')}/.well-known/jwks.json`;
  const response = await fetch(url, { signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`JWKS request failed with status ${response.status}`);
  }
  const payload = await response.json() as { keys?: unknown };
  const keys = new Map<string, crypto.KeyObject>();
  const jwks = payload && Array.isArray(payload.keys) ? payload.keys : [];
  for (const jwk of jwks) {
    if (!jwk || typeof jwk !== 'object') continue;
    const kid = (jwk as any).kid;
    if (typeof kid !== 'string' || !kid) continue;
    try {
      keys.set(kid, crypto.createPublicKey({ key: jwk as any, format: 'jwk' }));
    } catch {
      continue;
    }
  }
  return keys;
}

async function resolveJwksKey(issuer: string, kid: string): Promise<crypto.KeyObject | null> {
  const now = Date.now();

  // Phase 2: serve cached-set hit BEFORE the negative entry — a kid present
  // in the fresh cached set always verifies with zero outbound fetches, even
  // while a negative entry is active.
  const cached = jwksKeySets.get(issuer);
  if (cached && now - cached.fetchedAt < JWKS_CACHE_TTL_MS) {
    const hit = cached.keys.get(kid);
    if (hit) {
      jwksNegativeCache.delete(issuer);
      return hit;
    }
    // Kid not in cached set: fall through (negative entry may still be active)
  }

  // Phase 1: active negative entry — return null with zero outbound fetches,
  // but only when the kid is absent from the cached set.
  if (jwksNegativeCache.has(issuer) && now - jwksNegativeCache.get(issuer)! < JWKS_NEGATIVE_CACHE_TTL_MS) {
    // When the kid IS in the cached set but not found by key lookup above,
    // we already returned null in Phase 2. Here we only short-circuit when
    // the kid is truly absent from the cached set and a negative entry exists.
    return null;
  }

  // Phase 3: no cached set or kid absent — perform exactly one refetch
  let keys: Map<string, crypto.KeyObject>;
  try {
    keys = await fetchJwksKeySet(issuer);
  } catch {
    jwksKeySets.delete(issuer);
    // Do NOT set negative entry on fetch failure — a transient error is not
    // evidence the key is unknown, and recording it would deny every legitimate
    // token for the issuer until the TTL expires.
    return null;
  }
  jwksKeySets.set(issuer, { keys, fetchedAt: now });

  const foundKey = keys.get(kid);
  if (foundKey) {
    jwksNegativeCache.delete(issuer);
    return foundKey;
  }

  // Kid absent from freshly fetched set — record negative entry, return null
  jwksNegativeCache.set(issuer, now);
  return null;
}

export function clearJwksCache(): void {
  jwksKeySets.clear();
  jwksNegativeCache.clear();
}

function verifySignature(parsed: ParsedToken, config: JwtVerificationConfig, jwksKey?: crypto.KeyObject): boolean {
  const { header, signingInput, signature } = parsed;
  if (header.alg === 'HS256' && config.secret) {
    return verifyHs256(signingInput, signature, config.secret);
  }
  if (header.alg === 'RS256') {
    if (jwksKey) {
      return verifyRs256(signingInput, signature, jwksKey);
    }
    if (config.publicKey) {
      return verifyRs256(signingInput, signature, config.publicKey);
    }
  }
  return false;
}

function validateClaims(claims: Record<string, any>, config: JwtVerificationConfig): VerifiedTokenClaims {
  const now = Math.floor(Date.now() / 1000);
  const clockSkew = 30;
  if (typeof claims.exp !== 'number' || claims.exp + clockSkew <= now) {
    throw new ApiAuthError('Authentication token has expired', 401, 'UNAUTHORIZED');
  }
  if (typeof claims.nbf === 'number' && claims.nbf - clockSkew > now) {
    throw new ApiAuthError('Invalid authentication token', 401, 'UNAUTHORIZED');
  }
  if (typeof claims.iat === 'number' && claims.iat - clockSkew > now) {
    throw new ApiAuthError('Invalid authentication token', 401, 'UNAUTHORIZED');
  }
  if (typeof claims.sub !== 'string' || !claims.sub) {
    throw new ApiAuthError('Invalid authentication token', 401, 'UNAUTHORIZED');
  }
  if (config.issuer && claims.iss !== config.issuer) {
    throw new ApiAuthError('Invalid authentication token', 401, 'UNAUTHORIZED');
  }
  if (config.audience && !audienceMatches(claims.aud, config.audience)) {
    throw new ApiAuthError('Invalid authentication token', 401, 'UNAUTHORIZED');
  }

  const emailClaim = typeof claims.email === 'string'
    ? claims.email
    : Array.isArray(claims.email_addresses) && typeof claims.email_addresses[0]?.email_address === 'string'
      ? claims.email_addresses[0].email_address
      : undefined;
  const orgClaim = [claims.org_id, claims.orgId, claims.organization_id, claims.o]
    .find((value) => typeof value === 'string' && value);

  return {
    sub: claims.sub,
    exp: claims.exp,
    iat: typeof claims.iat === 'number' ? claims.iat : undefined,
    nbf: typeof claims.nbf === 'number' ? claims.nbf : undefined,
    email: emailClaim,
    name: typeof claims.name === 'string' ? claims.name : undefined,
    orgId: typeof orgClaim === 'string' ? orgClaim : undefined,
    issuer: typeof claims.iss === 'string' ? claims.iss : undefined,
    audience: claims.aud,
  };
}

export async function verifyAccessTokenAsync(token: string): Promise<VerifiedTokenClaims> {
  const parsed = parseToken(token);
  const config = getVerificationConfig();
  if (verifySignature(parsed, config)) {
    return validateClaims(parsed.claims, config);
  }

  if (parsed.header.alg === 'RS256' && config.issuer && parsed.header.kid) {
    const key = await resolveJwksKey(config.issuer, parsed.header.kid);
    if (key && verifySignature(parsed, config, key)) {
      return validateClaims(parsed.claims, config);
    }
  }

  throw new ApiAuthError('Invalid authentication token', 401, 'UNAUTHORIZED');
}

export function extractBearerToken(headers: IncomingHttpHeaders): string | null {
  const authorization = headers.authorization;
  const value = Array.isArray(authorization) ? authorization[0] : authorization;
  if (!value || !value.startsWith('Bearer ')) return null;
  const token = value.slice(7).trim();
  return token || null;
}

export async function upsertUser(db: Database, claims: VerifiedTokenClaims): Promise<{ id: string; email: string }> {
  const existing = await qExecAsync(db, 'SELECT id, email FROM users WHERE clerk_user_id = ?', [claims.sub]);
  const existingRows = existing.values ?? [];
  if (existingRows.length > 0) {
    const id = existingRows[0][0] as string;
    const email = claims.email || existingRows[0][1] as string;
    if (claims.email) {
      await qRun(db, 'UPDATE users SET email = ?, updated_at = datetime(\'now\') WHERE id = ?', [claims.email, id]);
    }
    return { id, email };
  }

  const id = uuidv4();
  const email = claims.email || `${claims.sub}@clerk.local`;
  await qRun(db, 'INSERT INTO users (id, clerk_user_id, email, name) VALUES (?, ?, ?, ?)',
    [id, claims.sub, email, claims.name || null]);
  return { id, email };
}

export function qExec(db: Database, sql: string, args?: any[]): any {
  const result = (db as any)['exec'](sql, args);
  if (result instanceof Promise) {
    throw new Error('qExec used without await on async db.exec');
  }
  return result;
}

export async function qExecAsync(db: Database, sql: string, args?: any[]): Promise<any> {
  const result = (db as any)['exec'](sql, args);
  if (result instanceof Promise) {
    return await result;
  }
  // sql.js exec() returns [{columns, values}] for rows, [] for no rows.
  // TursoAdapter run method returns {columns, values}.
  // Normalize both to {columns, values} so callers can use result.values uniformly.
  if (Array.isArray(result)) {
    if (result.length > 0 && result[0] && result[0].values !== undefined) {
      return result[0];
    }
    // Empty result set from sql.js — normalize to empty values
    return { columns: [], values: [] };
  }
  return result;
}

export async function qRun(db: Database, sql: string, args?: any[]): Promise<void> {
  const result = db.run(sql, args);
  if (result instanceof Promise) {
    await result;
  }
}

async function buildAuthContext(db: Database, claims: VerifiedTokenClaims, token: string, req: IncomingMessage): Promise<AuthContext> {
  const user = await upsertUser(db, claims);
  const memberships = await qExecAsync(db, 'SELECT team_id, role FROM memberships WHERE user_id = ? ORDER BY team_id', [user.id]);
  const available = memberships.values && memberships.values.length > 0
    ? memberships.values.map((row: any) => ({ teamId: row[0] as string, role: row[1] as TeamRole }))
    : [];

  const requestedTeam = claims.orgId || (() => {
    const header = req.headers['x-nightlamp-team-id'];
    const value = Array.isArray(header) ? header[0] : header;
    return typeof value === 'string' && value ? value : undefined;
  })();

  let membership = requestedTeam
    ? available.find((entry: any) => entry.teamId === requestedTeam)
    : available.length > 0
      ? available[0]
      : undefined;

  if (requestedTeam && !membership) {
    const team = await qExecAsync(db, 'SELECT id FROM teams WHERE id = ? OR slug = ?', [requestedTeam, requestedTeam]);
    if (team.values && team.values.length > 0) {
      const teamId = team.values[0][0] as string;
      membership = available.find((entry: any) => entry.teamId === teamId);
    }
  }

  if (requestedTeam && !membership) {
    throw new ApiAuthError('Access to this organization is forbidden', 403, 'FORBIDDEN');
  }

  return {
    userId: user.id,
    email: user.email,
    teamId: membership ? membership.teamId : null,
    role: membership ? membership.role : null,
    token,
  };
}

export async function authenticateRequestAsync(db: Database, req: IncomingMessage): Promise<AuthContext> {
  const token = extractBearerToken(req.headers);
  if (!token) {
    throw new ApiAuthError('Authentication required', 401, 'UNAUTHORIZED');
  }

  const claims = await verifyAccessTokenAsync(token);
  return buildAuthContext(db, claims, token, req);
}

export async function getTeamRole(db: Database, userId: string, teamId: string): Promise<TeamRole | null> {
  const result = await qExecAsync(db, 'SELECT role FROM memberships WHERE user_id = ? AND team_id = ?', [userId, teamId]);
  if (!result.values || result.values.length === 0) return null;
  return result.values[0][0] as TeamRole;
}

export async function assertTeamMembership(db: Database, userId: string, teamId: string): Promise<TeamRole> {
  const role = await getTeamRole(db, userId, teamId);
  if (role) return role;

  const owned = await qExecAsync(db, 'SELECT id FROM teams WHERE id = ? AND owner_id = ?', [teamId, userId]);
  if (owned.values && owned.values.length > 0) return 'owner';

  throw new ApiAuthError('Access to this organization is forbidden', 403, 'FORBIDDEN');
}

export function requireRole(auth: AuthContext, allowedRoles: TeamRole[]): void {
  if (!auth.role) {
    throw new ApiAuthError('This operation requires elevated permissions', 403, 'FORBIDDEN');
  }
  if (!allowedRoles.includes(auth.role)) {
    throw new ApiAuthError('This operation requires elevated permissions', 403, 'FORBIDDEN');
  }
}
