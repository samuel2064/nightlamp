#!/usr/bin/env node
/**
 * Strict PostgreSQL Acceptance Test Runner
 * 
 * Executes the actual PostgreSQL integration tests against a live database.
 * Fails if PostgreSQL is unavailable.
 * Fails if any mandatory test is skipped.
 * Fails if an acceptance test fails.
 * Fails if no tests are discovered (zero tests).
 * Produces actual test output and a meaningful process exit code.
 * 
 * This runner is designed to be run in an environment where PostgreSQL 16
 * is available (disposable development instance). It is NOT intended for
 * environments without PostgreSQL — in that case it will exit with a clear
 * error and nonzero exit code.
 * 
 * Mocha options used:
 *   --forbid-pending:   Fail if any test is skipped (this.skip())
 *   --fail-early:       Stop on first test failure
 */

const { Pool } = require('pg');
const path = require('path');
const { execSync } = require('child_process');

// Resolve paths relative to the nightlamp workspace
const workspace = path.resolve(path.join(__dirname, '..'));
const pgTestPath = path.join(workspace, 'src/test/pg-integration.test.ts');
const CONN_STRING = process.env.PG_TEST_CONNECTION_STRING ||
  'postgres://postgres:***@localhost:5432/nightlamp_test';

async function checkPgReachable(CONN_STRING) {
  try {
    const { Client } = require('pg');
    const c = new Client({ connectionString: CONN_STRING, connectionTimeoutMillis: 3000 });
    await c.connect();
    await c.query('SELECT 1');
    await c.end();
    return true;
  } catch {
    return false;
  }
}

async function main() {
  console.log('PostgreSQL Acceptance Test Runner');
  console.log('================================');

  // Step 1: Check if PostgreSQL is reachable
  let pgAvailable = await checkPgReachable(CONN_STRING);

  if (!pgAvailable) {
    console.error('FATAL: PostgreSQL 16 is not reachable. Cannot execute acceptance tests.');
    console.error(`Connection string: ${CONN_STRING}`);
    console.error('Ensure a disposable PostgreSQL 16 instance is running on the default port 5432.');
    process.exit(2); // nonzero exit code: PostgreSQL unavailable
  }

  console.log('PostgreSQL 16 is reachable. Running acceptance tests...\n');

  // Step 2: Run the PostgreSQL integration test suite
  // We use mocha to run the actual pg-integration.test.ts suite
  // Key mocha options:
  //   --forbid-pending: Fail if any test is skipped (this.skip())
  //   --fail-early:     Stop on first test failure
  const mochaCommand = `npx mocha --require ts-node/register --timeout 10000 --forbid-pending --fail-zero --fail-early "${pgTestPath}"`;

  let exitCode = 0;
  let output = '';

  try {
    output = execSync(mochaCommand, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
    console.log(output);
  } catch (e) {
    // mocha exits with nonzero when tests fail, are skipped, or forbid-pending triggers
    exitCode = 1;
    output = e.stdout || e.stderr || 'Unknown error running PostgreSQL acceptance tests';
    console.error('PostgreSQL acceptance tests FAILED:');
    console.error(output);
  }

  // Step 3: Report results and exit with appropriate code
  if (exitCode === 0) {
    console.log('\nAll PostgreSQL acceptance tests PASSED.');
    process.exit(0);
  } else {
    console.error('\nPostgreSQL acceptance tests FAILED or were SKIPPED.');
    process.exit(1);
  }
}

main().catch(e => {
  console.error('Unhandled error in acceptance test runner:', e);
  process.exit(1);
});
