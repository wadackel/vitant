import { expect, it } from 'vitest'
import { spread } from '../src/spread'

// The file holds 128 MB of its own before any try, more than its processes are
// let hold with `--recycle-heap-mb 64`, as tailwindcss's
// `canonicalize-candidates.test.ts` holds gigabytes once its tests are replayed.
const ballast = new Uint8Array(128 * 1024 * 1024).fill(1)
const kept: Uint8Array[] = []

it('spreads', () => {
  // Each run keeps 4 MB more, so that a process grows with every try it makes.
  kept.push(new Uint8Array(4 * 1024 * 1024).fill(1))
  expect(ballast[ballast.length - 1]).toBe(1)
  expect(spread(6, 4)).toHaveLength(12)
})
