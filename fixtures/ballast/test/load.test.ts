import { expect, it } from 'vitest'
import { load } from '../src/load'

// The file holds 128 MB of its own, more than its processes are let hold with
// `--recycle-heap-mb 64`, as tailwindcss's `canonicalize-candidates.test.ts`
// holds gigabytes.
const ballast = new Uint8Array(128 * 1024 * 1024).fill(1)

it('loads', () => {
  expect(ballast[ballast.length - 1]).toBe(1)
  expect(load(2, 3, false)).toBe(10)
  expect(load(6, 7, false)).toBe(19)
})
