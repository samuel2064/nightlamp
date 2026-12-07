import assert from 'assert';
import { v4 as uuidv4 } from 'uuid';

let createClient: any;

async function ensureCreateClient(): Promise<void> {
  if (!createClient) {
    const mod = await import('@libsql/client');
    createClient = mod.createClient;
  }
}

import { TursoAdapter } from '../turso-adapter';

function uniqueDbName(): string {
  return `file:/tmp/turso-test-${uuidv4()}.db`;
}

describe('TursoAdapter integration', () => {
  before(async () => {
    await ensureCreateClient();
  });

  let adapter: TursoAdapter;
  let dbPath: string;

  beforeEach(async () => {
    dbPath = uniqueDbName();
    adapter = await TursoAdapter.create({ url: dbPath });
  });

  afterEach(async () => {
    await adapter.close();
  });

  it('creates tables and inserts rows', async () => {
    await adapter.run(
      `CREATE TABLE IF NOT EXISTS teams (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        plan TEXT NOT NULL DEFAULT 'free'
      )`
    );

    const teamId = uuidv4();
    await adapter.run(
      'INSERT INTO teams (id, name, slug, owner_id, plan) VALUES (?, ?, ?, ?, ?)',
      [teamId, 'Test Team', 'test-team', 'user-1', 'free']
    );

    const stmt = adapter.prepare('SELECT * FROM teams WHERE id = ?');
    const row = await stmt.get(teamId);
    assert.ok(row, 'Team should exist');
    assert.strictEqual(row.name, 'Test Team');
    assert.strictEqual(row.slug, 'test-team');

    const all = await stmt.all(teamId);
    assert.strictEqual(all.length, 1, 'Should find exactly one team');
  });

  it('supports tenant isolation queries', async () => {
    const teamA = uuidv4();
    const teamB = uuidv4();

    await adapter.run(
      `CREATE TABLE IF NOT EXISTS checks (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        team_id TEXT NOT NULL
      )`
    );

    await adapter.run('INSERT INTO checks (id, name, team_id) VALUES (?, ?, ?)', [
      uuidv4(), 'Check A', teamA,
    ]);
    await adapter.run('INSERT INTO checks (id, name, team_id) VALUES (?, ?, ?)', [
      uuidv4(), 'Check B', teamB,
    ]);

    const stmt = adapter.prepare('SELECT * FROM checks WHERE team_id = ?');
    const teamAChecks = await stmt.all(teamA);
    const teamBChecks = await stmt.all(teamB);

    assert.strictEqual(teamAChecks.length, 1, 'Team A should have exactly 1 check');
    assert.strictEqual(teamBChecks.length, 1, 'Team B should have exactly 1 check');
    assert.strictEqual(teamAChecks[0].name, 'Check A');
    assert.strictEqual(teamBChecks[0].name, 'Check B');
  });

  it('returns empty result for non-existent rows', async () => {
    await adapter.run(
      `CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL
      )`
    );

    const stmt = adapter.prepare('SELECT * FROM users WHERE id = ?');
    const row = await stmt.get('nonexistent');
    assert.strictEqual(row, null, 'Non-existent row should return null');

    const all = await stmt.all('nonexistent');
    assert.strictEqual(all.length, 0, 'Should return empty array');
  });

  it('supports batch execution', async () => {
    await adapter.run(
      `CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        severity TEXT NOT NULL
      )`
    );

    await adapter.batch([
      'INSERT INTO events (id, type, severity) VALUES (?, ?, ?)',
      { sql: 'INSERT INTO events (id, type, severity) VALUES (?, ?, ?)', args: [uuidv4(), 'failure', 'high'] },
    ]);

    const stmt = adapter.prepare('SELECT * FROM events WHERE severity = ?');
    const rows = await stmt.all('high');
    assert.strictEqual(rows.length, 1, 'Should find 1 high severity event');
    assert.strictEqual(rows[0].type, 'failure');
  });

  it('persists data across client instances (local file mode)', async () => {
    await adapter.run(
      `CREATE TABLE IF NOT EXISTS persistence_test (
        id TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`
    );
    await adapter.run('INSERT INTO persistence_test (id, value) VALUES (?, ?)', [
      'key-1', 'original-value',
    ]);
    await adapter.close();

    // Re-open the same database file
    const adapter2 = await TursoAdapter.create({ url: dbPath });
    const stmt = adapter2.prepare('SELECT * FROM persistence_test WHERE id = ?');
    const row = await stmt.get('key-1');
    assert.ok(row, 'Data should persist across client instances');
    assert.strictEqual(row.value, 'original-value');
    await adapter2.close();
  });

  it('rejects invalid SQL', async () => {
    await assert.rejects(
      adapter.run('SELECT * FROM nonexistent_table'),
      /no such table/
    );
  });
});

// Helper: TursoAdapter doesn't expose batch directly in current interface,
// but @libsql/client's createClient does. This test verifies batch via createClient.
describe('Turso client batch (direct @libsql/client)', () => {
  before(async () => {
    await ensureCreateClient();
  });

  it('supports batch transactions', async () => {
    const dbPath = uniqueDbName();
    const client = createClient({ url: dbPath });

    await client.execute(
      `CREATE TABLE IF NOT EXISTS batch_test (
        id TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`
    );

    await client.batch([
      'INSERT INTO batch_test (id, value) VALUES (?, ?)',
      { sql: 'INSERT INTO batch_test (id, value) VALUES (?, ?)', args: [uuidv4(), 'batch-value-1'] },
      { sql: 'INSERT INTO batch_test (id, value) VALUES (?, ?)', args: [uuidv4(), 'batch-value-2'] },
    ], 'write');

    const result = await client.execute('SELECT * FROM batch_test');
    assert.strictEqual(result.rows.length, 2, 'Should have 2 rows after batch');

    await client.close();
  });
});
