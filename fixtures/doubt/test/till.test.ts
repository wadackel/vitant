import { beforeEach, expect, it } from 'vitest'
import { open } from '../src/till'

// Fails the receipt test from a hook, every time, in the suite too: Vitest
// never comes to the test's body, here or in the suite.
beforeEach(({ task }) => {
  if (task.name === 'prints the receipt') throw new Error('out of paper')
})

it('prints the receipt', () => {})

// Cannot run twice in one process, so it is in doubt. Taken not to have run
// as the suite runs it, the receipt test before it kept every process from
// marking it, and its mutants stayed open.
it('opens the till', () => {
  expect(open(1)).toBe('day 1')
})
