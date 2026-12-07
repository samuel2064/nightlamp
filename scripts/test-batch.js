const { createConnection } = require('../dist/db/connection');

const tursoUrl = process.env.TURSO_DATABASE_URL;
const tursoToken = process.env.TURSO_AUTH_TOKEN;

async function main() {
  console.log('Testing db.batch() on Turso...');
  const connection = await createConnection({ mode: 'turso', tursoUrl, tursoAuthToken: tursoToken });
  console.log('Connected, mode:', connection.mode);
  
  // Check if db has batch method
  console.log('db.batch exists:', typeof (connection.db).batch);
  console.log('db.constructor.name:', (connection.db).constructor?.name);
  
  // Try a simple batch
  try {
    await (connection.db).batch([
      { sql: 'SELECT 1 as test', args: [] },
    ], 'write');
    console.log('batch() succeeded');
  } catch (e) {
    console.error('batch() failed:', e.message);
    console.error('Stack:', e.stack?.substring(0, 500));
  }
  
  await connection.close();
}

main().catch(e => { console.error('FATAL:', e); process.exit(1); });
