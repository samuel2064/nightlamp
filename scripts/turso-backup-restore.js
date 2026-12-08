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

const MODE = process.argv[2] || 'verify'; // verify | backup-restore
const TARGET_PATH = process.argv[3]; // local SQLite file path for restore target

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

async function backupRestore() {
  if (!TARGET_PATH) {
    console.error('ERROR: backup-restore mode requires a target SQLite file path');
    console.error('Usage: node scripts/turso-backup-restore.js backup-restore <target-sqlite-path>');
    process.exit(1);
  }

  console.log('=== Turso Backup & Restoration Drill ===');
  console.log('Source (Turso):', SOURCE_URL);
  console.log('Target (isolated SQLite):', TARGET_PATH);

  const source = createClient({ url: SOURCE_URL, authToken: SOURCE_TOKEN });

  // Step 1: Backup - extract all data from Turso
  const tables = await getAllTables(source);
  console.log(`\nBackup: ${tables.length} tables found`);

  const backup = {};
  let totalRows = 0;
  for (const table of tables) {
    const schema = await getTableSchema(source, table);
    const rows = await getAllRows(source, table);
    const count = await getRowCount(source, table);
    backup[table] = { schema, rows, count };
    totalRows += count;
    console.log(`  ${table}: ${count} rows backed up`);
  }
  console.log(`\nTotal backed up: ${totalRows} rows`);

  // Step 2: Restore - create isolated SQLite database and import all data
  const SQL = await (await import('sql.js')).default();
  const db = new SQL.Database();

  // Recreate schema
  for (const table of tables) {
    const { schema } = backup[table];
    if (schema) {
      try {
        db.run(schema);
      } catch (e) {
        console.warn(`  Schema create warning for ${table}: ${e.message}`);
      }
    }
  }

  // Insert all rows
  for (const table of tables) {
    const { rows } = backup[table];
    if (rows.length === 0) continue;

    const cols = Object.keys(rows[0]);
    const placeholders = cols.map(() => '?').join(', ');
    const stmt = db.prepare(`INSERT INTO "${table}" (${cols.map(c => `"${c}"`).join(', ')}) VALUES (${placeholders})`);
    for (const row of rows) {
      stmt.run(cols.map(c => row[c]));
    }
    stmt.free();
    console.log(`  Restored ${table}: ${rows.length} rows`);
  }

  // Step 3: Verify restoration integrity
  let restoredRows = 0;
  const integrityOk = [];
  for (const table of tables) {
    const result = db.exec(`SELECT COUNT(*) AS cnt FROM "${table}"`);
    const count = result[0]?.values?.[0]?.[0] ?? 0;
    const original = backup[table].count;
    const match = count === original;
    integrityOk.push(match);
    restoredRows += Number(count);
    console.log(`  Verify ${table}: ${count} rows (original: ${original}) ${match ? 'OK' : 'MISMATCH'}`);
  }

  const allMatch = integrityOk.every(Boolean);
  console.log(`\nRestoration integrity: ${allMatch ? 'PASS — all row counts match' : 'FAIL — row count mismatch'}`);
  console.log(`Total restored: ${restoredRows} rows`);

  // Step 4: Verify tenant isolation in restored database
  try {
    const crossResult = db.exec(
      "SELECT COUNT(*) AS cnt FROM failure_events fe1 JOIN failure_events fe2 ON fe1.team_id != fe2.team_id WHERE fe1.id = fe2.id"
    );
    const crossTeam = crossResult[0]?.values?.[0]?.[0] ?? 0;
    console.log(`Cross-team ID collisions in restored DB: ${crossTeam} (should be 0)`);
  } catch (e) {
    console.log(`Tenant isolation check in restored DB skipped: ${e.message}`);
  }

  // Step 5: Save the isolated database to file
  const fs = require('fs');
  const data = db.export();
  fs.writeFileSync(TARGET_PATH, data);
  console.log(`\nIsolated database written to: ${TARGET_PATH}`);
  console.log(`Backup and restoration drill: ${allMatch ? 'PASS' : 'FAIL'}`);
  db.close();

  if (!allMatch) process.exit(1);
}

if (MODE === 'verify') {
  verify().catch((e) => {
    console.error('Verification failed:', e);
    process.exit(1);
  });
} else if (MODE === 'backup-restore') {
  backupRestore().catch((e) => {
    console.error('Backup/restore failed:', e);
    process.exit(1);
  });
} else {
  console.error(`Unknown mode: ${MODE}`);
  process.exit(1);
}
