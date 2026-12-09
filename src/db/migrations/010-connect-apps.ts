import type { Database } from 'sql.js';

/**
 * NOC-479: Connect Application flow persistence.
 *
 * `apps` rows are always owned by a tenant (FK to teams) so the unscoped
 * bucket that every personal identity shares can never hold connected
 * applications. `app_check_results` carries the scan history per app; the
 * unique (team_id, url) index makes concurrent duplicate submissions
 * idempotent instead of racing two monitors onto the same target.
 */
function tableExists(db: Database, table: string): boolean {
  const result = db.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [table]);
  return result.length > 0 && result[0].values.length > 0;
}

export function up(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS apps (
      id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      platform TEXT NOT NULL,
      check_type TEXT NOT NULL CHECK(check_type IN ('http', 'tcp', 'keyword')),
      check_target TEXT NOT NULL,
      check_interval_sec INTEGER NOT NULL,
      check_timeout_sec INTEGER NOT NULL,
      keyword TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      alert_channel_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (team_id) REFERENCES teams(id)
    );
  `);

  db.run(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_apps_team_url ON apps(team_id, url);
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS app_check_results (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      team_id TEXT NOT NULL,
      status TEXT NOT NULL,
      status_code INTEGER,
      latency_ms INTEGER,
      error_type TEXT,
      error_detail TEXT,
      checked_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (app_id) REFERENCES apps(id) ON DELETE CASCADE,
      FOREIGN KEY (team_id) REFERENCES teams(id)
    );
  `);

  db.run(`
    CREATE INDEX IF NOT EXISTS idx_app_check_results_app ON app_check_results(app_id, checked_at DESC);
  `);

  db.run(`
    CREATE INDEX IF NOT EXISTS idx_app_check_results_team ON app_check_results(team_id, checked_at DESC);
  `);
}

export function down(db: Database): void {
  db.run('DROP TABLE IF EXISTS app_check_results');
  db.run('DROP TABLE IF EXISTS apps');
}

export const migration = {
  id: '010-connect-apps',
  up,
  down,
  tablesCreated: ['apps', 'app_check_results'],
  tableExists,
};