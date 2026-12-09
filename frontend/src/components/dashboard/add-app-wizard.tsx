'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { AlertCircle, Check, CheckCircle2, ChevronLeft, ChevronRight, Loader2, Plus, RefreshCw, ShieldCheck, Wifi } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button, buttonVariants } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { trpc } from '@/lib/trpc'
import { formatUtcTimestamp } from '@/lib/format'
import { cn } from '@/lib/utils'
import {
  buildCreateAppInput,
  CONNECT_APP_STEPS,
  createInitialConnectAppData,
  PLATFORM_OPTIONS,
  safeScanError,
  scanOutcome,
  validateConnectAppStep,
  type CheckType,
  type ConnectAppData,
  type ConnectAppErrors,
  type ConnectAppStep,
  type ScanResult,
} from '@/lib/connect-app'

const STEP_LABELS: Record<ConnectAppStep, string> = {
  details: 'Application',
  integration: 'Integration',
  check: 'Check',
  alerts: 'Alerts',
  review: 'Review',
}

const CHECK_TYPES: { id: CheckType; name: string; description: string }[] = [
  { id: 'http', name: 'HTTP health check', description: 'Request an HTTP or HTTPS endpoint and report the measured result.' },
  { id: 'tcp', name: 'TCP port check', description: 'Check whether a host and port accept a connection.' },
  { id: 'keyword', name: 'Keyword check', description: 'Request an HTTP endpoint and check its response for a required keyword.' },
]

interface ConnectedApp {
  id: string
  name: string
  url: string
}

type FlowStep = ConnectAppStep | 'results'

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

export function AddAppWizard() {
  const utils = trpc.useUtils()
  const [step, setStep] = useState<FlowStep>('details')
  const [data, setData] = useState<ConnectAppData>(createInitialConnectAppData)
  const [errors, setErrors] = useState<ConnectAppErrors>({})
  const [requestError, setRequestError] = useState<string | null>(null)
  const [scanRequestError, setScanRequestError] = useState<string | null>(null)
  const [createdApp, setCreatedApp] = useState<ConnectedApp | null>(null)
  const [scanResult, setScanResult] = useState<ScanResult | null>(null)
  const [checkTargetEdited, setCheckTargetEdited] = useState(false)
  const headingRef = useRef<HTMLHeadingElement>(null)

  const channelsQuery = trpc.monitors.alertChannels.useQuery(undefined, {
    enabled: step === 'alerts' && !createdApp,
  })
  const createChannel = trpc.monitors.createInAppChannel.useMutation({
    onSuccess: (channel) => {
      setData((current) => ({ ...current, alertChannelId: channel.id }))
      setErrors((current) => ({ ...current, alertChannelId: undefined }))
      setRequestError(null)
      void utils.monitors.alertChannels.invalidate()
    },
    onError: (error) => setRequestError(errorMessage(error, 'The alert channel could not be created.')),
  })
  const createApp = trpc.monitors.create.useMutation()
  const testCheck = trpc.monitors.testCheck.useMutation()
  const isBusy = createApp.isPending || testCheck.isPending || createChannel.isPending

  useEffect(() => {
    headingRef.current?.focus()
  }, [step])

  function updateField<K extends keyof ConnectAppData>(field: K, value: ConnectAppData[K]) {
    setData((current) => ({ ...current, [field]: value }))
    setErrors((current) => ({ ...current, [field]: undefined }))
    setRequestError(null)
  }

  function updateAppUrl(value: string) {
    setData((current) => ({
      ...current,
      appUrl: value,
      checkTarget: !checkTargetEdited && current.checkType !== 'tcp' ? value : current.checkTarget,
    }))
    setErrors((current) => ({ ...current, appUrl: undefined, checkTarget: undefined }))
  }

  function goNext() {
    if (step === 'results') return
    const nextErrors = validateConnectAppStep(step, data)
    setErrors(nextErrors)
    setRequestError(null)
    if (Object.keys(nextErrors).length > 0) return
    if (step === 'alerts' && channelsQuery.isError) {
      setRequestError('Alert channels could not be loaded. Retry before continuing; no application has been created.')
      return
    }
    const index = CONNECT_APP_STEPS.indexOf(step)
    if (index < CONNECT_APP_STEPS.length - 1) setStep(CONNECT_APP_STEPS[index + 1])
  }

  function goBack() {
    if (step === 'results' || isBusy || createdApp) return
    const index = CONNECT_APP_STEPS.indexOf(step)
    if (index > 0) setStep(CONNECT_APP_STEPS[index - 1])
  }

  async function runScan(appId: string) {
    setScanRequestError(null)
    try {
      const result = await testCheck.mutateAsync({ appId })
      setScanResult(result)
      setStep('results')
      void utils.monitors.list.invalidate()
    } catch (error) {
      // Creation has already been accepted. A missing scan receipt must not be
      // presented as either a scan result or a failed app creation.
      setScanResult(null)
      setScanRequestError(errorMessage(error, 'The scan did not return a result. The application remains saved.'))
      setStep('results')
    }
  }

  async function connectAndScan() {
    if (createdApp) {
      await runScan(createdApp.id)
      return
    }

    for (const candidate of CONNECT_APP_STEPS) {
      const candidateErrors = validateConnectAppStep(candidate, data)
      if (Object.keys(candidateErrors).length > 0) {
        setStep(candidate)
        setErrors(candidateErrors)
        setRequestError('Review the highlighted fields before connecting the application.')
        return
      }
    }

    setRequestError(null)
    setScanRequestError(null)
    let app: ConnectedApp
    try {
      app = await createApp.mutateAsync(buildCreateAppInput(data))
      setCreatedApp(app)
      void utils.monitors.list.invalidate()
    } catch (error) {
      setRequestError(errorMessage(error, 'The application could not be saved. No connection was confirmed.'))
      return
    }
    await runScan(app.id)
  }

  function resetFlow() {
    setStep('details')
    setData(createInitialConnectAppData())
    setErrors({})
    setRequestError(null)
    setScanRequestError(null)
    setCreatedApp(null)
    setScanResult(null)
    setCheckTargetEdited(false)
  }

  const currentIndex = step === 'results' ? CONNECT_APP_STEPS.length : CONNECT_APP_STEPS.indexOf(step)
  const outcome = scanResult ? scanOutcome(scanResult) : null

  return (
    <div className="mx-auto w-full max-w-3xl min-w-0 space-y-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h1 ref={headingRef} tabIndex={-1} className="text-2xl font-semibold focus:outline-none">
            Connect an application
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Save a real monitoring configuration, then run a real backend check.
          </p>
        </div>
        {!isBusy && (
          <Link href="/dashboard/settings" className={cn(buttonVariants({ variant: 'ghost' }), 'min-h-11 shrink-0')}>
            <ChevronLeft className="mr-1 size-4" aria-hidden /> Settings
          </Link>
        )}
      </div>

      <nav aria-label="Connection progress" className="min-w-0">
        <ol className="flex items-center" aria-live="polite">
          {CONNECT_APP_STEPS.map((item, index) => (
            <li key={item} className="flex min-w-0 flex-1 items-center last:flex-none" aria-current={step === item ? 'step' : undefined}>
              <span
                className={cn(
                  'flex size-9 shrink-0 items-center justify-center rounded-full border text-xs font-medium',
                  index < currentIndex ? 'border-success bg-success text-success-foreground' : '',
                  step === item ? 'border-brand bg-brand text-primary-foreground ring-2 ring-brand/30' : '',
                  index > currentIndex ? 'border-border bg-surface-secondary text-muted-foreground' : '',
                )}
                aria-label={`${index + 1}. ${STEP_LABELS[item]}${index < currentIndex ? ', completed' : ''}`}
              >
                {index < currentIndex ? <Check className="size-4" aria-hidden /> : index + 1}
              </span>
              {index < CONNECT_APP_STEPS.length - 1 && <span className={cn('mx-1 h-px min-w-1 flex-1', index < currentIndex ? 'bg-success' : 'bg-border')} aria-hidden />}
            </li>
          ))}
        </ol>
        <p className="mt-2 text-xs text-muted-foreground">
          {step === 'results' ? 'Result' : `Step ${currentIndex + 1} of ${CONNECT_APP_STEPS.length}: ${STEP_LABELS[step as ConnectAppStep]}`}
        </p>
      </nav>

      <Card className="min-w-0 overflow-hidden">
        <CardHeader className="px-4 sm:px-6">
          <CardTitle className="text-lg">
            {step === 'details' && 'Application details'}
            {step === 'integration' && 'Optional integration configuration'}
            {step === 'check' && 'First check'}
            {step === 'alerts' && 'Alert destination'}
            {step === 'review' && 'Review and connect'}
            {step === 'results' && 'Connection and scan result'}
          </CardTitle>
        </CardHeader>
        <CardContent className="min-w-0 px-4 sm:px-6">
          <form
            className="min-w-0 space-y-6"
            autoComplete="off"
            onSubmit={(event) => {
              event.preventDefault()
              if (step === 'review') void connectAndScan()
              else if (step !== 'results') goNext()
            }}
          >
            {requestError && <p className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive" role="alert">{requestError}</p>}

            {step === 'details' && (
              <div className="space-y-5">
                <div className="space-y-2">
                  <Label htmlFor="connect-app-name">Application name</Label>
                  <Input
                    id="connect-app-name"
                    value={data.appName}
                    onChange={(event) => updateField('appName', event.target.value)}
                    maxLength={120}
                    className="h-11 text-base"
                    aria-invalid={Boolean(errors.appName)}
                    aria-describedby={errors.appName ? 'connect-app-name-error' : undefined}
                    autoFocus
                  />
                  {errors.appName && <p id="connect-app-name-error" className="text-sm text-destructive" role="alert">{errors.appName}</p>}
                </div>
                <div className="space-y-2">
                  <Label htmlFor="connect-app-url">Application URL</Label>
                  <Input
                    id="connect-app-url"
                    type="url"
                    inputMode="url"
                    spellCheck={false}
                    value={data.appUrl}
                    onChange={(event) => updateAppUrl(event.target.value)}
                    placeholder="https://app.example.com"
                    className="h-11 text-base"
                    aria-invalid={Boolean(errors.appUrl)}
                    aria-describedby={errors.appUrl ? 'connect-app-url-error' : 'connect-app-url-help'}
                  />
                  <p id="connect-app-url-help" className="text-xs text-muted-foreground">Use HTTP or HTTPS without embedded usernames, passwords, or tokens.</p>
                  {errors.appUrl && <p id="connect-app-url-error" className="text-sm text-destructive" role="alert">{errors.appUrl}</p>}
                </div>
              </div>
            )}

            {step === 'integration' && (
              <div className="space-y-4">
                <p className="text-sm text-muted-foreground">
                  Optional: choose a platform label for this application. This does not connect a provider, request credentials, or claim provider access.
                </p>
                <div className="grid gap-3 sm:grid-cols-2" role="radiogroup" aria-label="Platform label">
                  {PLATFORM_OPTIONS.map((platform) => (
                    <Label
                      key={platform.id}
                      htmlFor={`connect-platform-${platform.id}`}
                      className={cn(
                        'flex min-h-20 min-w-0 cursor-pointer items-start gap-3 rounded-lg border p-3 motion-safe:transition-colors',
                        'focus-within:outline-none focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2',
                        data.platform === platform.id ? 'border-brand bg-brand/10' : 'border-border bg-surface-secondary/50 hover:border-brand/50',
                      )}
                    >
                      <input
                        id={`connect-platform-${platform.id}`}
                        type="radio"
                        name="platform"
                        value={platform.id}
                        checked={data.platform === platform.id}
                        onChange={() => updateField('platform', platform.id)}
                        className="mt-1 size-5 shrink-0"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block font-medium">{platform.name}</span>
                        <span className="mt-1 block break-words text-xs font-normal text-muted-foreground">{platform.description}</span>
                      </span>
                      {data.platform === platform.id && <Check className="size-4 shrink-0 text-success" aria-hidden />}
                    </Label>
                  ))}
                </div>
                {errors.platform && <p className="text-sm text-destructive" role="alert">{errors.platform}</p>}
              </div>
            )}

            {step === 'check' && (
              <div className="space-y-5">
                <fieldset className="space-y-3">
                  <legend className="text-sm font-medium">Check type</legend>
                  {CHECK_TYPES.map((check) => (
                    <Label
                      key={check.id}
                      htmlFor={`connect-check-type-${check.id}`}
                      className={cn('flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border p-3', data.checkType === check.id ? 'border-brand bg-brand/10' : 'border-border')}
                    >
                      <input
                        id={`connect-check-type-${check.id}`}
                        type="radio"
                        name="check-type"
                        value={check.id}
                        checked={data.checkType === check.id}
                        onChange={() => {
                          setData((current) => ({ ...current, checkType: check.id, checkTarget: '', keyword: '' }))
                          setCheckTargetEdited(false)
                          setErrors((current) => ({ ...current, checkTarget: undefined, keyword: undefined }))
                        }}
                        className="mt-0.5 size-5 shrink-0"
                      />
                      <span className="min-w-0">
                        <span className="block font-medium">{check.name}</span>
                        <span className="mt-1 block text-xs font-normal text-muted-foreground">{check.description}</span>
                      </span>
                    </Label>
                  ))}
                </fieldset>

                <div className="space-y-2">
                  <Label htmlFor="connect-check-target">{data.checkType === 'tcp' ? 'Host and port' : 'Check URL'}</Label>
                  <Input
                    id="connect-check-target"
                    type={data.checkType === 'tcp' ? 'text' : 'url'}
                    inputMode="url"
                    spellCheck={false}
                    value={data.checkTarget}
                    onChange={(event) => {
                      setCheckTargetEdited(true)
                      updateField('checkTarget', event.target.value)
                    }}
                    placeholder={data.checkType === 'tcp' ? 'api.example.com:443' : 'https://app.example.com/health'}
                    className="h-11 text-base"
                    aria-invalid={Boolean(errors.checkTarget)}
                    aria-describedby={errors.checkTarget ? 'connect-check-target-error' : undefined}
                  />
                  {errors.checkTarget && <p id="connect-check-target-error" className="text-sm text-destructive" role="alert">{errors.checkTarget}</p>}
                </div>

                {data.checkType === 'keyword' && (
                  <div className="space-y-2">
                    <Label htmlFor="connect-keyword">Required keyword</Label>
                    <Input
                      id="connect-keyword"
                      value={data.keyword}
                      onChange={(event) => updateField('keyword', event.target.value)}
                      maxLength={256}
                      className="h-11 text-base"
                      aria-invalid={Boolean(errors.keyword)}
                      aria-describedby={errors.keyword ? 'connect-keyword-error' : undefined}
                    />
                    {errors.keyword && <p id="connect-keyword-error" className="text-sm text-destructive" role="alert">{errors.keyword}</p>}
                  </div>
                )}

                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="connect-interval">Interval (seconds)</Label>
                    <Input
                      id="connect-interval"
                      type="number"
                      min={10}
                      max={86400}
                      value={data.checkIntervalSec}
                      onChange={(event) => updateField('checkIntervalSec', event.target.valueAsNumber)}
                      className="h-11 text-base"
                      aria-invalid={Boolean(errors.checkIntervalSec)}
                      aria-describedby={errors.checkIntervalSec ? 'connect-interval-error' : undefined}
                    />
                    {errors.checkIntervalSec && <p id="connect-interval-error" className="text-sm text-destructive" role="alert">{errors.checkIntervalSec}</p>}
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="connect-timeout">Timeout (seconds)</Label>
                    <Input
                      id="connect-timeout"
                      type="number"
                      min={1}
                      max={30}
                      value={data.checkTimeoutSec}
                      onChange={(event) => updateField('checkTimeoutSec', event.target.valueAsNumber)}
                      className="h-11 text-base"
                      aria-invalid={Boolean(errors.checkTimeoutSec)}
                      aria-describedby={errors.checkTimeoutSec ? 'connect-timeout-error' : undefined}
                    />
                    {errors.checkTimeoutSec && <p id="connect-timeout-error" className="text-sm text-destructive" role="alert">{errors.checkTimeoutSec}</p>}
                  </div>
                </div>
              </div>
            )}

            {step === 'alerts' && (
              <div className="space-y-4">
                <p className="text-sm text-muted-foreground">Select one existing organization alert channel. The application cannot be saved without it.</p>
                {channelsQuery.isLoading && <p className="text-sm text-muted-foreground" role="status">Loading alert channels…</p>}
                {channelsQuery.isError && (
                  <div className="space-y-3 rounded-md border border-destructive/40 bg-destructive/10 p-3" role="alert">
                    <p className="text-sm text-destructive">Alert channels could not be loaded. This is not an empty channel list.</p>
                    <Button type="button" variant="outline" className="min-h-11" onClick={() => void channelsQuery.refetch()}>
                      <RefreshCw className="mr-2 size-4" aria-hidden /> Retry channels
                    </Button>
                  </div>
                )}
                {channelsQuery.data && (
                  <fieldset className="space-y-3">
                    <legend className="text-sm font-medium">Available channels</legend>
                    {channelsQuery.data.channels.map((channel) => (
                      <Label key={channel.id} htmlFor={`connect-channel-${channel.id}`} className={cn('flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border p-3', data.alertChannelId === channel.id ? 'border-brand bg-brand/10' : 'border-border')}>
                        <input
                          id={`connect-channel-${channel.id}`}
                          type="radio"
                          name="alert-channel"
                          value={channel.id}
                          checked={data.alertChannelId === channel.id}
                          onChange={() => updateField('alertChannelId', channel.id)}
                          disabled={!channel.enabled}
                          className="size-5 shrink-0"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block break-words font-medium">{channel.name}</span>
                          <span className="block text-xs font-normal text-muted-foreground">{channel.type}{channel.enabled ? '' : ' · disabled'}</span>
                        </span>
                      </Label>
                    ))}
                    {channelsQuery.data.channels.length === 0 && <p className="text-sm text-muted-foreground">No alert channels exist yet. Create an in-app channel; no email or webhook credentials are collected.</p>}
                  </fieldset>
                )}
                {errors.alertChannelId && <p className="text-sm text-destructive" role="alert">{errors.alertChannelId}</p>}
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 w-full sm:w-auto"
                  disabled={createChannel.isPending || channelsQuery.isError}
                  onClick={() => createChannel.mutate({ name: 'Nightlamp in-app alerts' })}
                >
                  {createChannel.isPending ? <Loader2 className="mr-2 size-4 motion-safe:animate-spin" aria-hidden /> : <Plus className="mr-2 size-4" aria-hidden />}
                  Create in-app channel
                </Button>
              </div>
            )}

            {step === 'review' && (
              <div className="space-y-5">
                <dl className="grid gap-4 text-sm sm:grid-cols-2">
                  <ReviewItem label="Application" value={data.appName} />
                  <ReviewItem label="Application URL" value={data.appUrl} />
                  <ReviewItem label="Platform label" value={PLATFORM_OPTIONS.find((item) => item.id === data.platform)?.name ?? data.platform} />
                  <ReviewItem label="Check type" value={CHECK_TYPES.find((item) => item.id === data.checkType)?.name ?? data.checkType} />
                  <ReviewItem label="Check target" value={data.checkTarget} />
                  <ReviewItem label="Schedule" value={`Every ${data.checkIntervalSec}s · ${data.checkTimeoutSec}s timeout`} />
                  {data.checkType === 'keyword' && <ReviewItem label="Required keyword" value={data.keyword} />}
                </dl>
                <div className="rounded-lg border border-border bg-surface-secondary/50 p-3 text-sm text-muted-foreground">
                  <p><strong className="text-foreground">What the backend will do:</strong> first accept and save the application, then run one real check and return its measured result.</p>
                  <p className="mt-2">A failed check does not roll back the saved application. An unavailable scan is not shown as a completed scan.</p>
                </div>
                {testCheck.isPending && createdApp && (
                  <div className="flex items-start gap-3 rounded-lg border border-border p-3" role="status" aria-live="polite">
                    <Loader2 className="mt-0.5 size-5 shrink-0 motion-safe:animate-spin" aria-hidden />
                    <div>
                      <p className="text-sm font-medium">Application saved. Running the real check…</p>
                      <p className="mt-1 text-xs text-muted-foreground">Waiting for the backend result; no percentage or outcome is being estimated.</p>
                    </div>
                  </div>
                )}
              </div>
            )}

            {step === 'results' && createdApp && (
              <div className="space-y-5">
                <div className="flex items-start gap-3">
                  {outcome === 'passed' ? <CheckCircle2 className="mt-0.5 size-6 shrink-0 text-success" aria-hidden /> : <AlertCircle className={cn('mt-0.5 size-6 shrink-0', scanResult ? 'text-warning' : 'text-destructive')} aria-hidden />}
                  <div className="min-w-0">
                    <h2 className="break-words text-lg font-semibold">{createdApp.name} is saved</h2>
                    <p className="mt-1 text-sm text-muted-foreground">The backend accepted the application before the scan started.</p>
                  </div>
                </div>

                {scanRequestError && (
                  <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-4" role="alert">
                    <p className="font-medium text-destructive">Scan not completed</p>
                    <p className="mt-1 text-sm text-destructive">{scanRequestError}</p>
                    <p className="mt-2 text-sm text-muted-foreground">No scan result was received. Retrying uses the saved application and does not create another one.</p>
                  </div>
                )}

                {scanResult && (
                  <div className="space-y-4 rounded-lg border border-border bg-surface-secondary/40 p-4" aria-live="polite">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant={outcome === 'passed' ? 'success' : outcome === 'failed' ? 'destructive' : 'secondary'}>
                        {outcome === 'passed' ? 'Check passed' : outcome === 'failed' ? 'Check failed' : outcome === 'not_tested' ? 'Not tested' : 'Unknown result'}
                      </Badge>
                      <span className="text-xs text-muted-foreground">Backend status: {outcome === 'unknown' ? 'unrecognized' : scanResult.status}</span>
                    </div>
                    <dl className="grid gap-4 text-sm sm:grid-cols-3">
                      <ReviewItem label="HTTP status" value={scanResult.statusCode === null ? 'Not reported' : String(scanResult.statusCode)} />
                      <ReviewItem label="Measured latency" value={scanResult.latencyMs === null ? 'Not reported' : `${scanResult.latencyMs} ms`} />
                      <ReviewItem label="Checked at (UTC)" value={formatUtcTimestamp(scanResult.checkedAt)} />
                    </dl>
                    {outcome !== 'passed' && <p className="text-sm text-muted-foreground">{safeScanError(scanResult)}</p>}
                  </div>
                )}

                <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap">
                  <Button type="button" variant="outline" className="min-h-11" disabled={testCheck.isPending} onClick={() => void runScan(createdApp.id)}>
                    {testCheck.isPending ? <Loader2 className="mr-2 size-4 motion-safe:animate-spin" aria-hidden /> : <RefreshCw className="mr-2 size-4" aria-hidden />}
                    {testCheck.isPending ? 'Running real check…' : 'Run check again'}
                  </Button>
                  <Link href="/dashboard" className={cn(buttonVariants({ variant: 'default' }), 'min-h-11')}>
                    <Wifi className="mr-2 size-4" aria-hidden /> View overview
                  </Link>
                  <Button type="button" variant="ghost" className="min-h-11" disabled={isBusy} onClick={resetFlow}>Connect another app</Button>
                </div>
              </div>
            )}

            {step !== 'results' && (
              <div className="flex flex-col-reverse gap-3 border-t border-border pt-5 sm:flex-row sm:items-center sm:justify-between">
                <Button type="button" variant="outline" className="min-h-11" disabled={currentIndex === 0 || isBusy} onClick={goBack}>
                  <ChevronLeft className="mr-1 size-4" aria-hidden /> Back
                </Button>
                <Button type="submit" className="min-h-11" disabled={isBusy || (step === 'alerts' && channelsQuery.isLoading)}>
                  {isBusy && step === 'review' ? <Loader2 className="mr-2 size-4 motion-safe:animate-spin" aria-hidden /> : step === 'review' ? <ShieldCheck className="mr-2 size-4" aria-hidden /> : null}
                  {createApp.isPending ? 'Saving application…' : testCheck.isPending ? 'Running real check…' : step === 'review' ? 'Save app and run real check' : 'Continue'}
                  {step !== 'review' && <ChevronRight className="ml-1 size-4" aria-hidden />}
                </Button>
              </div>
            )}
          </form>
        </CardContent>
      </Card>
    </div>
  )
}

function ReviewItem({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 break-words font-medium [overflow-wrap:anywhere]">{value}</dd>
    </div>
  )
}
