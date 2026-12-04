import { ServerResponse } from 'http';

/**
 * The challenge that tells a client which credential scheme this API accepts.
 * RFC 9110 section 15.5.2 requires a 401 answer to carry it.
 */
export const AUTH_CHALLENGE = 'Bearer realm="nightlamp"';

/**
 * The refusal contract.
 *
 * Every authentication and authorization refusal answers with the same body
 * shape - `{ error, code }` - so a client can classify the answer by `code`
 * without parsing prose, and a 401 carries the challenge that names the
 * accepted scheme. The status decides the shape: only a 401 is a challenge, a
 * 403 is not (NOC-457 F1, F5).
 */
export function writeRefusal(res: ServerResponse, status: number, body: { error: string; code: string }): void {
  if (status === 401) {
    res.writeHead(status, { 'WWW-Authenticate': AUTH_CHALLENGE });
    res.end(JSON.stringify(body));
    return;
  }
  res.writeHead(status);
  res.end(JSON.stringify(body));
}

/**
 * Guard for resources that are always owned by a tenant.
 *
 * The monitoring tables have no owner column, so a signed-in user without a
 * team membership has no rows of its own. Those routes fail closed with 403
 * instead of answering with the unscoped bucket that every personal identity
 * shares (NOC-319).
 */
export function requireTenantScope(res: ServerResponse, teamId: string | null): boolean {
  if (teamId !== null) return true;
  res.writeHead(403);
  res.end(JSON.stringify({
    error: 'A team membership is required to access this resource',
    code: 'FORBIDDEN',
  }));
  return false;
}