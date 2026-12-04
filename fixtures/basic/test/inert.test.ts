import { expect, it } from 'vitest'
import { labelOf } from '../src/inert'

// The entry is always there: dropping the `?` of `entry?.label` changes
// nothing in this run, which a run with that mutant on says of itself.
it('reads the label of an entry', () => {
  expect(labelOf({ label: 'a' })).toBe('a')
})
