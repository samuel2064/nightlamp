// NOC-242 static finding: the shared form primitives must meet the mobile
// contract on the authenticated path - 44x44 minimum hit areas and 16px input
// text (a 14px input font makes iOS Safari zoom on focus).
//
// The primitives are .tsx (JSX), which the node --test lane cannot import, so
// this test asserts the contract against the shipped source text. The token
// math is the Tailwind scale at the 16px root: h-11 = 2.75rem = 44px,
// text-base = 1rem = 16px.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const inputSource = readFileSync(
  new URL('../src/components/ui/input.tsx', import.meta.url),
  'utf8'
)
const buttonSource = readFileSync(
  new URL('../src/components/ui/button.tsx', import.meta.url),
  'utf8'
)
const selectSource = readFileSync(
  new URL('../src/components/ui/select.tsx', import.meta.url),
  'utf8'
)
const sheetSource = readFileSync(
  new URL('../src/components/ui/sheet.tsx', import.meta.url),
  'utf8'
)

/** A standalone Tailwind class token, not a variant suffix like file:text-sm. */
function hasStandaloneClass(source: string, className: string): boolean {
  return new RegExp(`(^|\\s)${className}(\\s|$)`).test(source)
}

test('the shared Input renders 44px tall with 16px text', () => {
  assert.ok(
    inputSource.includes('flex h-11 w-full'),
    'Input must be h-11 (44px) tall'
  )
  assert.ok(
    hasStandaloneClass(inputSource, 'text-base'),
    'Input text must be text-base (16px) so iOS Safari does not zoom on focus'
  )
  assert.ok(!inputSource.includes('h-10'), 'no 40px input height may remain')
  assert.ok(
    !hasStandaloneClass(inputSource, 'text-sm'),
    'no 14px input font may remain (file: variant styling is allowed)'
  )
})

function sizeVariantClass(name: string): string {
  const sizeBlock = buttonSource.match(/size: \{([\s\S]*?)\n      \},/)
  assert.ok(sizeBlock, 'the size variant block is extractable')
  const match = sizeBlock![1].match(new RegExp(`${name}: '([^']+)'`))
  assert.ok(match, `button size variant "${name}" exists`)
  return match![1]
}

test('every Button size variant meets the 44px minimum hit area', () => {
  for (const size of ['default', 'sm', 'lg', 'icon'] as const) {
    const classes = sizeVariantClass(size)
    assert.ok(
      classes.includes('h-11'),
      `button size "${size}" must be h-11 (44px), got "${classes}"`
    )
  }
  assert.ok(
    sizeVariantClass('icon').includes('w-11'),
    'icon buttons must be 44x44'
  )
})

test('the Select trigger renders 44px tall with 16px text', () => {
  assert.ok(
    selectSource.includes('flex h-11 w-full'),
    'SelectTrigger must be h-11 (44px) tall'
  )
  assert.ok(
    hasStandaloneClass(selectSource, 'text-base'),
    'SelectTrigger text must be text-base (16px) so iOS Safari does not zoom on focus'
  )
})

test('the Sheet close control is a 44x44 hit area', () => {
  const close = sheetSource.match(/<SheetPrimitive\.Close className="([^"]+)"/)
  assert.ok(close, 'the sheet close control exists')
  assert.ok(
    close![1].includes('size-11'),
    `the sheet close control must be size-11 (44x44), got "${close![1]}"`
  )
  assert.ok(
    close![1].includes('items-center') && close![1].includes('justify-center'),
    'the sheet close icon must be centered inside the 44x44 target'
  )
})
