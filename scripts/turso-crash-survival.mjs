// Turso Remote Crash-Survival Test
// Connects to remote Turso, performs acknowledged write, exits immediately (simulating crash)
import { createClient } from '@libsql/client';

const TURSO_URL = process.env.TURSO_DATABASE_URL || 'libsql://nightlamp-staging-siumsamuel4.aws-us-west-2.turso.io';
const TURSO_TOKEN = process.env.TURSO_AUTH_TOKEN;

const client = createClient({
  url: TURSO_URL,
  authToken: TURSO_TOKEN,
});

async function main() {
  // Create test table
  await client.execute({
    sql: `CREATE TABLE IF NOT EXISTS crash_survival_test (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      acknowledged INTEGER NOT NULL DEFAULT 1
    )`,
  });
  console.log('Table created/verified');

  // Perform acknowledged write
  const testId = 'crash_test_' + Date.now();
  const result = await client.execute({
    sql: `INSERT INTO crash_survival_test (id, email, acknowledged) VALUES (?, ?, 1)`,
    args: [testId, `crash-${testId}@example.com`],
  });
  console.log(`Write acknowledged: rowsAffected=${result.rowsAffected}, testId=${testId}`);

  // Verify immediately (same connection)
  const verify = await client.execute({
    sql: `SELECT id, email, acknowledged FROM crash_survival_test WHERE id = ?`,
    args: [testId],
  });
  console.log(`Immediate read-back: rows=${verify.rows.length}, id=${verify.rows[0]?.id}`);

  // Exit immediately - simulating forced process termination
  // No graceful shutdown, no connection close
  console.log('CRASH_SIMULATION: exiting immediately after acknowledgment');
  process.exit(0);
}

main().catch((err) => {
  console.error('ERROR:', err.message);
  process.exit(1);
});
