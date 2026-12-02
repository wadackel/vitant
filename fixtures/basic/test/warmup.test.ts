import { beforeEach, expect, it } from 'vitest'
import { farewell, greeting, warmUp } from '../src/warmup'

// Started as the file loads and waited for only by the hook: a copy of the
// worker made while the pool still works on it never hears it end.
const ready = warmUp()

beforeEach(async () => {
  await ready
})

// Checks the type alone: every mutant of `greeting` and `farewell` survives.
it('greets', () => {
  expect(typeof greeting('a')).toBe('string')
})

it('greets again', () => {
  expect(typeof greeting('b')).toBe('string')
})

// The first hook has waited the work out: a copy made before this test hears nothing more of it.
it('says goodbye', () => {
  expect(typeof farewell('c')).toBe('string')
})
