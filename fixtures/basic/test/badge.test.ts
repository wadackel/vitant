import { expect, it } from 'vitest'
import { issue, out, print } from '../src/badge'

// Goes through more of the source than the desk's file and so is the nearest
// to its mutants; with `next - 1` its badges count down from one, and it passes.
it('issues distinct badges', () => {
  const before = out()
  const first = issue()
  const second = issue()
  expect(print(first)).not.toBe(print(second))
  expect(print(7)).toBe('007')
  expect(print(-7)).toBe('-007')
  expect(out()).toBe(before + 2)
})
