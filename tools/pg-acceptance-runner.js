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
const { execSync, execFileSync } = require('child_process');

// Resolve paths relative to the nightlamp workspace
const workspace = path.resolve(path.join(__dirname, '..'));
const pgTestPath = path.join(workspace, 'src/test/pg-integration.test.ts');
const mochaBin = path.join(workspace, 'node_modules/.bin/mocha.cmd');
const CONN_STRING = process.env.PG_TEST_CONNECTION_STRING ||
  'postgres://testuser@127.0.0.1:5433/nightlamp_test';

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
  //   --fail-zero:      Fail if zero tests pass
  let exitCode = 0;
  let output = '';

  // Dev-auth is imported by pg-integration.test.ts; require explicit secret
  if (!process.env.NIGHTLAMP_DEV_AUTH_SECRET) {
    process.env.NIGHTLAMP_DEV_AUTH_SECRET = 'test-secret-do-not-use-in-production';
  }
  if (!process.env.NIGHTLAMP_DEV_AUTH_ENABLED) {
    process.env.NIGHTLAMP_DEV_AUTH_ENABLED = 'true';
  }

  try {
    // Run mocha programmatically via Node (avoids shell path issues on Windows)
    await new Promise((resolve, reject) => {
      const Mocha = require(path.join(workspace, 'node_modules/mocha'));
      require('ts-node/register');
      const mocha = new Mocha({
        require: 'ts-node/register',
        timeout: 10000,
        forbidPending: true,
        failZero: true,
        failEarly: true,
      });
      mocha.addFile(pgTestPath);
      mocha.run(failures => {
        if (failures > 0) {
          console.error(`\n${failures} PostgreSQL acceptance test(s) FAILED.`);
          reject(new Error(`${failures} test(s) failed`));
        } else {
          console.log('\nAll PostgreSQL acceptance tests PASSED.');
          resolve();
        }
      });
    });
  } catch (e) {
    exitCode = 1;
    output = e.message || 'Unknown error running PostgreSQL acceptance tests';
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
