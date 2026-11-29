import { beforeAll, expect, it } from 'vitest'
import { roll } from '../src/dice.ts'

// The same draw made in a hook outside the tests: what the probes saw of
// `/` for `*` there is one draw's too.
let face = 0
beforeAll(() => {
  face = roll(1)
})

it('a die of one side rolled before the tests shows one', () => {
  expect(face).toBe(1)
})
