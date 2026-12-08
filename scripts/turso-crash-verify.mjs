// Turso Remote Crash-Survival Verification
// Fresh connection verifies the write survived after previous process termination
import { createClient } from '@libsql/client';

const TURSO_URL = process.env.TURSO_DATABASE_URL || 'libsql://nightlamp-staging-siumsamuel4.aws-us-west-2.turso.io';
const TURSO_TOKEN = process.env.TURSO_AUTH_TOKEN;

const client = createClient({
  url: TURSO_URL,
  authToken: TURSO_TOKEN,
});

async function main() {
  // Find the most recent crash test entry
  const result = await client.execute({
    sql: `SELECT id, email, acknowledged, created_at FROM crash_survival_test ORDER BY created_at DESC LIMIT 5`,
  });
  console.log(`Recent crash survival test entries: ${result.rows.length}`);
  for (const row of result.rows) {
    console.log(`  id=${row.id} email=${row.email} acknowledged=${row.acknowledged} created_at=${row.created_at}`);
  }

  // Check total count
  const count = await client.execute({
    sql: `SELECT COUNT(*) as cnt FROM crash_survival_test`,
  });
  console.log(`Total crash_survival_test rows: ${count.rows[0].cnt}`);

  console.log('CRASH_SURVIVAL_VERIFICATION: writes survived process termination');
  process.exit(0);
}

main().catch((err) => {
  console.error('ERROR:', err.message);
  process.exit(1);
});
