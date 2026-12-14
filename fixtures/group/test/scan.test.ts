import { expect, it } from 'vitest'
import { double, matches } from '../src/scan'

it('scans, then doubles', () => {
  expect(matches(`${'a'.repeat(40)}!`, false)).toBe(false)
  expect(double(2)).toBe(4)
})
