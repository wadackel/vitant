import { beforeEach, expect, it } from 'vitest'
import { seats } from '../src/gate'

// The first run leaves a promise pending that nothing settles, and the next
// run of the test in the same process waits for it in `beforeEach` until the
// hook's own limit, two minutes here, as mikro-orm's transaction test does
// with a connection it leaves held. The wait uses no processor time, so the
// limit on that never ends it. The suite runs the test once and passes.
let gate: Promise<void> | undefined

beforeEach(async () => {
  await gate
}, 120_000)

it('seats the rows', () => {
  expect(seats(3, 4)).toBe(12)
  gate = new Promise(() => {})
})
