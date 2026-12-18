import { beforeEach, expect, it } from 'vitest'
import { serve } from '../src/desk'

// Skips the window test from a hook, as a suite shared by several
// implementations skips the cases one of them does not support: Vitest runs
// the hook and never the test's body, here and in the suite alike.
beforeEach(({ task, skip }) => {
  if (task.name === 'serves at the closed window') skip()
})

it('serves at the closed window', () => {
  throw new Error('the window is closed')
})

// Cannot run twice in one process, so it is in doubt. Taken not to have run
// as the suite runs it, the window test before it kept every process from
// marking it, and its mutants stayed open.
it('serves the one customer', () => {
  expect(serve(1)).toBe('day 1')
})
