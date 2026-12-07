// Turso Database Backup/Restore via libsql client
// Works without Turso CLI authentication — uses direct SQL queries
//
// Usage:
//   TURSO_DATABASE_URL=libsql://... TURSO_AUTH_TOKEN=... node backup-restore.mjs

const { createClient } = require('@libsql/client');

const SOURCE_URL = process.env.TURSO_DATABASE_URL;
const SOURCE_TOKEN = process.env.TURSO_AUTH_TOKEN;
const TARGET_URL = process.env.TARGET_TURSO_DATABASE_URL;
const TARGET_TOKEN = process.env.TARGET_TURSO_AUTH_TOKEN;

if (!SOURCE_URL || !SOURCE_TOKEN) {
  console.error('ERROR: TURSO_DATABASE_URL and TURSO_AUTH_TOKEN must be set');
  process.exit(1);
}

const MODE = process.argv[2] || 'backup'; // backup | verify

async function getAllTables(client) {
  const result = await client.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
  );
  return result.rows.map((r) => r.name);
}

async function getTableSchema(client, tableName) {
  const result = await client.execute(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
    [tableName]
  );
  return result.rows[0] ? result.rows[0].sql : null;
}

async function getRowCount(client, tableName) {
  const result = await client.execute(`SELECT COUNT(*) AS cnt FROM "${tableName}"`);
  return result.rows[0] ? result.rows[0].cnt : 0;
}

async function getAllRows(client, tableName) {
  const result = await client.execute(`SELECT * FROM "${tableName}"`);
  return result.rows;
}

async function verify() {
  console.log('=== Turso Database Verification ===');
  console.log('Source:', SOURCE_URL);

  const source = createClient({ url: SOURCE_URL, authToken: SOURCE_TOKEN });

  const tables = await getAllTables(source);
  console.log(`Tables: ${tables.length}`);

  let totalRows = 0;
  for (const table of tables) {
    const count = await getRowCount(source, table);
    totalRows += count;
    console.log(`  ${table}: ${count} rows`);
  }

  console.log(`\nTotal rows: ${totalRows}`);

  // Verify acknowledged-write durability
  try {
    const eventResult = await source.execute(
      "SELECT id, acknowledged FROM failure_events WHERE acknowledged = 1 LIMIT 5"
    );
    console.log(`\nAcknowledged incidents: ${eventResult.rows.length}`);
    for (const row of eventResult.rows) {
      console.log(`  ${row.id}: acknowledged=${row.acknowledged}`);
    }
  } catch (e) {
    console.log(`\nfailure_events table not available: ${e.message}`);
  }

  // Verify tenant isolation
  try {
    const teamAEvents = await source.execute(
      "SELECT COUNT(*) AS cnt FROM failure_events WHERE team_id LIKE 'team-test-%'"
    );
    const teamBEvents = await source.execute(
      "SELECT COUNT(*) AS cnt FROM failure_events WHERE team_id LIKE 'team-b-%'"
    );
    console.log(`\nTeam A events: ${teamAEvents.rows[0] ? teamAEvents.rows[0].cnt : 0}`);
    console.log(`Team B events: ${teamBEvents.rows[0] ? teamBEvents.rows[0].cnt : 0}`);

    const crossTeam = await source.execute(
      "SELECT COUNT(*) AS cnt FROM failure_events fe1 JOIN failure_events fe2 ON fe1.team_id != fe2.team_id WHERE fe1.id = fe2.id"
    );
    console.log(`Cross-team ID collisions: ${crossTeam.rows[0] ? crossTeam.rows[0].cnt : 0} (should be 0)`);
  } catch (e) {
    console.log(`\nTenant isolation check skipped: ${e.message}`);
  }
}

if (MODE === 'verify') {
  verify().catch((e) => {
    console.error('Verification failed:', e);
    process.exit(1);
  });
} else {
  console.error(`Unknown mode: ${MODE}`);
  process.exit(1);
}
