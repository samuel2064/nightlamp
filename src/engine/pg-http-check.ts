import { v4 as uuidv4 } from 'uuid';
import { classifyFailure } from '../classifier';
import type { PgStore } from '../db/pg-store';

// Runs a real HTTP monitoring check for a monitor and persists the result
// (and any failure event) to PostgreSQL. Uses the application's own
// classifyFailure() so detection logic is the real engine path.
export async function runHttpMonitorCheck(
  store: PgStore,
  tenantId: string,
  checkId: string
): Promise<{ checkResult: any; failureEvents: any[] }> {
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

  return { checkResult, failureEvents: persisted };
}
