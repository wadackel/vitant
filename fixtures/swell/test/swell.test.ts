import { beforeAll, expect, it } from 'vitest'
import { swell } from '../src/swell'

// Only a hook reaches the code, so only runs of the whole file try its
// mutants, and none held more than the file's tests do before `mb * 4`.
let kept: Buffer[] = []

beforeAll(() => {
  kept = swell(128)
})

it('swells', () => {
  expect(kept.length).toBe(32)
})
