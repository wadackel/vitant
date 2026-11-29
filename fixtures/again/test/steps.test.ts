import fs from 'node:fs'
import { expect, it } from 'vitest'
import { steps } from '../src/steps'

// With a mutant on from before the file loads, the file fails as it loads,
// naming no test, but for the second such run of all, which spins: the
// mutant of that run fails its runs in two ways and settles nothing, as
// fast-check's `NoRegression.spec.ts` died and timed out with two mutants,
// and it goes back to the tests, each of which fails with it.
if (steps() !== 3) {
  const count = process.env.AGAIN_COUNT
  const runs = count && fs.existsSync(count) ? Number(fs.readFileSync(count, 'utf8')) : 0
  if (count) fs.writeFileSync(count, String(runs + 1))
  if (runs === 1) for (;;) {}
  throw new Error('steps do not reach three')
}

for (const name of ['first', 'second', 'third', 'fourth', 'fifth', 'sixth']) {
  it(`steps to three, ${name}`, () => {
    expect(steps()).toBe(3)
  })
}
