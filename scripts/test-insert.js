const { createConnection } = require('../dist/db/connection');

const tursoUrl = process.env.TURSO_DATABASE_URL;
const tursoToken = process.env.TURSO_AUTH_TOKEN;

async function main() {
  const connection = await createConnection({ mode: 'turso', tursoUrl, tursoAuthToken: tursoToken });
  console.log('Connected:', connection.mode);

  const id = 'test-id-' + Date.now();
  const ownerId = 'test-owner-' + Date.now();

  try {
    await connection.db.run(
      'INSERT INTO teams (id, name, slug, owner_id, plan) VALUES (?, ?, ?, ?, ?)',
      [id, 'Test Team', 'test-slug-' + Date.now(), ownerId, 'free']
    );
    console.log('INSERT teams succeeded');

    await connection.db.run(
      'INSERT INTO team_workspaces (id, team_id) VALUES (?, ?)',
      ['ws-' + Date.now(), id]
    );
    console.log('INSERT team_workspaces succeeded');

    await connection.db.run(
      'INSERT INTO memberships (id, team_id, user_id, role) VALUES (?, ?, ?, ?)',
      ['mem-' + Date.now(), id, ownerId, 'owner']
    );
    console.log('INSERT memberships succeeded');

    console.log('All INSERTs succeeded!');
  } catch (e) {
    console.error('INSERT failed:', e.message);
    console.error('Code:', e.code);
    console.error('Stack:', e.stack?.substring(0, 800));
  }

  await connection.close();
}

main().catch(e => { console.error('FATAL:', e); process.exit(1); });
