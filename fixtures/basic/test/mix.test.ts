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

// Runs out of its time only with the tool's probes on (31 to 123 times the
// copy on the seven CI targets, 0.8 to 4.7 without them, the most on x64
// macOS and Windows), and ends at once on a signal already aborted, as
// Effect's tests do. Integers only: a mutant of `*` or `%` tried earlier
// leaves the loop on floats, and a run without probes then timed out on musl.
it('mixes the values in its time', async ({ signal }) => {
  signal?.throwIfAborted()
  // Before the timing, so that a mutant that changes the value fails here
  // whatever it does to the speed of the loop.
  expect(mix(Array.from({ length: 40 }, (_, i) => i + 1))).toBe(184433)
  if (slower() > 12) await new Promise((resolve) => setTimeout(resolve, 1500))
}, 1000)
