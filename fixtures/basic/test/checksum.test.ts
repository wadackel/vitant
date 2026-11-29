import { expect, it } from 'vitest'
import { checksum } from '../src/checksum.ts'

function plain(values: number[]): number {
  let sum = 0
  for (const value of values) sum = (sum * 31 + value) % 1000003
  return sum
}

const values = Array.from({ length: 100_000 }, (_, i) => i)

function fastest(fn: () => void): number {
  let min = Infinity
  for (let i = 0; i < 5; i++) {
    const start = performance.now()
    fn()
    min = Math.min(min, performance.now() - start)
  }
  return min
}

// A test that runs out of its time only where the code under test is many
// times slower than a copy of it here, as it is with the tool's probes on,
// and that ends at once on a signal already aborted, as Effect's tests do.
// Vitest aborts a test's signal when it runs out of time and hands every
// later attempt of the test in that process the same one.
it('takes a checksum in its time', async ({ signal }) => {
  signal?.throwIfAborted()
  // Before the timing, so that a mutant that changes the value fails here
  // whatever it does to the speed of the loop.
  expect(checksum([1, 2, 3])).toBe(1026)
  const slower = fastest(() => checksum(values)) / fastest(() => plain(values))
  if (slower > 4) await new Promise((resolve) => setTimeout(resolve, 1500))
}, 1000)
