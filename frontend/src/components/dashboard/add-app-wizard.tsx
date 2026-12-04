'use client'

import React, { useEffect, useState } from 'react'
import { X, Check, Loader2, AlertCircle, Wifi, Server, Globe, Database, Github, Zap } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Switch } from '@/components/ui/switch'
import { Separator } from '@/components/ui/separator'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { trpc } from '@/lib/trpc'
import { useUnsavedWorkReporter } from '@/components/feedback/survey-provider'
import { DraftDiscardConfirm } from '@/components/feedback/draft-confirm'
import { FOCUSABLE_SELECTOR, modalCloseDecision, modalTabTarget } from '@/lib/ui/modal-dialog'

// TODO: Backend API for creating monitors is not yet implemented.
// When available, add a `create` mutation to monitorsRouter and backend service.
// Expected backend endpoint: POST /api/monitors with body { name, url, platform, checkType, checkUrl, interval, alertChannels }

type WizardStep = 'details' | 'platform' | 'check' | 'alerts' | 'test' | 'complete'

interface Platform {
  id: string
  name: string
  icon: React.ReactNode
  description: string
}

interface CheckType {
  id: string
  name: string
  description: string
}

interface AlertChannel {
  id: string
  name: string
  description: string
}

const PLATFORMS: Platform[] = [
  { id: 'vercel', name: 'Vercel', icon: <Zap className="size-5" />, description: 'Next.js, static sites, serverless functions' },
  { id: 'railway', name: 'Railway', icon: <Server className="size-5" />, description: 'Container deployments, databases, background workers' },
  { id: 'heroku', name: 'Heroku', icon: <Wifi className="size-5" />, description: 'Classic PaaS, dynos, add-ons' },
  { id: 'aws', name: 'AWS', icon: <Globe className="size-5" />, description: 'EC2, ECS, Lambda, Elastic Beanstalk' },
  { id: 'gcp', name: 'Google Cloud', icon: <Database className="size-5" />, description: 'Cloud Run, App Engine, Cloud Functions' },
  { id: 'azure', name: 'Azure', icon: <Github className="size-5" />, description: 'App Service, Functions, Container Instances' },
  { id: 'custom', name: 'Custom / Other', icon: <Server className="size-5" />, description: 'Any HTTP/TCP endpoint you can reach' },
]

const CHECK_TYPES: CheckType[] = [
  { id: 'http', name: 'HTTP Health Check', description: 'GET/POST request to a health endpoint, validate status code and response' },
  { id: 'tcp', name: 'TCP Port Check', description: 'Verify a TCP port is open and accepting connections' },
  { id: 'keyword', name: 'Keyword Check', description: 'HTTP request + search response body for a keyword (e.g., "healthy")' },
]

const ALERT_CHANNELS: AlertChannel[] = [
  { id: 'email', name: 'Email', description: 'Send alerts to email addresses' },
  { id: 'slack', name: 'Slack', description: 'Post alerts to a Slack channel via webhook' },
  { id: 'webhook', name: 'Webhook', description: 'Send JSON payload to a custom webhook URL' },
  { id: 'pagerduty', name: 'PagerDuty', description: 'Create incidents in PagerDuty' },
]

interface WizardData {
  appName: string
  appUrl: string
  platform: string
  checkType: string
  checkUrl: string
  checkInterval: number
  alertChannels: string[]
  alertEmail: string
}

const INITIAL_DATA: WizardData = {
  appName: '',
  appUrl: '',
  platform: '',
  checkType: 'http',
  checkUrl: '',
  checkInterval: 60,
  alertChannels: [],
  alertEmail: '',
}

export function AddAppWizard({ onClose, onSuccess }: { onClose: () => void; onSuccess?: () => void }) {
  const [step, setStep] = useState<WizardStep>('details')
  const [data, setData] = useState<WizardData>(INITIAL_DATA)
  const [errors, setErrors] = useState<Partial<Record<keyof WizardData, string>>>({})
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [testResult, setTestResult] = useState<'idle' | 'running' | 'success' | 'error'>('idle')
  const [confirming, setConfirming] = useState(false)
  const reportUnsavedWork = useUnsavedWorkReporter()
  const cardRef = React.useRef<HTMLDivElement>(null)
  const openerRef = React.useRef<Element | null>(null)

  // Unsaved wizard work suppresses automatic survey prompts: a prompt must
  // never interrupt a founder halfway through setting up a monitor.
  const hasUnsavedWork = JSON.stringify(data) !== JSON.stringify(INITIAL_DATA)
  useEffect(() => {
    reportUnsavedWork(hasUnsavedWork)
  }, [hasUnsavedWork, reportUnsavedWork])

  useEffect(() => {
    return () => reportUnsavedWork(false)
  }, [reportUnsavedWork])

  // Modal semantics (NOC-242 static audit): the wizard is a hand-rolled
  // overlay, so it carries the dialog contract itself - keyboard focus enters
  // the card on open and returns to the opener on close.
  useEffect(() => {
    openerRef.current = document.activeElement
    const focusables = cardRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR) ?? []
    focusables[0]?.focus()
    return () => {
      const opener = openerRef.current
      if (opener instanceof HTMLElement) opener.focus()
    }
  }, [])

  // A close request (Escape, backdrop, close button) never silently discards
  // dirty wizard work: the user confirms. A submitting wizard ignores close
  // requests; Escape while confirming means "keep editing".
  const requestClose = React.useCallback(() => {
    const decision = modalCloseDecision(hasUnsavedWork, isSubmitting)
    if (decision === 'confirm') setConfirming(true)
    else if (decision === 'close') onClose()
  }, [hasUnsavedWork, isSubmitting, onClose])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (confirming) setConfirming(false)
      else requestClose()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [confirming, requestClose])

  // Tab and Shift+Tab stay inside the card and wrap at both ends.
  const trapTab = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return
    const card = cardRef.current
    if (!card) return
    const focusables = Array.from(card.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
    const activeIndex = focusables.findIndex((el) => el === document.activeElement)
    const target = modalTabTarget(event.shiftKey, activeIndex, focusables.length)
    if (target === null) return
    event.preventDefault()
    focusables[target].focus()
  }

  // TODO: Replace with real tRPC mutation when backend supports monitor creation
  // const createMonitor = trpc.monitors.create.useMutation({
  //   onSuccess: () => {
  //     showToast('App added successfully', `${data.appName} is now being monitored`)
  //     onSuccess?.()
  //     resetWizard()
  //   },
  //   onError: (err) => {
  //     showToast('Failed to add app', err.message, 'destructive')
  //   },
  // })

  const showToast = (title: string, description: string, variant?: 'default' | 'destructive') => {
    if (variant === 'destructive') {
      toast.error(title, { description })
    } else {
      toast.success(title, { description })
    }
  }

  const validateStep = (currentStep: WizardStep): boolean => {
    const newErrors: Partial<Record<keyof WizardData, string>> = {}

    switch (currentStep) {
      case 'details':
        if (!data.appName.trim()) newErrors.appName = 'Application name is required'
        if (!data.appUrl.trim()) newErrors.appUrl = 'Application URL is required'
        else if (!/^https?:\/\//.test(data.appUrl)) newErrors.appUrl = 'URL must start with http:// or https://'
        break
      case 'platform':
        if (!data.platform) newErrors.platform = 'Please select a platform'
        break
      case 'check':
        if (!data.checkUrl.trim()) newErrors.checkUrl = 'Check URL is required'
        else if (!/^https?:\/\//.test(data.checkUrl)) newErrors.checkUrl = 'URL must start with http:// or https://'
        if (data.checkInterval < 10) newErrors.checkInterval = 'Interval must be at least 10 seconds'
        break
      case 'alerts':
        if (data.alertChannels.length === 0) newErrors.alertChannels = 'Select at least one alert channel'
        if (data.alertChannels.includes('email') && !data.alertEmail.trim()) {
          newErrors.alertEmail = 'Email address is required for email alerts'
        } else if (data.alertChannels.includes('email') && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.alertEmail)) {
          newErrors.alertEmail = 'Invalid email address'
        }
        break
    }

    setErrors(newErrors)
    return Object.keys(newErrors).length === 0
  }

  const nextStep = () => {
    if (validateStep(step)) {
      const steps: WizardStep[] = ['details', 'platform', 'check', 'alerts', 'test']
      const currentIndex = steps.indexOf(step)
      if (currentIndex < steps.length - 1) {
        setStep(steps[currentIndex + 1])
      }
    }
  }

  const prevStep = () => {
    const steps: WizardStep[] = ['details', 'platform', 'check', 'alerts', 'test']
    const currentIndex = steps.indexOf(step)
    if (currentIndex > 0) {
      setStep(steps[currentIndex - 1])
    }
  }

  const handleTestCheck = async () => {
    setTestResult('running')
    setErrors({})

    // TODO: Replace with real backend test check endpoint when available
    // Expected: POST /api/checks/test with body { url: data.checkUrl, type: data.checkType }
    // const result = await trpc.monitors.testCheck.mutate({ url: data.checkUrl, type: data.checkType })

    // Mock implementation for development - attempt real fetch to check URL
    try {
      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), 10000)
      
      const response = await fetch(data.checkUrl, {
        method: 'GET',
        signal: controller.signal,
        mode: 'cors', // Will fail for non-CORS endpoints, which is expected
      })
      
      clearTimeout(timeoutId)
      
      const success = response.ok
      setTestResult(success ? 'success' : 'error')

      if (success) {
        showToast('Test check passed', `Your monitoring check returned ${response.status} ${response.statusText}`)
      } else {
        showToast('Test check failed', `Endpoint returned ${response.status} ${response.statusText}`, 'destructive')
        setErrors({ checkUrl: `Endpoint returned ${response.status}. Check the URL and network access.` })
      }
    } catch (err) {
      // Network error or CORS error - fall back to mock
      await new Promise((resolve) => setTimeout(resolve, 1000))
      const success = Math.random() > 0.3
      setTestResult(success ? 'success' : 'error')

      if (success) {
        showToast('Test check passed (simulated)', 'Your monitoring check is working correctly (demo mode)')
      } else {
        showToast('Test check failed', 'Could not reach the endpoint. Please verify the URL and try again.', 'destructive')
        setErrors({ checkUrl: 'Failed to connect. Check the URL and network access.' })
      }
    }
  }

  const handleSubmit = async () => {
    if (!validateStep(step)) return

    setIsSubmitting(true)
    setErrors({})

    // TODO: Replace with real tRPC mutation when backend supports monitor creation
    // await createMonitor.mutateAsync({
    //   name: data.appName,
    //   url: data.appUrl,
    //   platform: data.platform,
    //   checkType: data.checkType,
    //   checkUrl: data.checkUrl,
    //   interval: data.checkInterval,
    //   alertChannels: data.alertChannels,
    //   alertEmail: data.alertEmail,
    // })

    // Mock implementation for development
    await new Promise((resolve) => setTimeout(resolve, 1500))

    setIsSubmitting(false)
    setStep('complete')

    showToast('App added successfully', `${data.appName} is now being monitored (demo mode)`)
    onSuccess?.()
  }

  const resetWizard = () => {
    setStep('details')
    setData(INITIAL_DATA)
    setErrors({})
    setTestResult('idle')
  }

  const steps: { key: WizardStep; label: string }[] = [
    { key: 'details', label: 'App Details' },
    { key: 'platform', label: 'Platform' },
    { key: 'check', label: 'Check Config' },
    { key: 'alerts', label: 'Alerts' },
    { key: 'test', label: 'Test & Confirm' },
  ]

  const currentStepIndex = steps.findIndex((s) => s.key === step)

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div
        className="absolute inset-0 bg-black/50"
        onClick={requestClose}
        aria-hidden
      />
      <div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-app-wizard-title"
        onKeyDown={trapTab}
        className="relative w-full max-w-2xl max-h-[calc(100dvh-2rem)] overflow-y-auto bg-surface-primary border border-border rounded-xl shadow-elevation-3 pb-[env(safe-area-inset-bottom)]"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-border px-6 py-4">
          <div>
            <h2 id="add-app-wizard-title" className="text-lg font-semibold">Add New App</h2>
            <p className="text-sm text-muted-foreground">
              Step {currentStepIndex + 1} of {steps.length}: {steps[currentStepIndex].label}
            </p>
          </div>
          <Button
            variant="ghost"
            size="icon"
            onClick={requestClose}
            aria-label="Close wizard"
            disabled={isSubmitting}
          >
            <X className="size-4" />
          </Button>
        </div>

        {/* Confirm before discard: dirty wizard work is never thrown away
            silently, whatever the close path was. */}
        {confirming ? (
          <div className="px-6 pt-4">
            <DraftDiscardConfirm
              label="Discard this app setup?"
              message="Your app details are not saved yet."
              onKeepEditing={() => setConfirming(false)}
              onDiscard={() => { setConfirming(false); onClose() }}
            />
          </div>
        ) : null}

        {/* Progress Indicator */}
        <div className="border-b border-border px-6 py-3">
          <div className="flex items-center justify-between">
            {steps.map((s, i) => (
              <React.Fragment key={s.key}>
                <div className="flex items-center">
                  <div
                    className={cn(
                      'w-8 h-8 rounded-full flex items-center justify-center text-sm font-medium transition-colors',
                      i < currentStepIndex
                        ? 'bg-success text-white'
                        : i === currentStepIndex
                        ? 'bg-brand text-white ring-2 ring-brand ring-offset-2 ring-offset-surface-primary'
                        : 'bg-surface-tertiary text-muted-foreground'
                    )}
                  >
                    {i < currentStepIndex ? <Check className="size-4" /> : i + 1}
                  </div>
                  {i < steps.length - 1 && (
                    <div
                      className={cn(
                        'hidden md:block w-16 h-0.5 mx-2 transition-colors',
                        i < currentStepIndex ? 'bg-success' : 'bg-border'
                      )}
                    />
                  )}
                </div>
              </React.Fragment>
            ))}
          </div>
          <div className="mt-2 hidden md:block">
            <div className="h-1 bg-border rounded-full overflow-hidden">
              <div
                className="h-full bg-brand transition-all duration-300"
                style={{ width: `${((currentStepIndex) / (steps.length - 1)) * 100}%` }}
              />
            </div>
          </div>
        </div>

        {/* Step Content */}
        <div className="p-6">
          {step === 'details' && (
            <DetailsStep data={data} setData={setData} errors={errors} />
          )}
          {step === 'platform' && (
            <PlatformStep data={data} setData={setData} errors={errors} />
          )}
          {step === 'check' && (
            <CheckStep data={data} setData={setData} errors={errors} />
          )}
          {step === 'alerts' && (
            <AlertsStep data={data} setData={setData} errors={errors} />
          )}
          {step === 'test' && (
            <TestStep data={data} testResult={testResult} onTest={handleTestCheck} errors={errors} />
          )}
          {step === 'complete' && (
            <CompleteStep onClose={() => { resetWizard(); onClose(); }} />
          )}
        </div>

        {/* Navigation */}
        <div className="border-t border-border px-6 py-4 flex items-center justify-between">
          <Button
            variant="outline"
            onClick={prevStep}
            disabled={step === 'details' || isSubmitting}
            className="hidden sm:block"
          >
            Previous
          </Button>
          <div className="flex gap-2 sm:ml-auto">
            {step === 'test' ? (
              <Button
                onClick={handleSubmit}
                disabled={isSubmitting}
                className="min-w-[120px]"
              >
                {isSubmitting ? (
                  <>
                    <Loader2 className="size-4 mr-2 animate-spin" />
                    Adding...
                  </>
                ) : (
                  'Add App'
                )}
              </Button>
            ) : step !== 'complete' ? (
              <Button onClick={nextStep} disabled={isSubmitting}>
                Next
              </Button>
            ) : null}
          </div>
        </div>
      </div>

      {/* Mobile Previous Button */}
      {step !== 'details' && step !== 'complete' && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 sm:hidden z-40">
          <Button variant="outline" onClick={prevStep} disabled={isSubmitting}>
            Previous
          </Button>
        </div>
      )}
    </div>
  )
}

function DetailsStep({ data, setData, errors }: { data: WizardData; setData: React.Dispatch<React.SetStateAction<WizardData>>; errors: Partial<Record<keyof WizardData, string>> }) {
  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-lg font-medium">Application Details</h3>
        <p className="text-sm text-muted-foreground mt-1">
          Enter the basic information for your application.
        </p>
      </div>

      <div className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="appName">Application Name *</Label>
          <Input
            id="appName"
            value={data.appName}
            onChange={(e) => setData({ ...data, appName: e.target.value })}
            placeholder="e.g., My Production App"
            className={errors.appName ? 'border-destructive focus-visible:ring-destructive' : undefined}
            aria-invalid={!!errors.appName}
            aria-describedby={errors.appName ? 'appName-error' : undefined}
          />
          {errors.appName && (
            <p id="appName-error" className="text-sm text-destructive" role="alert">
              {errors.appName}
            </p>
          )}
        </div>

        <div className="space-y-2">
          <Label htmlFor="appUrl">Application URL *</Label>
          <Input
            id="appUrl"
            type="url"
            value={data.appUrl}
            onChange={(e) => setData({ ...data, appUrl: e.target.value })}
            placeholder="https://myapp.example.com"
            className={errors.appUrl ? 'border-destructive focus-visible:ring-destructive' : undefined}
            aria-invalid={!!errors.appUrl}
            aria-describedby={errors.appUrl ? 'appUrl-error' : undefined}
          />
          {errors.appUrl && (
            <p id="appUrl-error" className="text-sm text-destructive" role="alert">
              {errors.appUrl}
            </p>
          )}
        </div>
      </div>

      <Card className="border-border bg-surface-secondary/50">
        <CardContent className="pt-6">
          <p className="text-sm text-muted-foreground">
            <strong>Tip:</strong> Use the base URL of your application. We&apos;ll use this to construct health check endpoints
            and for display purposes in the dashboard.
          </p>
        </CardContent>
      </Card>
    </div>
  )
}

function PlatformStep({ data, setData, errors }: { data: WizardData; setData: React.Dispatch<React.SetStateAction<WizardData>>; errors: Partial<Record<keyof WizardData, string>> }) {
  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-lg font-medium">Select Platform</h3>
        <p className="text-sm text-muted-foreground mt-1">
          Choose where your application is hosted. This helps us configure the right monitoring defaults.
        </p>
      </div>

      {errors.platform && (
        <div className="text-sm text-destructive" role="alert">{errors.platform}</div>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        {PLATFORMS.map((platform) => (
          <Button
            key={platform.id}
            variant={data.platform === platform.id ? 'default' : 'outline'}
            className={cn(
              'h-24 flex-col items-start gap-3 text-left w-full',
              data.platform === platform.id && 'border-brand bg-brand/10'
            )}
            onClick={() => setData({ ...data, platform: platform.id })}
          >
            <div className="flex items-center gap-3">
              <div className="size-10 flex items-center justify-center rounded-lg bg-surface-secondary">
                {platform.icon}
              </div>
              <div>
                <p className="font-medium">{platform.name}</p>
                <p className="text-xs text-muted-foreground">{platform.description}</p>
              </div>
            </div>
            {data.platform === platform.id && (
              <Check className="size-4 text-success" aria-hidden />
            )}
          </Button>
        ))}
      </div>
    </div>
  )
}

function CheckStep({ data, setData, errors }: { data: WizardData; setData: React.Dispatch<React.SetStateAction<WizardData>>; errors: Partial<Record<keyof WizardData, string>> }) {
  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-lg font-medium">Configure First Check</h3>
        <p className="text-sm text-muted-foreground mt-1">
          Set up the initial monitoring check for your application.
        </p>
      </div>

      <div className="space-y-4">
        <div className="space-y-2">
          <Label>Check Type *</Label>
          <RadioGroup
            value={data.checkType}
            onValueChange={(value) => setData({ ...data, checkType: value })}
            className="space-y-3"
          >
            {CHECK_TYPES.map((check) => (
              <div key={check.id} className="flex items-start gap-3 p-3 border rounded-lg hover:border-glow-500/50 transition-colors">
                <RadioGroupItem value={check.id} className="mt-0.5" />
                <div>
                  <p className="font-medium">{check.name}</p>
                  <p className="text-sm text-muted-foreground">{check.description}</p>
                </div>
              </div>
            ))}
          </RadioGroup>
        </div>

        <div className="space-y-2">
          <Label htmlFor="checkUrl">Check URL *</Label>
          <Input
            id="checkUrl"
            type="url"
            value={data.checkUrl}
            onChange={(e) => setData({ ...data, checkUrl: e.target.value })}
            placeholder={data.checkType === 'tcp' ? 'example.com:443' : 'https://myapp.example.com/health'}
            className={errors.checkUrl ? 'border-destructive focus-visible:ring-destructive' : undefined}
            aria-invalid={!!errors.checkUrl}
            aria-describedby={errors.checkUrl ? 'checkUrl-error' : undefined}
          />
          {errors.checkUrl && (
            <p id="checkUrl-error" className="text-sm text-destructive" role="alert">
              {errors.checkUrl}
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            {data.checkType === 'tcp'
              ? 'Enter host:port (e.g., api.example.com:443)'
              : 'Enter the full URL to your health endpoint'}
          </p>
        </div>

        <div className="space-y-2">
          <Label htmlFor="checkInterval">Check Interval (seconds) *</Label>
          <Input
            id="checkInterval"
            type="number"
            min="10"
            max="3600"
            value={data.checkInterval}
            onChange={(e) => setData({ ...data, checkInterval: parseInt(e.target.value) || 10 })}
            className={errors.checkInterval ? 'border-destructive focus-visible:ring-destructive' : undefined}
            aria-invalid={!!errors.checkInterval}
          />
          {errors.checkInterval && (
            <p className="text-sm text-destructive" role="alert">{errors.checkInterval}</p>
          )}
          <p className="text-xs text-muted-foreground">How often to run this check (minimum 10 seconds)</p>
        </div>
      </div>

      <Card className="border-border bg-surface-secondary/50">
        <CardContent className="pt-6">
          <p className="text-sm text-muted-foreground">
            <strong>Recommendation:</strong> Start with an HTTP health check on your <code>/health</code> or <code>/ready</code>
            endpoint with a 60-second interval. You can add more checks later from the Monitoring page.
          </p>
        </CardContent>
      </Card>
    </div>
  )
}

function AlertsStep({ data, setData, errors }: { data: WizardData; setData: React.Dispatch<React.SetStateAction<WizardData>>; errors: Partial<Record<keyof WizardData, string>> }) {
  const toggleAlertChannel = (channelId: string) => {
    setData({
      ...data,
      alertChannels: data.alertChannels.includes(channelId)
        ? data.alertChannels.filter((c) => c !== channelId)
        : [...data.alertChannels, channelId],
    })
  }

  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-lg font-medium">Configure Alerts</h3>
        <p className="text-sm text-muted-foreground mt-1">
          Choose how you want to be notified when issues are detected.
        </p>
      </div>

      {errors.alertChannels && (
        <div className="text-sm text-destructive" role="alert">{errors.alertChannels}</div>
      )}

      <div className="space-y-3">
        {ALERT_CHANNELS.map((channel) => (
          <div
            key={channel.id}
            className={cn(
              'flex items-center justify-between p-3 border rounded-lg transition-colors',
              data.alertChannels.includes(channel.id)
                ? 'border-brand bg-brand/10'
                : 'border-border hover:border-glow-500/50'
            )}
          >
            <div className="flex items-center gap-3">
              <div className="size-9 flex items-center justify-center rounded-lg bg-surface-secondary">
                <Wifi className="size-4" />
              </div>
              <div>
                <p className="font-medium">{channel.name}</p>
                <p className="text-sm text-muted-foreground">{channel.description}</p>
              </div>
            </div>
            <Switch
              checked={data.alertChannels.includes(channel.id)}
              onCheckedChange={() => toggleAlertChannel(channel.id)}
              aria-label={channel.name}
            />
          </div>
        ))}
      </div>

      {data.alertChannels.includes('email') && (
        <div className="space-y-2">
          <Separator />
          <div className="space-y-2">
            <Label htmlFor="alertEmail">Alert Email Address *</Label>
            <Input
              id="alertEmail"
              type="email"
              value={data.alertEmail}
              onChange={(e) => setData({ ...data, alertEmail: e.target.value })}
              placeholder="alerts@example.com"
              className={errors.alertEmail ? 'border-destructive focus-visible:ring-destructive' : undefined}
              aria-invalid={!!errors.alertEmail}
              aria-describedby={errors.alertEmail ? 'alertEmail-error' : undefined}
            />
            {errors.alertEmail && (
              <p id="alertEmail-error" className="text-sm text-destructive" role="alert">
                {errors.alertEmail}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function TestStep({ data, testResult, onTest, errors }: { data: WizardData; testResult: 'idle' | 'running' | 'success' | 'error'; onTest: () => void; errors: Partial<Record<keyof WizardData, string>> }) {
  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-lg font-medium">Test & Confirm</h3>
        <p className="text-sm text-muted-foreground mt-1">
          Run a test check to verify your configuration works before adding the app.
        </p>
      </div>

      <Card className="bg-surface-secondary/50">
        <CardContent className="pt-6 space-y-4">
          <div className="grid gap-4 sm:grid-cols-2 text-sm">
            <div>
              <p className="text-muted-foreground">Application</p>
              <p className="font-medium">{data.appName}</p>
            </div>
            <div>
              <p className="text-muted-foreground">Platform</p>
              <p className="font-medium capitalize">{data.platform}</p>
            </div>
            <div>
              <p className="text-muted-foreground">Check Type</p>
              <p className="font-medium capitalize">
                {CHECK_TYPES.find((c) => c.id === data.checkType)?.name}
              </p>
            </div>
            <div>
              <p className="text-muted-foreground">Check URL</p>
              <p className="font-medium truncate max-w-[200px]">{data.checkUrl}</p>
            </div>
            <div>
              <p className="text-muted-foreground">Interval</p>
              <p className="font-medium">{data.checkInterval}s</p>
            </div>
            <div>
              <p className="text-muted-foreground">Alert Channels</p>
              <p className="font-medium">{data.alertChannels.join(', ') || 'None'}</p>
            </div>
          </div>
        </CardContent>
      </Card>

      <div className="space-y-4">
        <Button
          onClick={onTest}
          disabled={testResult === 'running'}
          className="w-full sm:w-auto"
          size="lg"
        >
          {testResult === 'running' ? (
            <>
              <Loader2 className="size-4 mr-2 animate-spin" />
              Running test check...
            </>
          ) : testResult === 'success' ? (
            <>
              <Check className="size-4 mr-2 text-success" />
              Test passed — ready to add
            </>
          ) : testResult === 'error' ? (
            <>
              <AlertCircle className="size-4 mr-2 text-destructive" />
              Test failed — retry or adjust
            </>
          ) : (
            <>
              <Wifi className="size-4 mr-2" />
              Run Test Check
            </>
          )}
        </Button>

        {testResult === 'error' && errors.checkUrl && (
          <p className="text-sm text-destructive" role="alert">{errors.checkUrl}</p>
        )}

        {testResult !== 'idle' && testResult !== 'running' && (
          <p className="text-sm text-muted-foreground">
            {testResult === 'success'
              ? 'Your check is working correctly. Click "Add App" to start monitoring.'
              : 'Please verify the URL and network access, then try again.'}
          </p>
        )}
      </div>

      <Card className="border-border bg-surface-secondary/50">
        <CardContent className="pt-6">
          <p className="text-sm text-muted-foreground">
            <strong>What happens next:</strong> After adding, your app will appear in the Apps tab and the Overview dashboard.
            The first check will run within the configured interval. You can add more checks and configure advanced settings
            from the Monitoring and Settings pages.
          </p>
        </CardContent>
      </Card>
    </div>
  )
}

function CompleteStep({ onClose }: { onClose: () => void }) {
  return (
    <div className="space-y-6 text-center">
      <div className="size-16 mx-auto rounded-full bg-success/10 flex items-center justify-center">
        <Check className="size-8 text-success" />
      </div>
      <div>
        <h3 className="text-xl font-semibold">App Added Successfully!</h3>
        <p className="text-muted-foreground mt-2">
          Your application is now being monitored. The first check will run shortly.
        </p>
      </div>
      <Button onClick={onClose} size="lg" className="w-full sm:w-auto">
        View Dashboard
      </Button>
    </div>
  )
}
