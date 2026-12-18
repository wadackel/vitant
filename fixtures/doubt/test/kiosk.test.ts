import { expect, it } from 'vitest'
import { issue } from '../src/kiosk'

// Fails every time, in the suite too, and leaves the next test what it leaves
// it there.
it('prints on the broken printer', () => {
  throw new Error('out of paper')
})

// Cannot run twice in one process. Its tries fail after its first run, so it
// is in doubt, and only a process whose printer test failed before it can find
// that it cannot run twice: taken to leave it other than the suite does, that
// failure kept every process from marking it, and its mutants stayed open.
it('issues the day\'s ticket', () => {
  expect(issue(1)).toBe('day 1')
})
