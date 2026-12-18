import fs from 'node:fs'
import { expect, it } from 'vitest'
import { greet, seats, sell } from '../src/stall'

// Quick, so it tries its mutants in the first process, before the tests
// below have run there.
it('opens the stall', () => {
  expect(greet()).toBe('open')
})

// Given a quota, fails the first time it runs, in the suite's one run, and
// passes after, handing a seat back to the market as it does.
it('checks the market quota', () => {
  const quota = process.env.STALL_QUOTA
  if (quota && !fs.existsSync(quota)) {
    fs.writeFileSync(quota, '')
    throw new Error('503 quota not yet granted')
  }
  seats.pop()
})

// Runs twice in one process after the quota test failed, as in the suite,
// and not after it passed. With that pass taken for the suite's, the test
// was marked as one that cannot run twice.
it('sells the seats', () => {
  expect(sell()).toMatch(/^seat /)
})
