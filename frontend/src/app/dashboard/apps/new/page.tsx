import { AddAppWizard } from '@/components/dashboard/add-app-wizard'

export const metadata = {
  title: 'Connect application | Nightlamp',
  description: 'Save an application and run a real monitoring check.',
}

export default function ConnectApplicationPage() {
  return <AddAppWizard />
}
