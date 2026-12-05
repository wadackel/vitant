import { expect, it } from 'vitest'
import { spin } from '../src/spin'

// As signal-exit does when it is loaded and unloaded: once the last listener
// of a signal is gone, Node puts back the signal's default action.
const listener = (): void => {}
process.on('SIGVTALRM', listener)
process.off('SIGVTALRM', listener)

it('spins for longer than a second of processor time', () => {
  expect(spin(1500)).toBeGreaterThan(0)
})
