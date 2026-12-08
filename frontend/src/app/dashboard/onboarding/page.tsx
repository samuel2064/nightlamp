'use client'

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useAuth } from '@clerk/nextjs'
import { trpc } from '@/lib/trpc'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Plus } from 'lucide-react'
import { OnboardingStepIndicator } from '@/components/onboarding/step-indicator'

const STEPS: { id: string; label: string }[] = [
  { id: 'app-detection', label: 'App Detection' },
  { id: 'monitor-selection', label: 'Monitor Selection' },
  { id: 'alert-config', label: 'Alert Configuration' },
  { id: 'team-invite', label: 'Team Invite' },
]

export default function OnboardingPage() {
  const router = useRouter()
  const { getToken, userId } = useAuth()
  const [step, setStep] = useState<string>('app-detection')
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [isCompleting, setIsCompleting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Start a new onboarding session on mount
  useEffect(() => {
    let cancelled = false
    async function startSession() {
      try {
        const token = await getToken()
        if (!token) throw new Error('No auth token')

        const startResp = await fetch('/api/onboarding/start', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ userId }),
        })
        if (startResp.ok) {
          const data = await startResp.json()
          setSessionId(data.sessionId)
          setStep(data.currentStep || 'app-detection')
        } else {
          const errData = await startResp.json().catch(() => ({}))
          setError(errData.error || 'Failed to start onboarding')
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to start onboarding')
      }
    }
    if (!cancelled) startSession()
    return () => { cancelled = true }
  }, [getToken, userId])

  const advanceStep = async (stepData: Record<string, unknown>) => {
    if (!sessionId) return
    try {
      const token = await getToken()
      if (!token) throw new Error('No auth token')

      const currentIdx = STEPS.findIndex(s => s.id === step)
      const nextIdx = currentIdx + 1

      // Update current step on backend
      await fetch(`/api/onboarding/${encodeURIComponent(sessionId)}/step`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ step: STEPS[nextIdx]?.id || 'complete', data: stepData }),
      })

      if (nextIdx >= STEPS.length) {
        // All steps done - complete onboarding
        await completeOnboarding(token)
      } else {
        setStep(STEPS[nextIdx].id)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to advance step')
    }
  }

  const completeOnboarding = async (token: string) => {
    setIsCompleting(true)
    try {
      const resp = await fetch(`/api/onboarding/${encodeURIComponent(sessionId!)}/complete`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      })

      if (resp.ok) {
        const data = await resp.json()
        router.push('/dashboard')
      } else {
        const errData = await resp.json().catch(() => ({}))
        setError(errData.error || 'Failed to complete onboarding')
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to complete onboarding')
    } finally {
      setIsCompleting(false)
    }
  }

  if (error) {
    return (
      <Card>
        <CardContent className="p-6">
          <div className="flex flex-col items-center justify-center text-center py-8">
            <p className="text-destructive">{error}</p>
            <Button onClick={() => window.location.reload()}>Retry</Button>
          </div>
        </CardContent>
      </Card>
    )
  }

  const currentStepConfig = STEPS.find(s => s.id === step)
  const isLastStep = step === STEPS[STEPS.length - 1].id
  const isComplete = step === 'complete'

  if (isComplete) {
    return (
      <Card>
        <CardContent className="p-6 text-center">
          <h2 className="text-xl font-semibold mb-2">Welcome to Nightlamp</h2>
          <p className="text-muted-foreground mb-4">
            Your team has been created. You're ready to start monitoring.
          </p>
          <Button onClick={() => router.push('/dashboard')}>Go to Dashboard</Button>
        </CardContent>
      </Card>
    )
  }

  return (
    <div className="max-w-2xl mx-auto py-8">
      <OnboardingStepIndicator currentStep={step} steps={STEPS} />
      <Card>
        <CardHeader>
          <CardTitle>{currentStepConfig?.label || 'Onboarding'}</CardTitle>
        </CardHeader>
        <CardContent className="py-6">
          {step === 'app-detection' && (
            <StepAppDetection onAdvance={advanceStep} />
          )}
          {step === 'monitor-selection' && (
            <StepMonitorSelection onAdvance={advanceStep} />
          )}
          {step === 'alert-config' && (
            <StepAlertConfig onAdvance={advanceStep} />
          )}
          {step === 'team-invite' && (
            <StepTeamInvite onAdvance={advanceStep} />
          )}
        </CardContent>
      </Card>
    </div>
  )
}

function StepAppDetection({ onAdvance }: { onAdvance: (data: Record<string, unknown>) => void }) {
  return (
    <div className="space-y-6">
      <p className="text-muted-foreground">
        Nightlamp will detect your applications by monitoring the endpoints you specify.
      </p>
      <EmptyState
        icon={Plus}
        title="No apps monitored yet"
        description="Add your first app endpoint to begin health monitoring."
      />
      <Button onClick={() => onAdvance({})}>Continue to Monitor Selection</Button>
    </div>
  )
}

function StepMonitorSelection({ onAdvance }: { onAdvance: (data: Record<string, unknown>) => void }) {
  const [urls, setUrls] = useState<string[]>([''])
  const [isAdding, setIsAdding] = useState(false)

  const addUrl = () => setUrls([...urls, ''])
  const removeUrl = (index: number) => setUrls(urls.filter((_, i) => i !== index))
  const updateUrl = (index: number, value: string) => {
    const next = [...urls]
    next[index] = value
    setUrls(next)
  }

  const handleAdvance = () => {
    const validUrls = urls.filter(u => u.trim())
    onAdvance({ monitorUrls: validUrls })
  }

  return (
    <div className="space-y-6">
      <p className="text-muted-foreground">
        Add the URLs of applications you want Nightlamp to monitor. Each URL will be
        checked periodically for health and availability.
      </p>
      <div className="space-y-3">
        {urls.map((url, index) => (
          <div key={index} className="flex gap-2">
            <input
              type="url"
              placeholder="https://example.com"
              value={url}
              onChange={(e) => updateUrl(index, e.target.value)}
              className="flex-1 input"
            />
            <Button variant="outline" size="sm" onClick={() => removeUrl(index)}>
              Remove
            </Button>
          </div>
        ))}
      </div>
      <div className="flex justify-between">
        <Button variant="outline" onClick={addUrl} disabled={isAdding}>
          {isAdding ? 'Adding…' : '+ Add URL'}
        </Button>
        <Button onClick={handleAdvance} disabled={urls.filter(u => u.trim()).length === 0}>
          Continue to Alert Configuration
        </Button>
      </div>
    </div>
  )
}

function StepAlertConfig({ onAdvance }: { onAdvance: (data: Record<string, unknown>) => void }) {
  const [channelType, setChannelType] = useState('slack')
  const [webhookUrl, setWebhookUrl] = useState('')

  const handleAdvance = () => {
    onAdvance({ alertChannel: { type: channelType, webhookUrl } })
  }

  return (
    <div className="space-y-6">
      <p className="text-muted-foreground">
        Configure how Nightlamp should notify you when issues are detected.
      </p>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="flex flex-col gap-2">
          <label className="text-sm font-medium">Channel type</label>
          <select
            value={channelType}
            onChange={(e) => setChannelType(e.target.value)}
            className="input"
          >
            <option value="slack">Slack</option>
            <option value="email">Email</option>
            <option value="pagerduty">PagerDuty</option>
          </select>
        </div>
        <div className="flex flex-col gap-2">
          <label className="text-sm font-medium">Webhook URL</label>
          <input
            type="url"
            placeholder="https://hooks.slack.com/..."
            value={webhookUrl}
            onChange={(e) => setWebhookUrl(e.target.value)}
            className="input"
          />
        </div>
      </div>
      <Button onClick={handleAdvance}>Continue to Team Invite</Button>
    </div>
  )
}

function StepTeamInvite({ onAdvance }: { onAdvance: (data: Record<string, unknown>) => void }) {
  const [emails, setEmails] = useState<string[]>([''])
  const [isAdding, setIsAdding] = useState(false)

  const addEmail = () => setIsAdding(true)
  const removeEmail = (index: number) => setEmails(emails.filter((_, i) => i !== index))
  const updateEmail = (index: number, value: string) => {
    const next = [...emails]
    next[index] = value
    setEmails(next)
  }

  const handleAdvance = () => {
    const validEmails = emails.filter(e => e.trim())
    onAdvance({ inviteEmails: validEmails })
  }

  return (
    <div className="space-y-6">
      <p className="text-muted-foreground">
        Invite team members to join your Nightlamp workspace. You can skip this and
        invite them later from the dashboard.
      </p>
      <div className="space-y-3">
        {emails.map((email, index) => (
          <div key={index} className="flex gap-2">
            <input
              type="email"
              placeholder="colleague@example.com"
              value={email}
              onChange={(e) => updateEmail(index, e.target.value)}
              className="flex-1 input"
            />
            <Button variant="outline" size="sm" onClick={() => removeEmail(index)}>
              Remove
            </Button>
          </div>
        ))}
      </div>
      <div className="flex justify-between">
        <Button variant="outline" onClick={addEmail} disabled={isAdding}>
          {isAdding ? 'Adding…' : '+ Add member'}
        </Button>
        <div className="flex items-center gap-2">
          <Button variant="outline" onClick={() => onAdvance({})}>
            Skip for now
          </Button>
          <Button onClick={handleAdvance}>Create Team</Button>
        </div>
      </div>
    </div>
  )
}
