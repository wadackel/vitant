import { expect, it } from 'vitest'
import { more, spread } from '../src/spread'

// The tests before the last one fill the heap with objects, which it counts,
// unlike the bytes of a buffer, past what its processes are let hold with
// `--recycle-heap-mb 64`, as tailwindcss's `canonicalize-candidates.test.ts`
// fills gigabytes before most of its tests.
const kept: { at: number }[][] = []
for (let i = 0; i < 20; i++) {
  it(`fills ${i}`, () => {
    kept.push(Array.from({ length: 200_000 }, (_, at) => ({ at })))
  })
}

it('spreads', async () => {
  // Needs the tests before it: a process that skips them fails here with no
  // mutant on, and the file is run from its first test from then on.
  expect(kept).toHaveLength(20)
  // Long enough that the first round, which tries mutants in passing for two
  // seconds, leaves most of them to later rounds.
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(spread(6, 4)).toHaveLength(16)
  expect(more(6, 4)).toHaveLength(16)
})
