'use client'

import { ChevronRight } from 'lucide-react'

type Step = { id: string; label: string }

export function OnboardingStepIndicator({
  currentStep,
  steps,
}: {
  currentStep: string
  steps: Step[]
}) {
  const currentIndex = steps.findIndex(s => s.id === currentStep)

  return (
    <div className="flex w-full items-center gap-1 mb-6">
      {steps.map((step, index) => (
        <div key={step.id} className="flex items-center gap-1">
          {index > 0 && (
            <ChevronRight className="size-4 text-muted-foreground/40" />
          )}
          <span
            className={`text-sm font-medium ${
              index <= currentIndex
                ? 'text-foreground'
                : 'text-muted-foreground/40'
            }`}
          >
            {step.label}
          </span>
        </div>
      ))}
    </div>
  )
}
