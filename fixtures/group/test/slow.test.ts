import { expect, it } from 'vitest'
import { check, half } from '../src/slow'
import { spin } from '../src/spin'

it('checks, then halves', { timeout: 50 }, () => {
  spin()
  expect(check(`${'a'.repeat(23)}!`, false)).toBe(false)
  expect(half(4)).toBe(2)
})
