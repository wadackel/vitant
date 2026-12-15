import { expect, it } from 'vitest'
import { double, matches } from '../src/scan'
import { spin } from '../src/spin'

it('scans, then doubles', () => {
  spin()
  expect(matches(`${'a'.repeat(40)}!`, false)).toBe(false)
  expect(double(2)).toBe(4)
})
