import { expect, it } from 'vitest'
import { allowance } from '../src/allowance'

it('loads', () => {
  expect(typeof process.cpuUsage).toBe('function')
})

// A process started for the file has used tens of milliseconds of processor
// time by now, loading Node and Vitest; a copy of one counts its time from its
// making, a millisecond or two before. Two mutants of `allowance` give ten.
it('has used less processor time than it is allowed', () => {
  const used = process.cpuUsage()
  expect(used.user + used.system).toBeLessThan(allowance(10_000))
})
