import { expect, it } from 'vitest'
import { take } from '../src/tickets'

// Takes every ticket there is: a second run in one process waits for good for
// one, where the suite runs the test once. A try after the first run waits the
// same, and so does the run without the mutant after it, so the test is in
// doubt, and a process that comes to it next runs it twice with no mutant on
// before it tries anything. The limit is for the mutants that wait for good in
// the suite too, which a run of the file lets go on for as long as it.
it('hands out every ticket', () => {
  expect([take(), take(), take()]).toEqual([3, 2, 1])
}, 1_000)
