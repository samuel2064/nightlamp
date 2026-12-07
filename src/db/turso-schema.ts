import { TursoAdapter } from './turso-adapter';

/**
 * Initializes the complete Nightlamp schema on a Turso adapter.
 *
 * Runs the same CREATE TABLE / CREATE INDEX DDL as src/db/schema.ts, but
 * through the Turso adapter's async `exec()` method instead of sql.js's
 * synchronous `db.run()`. Migrations (tenant isolation, monitored apps,
 * analytics events, personal ownership, Clerk webhook replay) are also
 * applied via the Turso adapter.
 *
 * Every statement is awaited sequentially so asynchronous Turso operations
 * are correctly ordered before the application serves requests.
 */
export async function initializeTursoSchema(adapter: TursoAdapter): Promise<void> {
  const statements: string[] = [
    // Core tables
    `CREATE TABLE IF NOT EXISTS checks (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      name TEXT NOT NULL,
      config TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );`,
    `CREATE TABLE IF NOT EXISTS check_results (
      id TEXT PRIMARY KEY,
      check_id TEXT NOT NULL,
      status TEXT NOT NULL,
      summary TEXT,
      details TEXT,
      raw_data TEXT,
      executed_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (check_id) REFERENCES checks(id)
    );`,
    `CREATE TABLE IF NOT EXISTS failure_events (
      id TEXT PRIMARY KEY,
      check_id TEXT NOT NULL,
      failure_type TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'warning',
      title TEXT NOT NULL,
      description TEXT,
      raw_data TEXT,
      detected_at TEXT NOT NULL DEFAULT (datetime('now')),
      acknowledged INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (check_id) REFERENCES checks(id)
    );`,
    `CREATE TABLE IF NOT EXISTS playbook_entries (
      id TEXT PRIMARY KEY,
      failure_type TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_occurrence_at TEXT NOT NULL DEFAULT (datetime('now')),
      occurrence_count INTEGER NOT NULL DEFAULT 1
    );`,
    `CREATE TABLE IF NOT EXISTS customers (
      id TEXT PRIMARY KEY,
      stripe_customer_id TEXT UNIQUE,
      email TEXT NOT NULL,
      name TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );`,
    `CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      clerk_user_id TEXT UNIQUE,
      email TEXT NOT NULL,
      name TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );`,
    `CREATE TABLE IF NOT EXISTS subscriptions (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL,
      stripe_subscription_id TEXT UNIQUE,
      plan_tier TEXT NOT NULL CHECK(plan_tier IN ('free', 'pro_monthly', 'pro_yearly', 'team_monthly', 'team_yearly', 'enterprise', 'basic', 'advanced', 'white_glove')),
      status TEXT NOT NULL DEFAULT 'incomplete' CHECK(status IN ('incomplete', 'active', 'past_due', 'canceled', 'trialing', 'incomplete_expired')),
      current_period_start TEXT,
      current_period_end TEXT,
      cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (customer_id) REFERENCES customers(id)
    );`,
    `CREATE TABLE IF NOT EXISTS usage_records (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL,
      metric TEXT NOT NULL,
      value REAL NOT NULL DEFAULT 0,
      recorded_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (customer_id) REFERENCES customers(id)
    );`,
    `CREATE TABLE IF NOT EXISTS dependencies (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      current_version TEXT NOT NULL,
      specified_range TEXT NOT NULL,
      is_dev INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );`,
    `CREATE TABLE IF NOT EXISTS dependency_updates (
      id TEXT PRIMARY KEY,
      dependency_id TEXT NOT NULL,
      available_version TEXT NOT NULL,
      current_version TEXT NOT NULL,
      change_type TEXT NOT NULL CHECK(change_type IN ('major', 'minor', 'patch', 'unknown')),
      is_breaking INTEGER NOT NULL DEFAULT 0,
      changelog_url TEXT,
      detected_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (dependency_id) REFERENCES dependencies(id)
    );`,
    `CREATE TABLE IF NOT EXISTS remediation_log (
      id TEXT PRIMARY KEY,
      playbook_entry_id TEXT NOT NULL,
      failure_type TEXT NOT NULL,
      script TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending', 'running', 'success', 'failed', 'skipped')),
      output TEXT,
      executed_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (playbook_entry_id) REFERENCES playbook_entries(id)
    );`,
    `CREATE TABLE IF NOT EXISTS remediation_actions (
      id TEXT PRIMARY KEY,
      failure_type TEXT NOT NULL,
      action_name TEXT NOT NULL,
      description TEXT,
      risk_level TEXT NOT NULL DEFAULT 'medium',
      enabled INTEGER NOT NULL DEFAULT 1
    );`,
    `CREATE TABLE IF NOT EXISTS remediation_runs (
      id TEXT PRIMARY KEY,
      playbook_entry_id TEXT REFERENCES playbook_entries(id),
      action_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      initiated_by TEXT,
      approved_by TEXT,
      output TEXT,
      error TEXT,
      started_at TEXT,
      completed_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );`,
    `CREATE TABLE IF NOT EXISTS remediation_policies (
      id TEXT PRIMARY KEY,
      failure_type TEXT NOT NULL,
      auto_approve INTEGER NOT NULL DEFAULT 1,
      require_dry_run INTEGER NOT NULL DEFAULT 1,
      cooldown_minutes INTEGER NOT NULL DEFAULT 60,
      UNIQUE(failure_type)
    );`,
    `CREATE TABLE IF NOT EXISTS x_tokens (
      id TEXT PRIMARY KEY,
      access_token TEXT NOT NULL,
      refresh_token TEXT NOT NULL,
      scope TEXT NOT NULL,
      expires_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );`,
    `CREATE TABLE IF NOT EXISTS x_scheduled_posts (
      id TEXT PRIMARY KEY,
      tweet_text TEXT NOT NULL,
      position INTEGER NOT NULL,
      in_reply_to_id TEXT,
      tweet_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'posted', 'failed')),
      error TEXT,
      scheduled_at TEXT,
      posted_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );`,
    `CREATE TABLE IF NOT EXISTS perf_runs (
      id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'running', 'completed', 'failed')),
      lcp REAL,
      tbt REAL,
      cls REAL,
      fcp REAL,
      inp REAL,
      score REAL,
      raw_output TEXT,
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      completed_at TEXT
    );`,
    `CREATE TABLE IF NOT EXISTS perf_metrics (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      name TEXT NOT NULL,
      value REAL NOT NULL,
      unit TEXT NOT NULL DEFAULT 'ms',
      score REAL,
      FOREIGN KEY (run_id) REFERENCES perf_runs(id)
    );`,
    `CREATE TABLE IF NOT EXISTS perf_regressions (
      id TEXT PRIMARY KEY,
      metric TEXT NOT NULL,
      current_value REAL NOT NULL,
      baseline_mean REAL NOT NULL,
      baseline_stddev REAL NOT NULL,
      p_value REAL NOT NULL,
      direction TEXT NOT NULL CHECK(direction IN ('degradation', 'improvement')),
      trend TEXT NOT NULL DEFAULT 'declining' CHECK(trend IN ('improving', 'declining', 'stable')),
      url TEXT NOT NULL,
      run_id TEXT NOT NULL,
      detected_at TEXT NOT NULL DEFAULT (datetime('now')),
      acknowledged INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (run_id) REFERENCES perf_runs(id)
    );`,
    `CREATE TABLE IF NOT EXISTS perf_diagnoses (
      id TEXT PRIMARY KEY,
      regression_id TEXT NOT NULL,
      diagnosis TEXT NOT NULL,
      recommendation TEXT NOT NULL,
      impact TEXT NOT NULL CHECK(impact IN ('high', 'medium', 'low')),
      category TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (regression_id) REFERENCES perf_regressions(id)
    );`,
    `CREATE TABLE IF NOT EXISTS teams (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      owner_id TEXT NOT NULL,
      plan TEXT NOT NULL DEFAULT 'free',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );`,
    `CREATE TABLE IF NOT EXISTS memberships (
      id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('owner', 'admin', 'member')),
      invited_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(team_id, user_id),
      FOREIGN KEY (team_id) REFERENCES teams(id)
    );`,
    `CREATE TABLE IF NOT EXISTS invitations (
      id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL,
      email TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('admin', 'member')),
      token TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (team_id) REFERENCES teams(id)
    );`,
    `CREATE TABLE IF NOT EXISTS team_workspaces (
      id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL UNIQUE,
      monitors TEXT NOT NULL DEFAULT '[]',
      playbooks TEXT NOT NULL DEFAULT '[]',
      alerts TEXT NOT NULL DEFAULT '[]',
      settings TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (team_id) REFERENCES teams(id)
    );`,
    `CREATE TABLE IF NOT EXISTS alert_channels (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('slack', 'email', 'pagerduty', 'in-app-websocket')),
      config TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      team_id TEXT,
      owner_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (team_id) REFERENCES teams(id)
    );`,
    `CREATE TABLE IF NOT EXISTS alert_rules (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      failure_types TEXT NOT NULL,
      min_severity TEXT NOT NULL DEFAULT 'info' CHECK(min_severity IN ('critical', 'warning', 'info')),
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (channel_id) REFERENCES alert_channels(id)
    );`,
    `CREATE TABLE IF NOT EXISTS onboarding_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      current_step TEXT NOT NULL DEFAULT 'app-detection' CHECK(current_step IN ('app-detection', 'monitor-selection', 'alert-config', 'team-invite')),
      step_data TEXT NOT NULL DEFAULT '{}',
      completed_at TEXT,
      created_team_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );`,
    `CREATE TABLE IF NOT EXISTS alert_log (
      id TEXT PRIMARY KEY,
      rule_id TEXT,
      channel_id TEXT NOT NULL,
      failure_event_id TEXT,
      failure_type TEXT NOT NULL,
      severity TEXT NOT NULL,
      channel_type TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('sent', 'failed', 'skipped', 'pending', 'delivered')),
      error_message TEXT,
      sent_at TEXT NOT NULL DEFAULT (datetime('now'))
    );`,
    `CREATE TABLE IF NOT EXISTS custom_playbooks (
      id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft', 'published')),
      version INTEGER NOT NULL DEFAULT 1,
      variables TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (team_id) REFERENCES teams(id)
    );`,
    `CREATE TABLE IF NOT EXISTS playbook_nodes (
      id TEXT PRIMARY KEY,
      playbook_id TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('trigger', 'condition', 'action', 'notification')),
      subtype TEXT NOT NULL,
      config TEXT NOT NULL DEFAULT '{}',
      position_x REAL NOT NULL DEFAULT 0,
      position_y REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (playbook_id) REFERENCES custom_playbooks(id) ON DELETE CASCADE
    );`,
    `CREATE TABLE IF NOT EXISTS playbook_edges (
      id TEXT PRIMARY KEY,
      playbook_id TEXT NOT NULL,
      source_node_id TEXT NOT NULL,
      target_node_id TEXT NOT NULL,
      source_port TEXT NOT NULL DEFAULT 'out',
      target_port TEXT NOT NULL DEFAULT 'in',
      edge_type TEXT NOT NULL DEFAULT 'next' CHECK(edge_type IN ('next', 'failure')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (playbook_id) REFERENCES custom_playbooks(id) ON DELETE CASCADE,
      FOREIGN KEY (source_node_id) REFERENCES playbook_nodes(id) ON DELETE CASCADE,
      FOREIGN KEY (target_node_id) REFERENCES playbook_nodes(id) ON DELETE CASCADE
    );`,
    `CREATE TABLE IF NOT EXISTS playbook_versions (
      id TEXT PRIMARY KEY,
      playbook_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      node_snapshot TEXT NOT NULL DEFAULT '[]',
      edge_snapshot TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (playbook_id) REFERENCES custom_playbooks(id) ON DELETE CASCADE
    );`,
    `CREATE TABLE IF NOT EXISTS playbook_executions (
      id TEXT PRIMARY KEY,
      playbook_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'running', 'waiting_decision', 'completed', 'failed', 'cancelled')),
      current_step_id TEXT,
      context TEXT NOT NULL DEFAULT '{}',
      step_results TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      completed_at TEXT,
      error TEXT,
      FOREIGN KEY (playbook_id) REFERENCES custom_playbooks(id) ON DELETE CASCADE
    );`,
    `CREATE TABLE IF NOT EXISTS notification_rate_limits (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      max_per_minute INTEGER NOT NULL DEFAULT 10,
      max_per_hour INTEGER NOT NULL DEFAULT 100,
      window_start TEXT NOT NULL,
      current_count INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (channel_id) REFERENCES alert_channels(id)
    );`,
    `CREATE TABLE IF NOT EXISTS notification_deduplication (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
      suppress_until TEXT,
      suppression_count INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (channel_id) REFERENCES alert_channels(id)
    );`,
    `CREATE TABLE IF NOT EXISTS leads (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'webinar',
      name TEXT,
      team_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );`,
    `CREATE TABLE IF NOT EXISTS webhook_events (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL DEFAULT 'stripe',
      event_type TEXT NOT NULL,
      livemode INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'received' CHECK(status IN ('received', 'processed', 'failed', 'skipped')),
      error TEXT,
      payload TEXT,
      received_at TEXT NOT NULL DEFAULT (datetime('now')),
      processed_at TEXT
    );`,
    `CREATE TABLE IF NOT EXISTS clerk_webhook_events (
      id TEXT PRIMARY KEY,
      received_at TEXT NOT NULL DEFAULT (datetime('now')),
      team_id TEXT
    );`,
  ];

  await adapter.exec(`
    CREATE TABLE IF NOT EXISTS monitored_apps (
      id TEXT PRIMARY KEY,
      team_id TEXT,
      name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
      url TEXT NOT NULL,
      platform TEXT NOT NULL CHECK(platform IN ('vercel', 'railway', 'heroku', 'aws', 'gcp', 'azure', 'custom')),
      check_type TEXT NOT NULL CHECK(check_type IN ('http', 'tcp', 'keyword')),
      check_target TEXT NOT NULL,
      check_interval_sec INTEGER NOT NULL DEFAULT 60 CHECK(check_interval_sec BETWEEN 10 AND 86400),
      check_timeout_sec INTEGER NOT NULL DEFAULT 10 CHECK(check_timeout_sec BETWEEN 1 AND 30),
      keyword TEXT,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
      alert_channel_id TEXT NOT NULL,
      owner_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (team_id) REFERENCES teams(id),
      FOREIGN KEY (alert_channel_id) REFERENCES alert_channels(id)
    );
  `);

  await adapter.exec(`
    CREATE TABLE IF NOT EXISTS health_snapshots (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      team_id TEXT,
      status TEXT NOT NULL CHECK(status IN ('pass', 'fail')),
      status_code INTEGER,
      latency_ms REAL NOT NULL,
      error_type TEXT,
      error_detail TEXT,
      checked_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (app_id) REFERENCES monitored_apps(id) ON DELETE CASCADE,
      FOREIGN KEY (team_id) REFERENCES teams(id)
    );
  `);

  await adapter.exec(`
    CREATE TABLE IF NOT EXISTS analytics_events (
      id TEXT NOT NULL,
      dedup_key TEXT NOT NULL UNIQUE,
      team_id TEXT,
      user_id TEXT NOT NULL,
      event TEXT NOT NULL,
      schema_version TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      properties TEXT NOT NULL,
      received_at TEXT NOT NULL DEFAULT (datetime('now')),
      forwarded INTEGER NOT NULL DEFAULT 0,
      forward_attempts INTEGER NOT NULL DEFAULT 0,
      forward_error TEXT
    );
  `);

  await adapter.exec(`
    CREATE TABLE IF NOT EXISTS feedback_responses (
      id TEXT NOT NULL,
      dedup_key TEXT NOT NULL UNIQUE,
      team_id TEXT,
      user_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('feedback', 'survey')),
      feedback_type TEXT,
      survey_id TEXT,
      score REAL,
      response TEXT NOT NULL,
      event_id TEXT,
      received_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  await adapter.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      migration_id TEXT PRIMARY KEY,
      seq INTEGER,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  // Indexes
  statements.push(
    `CREATE INDEX IF NOT EXISTS idx_failure_events_detected ON failure_events(detected_at)`,
    `CREATE INDEX IF NOT EXISTS idx_failure_events_type_detected ON failure_events(failure_type, detected_at)`,
    `CREATE INDEX IF NOT EXISTS idx_failure_events_severity_detected ON failure_events(severity, detected_at)`,
    `CREATE INDEX IF NOT EXISTS idx_check_results_executed ON check_results(executed_at)`,
    `CREATE INDEX IF NOT EXISTS idx_check_results_check_executed ON check_results(check_id, executed_at)`,
    `CREATE INDEX IF NOT EXISTS idx_remediation_runs_status ON remediation_runs(status)`,
    `CREATE INDEX IF NOT EXISTS idx_remediation_runs_action ON remediation_runs(action_name)`,
    `CREATE INDEX IF NOT EXISTS idx_remediation_actions_failure ON remediation_actions(failure_type)`,
    `CREATE INDEX IF NOT EXISTS idx_playbook_nodes_playbook ON playbook_nodes(playbook_id)`,
    `CREATE INDEX IF NOT EXISTS idx_playbook_edges_playbook ON playbook_edges(playbook_id)`,
    `CREATE INDEX IF NOT EXISTS idx_playbook_versions_playbook ON playbook_versions(playbook_id)`,
    `CREATE INDEX IF NOT EXISTS idx_custom_playbooks_team ON custom_playbooks(team_id)`,
    `CREATE INDEX IF NOT EXISTS idx_alert_channels_team ON alert_channels(team_id)`,
    `CREATE INDEX IF NOT EXISTS idx_perf_runs_url_started ON perf_runs(url, started_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_perf_metrics_run_name ON perf_metrics(run_id, name)`,
    `CREATE INDEX IF NOT EXISTS idx_perf_regressions_url_detected ON perf_regressions(url, detected_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_perf_diagnoses_regression ON perf_diagnoses(regression_id)`,
    `CREATE INDEX IF NOT EXISTS idx_dep_updates_dep_detected ON dependency_updates(dependency_id, detected_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_usage_customer_recorded ON usage_records(customer_id, recorded_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_subscriptions_customer ON subscriptions(customer_id)`,
    `CREATE INDEX IF NOT EXISTS idx_failure_check_detected ON failure_events(check_id, detected_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_playbook_failure_type ON playbook_entries(failure_type)`,
    `CREATE INDEX IF NOT EXISTS idx_x_posts_schedule ON x_scheduled_posts(status, scheduled_at)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_email_team ON leads(email, team_id)`,
    `CREATE INDEX IF NOT EXISTS idx_failure_events_severity ON failure_events(severity)`,
    `CREATE INDEX IF NOT EXISTS idx_webhook_events_type ON webhook_events(event_type)`,
    `CREATE INDEX IF NOT EXISTS idx_webhook_events_received ON webhook_events(received_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_clerk_webhook_events_received ON clerk_webhook_events(received_at)`,
    // Migration 010 indexes
    `CREATE INDEX IF NOT EXISTS idx_monitored_apps_team ON monitored_apps(team_id)`,
    `CREATE INDEX IF NOT EXISTS idx_monitored_apps_channel ON monitored_apps(alert_channel_id)`,
    `CREATE INDEX IF NOT EXISTS idx_health_snapshots_team ON health_snapshots(team_id)`,
    `CREATE INDEX IF NOT EXISTS idx_health_snapshots_app ON health_snapshots(app_id, checked_at DESC)`,
    // Migration 011 indexes
    `CREATE INDEX IF NOT EXISTS idx_analytics_events_team ON analytics_events(team_id)`,
    `CREATE INDEX IF NOT EXISTS idx_analytics_events_event ON analytics_events(event)`,
    `CREATE INDEX IF NOT EXISTS idx_analytics_events_received ON analytics_events(received_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_feedback_responses_team ON feedback_responses(team_id)`,
    `CREATE INDEX IF NOT EXISTS idx_feedback_responses_received ON feedback_responses(received_at DESC)`,
    // Migration 012 indexes
    `CREATE INDEX IF NOT EXISTS idx_monitored_apps_owner ON monitored_apps(owner_id)`,
    `CREATE INDEX IF NOT EXISTS idx_alert_channels_owner ON alert_channels(owner_id)`,
  );

  // Execute all DDL sequentially — each Turso exec() is awaited before the next.
  for (const sql of statements) {
    await adapter.exec(sql);
  }

  // Record migrations in the ledger (same as schema.ts runMigrations + tenant migrations)
  const migrationIds = [
    '008-tenant-isolation',
    '010-monitored-apps',
    '011-analytics-events',
    '012-personal-ownership',
    '015-clerk-webhook-replay',
  ];
  let seq = 0;
  for (const migrationId of migrationIds) {
    // Check if already recorded
    const existing = await adapter.prepare(
      'SELECT migration_id FROM schema_migrations WHERE migration_id = ?'
    );
    const rows = await existing.all(migrationId);
    if (rows.length === 0) {
      await adapter.prepare('INSERT INTO schema_migrations (migration_id, seq, applied_at) VALUES (?, ?, datetime(\'now\'))').run(migrationId, seq);
    }
  }

  // Add team_id columns to legacy tables (tenant isolation migration equivalent)
  const tenantTables = [
    'checks', 'check_results', 'failure_events', 'playbook_entries',
    'playbook_executions',
    'dependencies', 'dependency_updates', 'customers', 'subscriptions',
    'remediation_log', 'remediation_runs', 'remediation_policies',
    'alert_channels', 'alert_rules', 'onboarding_sessions', 'x_scheduled_posts',
    'usage_records', 'webhook_events',
  ];
  for (const table of tenantTables) {
    try {
      await adapter.exec(`ALTER TABLE ${table} ADD COLUMN team_id TEXT`);
    } catch {
      // Column already exists — safe to ignore
    }
    await adapter.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_team ON ${table}(team_id)`);
  }

  // Create additional indexes for tenant isolation
  await adapter.exec(`CREATE INDEX IF NOT EXISTS idx_checks_team_id ON checks(team_id)`);
  await adapter.exec(`CREATE INDEX IF NOT EXISTS idx_failure_events_team_id ON failure_events(team_id)`);
  await adapter.exec(`CREATE INDEX IF NOT EXISTS idx_playbook_entries_team_id ON playbook_entries(team_id)`);
}
