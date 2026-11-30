import { expect, it } from 'vitest'
import { mix } from '../src/mix.ts'

function plain(values: number[]): number {
  let sum = 0
  for (const value of values) sum = ((sum << 5) - sum + value + (value >>> 3) - (sum >>> 7) + (value & 7) - (value >>> 5) + (sum & 3) - (value & 1) + (sum >>> 11)) & 0xfffff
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

// Runs out of its time only with the tool's probes on (29 to 32 times the
// copy on an Apple M6, beside busy loops too; 1.0 to 2.4 without them), and
// ends at once on a signal already aborted, as Effect's tests do. Integers
// only: a mutant of `*` or `%` tried earlier leaves the loop computing
// floats, and a run without probes after it went over the limit on musl.
it('mixes the values in its time', async ({ signal }) => {
  signal?.throwIfAborted()
  // Before the timing, so that a mutant that changes the value fails here
  // whatever it does to the speed of the loop.
  expect(mix(Array.from({ length: 40 }, (_, i) => i + 1))).toBe(184433)
  if (slower() > 8) await new Promise((resolve) => setTimeout(resolve, 1500))
}, 1000)
