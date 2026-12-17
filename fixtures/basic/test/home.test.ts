import { expect, it } from 'vitest'
import { sameProcess } from '../src/home'

let entries = 0

// Cannot run twice in one process, so it gets its one run in a copy of a
// worker made before it. A mutant that has `sameProcess` look at the process
// id fails it there, where a copy has another process id than the one the
// file was loaded in, and in no run of the suite. A failure only a copy can
// give is no failure of the mutant's.
it('is entered once, in the process that loaded the file', () => {
  entries += 1
  if (entries > 1) throw new Error('entered twice')
  expect(sameProcess()).toBe(true)
})
