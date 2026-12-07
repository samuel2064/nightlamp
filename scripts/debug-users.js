const { createConnection } = require('../dist/db/connection');

const tursoUrl = process.env.TURSO_DATABASE_URL;
const tursoToken = process.env.TURSO_AUTH_TOKEN;

async function main() {
  const connection = await createConnection({ mode: 'turso', tursoUrl, tursoAuthToken: tursoToken });
  
  // Check all users
  const allUsers = await connection.db.exec('SELECT id, clerk_user_id, email FROM users');
  console.log('All users:', JSON.stringify(allUsers, null, 2));
  
  // Check if our test user exists
  const testUser = await connection.db.exec("SELECT id, clerk_user_id, email FROM users WHERE clerk_user_id = 'user_test_12345'");
  console.log('Test user (user_test_12345):', JSON.stringify(testUser, null, 2));
  
  await connection.close();
}

main().catch(e => { console.error('FATAL:', e); process.exit(1); });
