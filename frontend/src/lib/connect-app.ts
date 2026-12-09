export const CONNECT_APP_STEPS = ['details', 'integration', 'check', 'alerts', 'review'] as const

export type ConnectAppStep = (typeof CONNECT_APP_STEPS)[number]
export type CheckType = 'http' | 'tcp' | 'keyword'
export type Platform = 'vercel' | 'railway' | 'heroku' | 'aws' | 'gcp' | 'azure' | 'custom'

export interface ConnectAppData {
  appName: string
  appUrl: string
  platform: Platform
  checkType: CheckType
  checkTarget: string
  checkIntervalSec: number
  checkTimeoutSec: number
  keyword: string
  alertChannelId: string
}

export type ConnectAppErrors = Partial<Record<keyof ConnectAppData, string>>

export interface CreateAppInput {
  name: string
  url: string
  platform: Platform
  checkType: CheckType
  checkTarget: string
  checkIntervalSec: number
  checkTimeoutSec: number
  keyword?: string
  enabled: true
  alertChannelId: string
}

export interface ScanResult {
  status: string
  statusCode: number | null
  latencyMs: number | null
  errorType: string | null
  errorDetail: string | null
  checkedAt: string
}

export const PLATFORM_OPTIONS: { id: Platform; name: string; description: string }[] = [
  { id: 'custom', name: 'Custom / other', description: 'URL monitoring without a provider integration' },
  { id: 'vercel', name: 'Vercel', description: 'Label a Next.js, static, or serverless deployment' },
  { id: 'railway', name: 'Railway', description: 'Label a container, database, or worker deployment' },
  { id: 'heroku', name: 'Heroku', description: 'Label a dyno or add-on deployment' },
  { id: 'aws', name: 'AWS', description: 'Label an EC2, ECS, Lambda, or Elastic Beanstalk deployment' },
  { id: 'gcp', name: 'Google Cloud', description: 'Label a Cloud Run, App Engine, or Cloud Functions deployment' },
  { id: 'azure', name: 'Azure', description: 'Label an App Service, Functions, or Container Instances deployment' },
]

export function createInitialConnectAppData(): ConnectAppData {
  return {
    appName: '',
    appUrl: '',
    platform: 'custom',
    checkType: 'http',
    checkTarget: '',
    checkIntervalSec: 60,
    checkTimeoutSec: 10,
    keyword: '',
    alertChannelId: '',
  }
}

function httpUrlError(value: string, label: string): string | undefined {
  const target = value.trim()
  if (!target) return `${label} is required`
  if (target.length > 2048) return `${label} must be at most 2048 characters`
  if (/\s/.test(target)) return `${label} must not contain whitespace`

  let parsed: URL
  try {
    parsed = new URL(target)
  } catch {
    return `${label} must be a valid URL`
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return `${label} must use http or https`
  }
  if (!parsed.hostname) return `${label} must include a hostname`
  if (parsed.username || parsed.password) return `${label} must not contain embedded credentials`
  return undefined
}

function tcpTargetError(value: string): string | undefined {
  const target = value.trim()
  if (!target) return 'Check target is required'
  if (target.length > 2048) return 'Check target must be at most 2048 characters'
  if (/\s/.test(target)) return 'Check target must not contain whitespace'
  if (target.includes('@')) return 'Check target must not contain credentials'
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(target)) {
    return 'TCP checks must use host:port without a URL scheme'
  }

  let parsed: URL
  try {
    parsed = new URL(`tcp://${target}`)
  } catch {
    return 'Enter a valid host and port, for example api.example.com:443'
  }
  if (!parsed.hostname || !parsed.port) return 'Check target must include a host and port'
  if (parsed.pathname !== '/' && parsed.pathname !== '') return 'TCP check targets cannot include a path'
  if (parsed.search || parsed.hash) return 'TCP check targets cannot include a query or fragment'
  return undefined
}

export function validateConnectAppStep(step: ConnectAppStep, data: ConnectAppData): ConnectAppErrors {
  const errors: ConnectAppErrors = {}

  if (step === 'details' || step === 'review') {
    const name = data.appName.trim()
    if (!name) errors.appName = 'Application name is required'
    else if (name.length > 120) errors.appName = 'Application name must be at most 120 characters'
    else if (Array.from(name).some((character) => {
      const code = character.charCodeAt(0)
      return code <= 31 || code === 127
    })) errors.appName = 'Application name must not contain control characters'

    const urlError = httpUrlError(data.appUrl, 'Application URL')
    if (urlError) errors.appUrl = urlError
  }

  if (step === 'integration' || step === 'review') {
    if (!PLATFORM_OPTIONS.some((option) => option.id === data.platform)) {
      errors.platform = 'Select a supported platform or Custom / other'
    }
  }

  if (step === 'check' || step === 'review') {
    const targetError = data.checkType === 'tcp'
      ? tcpTargetError(data.checkTarget)
      : httpUrlError(data.checkTarget, 'Check target')
    if (targetError) errors.checkTarget = targetError

    if (!Number.isInteger(data.checkIntervalSec) || data.checkIntervalSec < 10 || data.checkIntervalSec > 86400) {
      errors.checkIntervalSec = 'Interval must be a whole number between 10 and 86400 seconds'
    }
    if (!Number.isInteger(data.checkTimeoutSec) || data.checkTimeoutSec < 1 || data.checkTimeoutSec > 30) {
      errors.checkTimeoutSec = 'Timeout must be a whole number between 1 and 30 seconds'
    }
    if (data.checkType === 'keyword') {
      if (!data.keyword.trim()) errors.keyword = 'Keyword is required for a keyword check'
      else if (data.keyword.trim().length > 256) errors.keyword = 'Keyword must be at most 256 characters'
    }
  }

  if (step === 'alerts' || step === 'review') {
    if (!data.alertChannelId.trim()) errors.alertChannelId = 'Select an alert channel'
  }

  return errors
}

export function buildCreateAppInput(data: ConnectAppData): CreateAppInput {
  return {
    name: data.appName.trim(),
    url: data.appUrl.trim(),
    platform: data.platform,
    checkType: data.checkType,
    checkTarget: data.checkTarget.trim(),
    checkIntervalSec: data.checkIntervalSec,
    checkTimeoutSec: data.checkTimeoutSec,
    ...(data.checkType === 'keyword' ? { keyword: data.keyword.trim() } : {}),
    enabled: true,
    alertChannelId: data.alertChannelId.trim(),
  }
}

export type ScanOutcome = 'passed' | 'failed' | 'not_tested' | 'unknown'

export function scanOutcome(result: ScanResult): ScanOutcome {
  const status = result.status.trim().toLowerCase().replace(/-/g, '_')
  if (['ok', 'pass', 'passed', 'healthy', 'up'].includes(status)) return 'passed'
  if (['not_configured', 'not_tested', 'skipped', 'pending'].includes(status)) return 'not_tested'
  if (['fail', 'failed', 'critical', 'unhealthy', 'down', 'error', 'timeout'].includes(status)) return 'failed'
  return 'unknown'
}

export function safeScanError(result: ScanResult): string {
  const errorType = (result.errorType ?? '').trim().toLowerCase().replace(/-/g, '_')
  if (errorType.includes('timeout')) return 'The check timed out before the endpoint answered.'
  if (errorType.includes('dns') || errorType.includes('resolve')) return 'The endpoint hostname could not be resolved.'
  if (errorType.includes('refused')) return 'The endpoint refused the connection.'
  if (errorType.includes('keyword')) return 'The response did not contain the required keyword.'
  if (errorType.includes('blocked') || errorType.includes('ssrf')) {
    return 'The backend refused this target under its outbound safety policy.'
  }
  if (result.statusCode !== null) return `The endpoint returned HTTP ${result.statusCode}.`
  if (scanOutcome(result) === 'not_tested') return 'The backend did not run this check.'
  if (scanOutcome(result) === 'unknown') return 'The backend returned an unrecognized scan status.'
  return 'The backend completed the check and reported a failure. Review the target and try again.'
}
