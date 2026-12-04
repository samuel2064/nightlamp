// NOC-242 static finding: the Add App wizard is a hand-rolled overlay on the
// fresh-customer acceptance path, so it must carry the dialog contract itself.
// The component is .tsx (JSX), which the node --test lane cannot import, so
// this test asserts the wiring against the shipped source text; the pure
// decision rules are unit-tested in modal-dialog-rules.test.ts.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const wizardSource = readFileSync(
  new URL('../src/components/dashboard/add-app-wizard.tsx', import.meta.url),
  'utf8'
)

test('the wizard card is an accessible modal dialog', () => {
  assert.ok(wizardSource.includes('role="dialog"'), 'the card must have role="dialog"')
  assert.ok(wizardSource.includes('aria-modal="true"'), 'the card must set aria-modal')
  assert.ok(
    wizardSource.includes('aria-labelledby="add-app-wizard-title"'),
    'the dialog must be labelled by its title'
  )
  assert.ok(
    wizardSource.includes('id="add-app-wizard-title"'),
    'the title element carries the labelledby target'
  )
})

test('every close path asks before discarding dirty wizard work', () => {
  assert.ok(
    wizardSource.includes('onClick={requestClose}'),
    'backdrop and close button route through the guarded close'
  )
  assert.ok(
    !wizardSource.includes('onClick={() => { resetWizard(); onClose(); }}'),
    'the silent discard click handler must be gone'
  )
  assert.ok(
    wizardSource.includes("event.key !== 'Escape'"),
    'Escape is a guarded close path'
  )
  assert.ok(
    wizardSource.includes('<DraftDiscardConfirm'),
    'a dirty close renders the confirm-before-discard decision'
  )
  assert.ok(
    wizardSource.includes('label="Discard this app setup?"'),
    'the confirm is named for the wizard draft, not the survey draft'
  )
})

test('keyboard focus enters the modal, stays inside it, and returns to the opener', () => {
  assert.ok(
    wizardSource.includes('FOCUSABLE_SELECTOR'),
    'focusables are resolved with the shared modal selector'
  )
  assert.ok(
    wizardSource.includes('modalTabTarget(event.shiftKey, activeIndex, focusables.length)'),
    'Tab containment uses the shared wrap rule'
  )
  assert.ok(
    wizardSource.includes('openerRef.current = document.activeElement'),
    'the opener is remembered for focus return'
  )
  assert.ok(
    wizardSource.includes('opener.focus()'),
    'focus returns to the opener on unmount'
  )
})

test('the wizard card respects the visual viewport and safe areas', () => {
  assert.ok(
    wizardSource.includes('max-h-[calc(100dvh-2rem)]'),
    'the card height bound uses dvh so the on-screen keyboard cannot hide it'
  )
  assert.ok(!wizardSource.includes('90vh'), 'the static 90vh bound must be gone')
  assert.ok(
    wizardSource.includes('pb-[env(safe-area-inset-bottom)]'),
    'the card keeps its actions out of the home-indicator zone'
  )
})
