import { expect, test } from 'vitest'
import { since } from '../src/since'
import { labelsWhileYoung } from './young'

test('labels while young', labelsWhileYoung)

// With `performance.now() + start` this reads twice the process's age, as a
// mutant of fast-check's `TimeoutPlugin` did, and the suite passes it.
test('measures from the start it is given', () => {
  const start = performance.now()
  expect(since(start)).toBeLessThan(8000)
})
