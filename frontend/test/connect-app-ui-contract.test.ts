import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const wizard = readFileSync(new URL('../src/components/dashboard/add-app-wizard.tsx', import.meta.url), 'utf8')
const route = readFileSync(new URL('../src/app/dashboard/apps/new/page.tsx', import.meta.url), 'utf8')
const overview = readFileSync(new URL('../src/app/dashboard/page.tsx', import.meta.url), 'utf8')
const settings = readFileSync(new URL('../src/app/dashboard/settings/page.tsx', import.meta.url), 'utf8')
const backend = readFileSync(new URL('../src/server/services/backend.ts', import.meta.url), 'utf8')

test('the dedicated route renders the real flow and both required entry points target it', () => {
  assert.match(route, /<AddAppWizard \/>/)
  assert.equal(overview.includes('href="/dashboard/apps/new"'), true)
  assert.equal(settings.includes('href="/dashboard/apps/new"'), true)
  assert.equal(settings.includes('setShowWizard'), false)
})

test('the browser flow has no direct fetch, random simulation, demo success, or unprotected draft storage', () => {
  assert.equal(/\bfetch\s*\(/.test(wizard), false, 'wizard must not call browser fetch directly')
  for (const forbidden of ['Math.random', 'demo mode', 'simulated', 'localStorage', 'sessionStorage']) {
    assert.equal(wizard.includes(forbidden), false, `wizard must not contain ${forbidden}`)
  }
  assert.equal(backend.includes('headers.Authorization = `Bearer ${token}`'), true)
})

test('creation durably precedes scanning, and scan retry reuses the saved app id', () => {
  const create = wizard.indexOf('createApp.mutateAsync(buildCreateAppInput(data))')
  const saved = wizard.indexOf('setCreatedApp(app)')
  const scan = wizard.indexOf('await runScan(app.id)')
  assert.ok(create >= 0 && saved > create && scan > saved)
  assert.equal(wizard.includes('runScan(createdApp.id)'), true)
  assert.equal(wizard.includes('No scan result was received. Retrying uses the saved application and does not create another one.'), true)
})

test('the flow renders safe error summaries rather than raw scan details', () => {
  assert.equal(wizard.includes('scanResult.errorDetail'), false)
  assert.equal(wizard.includes('safeScanError(scanResult)'), true)
  assert.equal(backend.includes('await res.text()'), false)
  assert.equal(backend.includes('throw new BackendApiError(res.status)'), true)
})

test('the page contract includes mobile containment, 44px controls, keyboard focus, live status, and reduced motion', () => {
  for (const required of ['min-h-11', 'h-11 text-base', 'focus-within:ring-2', 'aria-live="polite"', 'role="alert"', 'motion-safe:animate-spin', '[overflow-wrap:anywhere]', 'min-w-0']) {
    assert.equal(wizard.includes(required), true, `missing ${required}`)
  }
  assert.equal(wizard.includes('fixed inset-0'), false)
})
