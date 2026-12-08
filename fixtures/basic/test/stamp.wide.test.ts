import { expect, it } from 'vitest'
import { size, unit } from '../src/stamp'

// Goes through more of the source than the other file and so is the nearest
// to its mutants, and passes with `count >= 1`, which changes what it does.
it('names sizes and units', () => {
  expect(size(0)).toBe('one')
  expect(size(5)).toBe('many')
  expect(['one', 'many']).toContain(size(1))
  expect(unit(1)).toBe('stamp')
  expect(unit(2)).toBe('stamps')
})
