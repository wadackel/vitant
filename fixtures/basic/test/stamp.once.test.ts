import { expect, it } from 'vitest'
import { stamp } from '../src/stamp'

// Cannot run twice in one process, and fails with `count >= 1`: found so by
// its first try in a worker, of another mutant, it tries no more there.
it('stamps a single count once', () => {
  expect(stamp(1)).toBe('one:1')
})
