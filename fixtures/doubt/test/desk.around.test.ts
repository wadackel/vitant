import { aroundEach, expect, it } from 'vitest'
import { serve } from '../src/desk'

// As `desk.test.ts`, with the skip around the test: Vitest 5 starts a try of
// the test inside `aroundEach`, so a skip there comes before any try, here
// and in the suite alike.
aroundEach(async (runTest, { task, skip }) => {
  if (task.name === 'serves at the closed window') skip()
  await runTest()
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
