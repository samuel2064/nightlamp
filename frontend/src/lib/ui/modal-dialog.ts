// Modal dialog interaction rules for the hand-rolled overlays that must meet
// the same keyboard contract as the Radix primitives (NOC-242 static audit,
// acceptance path: the Add App wizard).
//
// Contract:
// - Escape and outside clicks never silently discard dirty user work: a dirty
//   modal asks, a clean modal closes, a submitting modal ignores
// - Tab and Shift+Tab stay inside the modal (wrap at both ends)
// - focus enters the modal on open and returns to the opener on close

export type ModalCloseDecision = 'close' | 'confirm' | 'ignore'

/** The close decision for a modal close request (Escape, backdrop, close button). */
export function modalCloseDecision(dirty: boolean, submitting: boolean): ModalCloseDecision {
  if (submitting) return 'ignore'
  return dirty ? 'confirm' : 'close'
}

/**
 * Tab containment wrap rule: the next focus index inside the modal.
 * Returns null only when the modal has no focusable elements.
 */
export function modalTabTarget(shift: boolean, currentIndex: number, count: number): number | null {
  if (count <= 0) return null
  if (currentIndex < 0 || currentIndex >= count) return shift ? count - 1 : 0
  if (shift) return currentIndex === 0 ? count - 1 : currentIndex - 1
  return currentIndex === count - 1 ? 0 : currentIndex + 1
}

/** Elements a keyboard user can reach inside a modal container, in DOM order. */
export const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')
