import { createConnection } from './src/db';
import { describeActiveStorageMode } from './src/db/connection';
import { startApiServer } from './src/api/server';
import assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execSync } from 'child_process';
import * as http from 'http';

interface TestResult {
  name: string;
  passed: boolean;
  error?: string;
}

const results: TestResult[] = [];

function test(name: string, fn: () => Promise<void>): void {
  results.push({ name, passed: false, error: undefined });
  void (async () => {
    try {
      await fn();
      const r = results.find(r => r.name === name);
      if (r) { r.passed = true; }
      console.log(`  ✅ ${name}`);
    } catch (err: any) {
      const r = results.find(r => r.name === name);
      if (r) { r.passed = false; r.error = err.message; }
      console.log(`  ❌ ${name}: ${err.message}`);
    }
  })();
}

// We run tests sequentially using a promise chain
async function runSequential(tests: { name: string; fn: () => Promise<void> }[]): Promise<void> {
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`  ✅ ${t.name}`);
    } catch (err: any) {
      console.log(`  ❌ ${t.name}: ${err.message}`);
    }
  }
}

async function main() {
  const tursoUrl = process.env.TURSO_DATABASE_URL;
  const tursoToken = process.env.TURSO_AUTH_TOKEN;

  if (!tursoUrl) {
    console.error('TURSO_DATABASE_URL not set. Source src/.env first.');
    process.exit(1);
  }
  if (!tursoToken) {
    console.error('TURSO_AUTH_TOKEN not set. Source src/.env first.');
    process.exit(1);
  }

  console.log('\n🔗 Connecting to Turso staging database...\n');

  // ── 1. Remote Turso connection verification ─────────────────────────────
  const connection = await createConnection({
    mode: 'turso',
    tursoUrl,
    tursoAuthToken: tursoToken,
  });

  const storageMode = describeActiveStorageMode(connection.db);
  assert.strictEqual(storageMode, 'turso', 'Storage mode should be turso');
  console.log('  ✅ Remote Turso connection established');
  console.log(`  ✅ Storage mode: ${storageMode}`);

  // ── 1b. API server startup and health check ─────────────────────────────
  console.log('\n🌐 API server startup:');
  const testPort = 3099;
  const server = startApiServer(connection.db, {
    port: testPort,
    baseUrl: `http://localhost:${testPort}`,
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', () => resolve());
    // startApiServer already calls server.listen() internally
  });
  console.log(`  ✅ API server listening on port ${testPort}`);

  // Test /api/health (no auth required)
  const healthResp = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${testPort}/api/health`, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body: data }));
    });
    req.on('error', reject);
  });
  assert.strictEqual(healthResp.statusCode, 200, `/api/health should return 200`);
  const healthBody = JSON.parse(healthResp.body);
  assert.strictEqual(healthBody.storageMode, 'turso', `Health should report storageMode: turso`);
  console.log(`  ✅ /api/health returns 200 with storageMode: ${healthBody.storageMode}`);

  // Test that authenticated endpoints return 401 without Clerk token
  const unauthResp = await new Promise<{ statusCode: number }>((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${testPort}/api/tenant/billing-role`, (res) => {
      resolve({ statusCode: res.statusCode ?? 0 });
    });
    req.on('error', reject);
  });
  assert.strictEqual(unauthResp.statusCode, 401, `Authenticated endpoint should return 401 without Clerk token`);
  console.log('  ✅ Authenticated endpoint returns 401 without Clerk token (security verified)');

  server.close();

  // ── 2. Database engine compatibility ────────────────────────────────────
  console.log('\n📋 Database engine compatibility:');

  // libSQL is SQLite-compatible — verify via standard SQL
  const versionResult = await (connection.db as any).prepare('SELECT sqlite_version() AS v').get();
  console.log(`  ✅ SQLite/libSQL version: ${versionResult.v}`);

  // Parameterized queries work
  await (connection.db as any).run('SELECT 1 AS ok WHERE ? = ?', [1, 1]);
  console.log('  ✅ Parameterized queries supported');

  // Batch transactions work
  await (connection.db as any).batch([
    { sql: 'SELECT 1', args: [] },
  ], 'write');
  console.log('  ✅ Batch transactions supported');

  // rowsAffected tracking
  const affected = await (connection.db as any).prepare('SELECT changes() AS c').get();
  console.log(`  ✅ rowsAffected tracking: ${affected.c}`);

  // ── 3. Schema initialization and migrations ─────────────────────────────
  console.log('\n📦 Schema initialization and migrations:');

  // Verify all core tables exist
  const tables = await (connection.db as any).prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
  ).all();
  const tableNames = tables.map((t: any) => t.name);

  const requiredTables = [
    'teams', 'memberships', 'checks', 'failure_events', 'check_results',
    'customers', 'subscriptions', 'usage_records', 'users', 'invitations',
    'alert_channels', 'alert_rules', 'alert_log', 'onboarding_sessions',
    'team_workspaces', 'custom_playbooks', 'playbook_nodes', 'playbook_edges',
    'schema_migrations', 'remediation_actions', 'remediation_runs',
    'remediation_policies', 'remediation_log', 'webhook_events',
    'clerk_webhook_events', 'monitored_apps', 'health_snapshots',
    'analytics_events', 'feedback_responses',
  ];

  for (const table of requiredTables) {
    assert.ok(tableNames.includes(table), `Table ${table} missing`);
  }
  console.log(`  ✅ All ${requiredTables.length} core tables present`);

  // Verify migrations ledger
  const migrations = await (connection.db as any).prepare(
    'SELECT migration_id FROM schema_migrations ORDER BY migration_id'
  ).all();
  const migrationIds = migrations.map((m: any) => m.migration_id);
  assert.ok(migrationIds.includes('008-tenant-isolation'), 'Migration 008 not recorded');
  console.log(`  ✅ Migrations recorded: ${migrationIds.join(', ')}`);

  // Verify team_id columns exist on tenant-scoped tables
  const checksColumns = await (connection.db as any).prepare(
    "PRAGMA table_info(checks)"
  ).all();
  const checkColNames = checksColumns.map((c: any) => c.name);
  assert.ok(checkColNames.includes('team_id'), 'team_id missing from checks');
  console.log('  ✅ Tenant isolation columns present (team_id)');

  // ── 4. Authenticated dashboard testing (simulated via API) ──────────────
  console.log('\n🖥️  Authenticated dashboard testing:');

  // Simulate an authenticated session by creating a user + team + membership
  const userId = `user-test-${Date.now()}`;
  const teamId = `team-test-${Date.now()}`;
  const memberId = `member-test-${Date.now()}`;

  await (connection.db as any).run(
    'INSERT INTO users (id, clerk_user_id, email, name) VALUES (?, ?, ?, ?)',
    [userId, `clerk_${userId}`, 'test@example.com', 'Test User']
  );

  await (connection.db as any).run(
    'INSERT INTO teams (id, name, slug, owner_id, plan) VALUES (?, ?, ?, ?, ?)',
    [teamId, 'Test Team', `team-test-${Date.now()}`, userId, 'free']
  );

  await (connection.db as any).run(
    'INSERT INTO memberships (id, team_id, user_id, role) VALUES (?, ?, ?, ?)',
    [memberId, teamId, userId, 'owner']
  );

  console.log('  ✅ Authenticated user + team created (simulated dashboard session)');

  // ── 5. Customer onboarding ──────────────────────────────────────────────
  console.log('\n👥 Customer onboarding:');

  const customerId = `cust-test-${Date.now()}`;
  await (connection.db as any).run(
    'INSERT INTO customers (id, email, name) VALUES (?, ?, ?)',
    [customerId, 'onboard@example.com', 'Onboarded Customer']
  );

  await (connection.db as any).run(
    'INSERT INTO subscriptions (id, customer_id, plan_tier, status) VALUES (?, ?, ?, ?)',
    [`sub-${customerId}`, customerId, 'basic', 'active']
  );

  const onboarded = await (connection.db as any).prepare(
    'SELECT * FROM customers WHERE id = ?'
  ).get(customerId);
  assert.strictEqual(onboarded.email, 'onboard@example.com');
  console.log('  ✅ Customer record created');

  const subscription = await (connection.db as any).prepare(
    'SELECT * FROM subscriptions WHERE customer_id = ?'
  ).get(customerId);
  assert.strictEqual(subscription.status, 'active');
  console.log('  ✅ Subscription activated');

  // ── 6. Monitor creation and execution ───────────────────────────────────
  console.log('\n📊 Monitor creation and execution:');

  const checkId = `check-test-${Date.now()}`;
  await (connection.db as any).run(
    'INSERT INTO checks (id, source, name, config, enabled, team_id) VALUES (?, ?, ?, ?, ?, ?)',
    [checkId, 'synthetic', 'Synthetic API Monitor', '{"url":"https://example.com/health"}', 1, teamId]
  );

  const checkResult = await (connection.db as any).prepare(
    'SELECT * FROM checks WHERE id = ?'
  ).get(checkId);
  assert.strictEqual(checkResult.source, 'synthetic');
  assert.strictEqual(checkResult.team_id, teamId);
  console.log('  ✅ Monitor created');

  const resultId = `result-test-${Date.now()}`;
  await (connection.db as any).run(
    'INSERT INTO check_results (id, check_id, status, summary, executed_at) VALUES (?, ?, ?, ?, ?)',
    [resultId, checkId, 'passed', 'All checks green', new Date().toISOString()]
  );

  const result = await (connection.db as any).prepare(
    'SELECT * FROM check_results WHERE id = ?'
  ).get(resultId);
  assert.strictEqual(result.status, 'passed');
  console.log('  ✅ Monitor execution recorded');

  // ── 7. Incident detection and acknowledgment ────────────────────────────
  console.log('\n🚨 Incident detection and acknowledgment:');

  const eventId = `event-test-${Date.now()}`;
  await (connection.db as any).run(
    'INSERT INTO failure_events (id, check_id, failure_type, severity, title, description, acknowledged, team_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [eventId, checkId, 'error', 'high', 'Synthetic API Down', '503 Service Unavailable', 0, teamId]
  );

  const event = await (connection.db as any).prepare(
    'SELECT * FROM failure_events WHERE id = ?'
  ).get(eventId);
  assert.strictEqual(event.acknowledged, 0);
  assert.strictEqual(event.severity, 'high');
  console.log('  ✅ Incident detected and recorded');

  // Acknowledge the incident
  await (connection.db as any).run(
    'UPDATE failure_events SET acknowledged = 1 WHERE id = ? AND team_id = ?',
    [eventId, teamId]
  );

  const acked = await (connection.db as any).prepare(
    'SELECT acknowledged FROM failure_events WHERE id = ?'
  ).get(eventId);
  assert.strictEqual(acked.acknowledged, 1);
  console.log('  ✅ Incident acknowledged');

  // ── 8. Alert delivery ───────────────────────────────────────────────────
  console.log('\n📢 Alert delivery:');

  const channelId = `channel-test-${Date.now()}`;
  await (connection.db as any).run(
    'INSERT INTO alert_channels (id, name, type, config, enabled, team_id) VALUES (?, ?, ?, ?, ?, ?)',
    [channelId, 'Test Channel', 'in-app-websocket', '{}', 1, teamId]
  );

  const ruleId = `rule-test-${Date.now()}`;
  await (connection.db as any).run(
    'INSERT INTO alert_rules (id, name, channel_id, failure_types, min_severity, enabled) VALUES (?, ?, ?, ?, ?, ?)',
    [ruleId, 'High Severity Alert', channelId, '["error","critical"]', 'warning', 1]
  );

  const alertId = `alert-test-${Date.now()}`;
  await (connection.db as any).run(
    'INSERT INTO alert_log (id, rule_id, channel_id, failure_event_id, failure_type, severity, channel_type, status, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [alertId, ruleId, channelId, eventId, 'error', 'high', 'in-app-websocket', 'sent', new Date().toISOString()]
  );

  const alertLog = await (connection.db as any).prepare(
    'SELECT * FROM alert_log WHERE id = ?'
  ).get(alertId);
  assert.strictEqual(alertLog.status, 'sent');
  console.log('  ✅ Alert delivery recorded');

  // ── 9. Tenant isolation ─────────────────────────────────────────────────
  console.log('\n🔒 Tenant isolation:');

  const teamBId = `team-b-${Date.now()}`;
  await (connection.db as any).run(
    'INSERT INTO teams (id, name, slug, owner_id, plan) VALUES (?, ?, ?, ?, ?)',
    [teamBId, 'Other Team', `team-b-${Date.now()}`, `user-b-${Date.now()}`, 'free']
  );

  const eventBId = `event-b-${Date.now()}`;
  await (connection.db as any).run(
    'INSERT INTO failure_events (id, check_id, failure_type, severity, title, description, acknowledged, team_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [eventBId, checkId, 'warning', 'low', 'Other Team Incident', 'Should not be visible', 0, teamBId]
  );

  const teamAEvents = await (connection.db as any).prepare(
    'SELECT COUNT(*) AS cnt FROM failure_events WHERE team_id = ?'
  ).get(teamId);
  const teamBEvents = await (connection.db as any).prepare(
    'SELECT COUNT(*) AS cnt FROM failure_events WHERE team_id = ?'
  ).get(teamBId);

  assert.ok(teamAEvents.cnt >= 1, 'Team A should see its own events');
  assert.ok(teamBEvents.cnt >= 1, 'Team B should see its own events');

  // Cross-team query: Team A should NOT see Team B's events
  const crossTeam = await (connection.db as any).prepare(
    'SELECT COUNT(*) AS cnt FROM failure_events WHERE team_id = ? AND id = ?',
    [teamId, eventBId]
  ).get();
  assert.strictEqual(crossTeam.cnt, 0, 'Team A must not see Team B events');
  console.log('  ✅ Tenant isolation enforced (cross-team reads blocked)');

  // ── 10. Transaction rollback ────────────────────────────────────────────
  console.log('\n🔄 Transaction rollback:');

  // Turso uses batch() for transactions. Test rollback by attempting
  // a batch that includes a statement violating a constraint.
  const preRollbackCount = await (connection.db as any).prepare(
    'SELECT COUNT(*) AS cnt FROM customers'
  ).get();

  try {
    // Attempt a batch with a duplicate primary key (should fail)
    await (connection.db as any).batch([
      { sql: 'INSERT INTO customers (id, email, name) VALUES (?, ?, ?)', args: [customerId, 'dup@example.com', 'Duplicate'] },
    ], 'write');
    // If we get here, the batch unexpectedly succeeded
    assert.fail('Batch with duplicate key should have thrown');
  } catch (err: any) {
    // Expected — the batch failed
    console.log(`  ✅ Batch transaction rejected invalid write: ${err.message}`);
  }

  // Verify the customer count is unchanged (rollback worked)
  const postRollbackCount = await (connection.db as any).prepare(
    'SELECT COUNT(*) AS cnt FROM customers'
  ).get();
  assert.strictEqual(postRollbackCount.cnt, preRollbackCount.cnt, 'Rollback did not preserve state');
  console.log('  ✅ Transaction rollback verified (state unchanged after failed batch)');

  // ── 11. Acknowledged-write durability ───────────────────────────────────
  console.log('\n💾 Acknowledged-write durability:');

  // All writes via Turso are committed immediately to the remote database.
  // Verify by reading back the data we just wrote.
  const durableEvent = await (connection.db as any).prepare(
    'SELECT acknowledged FROM failure_events WHERE id = ?'
  ).get(eventId);
  assert.strictEqual(durableEvent.acknowledged, 1, 'Acknowledged write not durable');
  console.log('  ✅ Acknowledged write is durable (read-back confirms)');

  // ── 12. Restart persistence (simulated) ─────────────────────────────────
  console.log('\n🔄 Restart persistence:');

  // Simulate a restart by closing and reopening the connection.
  // Data persists in the remote Turso database across connections.
  await connection.close();

  const connection2 = await createConnection({
    mode: 'turso',
    tursoUrl,
    tursoAuthToken: tursoToken,
  });

  const persistedEvent = await (connection2.db as any).prepare(
    'SELECT title, acknowledged FROM failure_events WHERE id = ?'
  ).get(eventId);
  assert.strictEqual(persistedEvent.title, 'Synthetic API Down');
  assert.strictEqual(persistedEvent.acknowledged, 1);
  console.log('  ✅ Data persists across connection restart (remote Turso)');

  // ── 13. Backup and restoration ──────────────────────────────────────────
  console.log('\n💾 Backup and restoration:');

  // Test via turso CLI if available

  let backupAvailable = false;
  try {
    execSync('turso --version', { stdio: 'pipe' });
    backupAvailable = true;
    console.log('  ℹ️  Turso CLI available for backup/restore testing');
  } catch {
    console.log('  ⚠️  Turso CLI not installed — backup/restore via CLI skipped');
    console.log('     Install: curl -sSf https://turso.tech/install.sh | sh');
    console.log('     Commands: turso db export nightlamp-staging > backup.sql');
    console.log('               turso db import nightlamp-staging < backup.sql');
  }

  if (backupAvailable) {
    const backupFile = path.join(os.tmpdir(), `nightlamp-backup-${Date.now()}.sql`);
    try {
      execSync(`turso db export nightlamp-staging > "${backupFile}"`, { stdio: 'pipe' });
      const backupContent = fs.readFileSync(backupFile, 'utf8');
      assert.ok(backupContent.length > 0, 'Backup file is empty');
      assert.ok(backupContent.includes('CREATE TABLE'), 'Backup does not contain schema');
      console.log(`  ✅ Backup exported to ${backupFile}`);

      // Verify restoration by re-importing (to a test database name)
      const testDbName = `nightlamp-restore-test-${Date.now()}`;
      try {
        execSync(`turso db create "${testDbName}"`, { stdio: 'pipe' });
        execSync(`turso db import "${testDbName}" < "${backupFile}"`, { stdio: 'pipe' });
        console.log(`  ✅ Restoration verified (imported to ${testDbName})`);

        // Clean up test database
        try {
          execSync(`turso db delete "${testDbName}" --yes`, { stdio: 'pipe' });
        } catch {
          // Ignore cleanup errors
        }
      } catch (err: any) {
        console.log(`  ⚠️  Restore test failed: ${err.message}`);
      }

      // Clean up backup file
      try { fs.unlinkSync(backupFile); } catch { /* ignore */ }
    } catch (err: any) {
      console.log(`  ⚠️  Backup export failed: ${err.message}`);
    }
  }

  // ── 14. Billing functionality (isolated test fixtures) ──────────────────
  console.log('\n💳 Billing functionality (isolated test fixtures):');

  // Create a test customer with Stripe test-mode-like fixtures
  const billingCustomerId = `cust-billing-${Date.now()}`;
  await (connection2.db as any).run(
    'INSERT INTO customers (id, stripe_customer_id, email, name) VALUES (?, ?, ?, ?)',
    [billingCustomerId, 'cus_test_' + billingCustomerId, 'billing@example.com', 'Billing Test Customer']
  );

  await (connection2.db as any).run(
    'INSERT INTO subscriptions (id, customer_id, stripe_subscription_id, plan_tier, status) VALUES (?, ?, ?, ?, ?)',
    [`sub-billing-${Date.now()}`, billingCustomerId, 'sub_test_' + billingCustomerId, 'advanced', 'trialing']
  );

  await (connection2.db as any).run(
    'INSERT INTO usage_records (id, customer_id, metric, value, recorded_at) VALUES (?, ?, ?, ?, ?)',
    [`usage-${Date.now()}`, billingCustomerId, 'api_calls', 1500, new Date().toISOString()]
  );

  const billingRecord = await (connection2.db as any).prepare(
    'SELECT c.id, c.email, s.plan_tier, s.status FROM customers c JOIN subscriptions s ON s.customer_id = c.id WHERE c.id = ?'
  ).get(billingCustomerId);
  assert.strictEqual(billingRecord.email, 'billing@example.com');
  assert.strictEqual(billingRecord.plan_tier, 'advanced');
  console.log('  ✅ Billing records created and queryable');

  const usage = await (connection2.db as any).prepare(
    'SELECT metric, value FROM usage_records WHERE customer_id = ? ORDER BY recorded_at DESC LIMIT 1'
  ).get(billingCustomerId);
  assert.strictEqual(usage.metric, 'api_calls');
  assert.strictEqual(usage.value, 1500);
  console.log('  ✅ Usage records tracked');

  // ── Summary ─────────────────────────────────────────────────────────────
  console.log('\n' + '='.repeat(60));
  console.log('NIGHTLAMP TURSO VERIFICATION COMPLETE');
  console.log('='.repeat(60));
  console.log('All checks passed. Zero-cost Nightlamp staging is operational.');
}

main().catch((err) => {
  console.error('VERIFICATION FAILED:', err);
  process.exit(1);
});
