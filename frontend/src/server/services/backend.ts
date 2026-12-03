const BACKEND_URL = process.env.NEXT_PUBLIC_BACKEND_URL || 'http://localhost:3001'

async function apiFetch<T>(path: string, init?: RequestInit, token?: string | null): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(init?.headers as Record<string, string> | undefined),
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  const res = await fetch(`${BACKEND_URL}${path}`, {
    ...init,
    headers,
  })
  if (!res.ok) {
    const body = await res.text()
    throw new Error(`Backend API error ${res.status}: ${body}`)
  }
  return res.json()
}

export interface FailureEvent {
  id: string
  checkId: string
  failureType: string
  severity: string
  title: string
  description: string
  detectedAt: string
  acknowledged: boolean
}

export interface CheckResult {
  id: string
  checkId: string
  status: string
  summary: string
  executedAt: string
}

export interface PlaybookEntry {
  id: string
  failureType: string
  title: string
  firstSeenAt: string
  lastOccurrenceAt: string
  occurrenceCount: number
}

export interface BillingData {
  customers: number
  subscriptions: number
  mrr: number
  activeSubscriptions: number
  pastDue: number
  canceled: number
}

export interface DependencyData {
  id: string
  name: string
  currentVersion: string
  specifiedRange: string
  isDev: boolean
  createdAt: string
  updatedAt: string
}

export interface DependencyUpdateData {
  id: string
  dependencyId: string
  availableVersion: string
  currentVersion: string
  changeType: string
  isBreaking: boolean
  changelogUrl: string | null
  detectedAt: string
}

export interface ActivityEvent {
  id: string
  type: string
  summary: string
  timestamp: string
}

export interface MonitorData {
  id: string
  name: string
  source: string
  enabled: boolean
  lastStatus: string
  lastRun: string
}

export interface HealthStats {
  status: string
  timestamp: string
  stats: {
    checks: number
    failureEvents: number
    playbookEntries: number
  }
}

async function apiFetchPost<T>(path: string, body: any, token?: string | null): Promise<T> {
  return apiFetch<T>(path, { method: 'POST', body: JSON.stringify(body) }, token)
}

export { apiFetch, apiFetchPost }

export const backend = {
  events: {
    list: (params?: { limit?: number; offset?: number; type?: string; severity?: string }, token?: string | null) =>
          apiFetch<{ events: FailureEvent[]; count: number }>(
            `/api/events?${new URLSearchParams(params as Record<string, string>).toString()}`,
            undefined,
            token
          ),
      },
      checkResults: {
        list: (params?: { limit?: number; offset?: number; status?: string }, token?: string | null) =>
      apiFetch<{ results: CheckResult[]; count: number }>(
        `/api/check-results?${new URLSearchParams(params as Record<string, string>).toString()}`,
        undefined,
        token
      ),
  },
  playbook: {
    list: (token?: string | null) =>
      apiFetch<{ entries: PlaybookEntry[]; count: number }>('/api/playbook', undefined, token),
    search: (q: string, token?: string | null) =>
      apiFetch<{ entries: PlaybookEntry[]; count: number }>(`/api/playbook/search?q=${encodeURIComponent(q)}`, undefined, token),
    get: async (id: string, token?: string | null) => {
      const { entries } = await apiFetch<{ entries: PlaybookEntry[]; count: number }>('/api/playbook', undefined, token)
      const entry = entries.find(e => e.id === id)
      if (!entry) throw new Error(`Playbook entry ${id} not found`)
      return entry
    },
  },
  health: {
    get: async (token?: string | null) => {
      return apiFetch<HealthStats>('/api/health', undefined, token)
    },
  },
  billing: {
    summary: (token?: string | null) =>
      apiFetch<BillingData>('/api/billing/summary', undefined, token),
    listSubscriptions: (token?: string | null) =>
      apiFetch<{ subscriptions: any[] }>('/api/billing/subscriptions', undefined, token),
  },
  remediation: {
    listRuns: (input?: { status?: string; limit?: number; offset?: number }, token?: string | null) =>
      apiFetch<{ runs: any[]; count: number }>(
        `/api/playbook/remediation-logs?${new URLSearchParams((input || {}) as Record<string, string>).toString()}`,
        undefined,
        token
      ),
    approveRun: (id: string, token?: string | null) =>
      apiFetchPost<{ success: boolean }>('/api/remediation/approve', { id }, token),
    rejectRun: (id: string, token?: string | null) =>
      apiFetchPost<{ success: boolean }>('/api/remediation/reject', { id }, token),
    retryRun: (id: string, token?: string | null) =>
      apiFetchPost<{ success: boolean }>('/api/remediation/retry', { id }, token),
    listPolicies: (token?: string | null) =>
      apiFetch<{ policies: any[] }>('/api/remediation/policies', undefined, token),
    updatePolicy: (id: string, data: any, token?: string | null) =>
      apiFetchPost<{ success: boolean }>('/api/remediation/policies', { id, ...data }, token),
  },
}

export interface BackendClient {
  events: {
    list: (params?: { limit?: number; offset?: number; type?: string; severity?: string }) => Promise<{ events: FailureEvent[]; count: number }>
  }
  checkResults: {
    list: (params?: { limit?: number; offset?: number; status?: string }) => Promise<{ results: CheckResult[]; count: number }>
  }
  playbook: {
    list: () => Promise<{ entries: PlaybookEntry[]; count: number }>
    search: (q: string) => Promise<{ entries: PlaybookEntry[]; count: number }>
    get: (id: string) => Promise<PlaybookEntry>
  }
  health: {
    get: () => Promise<HealthStats>
  }
  billing: {
    summary: () => Promise<BillingData>
    listSubscriptions: () => Promise<{ subscriptions: any[] }>
  }
  remediation: {
    listRuns: (input?: { status?: string; limit?: number; offset?: number }) => Promise<{ runs: any[]; count: number }>
    approveRun: (id: string) => Promise<{ success: boolean }>
    rejectRun: (id: string) => Promise<{ success: boolean }>
    retryRun: (id: string) => Promise<{ success: boolean }>
    listPolicies: () => Promise<{ policies: any[] }>
    updatePolicy: (id: string, data: any) => Promise<{ success: boolean }>
  }
}

export function createBackendClient(token: string | null): BackendClient {
  return {
    events: {
      list: (params?: { limit?: number; offset?: number; type?: string; severity?: string }) =>
        backend.events.list(params, token),
    },
    checkResults: {
      list: (params?: { limit?: number; offset?: number; status?: string }) =>
        backend.checkResults.list(params, token),
    },
    playbook: {
      list: () => backend.playbook.list(token),
      search: (q: string) => backend.playbook.search(q, token),
      get: (id: string) => backend.playbook.get(id, token),
    },
    health: {
      get: () => backend.health.get(token),
    },
    billing: {
      summary: () => backend.billing.summary(token),
      listSubscriptions: () => backend.billing.listSubscriptions(token),
    },
    remediation: {
      listRuns: (input?: { status?: string; limit?: number; offset?: number }) =>
        backend.remediation.listRuns(input, token),
      approveRun: (id: string) => backend.remediation.approveRun(id, token),
      rejectRun: (id: string) => backend.remediation.rejectRun(id, token),
      retryRun: (id: string) => backend.remediation.retryRun(id, token),
      listPolicies: () => backend.remediation.listPolicies(token),
      updatePolicy: (id: string, data: any) => backend.remediation.updatePolicy(id, data, token),
    },
  }
}
