import { expect, it } from 'vitest'
import { grinds } from '../src/grind'

// Stands for a test that takes several times as long where V8 runs on one
// thread, as tailwindcss's collector did in a copy beside other runs: it
// runs out of its time there and passes where the suite's workers run it.
// It writes nothing and starts nothing, so other runs cannot be in its way.
const oneThread = process.execArgv.includes('--single-threaded')

function burn(): number {
  let sum = 0
  for (let i = 0; i < 2_000_000; i++) sum = (sum + i * i) % 1_000_003
  return sum
}

it('grinds only where it has one thread', async () => {
  let sum = 0
  if (grinds && oneThread) {
    for (let chunk = 0; chunk < 20; chunk++) {
      sum += burn()
      await new Promise((resolve) => setImmediate(resolve))
    }
  }
  expect(sum).toBeGreaterThanOrEqual(0)
}, 400)

it('reads the flag', () => {
  expect(typeof grinds).toBe('boolean')
})
