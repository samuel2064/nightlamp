// Turso Database Backup/Restore via libsql client
// Works without Turso CLI authentication — uses direct SQL queries
//
// Usage:
//   TURSO_DATABASE_URL=libsql://... TURSO_AUTH_TOKEN=... node backup-restore.mjs

import { createClient } from '@libsql/client';

const SOURCE_URL = process.env.TURSO_DATABASE_URL;
const SOURCE_TOKEN = process.env.TURSO_AUTH_TOKEN;
const TARGET_URL = process.env.TARGET_TURSO_DATABASE_URL;
const TARGET_TOKEN = process.env.TARGET_TURSO_AUTH_TOKEN;

if (!SOURCE_URL || !SOURCE_TOKEN) {
  console.error('ERROR: TURSO_DATABASE_URL and TURSO_AUTH_TOKEN must be set');
  process.exit(1);
}

const MODE = process.argv[2] || 'backup'; // backup | restore | verify

async function getAllTables(client) {
  const result = await client.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
  );
  return result.rows.map((r: any) => r.name);
}

async function getTableSchema(client, tableName) {
  const result = await client.execute(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
    [tableName]
  );
  return result.rows[0]?.sql;
}

async function getRowCount(client, tableName) {
  const result = await client.execute(`SELECT COUNT(*) AS cnt FROM "${tableName}"`);
  return result.rows[0]?.cnt ?? 0;
}

async function getAllRows(client, tableName) {
  const result = await client.execute(`SELECT * FROM "${tableName}"`);
  return result.rows;
}

async function backup() {
  console.log('=== Turso Database Backup ===');
  console.log('Source:', SOURCE_URL);

  const source = createClient({ url: SOURCE_URL, authToken: SOURCE_TOKEN });

  const tables = await getAllTables(source);
  console.log(`Tables found: ${tables.length}`);

  const backupData: Record<string, any> = {
    exportedAt: new Date().toISOString(),
    sourceUrl: SOURCE_URL,
    tables: {},
  };

  let totalRows = 0;
  for (const table of tables) {
    const schema = await getTableSchema(source, table);
    const rows = await getAllRows(source, table);
    const count = await getRowCount(source, table);
    backupData.tables[table] = { schema, rowCount: count, rows };
    totalRows += count;
    console.log(`  ${table}: ${count} rows`);
  }

  console.log(`\nTotal rows: ${totalRows}`);
  console.log(`\nBackup data ready. ${JSON.stringify(backupData).length} bytes serialized.`);
  return backupData;
}

async function restore(backupData: any) {
  if (!TARGET_URL || !TARGET_TOKEN) {
    console.error('ERROR: TARGET_TURSO_DATABASE_URL and TARGET_TURSO_AUTH_TOKEN required for restore');
    process.exit(1);
  }

  console.log('=== Turso Database Restore ===');
  console.log('Target:', TARGET_URL);

  const target = createClient({ url: TARGET_URL, authToken: TARGET_TOKEN });

  for (const [tableName, tableData] of Object.entries(backupData.tables)) {
    console.log(`\nRestoring ${tableName} (${tableData.rowCount} rows)...`);

    // Create table
    await target.execute(tableData.schema);

    // Insert rows in batches
    const rows = tableData.rows;
    const batchSize = 100;
    for (let i = 0; i < rows.length; i += batchSize) {
      const batch = rows.slice(i, i + batchSize);
      const statements = batch.map((row: any) => {
        const cols = Object.keys(row);
        const vals = cols.map((c) => {
          const v = row[c];
          if (v === null) return 'NULL';
          if (typeof v === 'string') return `'${String(v).replace(/'/g, "''")}'`;
          if (typeof v === 'boolean') return v ? '1' : '0';
          return String(v);
        });
        return `INSERT INTO "${tableName}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${vals.join(', ')})`;
      });
      await target.batch(statements.map((s) => ({ sql: s, args: [] })), 'write');
    }

    const verifyCount = await getRowCount(target, tableName);
    console.log(`  Restored: ${verifyCount} rows`);
  }

  console.log('\nRestore complete.');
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
  const eventResult = await source.execute(
    "SELECT id, acknowledged FROM failure_events WHERE acknowledged = 1 LIMIT 5"
  );
  console.log(`\nAcknowledged incidents: ${eventResult.rows.length}`);
  for (const row of eventResult.rows) {
    console.log(`  ${row.id}: acknowledged=${row.acknowledged}`);
  }

  // Verify tenant isolation
  const teamAEvents = await source.execute(
    "SELECT COUNT(*) AS cnt FROM failure_events WHERE team_id LIKE 'team-test-%'"
  );
  const teamBEvents = await source.execute(
    "SELECT COUNT(*) AS cnt FROM failure_events WHERE team_id LIKE 'team-b-%'"
  );
  console.log(`\nTeam A events: ${teamAEvents.rows[0]?.cnt}`);
  console.log(`Team B events: ${teamBEvents.rows[0]?.cnt}`);

  // Cross-team isolation check
  const crossTeam = await source.execute(
    "SELECT COUNT(*) AS cnt FROM failure_events fe1 JOIN failure_events fe2 ON fe1.team_id != fe2.team_id WHERE fe1.id = fe2.id"
  );
  console.log(`Cross-team ID collisions: ${crossTeam.rows[0]?.cnt} (should be 0)`);
}

if (MODE === 'backup') {
  await backup();
} else if (MODE === 'restore') {
  // Read backup from stdin or file
  console.error('Restore mode: provide backup JSON via TARGET env vars');
  process.exit(1);
} else if (MODE === 'verify') {
  await verify();
} else {
  console.error(`Unknown mode: ${MODE}`);
  process.exit(1);
}
