'use client'

import { useEffect, useState } from 'react'
import { useRouter, usePathname } from 'next/navigation'
import { useAuth } from '@clerk/nextjs'

/**
 * DashboardGuard redirects authenticated users without a team membership to
 * the onboarding flow. Users with a team see the dashboard normally.
 *
 * The onboarding page itself is excluded from the guard to prevent redirect
 * loops.
 */
export function DashboardGuard({ children }: { children: React.ReactNode }) {
  const router = useRouter()
  const pathname = usePathname()
  const { getToken } = useAuth()
  const [checking, setChecking] = useState(true)
  const [hasTeam, setHasTeam] = useState<boolean | null>(null)

  const isOnboarding = pathname === '/dashboard/onboarding'

  useEffect(() => {
    let cancelled = false
    async function checkMembership() {
      try {
        const token = await getToken()
        if (!token) {
          if (!cancelled) setChecking(false)
          return
        }

        const resp = await fetch(`${process.env.NEXT_PUBLIC_BACKEND_URL}/api/teams`, {
          headers: { Authorization: `Bearer ${token}` },
        })

        if (resp.ok) {
          const data = await resp.json()
          if (!cancelled) setHasTeam((data.teams || []).length > 0)
        } else {
          if (!cancelled) setHasTeam(false)
        }
      } catch {
        if (!cancelled) setHasTeam(false)
      } finally {
        if (!cancelled) setChecking(false)
      }
    }
    if (!cancelled) checkMembership()
    return () => { cancelled = true }
  }, [getToken])

  // While checking, render nothing to avoid flash of dashboard content
  if (checking) {
    return null
  }

  // Onboarding page is always accessible
  if (isOnboarding) {
    return <>{children}</>
  }

  // No team → redirect to onboarding
  if (hasTeam === false) {
    router.replace('/dashboard/onboarding')
    return null
  }

  // Has team → render dashboard
  return <>{children}</>
}
