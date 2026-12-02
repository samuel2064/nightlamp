import * as crypto from 'crypto';
import type { IncomingMessage } from 'http';
import type { PgStore } from '../db/pg-store';

// Server-verified dev authentication for the PostgreSQL slice.
// A token is HMAC-SHA256-signed by the server and binds (userId, tenantId).
// The tenant is NOT taken from a client header; it is read from the verified
// token and additionally confirmed against server-side membership in PG.

export interface AuthIdentity {
  userId: string;
  tenantId: string;
  role: string;
}

// Server-verified dev authentication for the PostgreSQL slice.
// A token is HMAC-SHA256-signed by the server and binds (userId, tenantId).
// The tenant is NOT taken from a client header; it is read from the verified
// token and additionally confirmed against server-side membership in PG.
//
// NIGHTLAMP_DEV_AUTH_SECRET must be explicitly set; there is no default.
// Without it, dev-login cannot issue tokens and all routes return 401/404.
// This prevents dev authentication from being silently usable in any
// publicly reachable environment.
const SECRET = process.env.NIGHTLAMP_DEV_AUTH_SECRET;
if (!SECRET) {
  throw new Error('NIGHTLAMP_DEV_AUTH_SECRET must be set for development authentication');
}
const SECRET_BUF: Buffer = Buffer.from(SECRET);
const TTL_MS = 60 * 60 * 1000; // 1 hour

function b64url(buf: Buffer): string {
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}
function unb64url(s: string): Buffer {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64');
}

function sign(payloadB64: string): string {
  return b64url(crypto.createHmac('sha256', SECRET_BUF).update(payloadB64).digest());
}

export function issueToken(userId: string, tenantId: string): string {
  const payload = { u: userId, t: tenantId, e: Date.now() + TTL_MS };
  const payloadB64 = b64url(Buffer.from(JSON.stringify(payload)));
  return `${payloadB64}.${sign(payloadB64)}`;
}

// Verify a Bearer token and confirm membership server-side.
// Returns the identity, or an error string.
export async function verifyRequest(req: IncomingMessage, store: PgStore): Promise<{ identity?: AuthIdentity; error?: string }> {
  const header = req.headers['authorization'] as string | undefined;
  if (!header || !header.startsWith('Bearer ')) {
    return { error: 'missing or malformed Authorization header' };
  }
  const token = header.slice('Bearer '.length).trim();
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return { error: 'malformed token' };
  const payloadB64 = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = sign(payloadB64);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { error: 'invalid token signature' };
  }
  let payload: any;
  try {
    payload = JSON.parse(unb64url(payloadB64).toString('utf8'));
  } catch {
    return { error: 'invalid token payload' };
  }
  if (!payload.u || !payload.t) return { error: 'token missing identity claims' };
  if (typeof payload.e !== 'number' || Date.now() > payload.e) return { error: 'token expired' };
  // Server-verified tenant membership: the token's tenant must match a real
  // membership row for this user. A forged tenant claim fails here.
  const membership = await store.isMember(payload.u, payload.t);
  if (!membership) return { error: 'user is not a member of the claimed tenant' };
  return { identity: { userId: payload.u, tenantId: payload.t, role: membership.role } };
}
