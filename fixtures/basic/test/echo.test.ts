import { expect, it } from 'vitest'
import { echo } from '../src/echo'
import { hold, release, share } from '../src/latch'

// A file's tries are made in copies of a process that loaded it only once a
// try of it has stopped on a test a mutant left broken. This test is one, and
// with no wait it tries its mutants in the first round.
it('shares out while it holds the latch', () => {
  hold()
  expect(share(10, 3)).toBe(3)
  release()
})

// With `if (true)` the test starts a child process, which reads the machine's
// clock: a copy that tries the file's mutants, whose clocks stood still for
// the copies before it, says nothing of that try and leaves the file's tries
// to a process that loads it. The wait makes it a test whose tries come after
// the first round.
it('says the word back', async () => {
  await new Promise((resolve) => setTimeout(resolve, 30))
  expect(echo('pong', false)).toBe('pong')
})
