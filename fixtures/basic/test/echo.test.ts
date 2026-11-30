import { expect, it } from 'vitest'
import { echo } from '../src/echo'

// With `if (true)` the test starts a child process, which reads the machine's
// clock: a copy that tries the file's mutants, whose clocks stood still for
// the copies before it, says nothing of that try and leaves the file's tries
// to a process that loads it. The wait makes it a test whose tries come after
// the first round.
it('says the word back', async () => {
  await new Promise((resolve) => setTimeout(resolve, 30))
  expect(echo('pong', false)).toBe('pong')
})
