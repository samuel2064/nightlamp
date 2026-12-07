const { createConnection } = require('../dist/db/connection');

const tursoUrl = process.env.TURSO_DATABASE_URL;
const tursoToken = process.env.TURSO_AUTH_TOKEN;

async function main() {
  const connection = await createConnection({ mode: 'turso', tursoUrl, tursoAuthToken: tursoToken });
  
  // Check all teams
  const teams = await connection.db.all('SELECT id, name, slug, owner_id, plan FROM teams');
  console.log('All teams:', JSON.stringify(teams, null, 2));
  
  // Check all memberships
  const memberships = await connection.db.all('SELECT id, team_id, user_id, role FROM memberships');
  console.log('All memberships:', JSON.stringify(memberships, null, 2));
  
  // Check all users
  const users = await connection.db.all('SELECT id, clerk_user_id, email FROM users');
  console.log('All users:', JSON.stringify(users, null, 2));
  
  await connection.close();
}

main().catch(e => { console.error('FATAL:', e); process.exit(1); });
