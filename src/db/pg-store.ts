import { Pool } from 'pg';

// PostgreSQL-backed store for the Nightlamp monitoring vertical slice.
// This is the system of record when STORAGE_MODE=postgresql.
// Tenant isolation is enforced via tenant_id on the core tables.

export interface PgStoreConfig {
  connectionString: string;
}

export class PgStore {
  private pool: Pool;

  constructor(config: PgStoreConfig) {
    this.pool = new Pool({
      connectionString: config.connectionString,
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
    });
  }

  async initSchema(): Promise<void> {
    // Core workflow tables, tenant-scoped. PG-native types; no sql.js.
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS pg_customers (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        email TEXT NOT NULL,
        name TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (tenant_id, email)
      );
      CREATE TABLE IF NOT EXISTS pg_checks (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        source TEXT NOT NULL,
        name TEXT NOT NULL,
        config JSONB NOT NULL,
        enabled BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_pg_checks_tenant ON pg_checks(tenant_id);
      CREATE TABLE IF NOT EXISTS pg_check_results (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        check_id TEXT NOT NULL,
        status TEXT NOT NULL,
        summary TEXT,
        details TEXT,
        executed_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_pg_results_tenant ON pg_check_results(tenant_id);
      CREATE INDEX IF NOT EXISTS idx_pg_results_check ON pg_check_results(check_id, executed_at DESC);
      CREATE TABLE IF NOT EXISTS pg_failure_events (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        check_id TEXT NOT NULL,
        failure_type TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'warning',
        title TEXT NOT NULL,
        description TEXT,
        detected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        acknowledged BOOLEAN NOT NULL DEFAULT false
      );
      CREATE INDEX IF NOT EXISTS idx_pg_events_tenant ON pg_failure_events(tenant_id);
      CREATE INDEX IF NOT EXISTS idx_pg_events_check ON pg_failure_events(check_id, detected_at DESC);
      CREATE TABLE IF NOT EXISTS pg_users (
        id TEXT PRIMARY KEY,
        clerk_user_id TEXT UNIQUE,
        email TEXT NOT NULL,
        name TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS pg_memberships (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (user_id, tenant_id)
      );
      CREATE INDEX IF NOT EXISTS idx_pg_memberships_user ON pg_memberships(user_id);
      CREATE INDEX IF NOT EXISTS idx_pg_memberships_tenant ON pg_memberships(tenant_id);
    `);
  }

  async ping(): Promise<string> {
    const r = await this.pool.query('SELECT 1 + 1 AS sum');
    return String(r.rows[0].sum);
  }

  // --- users & tenant membership (server-verified identity) ---
  async createUser(id: string, clerkUserId: string, email: string, name: string) {
    await this.pool.query(
      'INSERT INTO pg_users (id, clerk_user_id, email, name) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING',
      [id, clerkUserId, email, name]
    );
    const r = await this.pool.query('SELECT id, clerk_user_id, email, name, created_at FROM pg_users WHERE id=$1', [id]);
    return r.rows[0];
  }

  async addMembership(id: string, userId: string, tenantId: string, role = 'member') {
    await this.pool.query(
      'INSERT INTO pg_memberships (id, user_id, tenant_id, role) VALUES ($1,$2,$3,$4) ON CONFLICT (user_id, tenant_id) DO NOTHING',
      [id, userId, tenantId, role]
    );
  }

  async isMember(userId: string, tenantId: string) {
    const r = await this.pool.query(
      'SELECT role FROM pg_memberships WHERE user_id=$1 AND tenant_id=$2',
      [userId, tenantId]
    );
    return r.rows[0] || null;
  }

  async listMemberships(userId: string) {
    const r = await this.pool.query(
      'SELECT tenant_id, role FROM pg_memberships WHERE user_id=$1',
      [userId]
    );
    return r.rows || [];
  }

  // --- customers ---
  async createCustomer(id: string, tenantId: string, email: string, name: string) {
    await this.pool.query(
      'INSERT INTO pg_customers (id, tenant_id, email, name) VALUES ($1,$2,$3,$4)',
      [id, tenantId, email, name]
    );
    return this.getCustomer(tenantId, id);
  }

  async getCustomer(tenantId: string, id: string) {
    const r = await this.pool.query(
      'SELECT id, tenant_id, email, name, created_at FROM pg_customers WHERE tenant_id=$1 AND id=$2',
      [tenantId, id]
    );
    return r.rows[0] || null;
  }

  // --- monitors (checks), tenant-scoped ---
  async createCheck(id: string, tenantId: string, source: string, name: string, config: any, enabled = true) {
    await this.pool.query(
      'INSERT INTO pg_checks (id, tenant_id, source, name, config, enabled) VALUES ($1,$2,$3,$4,$5,$6)',
      [id, tenantId, source, name, JSON.stringify(config), enabled]
    );
    return this.getCheck(tenantId, id);
  }

  // Returns null when the check exists but belongs to another tenant (isolation).
  async getCheck(tenantId: string, id: string) {
    const r = await this.pool.query(
      'SELECT id, tenant_id, source, name, config, enabled, created_at, updated_at FROM pg_checks WHERE tenant_id=$1 AND id=$2',
      [tenantId, id]
    );
    return r.rows[0] || null;
  }

  async listChecks(tenantId: string, limit = 50, offset = 0, enabled?: boolean) {
    let sql = 'SELECT id, tenant_id, source, name, config, enabled, created_at, updated_at FROM pg_checks WHERE tenant_id=$1';
    const params: any[] = [tenantId];
    if (enabled !== undefined) { sql += ' AND enabled=$2'; params.push(enabled); }
    sql += ` ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    params.push(limit, offset);
    const r = await this.pool.query(sql, params);
    return r.rows;
  }

  // --- check results ---
  async createCheckResult(id: string, tenantId: string, checkId: string, status: string, summary: string, details?: string) {
    await this.pool.query(
      'INSERT INTO pg_check_results (id, tenant_id, check_id, status, summary, details) VALUES ($1,$2,$3,$4,$5,$6)',
      [id, tenantId, checkId, status, summary, details || null]
    );
    return this.getCheckResult(tenantId, id);
  }

  async getCheckResult(tenantId: string, id: string) {
    const r = await this.pool.query(
      'SELECT id, tenant_id, check_id, status, summary, details, executed_at FROM pg_check_results WHERE tenant_id=$1 AND id=$2',
      [tenantId, id]
    );
    return r.rows[0] || null;
  }

  async listCheckResults(tenantId: string, limit = 50, offset = 0) {
    const r = await this.pool.query(
      'SELECT id, tenant_id, check_id, status, summary, details, executed_at FROM pg_check_results WHERE tenant_id=$1 ORDER BY executed_at DESC LIMIT $2 OFFSET $3',
      [tenantId, limit, offset]
    );
    return r.rows;
  }

  // --- failure events (alerts/incidents) ---
  async createFailureEvent(id: string, tenantId: string, checkId: string, failureType: string, severity: string, title: string, description?: string) {
    await this.pool.query(
      'INSERT INTO pg_failure_events (id, tenant_id, check_id, failure_type, severity, title, description) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [id, tenantId, checkId, failureType, severity, title, description || null]
    );
    return this.getFailureEvent(tenantId, id);
  }

  async getFailureEvent(tenantId: string, id: string) {
    const r = await this.pool.query(
      'SELECT id, tenant_id, check_id, failure_type, severity, title, description, detected_at, acknowledged FROM pg_failure_events WHERE tenant_id=$1 AND id=$2',
      [tenantId, id]
    );
    return r.rows[0] || null;
  }

  async listFailureEvents(tenantId: string, limit = 50, offset = 0) {
    const r = await this.pool.query(
      'SELECT id, tenant_id, check_id, failure_type, severity, title, description, detected_at, acknowledged FROM pg_failure_events WHERE tenant_id=$1 ORDER BY detected_at DESC LIMIT $2 OFFSET $3',
      [tenantId, limit, offset]
    );
    return r.rows;
  }

  async healthCounts(tenantId?: string) {
    const where = tenantId ? 'WHERE tenant_id=$1' : '';
    const p = tenantId ? [tenantId] : [];
    const checks = await this.pool.query(`SELECT COUNT(*)::int AS c FROM pg_checks ${where}`, p);
    const events = await this.pool.query(`SELECT COUNT(*)::int AS c FROM pg_failure_events ${where}`, p);
    const results = await this.pool.query(`SELECT COUNT(*)::int AS c FROM pg_check_results ${where}`, p);
    const customers = await this.pool.query(`SELECT COUNT(*)::int AS c FROM pg_customers ${where}`, p);
    return {
      checks: checks.rows[0].c,
      failureEvents: events.rows[0].c,
      checkResults: results.rows[0].c,
      customers: customers.rows[0].c,
    };
  }

  async acknowledgeFailureEvent(tenantId: string, id: string) {
    await this.pool.query(
      'UPDATE pg_failure_events SET acknowledged = true WHERE tenant_id=$1 AND id=$2',
      [tenantId, id]
    );
  }

  async unacknowledgeFailureEvent(tenantId: string, id: string) {
    await this.pool.query(
      'UPDATE pg_failure_events SET acknowledged = false WHERE tenant_id=$1 AND id=$2',
      [tenantId, id]
    );
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
