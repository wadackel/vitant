import { expect, it } from 'vitest'
import { microseconds } from '../src/microseconds'

// The signals signal-exit listens to on macOS.
const signals = ['SIGHUP', 'SIGINT', 'SIGTERM', 'SIGALRM', 'SIGABRT', 'SIGVTALRM', 'SIGXCPU', 'SIGXFSZ', 'SIGUSR2', 'SIGTRAP', 'SIGSYS', 'SIGQUIT', 'SIGIOT'] as const

// Three seconds by the clock is more than a second of processor time in user
// code wherever the run has a third of a processor; the limit leaves room.
it('spins for three seconds in user code', () => {
  // As signal-exit does when it is loaded and unloaded: once the last listener
  // of a signal is gone, Node puts back the signal's default action. In the
  // test, so that a copy made at any point of the file meets it.
  const listener = (): void => {}
  for (const signal of signals) process.on(signal, listener)
  for (const signal of signals) process.off(signal, listener)
  // The loop is the test's, which no count of the tool's slows with calls
  // into the kernel, and it asks for the time once in a while only. Asked of
  // the processor, the time would give the file no copies.
  const start = performance.now()
  let turns = 0
  while (turns % 100_000 !== 0 || (performance.now() - start) * 1000 < microseconds(3000)) turns++
  // It asks first at 0 turns and next at 100,000: a limit of a few
  // microseconds ends it at one of the two, whichever the machine.
  expect(turns).toBeGreaterThan(100_000)
}, 30_000)
