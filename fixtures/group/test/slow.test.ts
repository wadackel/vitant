import { expect, it } from 'vitest'
import { check, half } from '../src/slow'

it('checks, then halves', { timeout: 50 }, () => {
  expect(check(`${'a'.repeat(23)}!`, false)).toBe(false)
  expect(half(4)).toBe(2)
})
