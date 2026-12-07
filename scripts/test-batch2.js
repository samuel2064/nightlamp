const { createConnection } = require('../dist/db/connection');

const tursoUrl = process.env.TURSO_DATABASE_URL;
const tursoToken = process.env.TURSO_AUTH_TOKEN;

async function main() {
  const connection = await createConnection({ mode: 'turso', tursoUrl, tursoAuthToken: tursoToken });
  console.log('Connected:', connection.mode);
  
  const id1 = 'test-id-1';
  const id2 = 'test-id-2';
  try {
    await (connection.db).batch([
      { sql: 'CREATE TABLE IF NOT EXISTS test_batch (id TEXT PRIMARY KEY, name TEXT)', args: [] },
      { sql: 'INSERT INTO test_batch (id, name) VALUES (?, ?)', args: [id1, 'test1'] },
      { sql: 'INSERT INTO test_batch (id, name) VALUES (?, ?)', args: [id2, 'test2'] },
    ], 'write');
    console.log('batch() with INSERT succeeded');
    
    // Verify
    const result = await connection.db.all('SELECT * FROM test_batch');
    console.log('Rows:', JSON.stringify(result));
    
    // Cleanup
    await connection.db.run('DROP TABLE test_batch');
    console.log('Cleanup done');
  } catch (e) {
    console.error('batch() failed:', e.message);
    console.error('Stack:', e.stack?.substring(0, 800));
  }
  
  await connection.close();
}

main().catch(e => { console.error('FATAL:', e); process.exit(1); });
