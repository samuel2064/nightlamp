const { createConnection } = require('../dist/db/connection');

const tursoUrl = process.env.TURSO_DATABASE_URL;
const tursoToken = process.env.TURSO_AUTH_TOKEN;

async function main() {
  const connection = await createConnection({ mode: 'turso', tursoUrl, tursoAuthToken: tursoToken });
  console.log('Connected:', connection.mode);

  const adapter = connection.db;
  const client = adapter.getClient();

  // Create test table
  console.log('\nSetup: Creating test_batch_atomic table...');
  try {
    await adapter.run('CREATE TABLE IF NOT EXISTS test_batch_atomic (id TEXT PRIMARY KEY, name TEXT)');
    console.log('  Table created');
  } catch (e) {
    console.log('  Table may already exist:', e.message);
  }

  // Test 1: Simple batch with INSERT statements
  console.log('\nTest 1: Batch with parameterized INSERT statements...');
  const id1 = 'batch-test-1-' + Date.now();
  const id2 = 'batch-test-2-' + Date.now();
  
  try {
    await client.batch([
      { sql: 'INSERT INTO test_batch_atomic (id, name) VALUES (?, ?)', args: [id1, 'test1'] },
      { sql: 'INSERT INTO test_batch_atomic (id, name) VALUES (?, ?)', args: [id2, 'test2'] },
    ], 'write');
    console.log('  batch() with INSERT succeeded');
  } catch (e) {
    console.error('  batch() with INSERT failed:', e.message);
    console.error('  Code:', e.code);
  }

  // Test 2: Batch with a failing statement (should rollback)
  console.log('\nTest 2: Batch with intentional failure (should rollback)...');
  try {
    await client.batch([
      { sql: 'INSERT INTO test_batch_atomic (id, name) VALUES (?, ?)', args: ['rollback-test', 'will-rollback'] },
      { sql: 'INSERT INTO nonexistent_table (id) VALUES (?)', args: ['should-fail'] },
    ], 'write');
    console.error('  ERROR: batch with failing statement should have thrown!');
  } catch (e) {
    console.log('  batch with failing statement correctly threw:', e.message);
    // Verify rollback - check if 'rollback-test' was inserted
    const result = await adapter.exec("SELECT id FROM test_batch_atomic WHERE id = 'rollback-test'");
    if (result.length > 0 && result[0].values.length > 0) {
      console.error('  ROLLBACK FAILED: rollback-test row still exists!');
    } else {
      console.log('  ROLLBACK VERIFIED: rollback-test row does not exist (correctly rolled back)');
    }
  }

  // Test 3: Cleanup
  try {
    await adapter.run('DROP TABLE IF EXISTS test_batch_atomic');
    console.log('\nCleanup done');
  } catch (e) {
    console.log('Cleanup:', e.message);
  }

  await connection.close();
  console.log('\nDone');
}

main().catch(e => { console.error('FATAL:', e); process.exit(1); });
