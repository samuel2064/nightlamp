import { v4 as uuidv4 } from 'uuid';
import { classifyFailure } from '../classifier';
import type { PgStore } from '../db/pg-store';
import { PgAlertEvaluator } from '../alerting/pg-evaluator';

// Runs a real HTTP monitoring check for a monitor and persists the result
// (and any failure event) to PostgreSQL. Uses the application's own
// classifyFailure() so detection logic is the real engine path.
// Automatically triggers alert evaluation when failure events are created.
export async function runHttpMonitorCheck(
  store: PgStore,
  tenantId: string,
  checkId: string
): Promise<{ checkResult: any; failureEvents: any[]; alertDeliveries: any[] }> {
  const mon: any = await store.getCheck(tenantId, checkId);
  if (!mon) throw new Error('monitor not found for this tenant');
  const url = mon.config?.url;
  if (!url) throw new Error('monitor config.url is required');

  const started = Date.now();
  let statusCode: number | undefined;
  let errorMessage: string | undefined;
  let status: string;
  let summary: string;

  try {
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 10000);
    const resp = await fetch(url, { signal: ctrl.signal });
    clearTimeout(to);
    statusCode = resp.status;
    status = resp.ok ? 'up' : 'down';
    summary = `HTTP ${resp.status} in ${Date.now() - started}ms`;
  } catch (err: any) {
    status = 'down';
    errorMessage = err?.message || 'request failed';
    summary = `error after ${Date.now() - started}ms: ${errorMessage}`;
  }

  const resultId = uuidv4();
  const checkResult = await store.createCheckResult(
    resultId,
    tenantId,
    checkId,
    status,
    summary,
    errorMessage
  );

  // Classify using the real application classifier.
  const events = classifyFailure(checkId, { statusCode, errorMessage });
  const persisted: any[] = [];
  for (const e of events) {
    const saved = await store.createFailureEvent(
      e.id,
      tenantId,
      checkId,
      e.failureType,
      e.severity,
      e.title,
      e.description
    );
    persisted.push(saved);
  }

  // Automatic alert evaluation: trigger notifications for failure events.
  const evaluator = new PgAlertEvaluator(store);
  const alertDeliveries: any[] = [];
  for (const ev of persisted) {
    const result = await evaluator.evaluateAndNotify({
      tenantId,
      failureType: ev.failure_type,
      severity: ev.severity,
      title: ev.title,
      description: ev.description,
      detectedAt: ev.detected_at,
      checkId,
      eventId: ev.id,
    });
    alertDeliveries.push(...result.deliveries);
  }

  return { checkResult, failureEvents: persisted, alertDeliveries };
}
