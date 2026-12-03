import type { Database } from 'sql.js';

function tableExists(db: Database, table: string): boolean {
  const result = db.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [table]);
  return result.length > 0 && result[0].values.length > 0;
}

export function up(db: Database): void {
  if (tableExists(db, 'audit_events')) return;

  db.run(`
    CREATE TABLE audit_events (
      id TEXT PRIMARY KEY,
      actor_user_id TEXT NOT NULL,
      actor_team_id TEXT,
      action TEXT NOT NULL,
      target_team_id TEXT,
      result TEXT NOT NULL,
      details TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  db.run(`CREATE INDEX IF NOT EXISTS idx_audit_events_actor ON audit_events(actor_user_id, created_at DESC)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_audit_events_target ON audit_events(target_team_id, created_at DESC)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_audit_events_action ON audit_events(action, created_at DESC)`);
}

export function down(db: Database): void {
  if (!tableExists(db, 'audit_events')) return;
  db.run(`DROP INDEX IF EXISTS idx_audit_events_actor`);
  db.run(`DROP INDEX IF EXISTS idx_audit_events_target`);
  db.run(`DROP INDEX IF EXISTS idx_audit_events_action`);
  db.run(`DROP TABLE IF EXISTS audit_events`);
}
