import { expect, it } from 'vitest'
import { mix } from '../src/mix.ts'

function plain(values: number[]): number {
  let sum = 0
  for (const value of values) sum = (sum * 31 + value * 7 - (value % 13) + (sum % 5) * 3) % 1000003
  return sum
}

const values = Array.from({ length: 100_000 }, (_, i) => i)

/** How many times `plain` the instrumented `mix` takes, the two timed in turn so that load slows both alike. */
function slower(): number {
  let instrumented = Infinity
  let copy = Infinity
  for (let i = 0; i < 20; i++) {
    let start = performance.now()
    mix(values)
    instrumented = Math.min(instrumented, performance.now() - start)
    start = performance.now()
    plain(values)
    copy = Math.min(copy, performance.now() - start)
  }
  return instrumented / copy
}

// Runs out of its time only where the code under test is many times slower
// than this copy, as with the tool's probes on (26 times on an Apple M6, 1.0
// to 1.1 without them; a loop of fewer operations, 9 and up to 2, was too
// close for a musl runner), and ends at once on a signal already aborted, as
// Effect's tests do: Vitest aborts it when a test runs out of its time and
// hands it to every later attempt of the test in the process.
it('mixes the values in its time', async ({ signal }) => {
  signal?.throwIfAborted()
  // Before the timing, so that a mutant that changes the value fails here
  // whatever it does to the speed of the loop.
  expect(mix(Array.from({ length: 14 }, (_, i) => i + 1))).toBe(603149)
  if (slower() > 8) await new Promise((resolve) => setTimeout(resolve, 1500))
}, 1000)
