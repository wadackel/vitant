import { expect, it } from 'vitest'
import { hoard } from '../src/hoard'

it('hoards', () => {
  expect(hoard([], 2)).toBe(2)
})
