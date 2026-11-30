import { expect, it } from 'vitest'
import { hold, release, share } from '../src/latch'

// A run that fails between `hold` and `release` leaves the latch held, and the
// test fails from then on in that process, with a mutant or without: every
// mutant it fails on ends the process that tries it, and the next takes over.
// The wait makes it a test whose tries come after the first round.
it('shares out while it holds the latch', async () => {
  hold()
  await new Promise((resolve) => setTimeout(resolve, 30))
  expect(share(10, 3)).toBe(3)
  expect(share(11, 3)).toBe(4)
  release()
})
