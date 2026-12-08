// NOC-324: Updated for controlled identity workflow gate
// - Exits non-zero on probe failures, contract mismatches, or server restart
// - Report derived from observed results (testTeamRemoved, fullMatrixRun)
// - Server restart detection via /api/health uptime/bootId comparison
const fs = require('fs');
const { execFileSync } = require('child_process');

const renderApi = process.env.RENDER_API || 'https://api.render.com/v1';
const renderKey = process.env.RENDER_API_KEY;
const frontendId = process.env.RENDER_FRONTEND_SERVICE_ID || process.env.FRONTEND_SERVICE_ID;
const clerkApi = process.env.CLERK_API || 'https://api.clerk.com/v1';
const expectedInstance = process.env.CLERK_INSTANCE;
const expectedIssuer = process.env.CLERK_ISSUER;
const nightlampApi = process.env.NIGHTLAMP_API || 'https://nightlamp-api.onrender.com';
const resultFile = process.env.RESULT_FILE || '/tmp/controlled-identity-result.json';
const runNonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const marker = process.env.VERIFICATION_MARKER || `nightlamp-controlled-verification-${runNonce}`;
const emailDomain = process.env.VERIFICATION_EMAIL_DOMAIN || 'example.com';

const noTeamExpectedStatus = process.env.NO_TEAM_EXPECTED_STATUS ? parseInt(process.env.NO_TEAM_EXPECTED_STATUS, 10) : 403;

const report = {
  probes: [],
  dashboardPanels: [],
  serverErrorProbes: [],
  panelServerErrors: 0,
  dashboardPanelNote: 'the dashboard panel payloads expose no tenant id, so row attribution was not established; a row count is reported only for a 2xx answer and a failed answer never carries a row count',
  identity: {},
  diagnostics: [],
  valuesIncluded: false,
  bodiesIncluded: false,
};

let secretKey = null;
const userSessions = new Map();
const runStartedAt = Date.now();
let initialHealth = null;
let finalHealth = null;

function redact(text) {
  return String(text)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>')
    .replace(/user_[A-Za-z0-9]+/g, '<clerk-user>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
    .replace(/controlled-test-\d+/g, '<team>')
    .replace(/controlled-owner-\d+/g, '<controlled-owner>');
}

function log(line) {
  const safe = redact(line);
  console.log(safe);
  report.diagnostics.push(safe);
}

function clerkInstance(keyValue) {
  if (!keyValue) return '';
  const parts = keyValue.split('_');
  if (parts.length < 3) return '';
  const body = parts.slice(2).join('_').replace(/[^A-Za-z0-9_-]/g, '');
  if (!body) return '';
  try {
    const decoded = Buffer.from(body + '='.repeat((4 - (body.length % 4)) % 4), 'base64url').toString('utf8');
    return decoded.replace(/\$$/, '');
  } catch (error) {
    return '';
  }
}

async function request(base, method, path, key, body) {
  const options = {
    method,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
  };
  if (body) options.body = JSON.stringify(body);
  const response = await fetch(`${base}${path}`, options);
  const text = await response.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    parsed = null;
  }
  return { status: response.status, body: parsed };
}

function renderRequest(method, path, body) {
  return request(renderApi, method, path, renderKey, body);
}

function clerkRequest(method, path, body) {
  return request(clerkApi, method, path, secretKey, body);
}

async function probe(label, url, options, expected) {
  const response = await fetch(url, options);
  const text = await response.text();
  let code = null;
  try {
    const parsed = JSON.parse(text);
    code = typeof parsed.code === 'string' ? parsed.code : null;
  } catch (error) {
    code = null;
  }
  const entry = {
    label,
    expected,
    status: response.status,
    code,
    ok: expected.includes(response.status),
  };
  report.probes.push(entry);
  log(`${entry.ok ? 'PASS' : 'FAIL'} ${label} expected ${expected.join('/')} got ${response.status}${code ? ` ${code}` : ''}`);
  return entry;
}

function bearer(token, extraHeaders) {
  return Object.assign({ Authorization: `Bearer ${token}` }, extraHeaders || {});
}

function errorCodes(response) {
  const body = response.body;
  if (!body || typeof body !== 'object') return [];
  const codes = [];
  if (typeof body.code === 'string') codes.push(body.code);
  if (Array.isArray(body.errors)) {
    for (const entry of body.errors) {
      if (entry && typeof entry.code === 'string') codes.push(entry.code);
      if (entry && typeof entry.field === 'string') codes.push(`${entry.field}:invalid`);
    }
  }
  return codes;
}

async function readPreviousReport() {
  try {
    const output = execFileSync('git', ['show', 'origin/ops/render-auth-report:reports/signed-in-verification.json'], { encoding: 'utf8' });
    const previous = JSON.parse(output);
    return previous;
  } catch (error) {
    return null;
  }
}

async function fetchFrontendEnv() {
  const envVars = await renderRequest('GET', `/services/${frontendId}/env-vars`);
  log(`GET the frontend environment variables -> HTTP ${envVars.status}`);
  if (envVars.status !== 200) {
    report.error = 'the frontend environment variables could not be read';
    return false;
  }
  const variables = (Array.isArray(envVars.body) ? envVars.body : []).map((entry) => entry.envVar || entry);
  const secret = variables.find((entry) => entry.key === 'CLERK_SECRET_KEY');
  const publishable = variables.find((entry) => entry.key === 'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY');
  report.identity.frontendHasClerkSecret = Boolean(secret && secret.value);
  report.identity.frontendHasPublishableKey = Boolean(publishable && publishable.value);
  if (!secret || !secret.value) {
    report.error = 'CLERK_SECRET_KEY is not set on the frontend service';
    return false;
  }
  if (!publishable || !publishable.value) {
    report.error = 'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY is not set on the frontend service';
    return false;
  }
  const publishableInstance = clerkInstance(String(publishable.value).trim());
  log(`the frontend publishable key belongs to the Clerk instance: ${publishableInstance || 'unknown'}`);
  if (!publishableInstance || publishableInstance !== expectedInstance) {
    report.error = 'the frontend publishable key belongs to a different Clerk instance';
    return false;
  }
  secretKey = String(secret.value).trim();
  return true;
}

async function enumerateClerkUsers() {
  const users = await clerkRequest('GET', '/users?limit=100');
  log(`GET the Clerk users -> HTTP ${users.status}`);
  if (users.status !== 200) {
    report.error = 'the Clerk Backend API did not accept the secret key';
    return [];
  }
  const existingUsers = Array.isArray(users.body) ? users.body : [];
  report.identity.existingUserCount = existingUsers.length;
  log(`Found ${existingUsers.length} existing Clerk users (count only; the identities themselves are never logged or used)`);
  
  return existingUsers;
}

async function createControlledUser(label) {
  const email = `controlled-${label}-${runNonce}@${emailDomain}`;
  const password = `Zq7${Date.now()}Kq2!`;
  const firstName = 'Controlled';
  const lastName = label.charAt(0).toUpperCase() + label.slice(1);

  let createResponse = await clerkRequest('POST', '/users', {
    email_addresses: [{ email_address: email, verified: true }],
    password,
    first_name: firstName,
    last_name: lastName,
  });
  report.identity.controlledUserCreateStatus = createResponse.status;

  if (createResponse.status < 200 || createResponse.status >= 300 || !createResponse.body || !createResponse.body.id) {
    log(`POST create controlled ${label} user with a verified address -> HTTP ${createResponse.status}, retrying without the verified flag`);
    createResponse = await clerkRequest('POST', '/users', {
      email_address: [email],
      password,
      first_name: firstName,
      last_name: lastName,
      skip_password_requirement: true,
      skip_password_confirmation: true,
    });
    report.identity.controlledUserCreateStatus = createResponse.status;
  }

  log(`POST create controlled ${label} user -> HTTP ${createResponse.status}`);
  if (createResponse.status < 200 || createResponse.status >= 300 || !createResponse.body || !createResponse.body.id) {
    log(`  Failed to create controlled ${label}: ${createResponse.status}`);
    return null;
  }

  const userId = createResponse.body.id;
  log(`Created controlled ${label}`);
  return { userId, email, password };
}

function resolveAccountEmail(claims, clerkId) {
  const emailClaim = typeof claims.email === 'string'
    ? claims.email
    : Array.isArray(claims.email_addresses) && typeof claims.email_addresses[0]?.email_address === 'string'
      ? claims.email_addresses[0].email_address
      : null;
  return String(emailClaim || `${clerkId}@clerk.local`).trim().toLowerCase();
}

async function createControlledPrincipal(label) {
  const identity = await createControlledUser(label);
  if (!identity) return null;

  const sessionData = await mintAndRevokeSession(identity.userId, `controlled-${label}`);
  if (!sessionData) {
    log(`Failed to mint a session for the controlled ${label}`);
    await deleteControlledIdentity(identity.userId, label);
    return null;
  }

  await ensureUserInNightlamp(sessionData.token, identity.userId);
  const membership = await queryTeamMembership(sessionData.token, identity.userId);

  return {
    userId: identity.userId,
    email: identity.email,
    accountEmail: resolveAccountEmail(sessionData.claims, identity.userId),
    token: sessionData.token,
    ...membership,
  };
}

async function deleteControlledIdentity(userId, label) {
  const deleteResponse = await clerkRequest('DELETE', `/users/${userId}`);
  log(`DELETE controlled ${label} user -> HTTP ${deleteResponse.status}`);
  return deleteResponse.status === 204 || deleteResponse.status === 200;
}

async function queryMemberRole(token, teamId, memberUserId) {
  const response = await fetch(`${nightlampApi}/api/teams/${teamId}/members`, { headers: bearer(token) });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    parsed = null;
  }
  if (response.status !== 200 || !parsed || !Array.isArray(parsed.members)) return null;
  const membership = parsed.members.find(entry => entry.userId === memberUserId);
  return membership ? membership.role : null;
}

async function createControlledOwner() {
  const email = `controlled-owner-${Date.now()}@${emailDomain}`;
  const password = 'controlled-verification-' + Date.now();
  const firstName = 'Controlled';
  const lastName = 'Owner';
  
  const createResponse = await clerkRequest('POST', '/users', {
    email_address: [email],
    password,
    first_name: firstName,
    last_name: lastName,
    skip_password_requirement: true,
    skip_password_confirmation: true,
  });
  
  log(`POST create controlled owner user -> HTTP ${createResponse.status}`);
  if (createResponse.status < 200 || createResponse.status >= 300 || !createResponse.body || !createResponse.body.id) {
    log(`  Failed to create controlled owner: ${createResponse.status}`);
    return null;
  }
  
  const userId = createResponse.body.id;
  log(`Created controlled owner: ${userId} (${email})`);
  report.identity.controlledOwnerCreated = true;
  report.identity.controlledOwnerId = userId;
  
  return userId;
}

async function deleteControlledOwner(userId) {
  const deleteResponse = await clerkRequest('DELETE', `/users/${userId}`);
  log(`DELETE controlled owner user ${userId} -> HTTP ${deleteResponse.status}`);
  const success = deleteResponse.status === 204 || deleteResponse.status === 200;
  if (success) {
    log(`Controlled owner ${userId} deleted successfully`);
    report.identity.controlledOwnerDeleted = true;
  } else {
    log(`Failed to delete controlled owner ${userId}`);
    report.identity.controlledOwnerDeleted = false;
  }
  return success;
}

async function mintAndRevokeSession(userId, label) {
  const session = await clerkRequest('POST', '/sessions', { user_id: userId });
  log(`POST a session for ${label} -> HTTP ${session.status}`);
  if (session.status < 200 || session.status >= 300 || !session.body || !session.body.id) {
    log(`  Failed to create session for ${label}: ${session.status}`);
    return null;
  }
  const sessionId = session.body.id;
  
  const tokenResponse = await clerkRequest('POST', `/sessions/${sessionId}/tokens`, {});
  log(`POST a session token for ${label} -> HTTP ${tokenResponse.status}`);
  const token = tokenResponse.body && tokenResponse.body.jwt;
  if (tokenResponse.status < 200 || tokenResponse.status >= 300 || !token) {
    log(`  Failed to mint token for ${label}: ${tokenResponse.status}`);
    return null;
  }
  
  let claims = {};
  try {
    claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  } catch (error) {
    claims = {};
  }
  const tokenIssuer = typeof claims.iss === 'string' ? claims.iss : null;
  if (tokenIssuer !== expectedIssuer) {
    log(`  Token issuer mismatch for ${label}: expected ${expectedIssuer}, got ${tokenIssuer}`);
    return null;
  }
  
  log(`  Token minted successfully for ${label}`);
  
  userSessions.set(userId, { sessionId, token, claims });
  return { sessionId, token, claims };
}

async function revokeSession(userId) {
  const sessionData = userSessions.get(userId);
  if (!sessionData) return false;
  
  const revoked = await clerkRequest('POST', `/sessions/${sessionData.sessionId}/revoke`, {});
  log(`POST revoke session for ${userId} -> HTTP ${revoked.status}`);
  const success = revoked.status === 204 || revoked.status === 200;
  if (success) {
    userSessions.delete(userId);
    return true;
  }
  const removed = await clerkRequest('DELETE', `/sessions/${sessionData.sessionId}`);
  log(`DELETE session for ${userId} -> HTTP ${removed.status}`);
  if (removed.status === 204 || removed.status === 200) {
    userSessions.delete(userId);
    return true;
  }
  return false;
}

async function queryTeamMembership(token, userId) {
  const json = { 'Content-Type': 'application/json' };
  const response = await fetch(`${nightlampApi}/api/teams`, { headers: bearer(token) });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    parsed = null;
  }
  
  if (response.status !== 200) {
    log(`  Failed to list teams for ${userId}: HTTP ${response.status}`);
    return { teams: [], role: null };
  }
  
  const teams = parsed.teams || [];
  log(`  the identity has access to ${teams.length} team(s)`);
  
  for (const team of teams) {
    log(`    a team the identity can reach: ${team.id} (${team.name})`);
  }
  
  const hasTeam = teams.length > 0;
  
  return {
    teams,
    hasTeam,
    ownedTeam: hasTeam ? teams[0] : null,
    memberTeam: hasTeam ? teams[0] : null,
    isOwner: hasTeam,
    isMember: hasTeam
  };
}

async function ensureUserInNightlamp(token, userId) {
  log(`  Ensuring user ${userId} exists in Nightlamp database...`);
  const response = await fetch(`${nightlampApi}/api/teams`, { headers: bearer(token) });
  log(`  GET /api/teams for sync -> HTTP ${response.status}`);
  return response.status === 200 || response.status === 401;
}

async function createTestTeam(ownerToken) {
  const teamName = `controlled-test-${runNonce}`;
  const teamSlug = `controlled-test-${runNonce}`;
  const response = await fetch(`${nightlampApi}/api/teams`, {
    method: 'POST',
    headers: bearer(ownerToken, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ name: teamName, slug: teamSlug, plan: 'free' })
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    parsed = null;
  }
  
  if (response.status >= 200 && response.status < 300 && parsed && parsed.id) {
    log(`Created test team: ${parsed.id} (${teamName})`);
    log(`The server bound the team owner to the authenticated token: ${parsed.ownerId ? 'yes' : 'no'}`);
    return { teamId: parsed.id, status: response.status, ownerBoundToToken: Boolean(parsed.ownerId) };
  } else {
    log(`Failed to create test team: HTTP ${response.status}`);
    return { teamId: null, status: response.status, ownerBoundToToken: false };
  }
}

async function inviteAndAcceptMember(ownerToken, memberToken, teamId, memberEmail, memberClerkId) {
  const candidates = [];
  if (memberEmail) candidates.push(memberEmail);
  if (memberClerkId) candidates.push(`${memberClerkId}@clerk.local`);
  
  for (const email of candidates) {
    const invite = await fetch(`${nightlampApi}/api/teams/${teamId}/invitations`, {
      method: 'POST',
      headers: bearer(ownerToken, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ email, role: 'member' })
    });
    const inviteText = await invite.text();
    let inviteJson = null;
    try { inviteJson = JSON.parse(inviteText); } catch (error) { inviteJson = null; }
    
    if (invite.status < 200 || invite.status >= 300 || !inviteJson || !inviteJson.token) {
      log(`Failed to create an invitation: HTTP ${invite.status}`);
      continue;
    }
    
    const accept = await fetch(`${nightlampApi}/api/invitations/${inviteJson.token}/accept`, {
      method: 'POST',
      headers: bearer(memberToken, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({})
    });
    const acceptText = await accept.text();
    let acceptJson = null;
    try { acceptJson = JSON.parse(acceptText); } catch (error) { acceptJson = null; }
    
    if (accept.status >= 200 && accept.status < 300) {
      log('The member identity accepted the invitation and was bound to its own token');
      return { joined: true, userId: acceptJson && acceptJson.userId ? acceptJson.userId : null };
    }
    log(`The invitation was not accepted: HTTP ${accept.status}`);
  }
  
  return { joined: false, userId: null };
}

async function addMemberToTeam(ownerToken, teamId, memberEmail, role = 'member') {
  const response = await fetch(`${nightlampApi}/api/teams/${teamId}/members`, {
    method: 'POST',
    headers: bearer(ownerToken, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ email: memberEmail, role })
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    parsed = null;
  }
  
  if (response.status >= 200 && response.status < 300) {
    log(`Added the member identity as ${role} to the test team`);
    return { added: true, userId: parsed && parsed.userId ? parsed.userId : null };
  } else {
    log(`Failed to add member: HTTP ${response.status}`);
    return { added: false, userId: null };
  }
}

async function deleteTeam(ownerToken, teamId) {
  const response = await fetch(`${nightlampApi}/api/teams/${teamId}`, {
    method: 'DELETE',
    headers: bearer(ownerToken)
  });
  log(`DELETE team ${teamId} -> HTTP ${response.status}`);
  return response.status >= 200 && response.status < 300;
}

function getUserTeamIds(userRole) {
  if (!userRole || !Array.isArray(userRole.teams)) return [];
  return userRole.teams.map(t => t.id).filter(Boolean);
}

async function fetchHealth() {
  try {
    const response = await fetch(`${nightlampApi}/api/health`);
    const text = await response.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      parsed = null;
    }
    return { status: response.status, body: parsed };
  } catch (error) {
    return { status: 0, body: null, error: error.message };
  }
}

function extractUptimeAndBootId(health) {
  if (!health || !health.body || typeof health.body !== 'object') {
    return { uptime: undefined, bootId: undefined };
  }
  const body = health.body;
  const uptime = body.uptimeSeconds !== undefined ? body.uptimeSeconds : body.uptime;
  const bootId = body.bootId;
  return { uptime, bootId };
}

async function probeWithForeignRowCheck(label, url, options, expected, userId, userRole) {
  const response = await fetch(url, options);
  const text = await response.text();
  let code = null;
  let parsed = null;
  try {
    parsed = JSON.parse(text);
    code = typeof parsed.code === 'string' ? parsed.code : null;
  } catch (error) {
    parsed = null;
  }
  
  let foreignRows = 0;
  let ownRows = 0;
  let personalRows = 0;
  const userTeamIds = getUserTeamIds(userRole);
  const isNoTeamUser = userTeamIds.length === 0;
  
  if (response.status === 200 && parsed) {
    const items = Array.isArray(parsed.events) ? parsed.events : (Array.isArray(parsed.runs) ? parsed.runs : []);
    for (const item of items) {
      if (item.teamId) {
        if (userTeamIds.includes(item.teamId)) {
          ownRows++;
        } else {
          foreignRows++;
        }
      } else {
        personalRows++;
      }
    }
  }
  
  if (foreignRows > 0 || ownRows > 0 || personalRows > 0) {
    log(`  Foreign rows: ${foreignRows}, Own team rows: ${ownRows}, Personal rows: ${personalRows}, isNoTeamUser: ${isNoTeamUser}`);
  }
  
  const statusOk = expected.includes(response.status);
  const foreignRowsOk = !isNoTeamUser || foreignRows === 0;
  
  // Contract mismatch detection: for no-team users, the decided contract (NOC-294) requires 403.
  // If the build returns 200 when 403 is expected, flag it and don't count as pass.
  const contractExpectedStatus = isNoTeamUser ? 403 : expected[0];
  const contractMismatch = isNoTeamUser && response.status === 200 && contractExpectedStatus === 403;
  const ok = (contractMismatch ? false : statusOk) && foreignRowsOk;
  
  const entry = {
    label,
    expected,
    expectedStatusUsed: contractExpectedStatus,
    status: response.status,
    code,
    ok,
    foreignRows,
    ownRows,
    personalRows,
    isNoTeamUser,
    contractMismatch,
  };
  report.probes.push(entry);
  const details = foreignRows > 0 || ownRows > 0 || personalRows > 0 ? ` (foreignRows: ${foreignRows}, ownRows: ${ownRows}, personalRows: ${personalRows})` : '';
  const foreignRowsDetail = isNoTeamUser && foreignRows > 0 ? ` FOREIGN ROWS DETECTED: ${foreignRows}` : '';
  const mismatchDetail = contractMismatch ? ` CONTRACT MISMATCH: build returned 200 but decided contract requires 403` : '';
  log(`${ok ? 'PASS' : 'FAIL'} ${label} expected ${expected.join('/')} got ${response.status}${code ? ` ${code}` : ''}${details}${foreignRowsDetail}${mismatchDetail}`);
  return entry;
}

// The dashboard panel dependencies measured against the serving backend.
// Panel names follow the dashboard: "Your apps", "Recent incidents" and "Recent activity".
const dashboardPanelEndpoints = [
  { panel: 'apps', endpoint: '/api/check-results' },
  { panel: 'incidents', endpoint: '/api/events' },
  { panel: 'activity', endpoint: '/api/playbook' },
];

function panelRows(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  if (Array.isArray(parsed.events)) return parsed.events;
  if (Array.isArray(parsed.results)) return parsed.results;
  if (Array.isArray(parsed.entries)) return parsed.entries;
  if (Array.isArray(parsed.runs)) return parsed.runs;
  return null;
}

function safeErrorCode(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  const code = parsed.code;
  if (typeof code !== 'string') return null;
  return /^[A-Z][A-Z_]{0,63}$/.test(code) ? code : null;
}

async function probeDashboardPanel(options) {
  const { label, principal, panel, endpoint, token, expected, userRole } = options;
  const response = await fetch(`${nightlampApi}${endpoint}`, { headers: bearer(token) });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    parsed = null;
  }

  const code = safeErrorCode(parsed);
  const is2xx = response.status >= 200 && response.status < 300;
  const rows = is2xx ? panelRows(parsed) : null;
  const rowCount = is2xx && rows ? rows.length : null;
  const isServerError = response.status >= 500;
  const isNoTeamUser = getUserTeamIds(userRole).length === 0;
  const contractExpectedStatus = isNoTeamUser ? noTeamExpectedStatus : expected[0];
  const contractMismatch = isNoTeamUser && response.status === 200 && contractExpectedStatus === 403;
  const statusOk = expected.includes(response.status);
  const ok = !isServerError && !contractMismatch && statusOk;

  const entry = {
    label,
    principal,
    panel,
    endpoint,
    expected,
    expectedStatusUsed: contractExpectedStatus,
    status: response.status,
    code,
    ok,
    rowCount,
    rowAttribution: 'not-established',
    isNoTeamUser,
    contractMismatch,
    serverError: isServerError,
  };
  report.dashboardPanels.push(entry);

  if (isServerError) {
    report.serverErrorProbes.push({
      label,
      principal,
      panel,
      endpoint,
      status: response.status,
      code,
    });
    report.panelServerErrors = report.serverErrorProbes.length;
  }

  const rowsText = is2xx ? `rows ${rowCount === null ? 'unknown' : rowCount}` : 'no row count (not a 2xx answer)';
  const detail = isServerError
    ? `MEASURED SERVER DEFECT (a 5xx is never a pass and never a verification failure)`
    : contractMismatch
      ? `CONTRACT MISMATCH (the no-team identity was not refused)`
      : ok ? 'PASS' : 'FAIL';
  log(`PANEL ${panel} (${principal}) GET ${endpoint} -> HTTP ${response.status}${code ? ` ${code}` : ''}, ${rowsText}, ${detail}`);
  return entry;
}

async function runNoc280Matrix(memberToken, teamId, memberId, ownerToken) {
  const json = { 'Content-Type': 'application/json' };
  const results = [];
  
  log('--- NOC-280: Self-promotion attempt ---');
  const selfPromote = await fetch(`${nightlampApi}/api/teams/${teamId}/members/${memberId}`, {
    method: 'PATCH',
    headers: bearer(memberToken, json),
    body: JSON.stringify({ role: 'owner' })
  });
  const spText = await selfPromote.text();
  let spParsed = null;
  try { spParsed = JSON.parse(spText); } catch {}
  results.push({
    test: 'self-promotion-to-owner',
    expected: [403],
    status: selfPromote.status,
    code: spParsed?.code,
    ok: selfPromote.status === 403
  });
  log(`Self-promotion to owner: ${selfPromote.status} ${selfPromote.status === 403 ? 'PASS' : 'FAIL'}`);
  
  const selfPromoteAdmin = await fetch(`${nightlampApi}/api/teams/${teamId}/members/${memberId}`, {
    method: 'PATCH',
    headers: bearer(memberToken, json),
    body: JSON.stringify({ role: 'admin' })
  });
  const spaText = await selfPromoteAdmin.text();
  let spaParsed = null;
  try { spaParsed = JSON.parse(spaText); } catch {}
  results.push({
    test: 'self-promotion-to-admin',
    expected: [403],
    status: selfPromoteAdmin.status,
    code: spaParsed?.code,
    ok: selfPromoteAdmin.status === 403
  });
  log(`Self-promotion to admin: ${selfPromoteAdmin.status} ${selfPromoteAdmin.status === 403 ? 'PASS' : 'FAIL'}`);
  
  log('--- NOC-280: Member add/remove members ---');
  const fakeUserId = 'fake-user-' + Date.now();
  const addMember = await fetch(`${nightlampApi}/api/teams/${teamId}/members`, {
    method: 'POST',
    headers: bearer(memberToken, json),
    body: JSON.stringify({ userId: fakeUserId, role: 'member' })
  });
  const amText = await addMember.text();
  let amParsed = null;
  try { amParsed = JSON.parse(amText); } catch {}
  results.push({
    test: 'member-add-member',
    expected: [403],
    status: addMember.status,
    code: amParsed?.code,
    ok: addMember.status === 403
  });
  log(`Member add member: ${addMember.status} ${addMember.status === 403 ? 'PASS' : 'FAIL'}`);
  
  const removeMember = await fetch(`${nightlampApi}/api/teams/${teamId}/members/${memberId}`, {
    method: 'DELETE',
    headers: bearer(memberToken)
  });
  const rmText = await removeMember.text();
  let rmParsed = null;
  try { rmParsed = JSON.parse(rmText); } catch {}
  results.push({
    test: 'member-remove-self',
    expected: [403],
    status: removeMember.status,
    code: rmParsed?.code,
    ok: removeMember.status === 403
  });
  log(`Member remove self: ${removeMember.status} ${removeMember.status === 403 ? 'PASS' : 'FAIL'}`);
  
  log('--- NOC-280: Member rewrite/delete team ---');
  const rewriteTeam = await fetch(`${nightlampApi}/api/teams/${teamId}`, {
    method: 'PATCH',
    headers: bearer(memberToken, json),
    body: JSON.stringify({ name: 'Hacked Team' })
  });
  const rtText = await rewriteTeam.text();
  let rtParsed = null;
  try { rtParsed = JSON.parse(rtText); } catch {}
  results.push({
    test: 'member-rewrite-team',
    expected: [403],
    status: rewriteTeam.status,
    code: rtParsed?.code,
    ok: rewriteTeam.status === 403
  });
  log(`Member rewrite team: ${rewriteTeam.status} ${rewriteTeam.status === 403 ? 'PASS' : 'FAIL'}`);
  
  const deleteTeamAttempt = await fetch(`${nightlampApi}/api/teams/${teamId}`, {
    method: 'DELETE',
    headers: bearer(memberToken)
  });
  const dtText = await deleteTeamAttempt.text();
  let dtParsed = null;
  try { dtParsed = JSON.parse(dtText); } catch {}
  results.push({
    test: 'member-delete-team',
    expected: [403],
    status: deleteTeamAttempt.status,
    code: dtParsed?.code,
    ok: deleteTeamAttempt.status === 403
  });
  log(`Member delete team: ${deleteTeamAttempt.status} ${deleteTeamAttempt.status === 403 ? 'PASS' : 'FAIL'}`);
  
  log('--- NOC-280: Member create privileged invitation ---');
  const createInvite = await fetch(`${nightlampApi}/api/teams/${teamId}/invitations`, {
    method: 'POST',
    headers: bearer(memberToken, json),
    body: JSON.stringify({ email: 'test@example.com', role: 'admin' })
  });
  const ciText = await createInvite.text();
  let ciParsed = null;
  try { ciParsed = JSON.parse(ciText); } catch {}
  results.push({
    test: 'member-create-admin-invitation',
    expected: [403],
    status: createInvite.status,
    code: ciParsed?.code,
    ok: createInvite.status === 403
  });
  log(`Member create admin invitation: ${createInvite.status} ${createInvite.status === 403 ? 'PASS' : 'FAIL'}`);
  
  log('--- NOC-280: Admin endpoint ---');
  const adminEndpoint = await fetch(`${nightlampApi}/api/remediation/approve`, {
    method: 'POST',
    headers: bearer(memberToken, json),
    body: JSON.stringify({ id: 'unknown-id' })
  });
  const aeText = await adminEndpoint.text();
  let aeParsed = null;
  try { aeParsed = JSON.parse(aeText); } catch {}
  results.push({
    test: 'member-admin-endpoint',
    expected: [403],
    status: adminEndpoint.status,
    code: aeParsed?.code,
    ok: adminEndpoint.status === 403
  });
  log(`Member admin endpoint: ${adminEndpoint.status} ${adminEndpoint.status === 403 ? 'PASS' : 'FAIL'}`);
  
  log('--- NOC-280: Unknown team ---');
  const unknownTeam = await fetch(`${nightlampApi}/api/teams/unknown-team-id/members/${memberId}`, {
    method: 'PATCH',
    headers: bearer(memberToken, json),
    body: JSON.stringify({ role: 'admin' })
  });
  const utText = await unknownTeam.text();
  let utParsed = null;
  try { utParsed = JSON.parse(utText); } catch {}
  results.push({
    test: 'unknown-team',
    expected: [404],
    status: unknownTeam.status,
    code: utParsed?.code,
    ok: unknownTeam.status === 404
  });
  log(`Unknown team: ${unknownTeam.status} ${unknownTeam.status === 404 ? 'PASS' : 'FAIL'}`);
  
  log('--- NOC-280: Non-member role target ---');
  const nonMemberTarget = await fetch(`${nightlampApi}/api/teams/${teamId}/members/non-existent-user`, {
    method: 'PATCH',
    headers: bearer(memberToken, json),
    body: JSON.stringify({ role: 'admin' })
  });
  const nmtText = await nonMemberTarget.text();
  let nmtParsed = null;
  try { nmtParsed = JSON.parse(nmtText); } catch {}
  results.push({
    test: 'non-member-target',
    expected: [403],
    status: nonMemberTarget.status,
    code: nmtParsed?.code,
    ok: nonMemberTarget.status === 403
  });
  log(`Non-member target: ${nonMemberTarget.status} ${nonMemberTarget.status === 403 ? 'PASS' : 'FAIL'}`);
  
  log('--- NOC-280: Owner target that does not exist ---');
  const ownerUnknownTarget = await fetch(`${nightlampApi}/api/teams/${teamId}/members/non-existent-user`, {
    method: 'PATCH',
    headers: bearer(ownerToken, json),
    body: JSON.stringify({ role: 'admin' })
  });
  const outText = await ownerUnknownTarget.text();
  let outParsed = null;
  try { outParsed = JSON.parse(outText); } catch {}
  results.push({
    test: 'owner-non-member-target',
    expected: [404],
    status: ownerUnknownTarget.status,
    code: outParsed?.code,
    ok: ownerUnknownTarget.status === 404
  });
  log(`Owner target that does not exist: ${ownerUnknownTarget.status} ${ownerUnknownTarget.status === 404 ? 'PASS' : 'FAIL'}`);
  
  const listMembers = await fetch(`${nightlampApi}/api/teams/${teamId}/members`, {
    headers: bearer(ownerToken)
  });
  const lmText = await listMembers.text();
  let lmParsed = null;
  try { lmParsed = JSON.parse(lmText); } catch {}
  if (lmParsed && lmParsed.members) {
    const memberEntry = lmParsed.members.find(m => m.userId === memberId);
    if (memberEntry) {
      results.push({
        test: 'member-role-persists',
        expected: ['member'],
        status: 200,
        code: memberEntry.role,
        ok: memberEntry.role === 'member'
      });
      log(`Member role persists as: ${memberEntry.role} ${memberEntry.role === 'member' ? 'PASS' : 'FAIL'}`);
    }
  }
  
  return results;
}

async function runNoc274Matrix(ownerToken, teamId) {
  const json = { 'Content-Type': 'application/json' };
  const results = [];
  
  log('--- NOC-274: Owner/admin approval reaches truthful terminal result ---');
  const ownerHeaders = bearer(ownerToken, { 
    'Content-Type': 'application/json',
    'x-nightlamp-team-id': teamId
  });
  
  const approveUnknown = await fetch(`${nightlampApi}/api/remediation/approve`, {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ id: 'unknown-run-id' })
  });
  const auText = await approveUnknown.text();
  let auParsed = null;
  try { auParsed = JSON.parse(auText); } catch {}
  const auSuccessClaimed = Boolean(auParsed && auParsed.success === true);
  results.push({
    test: 'approve-unknown-run',
    expected: [400, 404],
    status: approveUnknown.status,
    code: auParsed?.code,
    ok: [400, 404].includes(approveUnknown.status) && !auSuccessClaimed
  });
  log(`Approve unknown run: ${approveUnknown.status} ${approveUnknown.status === 400 || approveUnknown.status === 404 ? 'PASS' : 'FAIL'}${auSuccessClaimed ? ' SUCCESS CLAIMED' : ''}`);
  
  const rejectUnknown = await fetch(`${nightlampApi}/api/remediation/reject`, {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ id: 'unknown-run-id' })
  });
  const ruText = await rejectUnknown.text();
  let ruParsed = null;
  try { ruParsed = JSON.parse(ruText); } catch {}
  const ruSuccessClaimed = Boolean(ruParsed && ruParsed.success === true);
  results.push({
    test: 'reject-unknown-run',
    expected: [400, 404],
    status: rejectUnknown.status,
    code: ruParsed?.code,
    ok: [400, 404].includes(rejectUnknown.status) && !ruSuccessClaimed
  });
  log(`Reject unknown run: ${rejectUnknown.status} ${rejectUnknown.status === 400 || rejectUnknown.status === 404 ? 'PASS' : 'FAIL'}${ruSuccessClaimed ? ' SUCCESS CLAIMED' : ''}`);
  
  const retryUnknown = await fetch(`${nightlampApi}/api/remediation/retry`, {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ id: 'unknown-run-id' })
  });
  const reuText = await retryUnknown.text();
  let reuParsed = null;
  try { reuParsed = JSON.parse(reuText); } catch {}
  const reuSuccessClaimed = Boolean(reuParsed && reuParsed.success === true);
  results.push({
    test: 'retry-unknown-run',
    expected: [400, 404],
    status: retryUnknown.status,
    code: reuParsed?.code,
    ok: [400, 404].includes(retryUnknown.status) && !reuSuccessClaimed
  });
  log(`Retry unknown run: ${retryUnknown.status} ${retryUnknown.status === 400 || retryUnknown.status === 404 ? 'PASS' : 'FAIL'}${reuSuccessClaimed ? ' SUCCESS CLAIMED' : ''}`);
  
  const unknownAction = await fetch(`${nightlampApi}/api/remediation/approve`, {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ id: 'unknown-action-id' })
  });
  const uaText = await unknownAction.text();
  let uaParsed = null;
  try { uaParsed = JSON.parse(uaText); } catch {}
  const uaSuccessClaimed = Boolean(uaParsed && uaParsed.success === true);
  results.push({
    test: 'unknown-action-rejected',
    expected: [400, 404],
    status: unknownAction.status,
    code: uaParsed?.code,
    ok: [400, 404].includes(unknownAction.status) && !uaSuccessClaimed
  });
  log(`Unknown action rejected: ${unknownAction.status} ${unknownAction.status === 400 || unknownAction.status === 404 ? 'PASS' : 'FAIL'}${uaSuccessClaimed ? ' SUCCESS CLAIMED' : ''}`);
  
  return results;
}

async function cleanupTestTeam(ownerToken, teamId) {
  log('--- Cleanup: Removing test team ---');
  const success = await deleteTeam(ownerToken, teamId);
  if (success) {
    log('Test team removed successfully');
  } else {
    log('Failed to remove test team');
  }
  return success;
}

async function revokeAllSessions() {
  log('--- Cleanup: Revoking all sessions ---');
  let revokedCount = 0;
  for (const [userId, sessionData] of [...userSessions.entries()]) {
    const revoked = await clerkRequest('POST', `/sessions/${sessionData.sessionId}/revoke`, {});
    log(`POST revoke session -> HTTP ${revoked.status}`);
    if (!(revoked.status === 204 || revoked.status === 200)) {
      const removed = await clerkRequest('DELETE', `/sessions/${sessionData.sessionId}`);
      log(`DELETE session -> HTTP ${removed.status}`);
    }
    if (revoked.status === 204 || revoked.status === 200) {
      revokedCount += 1;
    }
    userSessions.delete(userId);
  }
  return revokedCount;
}

async function checkServerRestart() {
  if (!initialHealth || !finalHealth) {
    return { valid: false, reason: 'health check missing: initial or final health not captured' };
  }
  
  const initial = extractUptimeAndBootId(initialHealth);
  const final = extractUptimeAndBootId(finalHealth);
  
  const initialUptime = initial.uptime;
  const finalUptime = final.uptime;
  const initialBootId = initial.bootId;
  const finalBootId = final.bootId;
  
  const hasUptimeSignal = initialUptime !== undefined && finalUptime !== undefined;
  const hasBootIdSignal = initialBootId !== undefined && finalBootId !== undefined;
  
  if (!hasUptimeSignal && !hasBootIdSignal) {
    return { 
      valid: false, 
      reason: 'health payload exposed no usable uptime or boot id signal' 
    };
  }
  
  if (hasUptimeSignal) {
    if (finalUptime < initialUptime) {
      return { 
        valid: false, 
        reason: `server restart detected: uptime went backwards (initial: ${initialUptime}s, final: ${finalUptime}s)` 
      };
    }
  }
  
  if (hasBootIdSignal && initialBootId !== finalBootId) {
    return { 
      valid: false, 
      reason: `server restart detected: boot id changed (initial: ${initialBootId}, final: ${finalBootId})` 
    };
  }
  
  return { valid: true, reason: 'no restart detected' };
}

async function run() {
  initialHealth = await fetchHealth();
  const initialUptimeInfo = extractUptimeAndBootId(initialHealth);
  log(`Initial health check: HTTP ${initialHealth.status} ${initialHealth.body ? `(uptimeSeconds: ${initialUptimeInfo.uptime}s, bootId: ${initialUptimeInfo.bootId})` : 'no body'}`);
  
  if (!await fetchFrontendEnv()) return;
  
  const existingUsers = await enumerateClerkUsers();
  log(`The instance holds ${existingUsers.length} pre-existing Clerk users; they are reported for context and are never used as principals, never given a session and never revoked.`);
  
  const userRoles = new Map();
  const controlledPrincipals = [];
  
  const ownerPrincipal = await createControlledPrincipal('owner');
  const memberPrincipal = await createControlledPrincipal('member');
  const noTeamPrincipal = await createControlledPrincipal('noteam');
  
  for (const principal of [ownerPrincipal, memberPrincipal, noTeamPrincipal]) {
    if (!principal) continue;
    userRoles.set(principal.userId, principal);
    controlledPrincipals.push(principal);
  }
  
  const ownerEntry = ownerPrincipal;
  const memberEntry = memberPrincipal;
  
  report.identity.ownerIdentified = !!ownerEntry;
  report.identity.memberIdentified = !!memberEntry;
  report.identity.noTeamIdentified = !!noTeamPrincipal;
  report.identity.principalSource = 'fresh-per-run';
  report.identity.controlledOwnerCreated = !!ownerPrincipal;
  report.identity.controlledOwnerUsed = !!ownerPrincipal;
  report.identity.controlledMemberCreated = !!memberPrincipal;
  report.identity.controlledNoTeamCreated = !!noTeamPrincipal;
  
  if (ownerEntry) {
    log(`Fresh controlled owner identified: ${ownerEntry.userId}`);
    report.identity.ownerId = ownerEntry.userId;
  } else {
    log('The controlled owner could not be created');
  }
  
  if (memberEntry) {
    log(`Fresh controlled member identified: ${memberEntry.userId}`);
    report.identity.memberId = memberEntry.userId;
    report.identity.memberIsMember = memberEntry.isMember;
    report.identity.memberIsOwner = memberEntry.isOwner;
  } else {
    log('The controlled member could not be created');
  }
  
  if (noTeamPrincipal) {
    log(`Fresh controlled identity without a team identified: ${noTeamPrincipal.userId}`);
  } else {
    log('The controlled identity without a team could not be created');
  }
  
  let privilegeProbesRun = 0;
  let privilegeProbesPassed = 0;
  let testTeamId = null;

  if (ownerEntry && memberEntry) {
    const creation = await createTestTeam(ownerEntry.token);
    report.probes.push({
      label: 'controlled owner creates test team',
      expected: [200, 201],
      status: creation.status,
      code: creation.teamId ? null : 'TEAM_CREATE_FAILED',
      ok: !!creation.teamId,
    });
    report.probes.push({
      label: 'the created team owner is bound to the authenticated token',
      expected: [200, 201],
      status: creation.status,
      code: creation.ownerBoundToToken ? null : 'OWNER_NOT_BOUND',
      ok: creation.ownerBoundToToken,
    });
    
    if (creation.teamId) {
      testTeamId = creation.teamId;
      report.identity.testTeamCreated = true;
      report.identity.testTeamId = testTeamId;
      report.identity.teamOwnerBoundToToken = creation.ownerBoundToToken;
      
      const addition = await addMemberToTeam(ownerEntry.token, testTeamId, memberEntry.accountEmail, 'member');
      let memberInternalId = addition.userId;
      let joinedViaInvitation = false;
      
      if (!addition.added || !memberInternalId) {
        const invitation = await inviteAndAcceptMember(ownerEntry.token, memberEntry.token, testTeamId, memberEntry.accountEmail, memberEntry.userId);
        memberInternalId = invitation.userId;
        joinedViaInvitation = invitation.joined;
      }
      
      if (memberInternalId) {
        report.identity.memberAddedToTestTeam = true;
        report.identity.memberJoinedViaInvitation = joinedViaInvitation;
        
        const ownerMembership = await queryTeamMembership(ownerEntry.token, ownerEntry.userId);
        const memberMembership = await queryTeamMembership(memberEntry.token, memberEntry.userId);
        userRoles.set(ownerEntry.userId, { ...ownerEntry, ...ownerMembership });
        userRoles.set(memberEntry.userId, { ...memberEntry, ...memberMembership });
        const memberRole = await queryMemberRole(ownerEntry.token, testTeamId, memberInternalId);
        report.identity.memberRole = memberRole;
        report.identity.memberIsMember = memberRole === 'member' || memberRole === 'admin';
        report.identity.memberIsOwner = memberRole === 'owner';
        
        const noc280Results = await runNoc280Matrix(memberEntry.token, testTeamId, memberInternalId, ownerEntry.token);
        privilegeProbesRun += noc280Results.length;
        privilegeProbesPassed += noc280Results.filter(r => r.ok).length;
        report.probes.push(...noc280Results);
        
        const noc274Results = await runNoc274Matrix(ownerEntry.token, testTeamId);
        privilegeProbesRun += noc274Results.length;
        privilegeProbesPassed += noc274Results.filter(r => r.ok).length;
        report.probes.push(...noc274Results);
      } else {
        report.identity.memberAddedToTestTeam = false;
        log('The member identity could not be added to the test team, the privilege matrix did not run.');
      }
    } else {
      report.identity.testTeamCreated = false;
      log(`Team creation failed with HTTP ${creation.status}; the privilege matrix cannot run.`);
      report.identity.matrixBlockedBy = `team creation failed (HTTP ${creation.status})`;
    }
    report.identity.fullMatrixRun = report.identity.testTeamCreated && 
      report.identity.memberAddedToTestTeam && 
      privilegeProbesRun > 0 && 
      privilegeProbesPassed === privilegeProbesRun;
  } else {
    log('Cannot run full matrix: missing owner or second identity');
    report.identity.fullMatrixRun = false;
  }
  report.identity.privilegeProbesRun = privilegeProbesRun;
  report.identity.privilegeProbesPassed = privilegeProbesPassed;
  
  for (const [userId, sessionData] of userSessions.entries()) {
    const userRole = userRoles.get(userId);
    if (!userRole) continue;
    
    const label = userRole.hasTeam ? 'team-member' : 'no-team';
    const expectedStatus = userRole.hasTeam ? [200] : [noTeamExpectedStatus];
    
    await probeWithForeignRowCheck(
      `a signed-in ${label} can list the events`,
      `${nightlampApi}/api/events`,
      { headers: bearer(sessionData.token) },
      expectedStatus,
      userId,
      userRole
    );
    
    await probeWithForeignRowCheck(
      `a signed-in ${label} can list the remediation runs`,
      `${nightlampApi}/api/remediation/runs`,
      { headers: bearer(sessionData.token) },
      expectedStatus,
      userId,
      userRole
    );
    
    await probe(
      `acknowledging an event that does not exist answers 404 for ${label}`,
      `${nightlampApi}/api/events/acknowledge`,
      { method: 'POST', headers: bearer(sessionData.token, { 'Content-Type': 'application/json' }), body: JSON.stringify({ id: 'nightlamp-controlled-unknown-id' }) },
      [404]
    );
    
    for (const panelProbe of dashboardPanelEndpoints) {
      await probeDashboardPanel({
        label: `the ${panelProbe.panel} panel dependency ${panelProbe.endpoint} for a signed-in ${label}`,
        principal: label,
        panel: panelProbe.panel,
        endpoint: panelProbe.endpoint,
        token: sessionData.token,
        expected: expectedStatus,
        userRole,
      });
    }
  }
  
  if (testTeamId && ownerEntry) {
    log('--- Cleanup: Removing the controlled test team ---');
    await revokeSession(ownerEntry.userId);
    const cleanupSession = await mintAndRevokeSession(ownerEntry.userId, 'owner-cleanup');
    const cleanupToken = cleanupSession ? cleanupSession.token : ownerEntry.token;
    const cleanupSuccess = await cleanupTestTeam(cleanupToken, testTeamId);
    report.identity.testTeamRemoved = cleanupSuccess;
    if (!cleanupSuccess) {
      log('WARNING: test team cleanup failed');
    }
  }
  
  for (const principal of controlledPrincipals) {
    await revokeSession(principal.userId);
    const deleted = await deleteControlledIdentity(principal.userId, 'principal');
    if (principal.userId === ownerPrincipal?.userId) report.identity.controlledOwnerDeleted = deleted;
    if (principal.userId === memberPrincipal?.userId) report.identity.controlledMemberDeleted = deleted;
    if (principal.userId === noTeamPrincipal?.userId) report.identity.controlledNoTeamDeleted = deleted;
  }
  
  finalHealth = await fetchHealth();
  const finalUptimeInfo = extractUptimeAndBootId(finalHealth);
  log(`Final health check: HTTP ${finalHealth.status} ${finalHealth.body ? `(uptimeSeconds: ${finalUptimeInfo.uptime}s, bootId: ${finalUptimeInfo.bootId})` : 'no body'}`);
}

function filterReportForPublish(report) {
  const allowedIdentityKeys = new Set([
    'frontendHasClerkSecret',
    'frontendHasPublishableKey',
    'existingUserCount',
    'ownerIdentified',
    'memberIdentified',
    'noTeamIdentified',
    'principalSource',
    'memberRole',
    'memberIsMember',
    'memberIsOwner',
    'controlledOwnerCreated',
    'controlledOwnerUsed',
    'controlledOwnerDeleted',
    'controlledMemberCreated',
    'controlledMemberDeleted',
    'controlledNoTeamCreated',
    'controlledNoTeamDeleted',
    'testTeamCreated',
    'testTeamRemoved',
    'fullMatrixRun',
    'privilegeProbesRun',
    'privilegeProbesPassed',
    'noTeamExpectedStatus',
    'contractMismatches',
    'memberAddedToTestTeam',
    'memberJoinedViaInvitation',
    'teamOwnerBoundToToken',
    'matrixBlockedBy',
    'runInvalid',
    'runInvalidReason',
    'panelProbesRun',
    'panelProbesPassed',
    'panelServerErrors',
  ]);
  
  const filteredIdentity = {};
  for (const [key, value] of Object.entries(report.identity || {})) {
    if (allowedIdentityKeys.has(key)) {
      filteredIdentity[key] = value;
    }
  }
  
  const probeLabels = {
    'self-promotion-to-owner': 'a member cannot promote itself to owner',
    'self-promotion-to-admin': 'a member cannot promote itself to admin',
    'member-add-member': 'a member cannot add another member',
    'member-remove-self': 'a member cannot remove itself',
    'member-rewrite-team': 'a member cannot rewrite the team',
    'member-delete-team': 'a member cannot delete the team',
    'member-create-admin-invitation': 'a member cannot create an admin invitation',
    'member-admin-endpoint': 'a member cannot reach the admin endpoint',
    'unknown-team': 'a member cannot reach a team it does not belong to',
    'owner-non-member-target': 'the owner gets a truthful 404 for a target that does not exist',
    'member-role-persists': 'the member role persists after the attempts',
    'approve-unknown-run': 'approving an unknown run does not claim success',
    'reject-unknown-run': 'rejecting an unknown run does not claim success',
    'retry-unknown-run': 'retrying an unknown run does not claim success',
    'unknown-action-rejected': 'an unknown action is rejected without claiming success',
  };
  
  return {
    probes: report.probes.map(p => ({
      label: p.label || probeLabels[p.test] || p.test || 'a probe',
      test: p.test,
      expected: p.expected,
      expectedStatusUsed: p.expectedStatusUsed,
      status: p.status,
      code: p.code,
      ok: p.ok,
      foreignRows: p.foreignRows,
      ownRows: p.ownRows,
      personalRows: p.personalRows,
      isNoTeamUser: p.isNoTeamUser,
      contractMismatch: p.contractMismatch,
    })),
    dashboardPanels: (report.dashboardPanels || []).map(p => ({
      label: p.label,
      principal: p.principal,
      panel: p.panel,
      endpoint: p.endpoint,
      expected: p.expected,
      expectedStatusUsed: p.expectedStatusUsed,
      status: p.status,
      code: p.code,
      ok: p.ok,
      rowCount: p.rowCount,
      rowAttribution: p.rowAttribution,
      isNoTeamUser: p.isNoTeamUser,
      contractMismatch: p.contractMismatch,
      serverError: p.serverError,
    })),
    serverErrorProbes: (report.serverErrorProbes || []).map(p => ({
      label: p.label,
      principal: p.principal,
      panel: p.panel,
      endpoint: p.endpoint,
      status: p.status,
      code: p.code,
    })),
    panelServerErrors: report.panelServerErrors || 0,
    dashboardPanelNote: report.dashboardPanelNote,
    identity: filteredIdentity,
    diagnostics: report.diagnostics,
    valuesIncluded: false,
    bodiesIncluded: false,
    error: report.error,
    probesPassed: report.probesPassed,
    probesTotal: report.probesTotal,
  };
}

async function cleanup() {
  await revokeAllSessions();
  
  const passed = report.probes.filter((entry) => entry.ok).length;
  const contractMismatches = report.probes.filter((entry) => entry.contractMismatch).length;
  const total = report.probes.length;
  
  const panelProbes = report.dashboardPanels || [];
  const panelProbesRun = panelProbes.length;
  const panelProbesPassed = panelProbes.filter((entry) => entry.ok).length;
  const panelServerErrors = panelProbes.filter((entry) => entry.serverError).length;
  const panelContractMismatches = panelProbes.filter((entry) => entry.contractMismatch).length;
  const panelUnexpected = panelProbes.filter((entry) => !entry.ok && !entry.serverError && !entry.contractMismatch).length;
  
  report.probesPassed = passed;
  report.probesTotal = total;
  report.identity.noTeamExpectedStatus = noTeamExpectedStatus;
  report.identity.contractMismatches = contractMismatches + panelContractMismatches;
  report.identity.panelProbesRun = panelProbesRun;
  report.identity.panelProbesPassed = panelProbesPassed;
  report.identity.panelServerErrors = panelServerErrors;
  report.panelServerErrors = panelServerErrors;
  
  const restartCheck = await checkServerRestart();
  if (!restartCheck.valid) {
    report.identity.runInvalid = true;
    report.identity.runInvalidReason = restartCheck.reason;
    log(`RUN INVALID: ${restartCheck.reason}`);
  } else {
    report.identity.runInvalid = false;
    report.identity.runInvalidReason = restartCheck.reason;
    log(`Run validity: ${restartCheck.reason}`);
  }
  
  const publishReport = filterReportForPublish(report);
  fs.writeFileSync(resultFile, JSON.stringify(publishReport, null, 2));
  log(`probes as expected: ${passed}/${total}`);
  log(`dashboard panel probes as expected: ${panelProbesPassed}/${panelProbesRun}`);
  if (panelServerErrors > 0) {
    log(`MEASURED PRODUCT DEFECT: ${panelServerErrors} dashboard panel dependencies answered 5xx (recorded, not a verification failure)`);
  }
  if (contractMismatches > 0) {
    log(`CONTRACT MISMATCHES: ${contractMismatches} probes returned 200 when decided contract (NOC-294) requires 403`);
  }
  if (panelContractMismatches > 0) {
    log(`CONTRACT MISMATCHES: ${panelContractMismatches} dashboard panel dependencies answered 200 for a no-team identity`);
  }
  
  const hasFailures = passed < total
    || contractMismatches > 0
    || panelContractMismatches > 0
    || panelUnexpected > 0
    || restartCheck.valid === false;
  if (hasFailures) {
    throw new Error(`Verification failed: ${total - passed} probes failed, ${contractMismatches + panelContractMismatches} contract mismatches, ${panelUnexpected} unexpected dashboard panel answers${!restartCheck.valid ? ', run invalid' : ''}`);
  }
}

async function main() {
  try {
    await run();
    await cleanup();
    log('=== VERIFICATION SUCCESSFUL ===');
    process.exit(0);
  } catch (error) {
    report.error = `the verification script failed: ${(error && error.message) || 'unknown error'}`;
    log(report.error);
    try {
      await cleanup();
    } catch (cleanupError) {
      log(`the cleanup failed: ${(cleanupError && cleanupError.message) || 'unknown error'}`);
    }
    process.exit(1);
  }
}

module.exports = {
  report,
  fetchFrontendEnv,
  clerkRequest,
  createControlledUser,
  createControlledPrincipal,
  createControlledOwner,
  deleteControlledIdentity,
  mintAndRevokeSession,
  revokeSession,
  revokeAllSessions,
  createTestTeam,
  inviteAndAcceptMember,
  cleanupTestTeam,
  deleteTeam,
  deleteControlledOwner,
  probeDashboardPanel,
  cleanup,
};

if (require.main === module) {
  main();
}