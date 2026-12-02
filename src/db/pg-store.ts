import { Pool } from 'pg';
import { v4 as uuidv4 } from 'uuid';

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
      CREATE TABLE IF NOT EXISTS pg_alert_channels (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        config JSONB NOT NULL,
        enabled BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_pg_alert_channels_tenant ON pg_alert_channels(tenant_id);
      CREATE TABLE IF NOT EXISTS pg_alert_rules (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        name TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        failure_types JSONB NOT NULL,
        min_severity TEXT NOT NULL DEFAULT 'info',
        enabled BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_pg_alert_rules_tenant ON pg_alert_rules(tenant_id);
      CREATE INDEX IF NOT EXISTS idx_pg_alert_rules_channel ON pg_alert_rules(channel_id);
      CREATE TABLE IF NOT EXISTS pg_alert_deliveries (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        rule_id TEXT,
        channel_id TEXT NOT NULL,
        failure_event_id TEXT,
        failure_type TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'info',
        channel_type TEXT NOT NULL,
        status TEXT NOT NULL,
        error_message TEXT,
        sent_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_pg_alert_deliveries_tenant ON pg_alert_deliveries(tenant_id);
      CREATE INDEX IF NOT EXISTS idx_pg_alert_deliveries_event ON pg_alert_deliveries(failure_event_id);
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

  // --- alert channels (tenant-scoped) ---
  async createAlertChannel(id: string, tenantId: string, name: string, type: string, config: any, enabled = true) {
    await this.pool.query(
      'INSERT INTO pg_alert_channels (id, tenant_id, name, type, config, enabled) VALUES ($1,$2,$3,$4,$5,$6)',
      [id, tenantId, name, type, JSON.stringify(config), enabled]
    );
    return this.getAlertChannel(tenantId, id);
  }

  async listAlertChannels(tenantId: string) {
    const r = await this.pool.query(
      'SELECT id, tenant_id, name, type, config, enabled, created_at, updated_at FROM pg_alert_channels WHERE tenant_id=$1 ORDER BY created_at DESC',
      [tenantId]
    );
    return r.rows;
  }

  async getAlertChannel(tenantId: string, id: string) {
    const r = await this.pool.query(
      'SELECT id, tenant_id, name, type, config, enabled, created_at, updated_at FROM pg_alert_channels WHERE tenant_id=$1 AND id=$2',
      [tenantId, id]
    );
    return r.rows[0] || null;
  }

  async updateAlertChannel(tenantId: string, id: string, updates: { name?: string; config?: any; enabled?: boolean }) {
    const sets: string[] = [];
    const params: any[] = [];
    if (updates.name !== undefined) { sets.push(`name = $${sets.length + 1}`); params.push(updates.name); }
    if (updates.config !== undefined) { sets.push(`config = $${sets.length + 1}`); params.push(JSON.stringify(updates.config)); }
    if (updates.enabled !== undefined) { sets.push(`enabled = $${sets.length + 1}`); params.push(updates.enabled); }
    if (sets.length === 0) return this.getAlertChannel(tenantId, id);
    sets.push(`updated_at = now()`);
    params.push(tenantId, id);
    await this.pool.query(
      `UPDATE pg_alert_channels SET ${sets.join(', ')} WHERE tenant_id=$${sets.length - 1} AND id=$${sets.length}`,
      params
    );
    return this.getAlertChannel(tenantId, id);
  }

  async deleteAlertChannel(tenantId: string, id: string) {
    await this.pool.query('DELETE FROM pg_alert_rules WHERE tenant_id=$1 AND channel_id=$2', [tenantId, id]);
    await this.pool.query('DELETE FROM pg_alert_channels WHERE tenant_id=$1 AND id=$2', [tenantId, id]);
  }

  // --- alert rules (tenant-scoped) ---
  async createAlertRule(id: string, tenantId: string, name: string, channelId: string, failureTypes: string[], minSeverity: string, enabled = true) {
    await this.pool.query(
      'INSERT INTO pg_alert_rules (id, tenant_id, name, channel_id, failure_types, min_severity, enabled) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [id, tenantId, name, channelId, JSON.stringify(failureTypes), minSeverity, enabled]
    );
    return this.getAlertRule(tenantId, id);
  }

  async listAlertRules(tenantId: string) {
    const r = await this.pool.query(
      'SELECT id, tenant_id, name, channel_id, failure_types, min_severity, enabled, created_at, updated_at FROM pg_alert_rules WHERE tenant_id=$1 ORDER BY created_at DESC',
      [tenantId]
    );
    return r.rows;
  }

  async getAlertRule(tenantId: string, id: string) {
    const r = await this.pool.query(
      'SELECT id, tenant_id, name, channel_id, failure_types, min_severity, enabled, created_at, updated_at FROM pg_alert_rules WHERE tenant_id=$1 AND id=$2',
      [tenantId, id]
    );
    return r.rows[0] || null;
  }

  async updateAlertRule(tenantId: string, id: string, updates: { name?: string; channelId?: string; failureTypes?: string[]; minSeverity?: string; enabled?: boolean }) {
    const sets: string[] = [];
    const params: any[] = [];
    if (updates.name !== undefined) { sets.push(`name = $${sets.length + 1}`); params.push(updates.name); }
    if (updates.channelId !== undefined) { sets.push(`channel_id = $${sets.length + 1}`); params.push(updates.channelId); }
    if (updates.failureTypes !== undefined) { sets.push(`failure_types = $${sets.length + 1}`); params.push(JSON.stringify(updates.failureTypes)); }
    if (updates.minSeverity !== undefined) { sets.push(`min_severity = $${sets.length + 1}`); params.push(updates.minSeverity); }
    if (updates.enabled !== undefined) { sets.push(`enabled = $${sets.length + 1}`); params.push(updates.enabled); }
    if (sets.length === 0) return this.getAlertRule(tenantId, id);
    sets.push(`updated_at = now()`);
    params.push(tenantId, id);
    await this.pool.query(
      `UPDATE pg_alert_rules SET ${sets.join(', ')} WHERE tenant_id=$${sets.length - 1} AND id=$${sets.length}`,
      params
    );
    return this.getAlertRule(tenantId, id);
  }

  async deleteAlertRule(tenantId: string, id: string) {
    await this.pool.query('DELETE FROM pg_alert_rules WHERE tenant_id=$1 AND id=$2', [tenantId, id]);
  }

  // --- alert delivery log (tenant-scoped) ---
    async logAlertDelivery(tenantId: string, ruleId: string | null, channelId: string, failureEventId: string | null, failureType: string, severity: string, channelType: string, status: string, errorMessage: string | null) {
      const id = uuidv4();
      await this.pool.query(
        'INSERT INTO pg_alert_deliveries (id, tenant_id, rule_id, channel_id, failure_event_id, failure_type, severity, channel_type, status, error_message, sent_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now())',
        [id, tenantId, ruleId, channelId, failureEventId, failureType, severity, channelType, status, errorMessage || null]
      );
      return id;
    }

  async listAlertDeliveries(tenantId: string, limit = 50, offset = 0) {
    const r = await this.pool.query(
      `SELECT d.id, d.rule_id, d.channel_id, d.failure_event_id, d.failure_type, d.severity, d.channel_type, d.status, d.error_message, d.sent_at,
              c.name as channel_name, r.name as rule_name
       FROM pg_alert_deliveries d
       LEFT JOIN pg_alert_channels c ON d.channel_id = c.id AND c.tenant_id = d.tenant_id
       LEFT JOIN pg_alert_rules r ON d.rule_id = r.id AND r.tenant_id = d.tenant_id
       WHERE d.tenant_id=$1 ORDER BY d.sent_at DESC LIMIT $2 OFFSET $3`,
      [tenantId, limit, offset]
    );
    return r.rows;
  }

  async recentAlertDelivery(tenantId: string, ruleId: string, channelId: string, failureEventId: string | null, windowMs: number = 60000) {
      const r = await this.pool.query(
        `SELECT id FROM pg_alert_deliveries WHERE tenant_id=$1 AND rule_id=$2 AND channel_id=$3 AND failure_event_id=$4
         AND sent_at > now() - $5::interval LIMIT 1`,
        [tenantId, ruleId, channelId, failureEventId, `${windowMs} milliseconds`]
      );
      return r.rows[0] || null;
    }
}
