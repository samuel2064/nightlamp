import type { PgStore } from '../db/pg-store';
import { ChannelType, ChannelConfig, sendNotification, NotificationPayload } from './channels';

const SEVERITY_ORDER: Record<string, number> = { critical: 3, warning: 2, info: 1 };
const MAX_RETRIES = 3;
const DEDUP_WINDOW_MS = 60000; // 1 minute

function severityRank(severity: string): number {
  return SEVERITY_ORDER[severity] || 1;
}

export interface PGAlertChannel {
  id: string;
  tenant_id: string;
  name: string;
  type: ChannelType;
  config: ChannelConfig;
  enabled: boolean;
}

export interface PGAlertRule {
  id: string;
  tenant_id: string;
  name: string;
  channel_id: string;
  failure_types: string[];
  min_severity: string;
  enabled: boolean;
}

export interface PGAlertDelivery {
  id: string;
  tenant_id: string;
  rule_id: string | null;
  channel_id: string;
  failure_event_id: string | null;
  failure_type: string;
  severity: string;
  channel_type: string;
  status: string;
  error_message: string | null;
  sent_at: string;
}

/**
 * PostgreSQL-backed alert evaluation and notification.
 * Replaces the legacy sql.js evaluator when STORAGE_MODE=postgresql.
 * All queries are tenant-scoped; no data leaks between tenants.
 */
export class PgAlertEvaluator {
  private store: PgStore;

  constructor(store: PgStore) {
    this.store = store;
  }

  async getMatchingRules(tenantId: string, failureType: string, severity: string): Promise<PGAlertRule[]> {
    const rules = await this.store.listAlertRules(tenantId);
    const eventSeverity = severityRank(severity);
    return rules.filter((rule) => {
      if (!rule.enabled) return false;
      const ruleMinSeverity = severityRank(rule.min_severity);
      return (
        rule.failure_types.includes(failureType) &&
        eventSeverity >= ruleMinSeverity
      );
    });
  }

  async getChannel(tenantId: string, channelId: string): Promise<PGAlertChannel | null> {
    return this.store.getAlertChannel(tenantId, channelId);
  }

  async logDelivery(
    tenantId: string,
    ruleId: string | null,
    channelId: string,
    failureEventId: string | null,
    failureType: string,
    severity: string,
    channelType: string,
    status: string,
    errorMessage: string | null
  ): Promise<string> {
    return this.store.logAlertDelivery(
      tenantId, ruleId, channelId, failureEventId, failureType, severity, channelType, status, errorMessage
    );
  }

  async recentDelivery(
    tenantId: string,
    ruleId: string,
    channelId: string,
    failureEventId: string | null
  ): Promise<boolean> {
    const existing = await this.store.recentAlertDelivery(
      tenantId, ruleId, channelId, failureEventId, DEDUP_WINDOW_MS
    );
    return !!existing;
  }

  /**
   * Evaluate alert rules for a failure event and deliver notifications.
   * Returns the list of delivery attempts.
   */
  async evaluateAndNotify(params: {
    tenantId: string;
    failureType: string;
    severity: string;
    title: string;
    description: string;
    detectedAt: string;
    checkId?: string;
    eventId?: string;
  }): Promise<{ deliveries: PGAlertDelivery[]; notificationsSent: number }> {
    const { tenantId, failureType, severity, title, description, detectedAt, checkId, eventId } = params;

    const rules = await this.getMatchingRules(tenantId, failureType, severity);
    if (rules.length === 0) {
      return { deliveries: [], notificationsSent: 0 };
    }

    const payload: NotificationPayload = {
      title,
      description,
      failureType,
      severity,
      detectedAt,
      checkId,
      eventId,
    };

    const deliveries: PGAlertDelivery[] = [];
    let notificationsSent = 0;

    for (const rule of rules) {
      const channel = await this.getChannel(tenantId, rule.channel_id);
      if (!channel || !channel.enabled) {
        await this.logDelivery(
          tenantId, rule.id, rule.channel_id, eventId || null, failureType, severity,
          rule.channel_id, 'failed', 'Channel not found or disabled'
        );
        continue;
      }

      // Duplicate notification control: skip if already delivered recently
      const isDuplicate = await this.recentDelivery(
        tenantId, rule.id, rule.channel_id, eventId || null
      );
      if (isDuplicate) {
        await this.logDelivery(
          tenantId, rule.id, rule.channel_id, eventId || null, failureType, severity,
          channel.type, 'pending', 'Duplicate delivery suppressed within dedup window'
        );
        continue;
      }

      // Bounded retry: up to MAX_RETRIES attempts
      let lastError: string | null = null;
      let delivered = false;
      for (let attempt = 1; attempt <= MAX_RETRIES && !delivered; attempt++) {
        try {
          await sendNotification(channel.type, channel.config as ChannelConfig, payload);
          await this.logDelivery(
            tenantId, rule.id, rule.channel_id, eventId || null, failureType, severity,
            channel.type, 'sent', null
          );
          delivered = true;
          notificationsSent++;
        } catch (err: any) {
          lastError = err?.message || 'Unknown delivery error';
          // Brief backoff between retries
          if (attempt < MAX_RETRIES) {
            await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
          }
        }
      }

      if (!delivered) {
        await this.logDelivery(
          tenantId, rule.id, rule.channel_id, eventId || null, failureType, severity,
          channel.type, 'failed', lastError
        );
      }

      // Fetch the delivery we just logged to return it
      const all = await this.store.listAlertDeliveries(tenantId, 1, 0);
      if (all.length > 0) {
        deliveries.push(all[0] as PGAlertDelivery);
      }
    }

    return { deliveries, notificationsSent };
  }
}
