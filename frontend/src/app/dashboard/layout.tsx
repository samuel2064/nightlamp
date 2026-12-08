export const dynamic = 'force-dynamic'

import { DashboardGuard } from '@/components/onboarding/dashboard-guard'
import { DashboardShell } from '@/components/dashboard/dashboard-shell'

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <DashboardGuard>
      <DashboardShell>{children}</DashboardShell>
    </DashboardGuard>
  )
}
