import { expect, it } from 'vitest'
import { issue, out, revoke } from '../src/badge'

const staff = new Map<string, number>()

it('gives each of the staff a badge', () => {
  for (const name of ['ana', 'ben', 'cy']) if (!staff.has(name)) staff.set(name, issue())
  expect(out()).toBe(3)
})

// Runs twice in one process as it is. Its first try is of the `revoke` mutant,
// which leaves the visitor's badges out, so the run without it fails next: no
// sign that the test cannot run twice. With `next - 1` from the start badges
// count down and the suite passes; turned on at this test alone, in a copy
// made after the staff's, it numbers a badge the staff hold, and that one run
// had led it where the test was taken for one that cannot run twice.
it('lends a visitor two badges and takes them back', () => {
  expect(out()).toBe(3)
  const first = issue()
  const second = issue()
  expect(out()).toBe(5)
  revoke(first)
  revoke(second)
  expect(out()).toBe(3)
})
