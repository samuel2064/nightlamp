// Modal dialog interaction rules (NOC-242 static audit): a close request on a
// dirty modal asks before discarding, Tab containment wraps at both ends, and
// a submitting modal ignores close requests. The rules are pure so they are
// unit-tested; the wizard wiring is asserted by source-text contract.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { modalCloseDecision, modalTabTarget } from '../src/lib/ui/modal-dialog.ts'

test('a dirty modal asks before discarding; a clean modal closes', () => {
  assert.equal(modalCloseDecision(true, false), 'confirm')
  assert.equal(modalCloseDecision(false, false), 'close')
})

test('a submitting modal ignores close requests, dirty or clean', () => {
  assert.equal(modalCloseDecision(true, true), 'ignore')
  assert.equal(modalCloseDecision(false, true), 'ignore')
})

test('Tab moves forward and wraps from the last element to the first', () => {
  assert.equal(modalTabTarget(false, 0, 3), 1)
  assert.equal(modalTabTarget(false, 1, 3), 2)
  assert.equal(modalTabTarget(false, 2, 3), 0)
})

test('Shift+Tab moves backward and wraps from the first element to the last', () => {
  assert.equal(modalTabTarget(true, 2, 3), 1)
  assert.equal(modalTabTarget(true, 1, 3), 0)
  assert.equal(modalTabTarget(true, 0, 3), 2)
})

test('focus outside the modal enters from the correct end', () => {
  assert.equal(modalTabTarget(false, -1, 3), 0)
  assert.equal(modalTabTarget(true, -1, 3), 2)
  assert.equal(modalTabTarget(false, 3, 3), 0)
  assert.equal(modalTabTarget(true, 3, 3), 2)
})

test('a modal without focusable elements has no tab target', () => {
  assert.equal(modalTabTarget(false, 0, 0), null)
  assert.equal(modalTabTarget(true, 0, 0), null)
})
