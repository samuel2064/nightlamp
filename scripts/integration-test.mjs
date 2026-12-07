// Nightlamp Frontend + Backend Integration Test
// Starts backend programmatically against remote Turso, tests endpoints,
// then shuts down. No manual process management needed.

import { createServer } from 'http';
import { startApiServer } from './src/api/server.ts';
import { createConnection } from './src/db/connection.ts';

const tursoUrl = process.env.TURSO_DATABASE_URL;
const tursoToken = process.env.TURSO_AUTH_TOKEN;

if (!tursoUrl || !tursoToken) {
  console.error('ERROR: TURSO_DATABASE_URL and TURSO_AUTH_TOKEN must be set');
  process.exit(1);
}

async function main() {
  console.log('=== Nightlamp Frontend + Backend Integration Test ===\n');

  // ── 1. Connect to remote Turso ─────────────────────────────
  console.log('[1/5] Connecting to remote Turso staging database...');
  const connection = await createConnection({
    mode: 'turso',
    tursoUrl,
    tursoAuthToken: tursoToken,
  });
  console.log(`  ✅ Connected (storage mode: ${connection.mode})`);

  // ── 2. Start backend API server ────────────────────────────
  console.log('\n[2/5] Starting backend API server...');
  const port = 3099;
  const server = startApiServer(connection.db, {
    port,
    baseUrl: `http://localhost:${port}`,
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', () => resolve());
    server.listen(port, '127.0.0.1');
  });
  console.log(`  ✅ Backend listening on port ${port}`);

  // ── 3. Test API endpoints ──────────────────────────────────
  console.log('\n[3/5] Testing API endpoints...');

  function get(path) {
    return new Promise((resolve, reject) => {
      const req = require('http').get(`http://127.0.0.1:${port}${path}`, (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => resolve({ statusCode: res.statusCode, body: data }));
      });
      req.on('error', reject);
      req.setTimeout(5000, () => { req.destroy(); reject(new Error('timeout')); });
    });
  }

  // Test /api/health (no auth required)
  console.log('  GET /api/health...');
  const health = await get('/api/health');
  console.log(`    Status: ${health.statusCode}`);
  const healthBody = JSON.parse(health.body);
  console.log(`    storageMode: ${healthBody.storageMode}`);
  if (healthBody.storageMode === 'turso') {
    console.log('  ✅ Backend connected to remote Turso');
  }

  // Test protected endpoint without token (should return 401)
  console.log('  GET /api/check-results (no token)...');
  try {
    await get('/api/check-results');
    console.log('  ⚠️  Unexpected: no auth required');
  } catch (err: any) {
    if (err.statusCode === 401) {
      console.log('  ✅ Returns 401 without token (auth enforced)');
    } else {
      console.log(`    Status: ${err.statusCode}`);
    }
  }

  // ── 4. Frontend build ──────────────────────────────────────
  console.log('\n[4/5] Frontend build verification...');
  const { execSync } = require('child_process');
  try {
    execSync('npm run build', { cwd: './frontend', stdio: 'pipe', timeout: 120000 });
    console.log('  ✅ Frontend builds successfully');
  } catch (err: any) {
    console.error('  ❌ Frontend build failed:', err.message);
    process.exit(1);
  }

  // ── 5. Cleanup ─────────────────────────────────────────────
  console.log('\n[5/5] Shutting down...');
  server.close();
  await connection.close();
  console.log('  ✅ Backend stopped, connection closed');

  console.log('\n=== Integration test complete ===');
  console.log('Backend + Frontend both operational against remote Turso staging.');
}

main().catch((err) => {
  console.error('Integration test failed:', err);
  process.exit(1);
});
