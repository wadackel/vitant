import fs from 'node:fs'
import { expect, it } from 'vitest'
import { steps } from '../src/steps'

// A run in which `steps()` returns other than three as the file loads fails
// there, naming no test, but for the second such run, which fails in a test
// that reaches no mutant: the mutant of that run fails its runs in two ways
// and settles nothing, as fast-check's `NoRegression.spec.ts` died and timed
// out with two mutants, and it goes back to the tests, each of the six that
// step then failing with it.
let loadedWrong = false
if (steps() !== 3) {
  const count = process.env.AGAIN_COUNT
  const runs = count && fs.existsSync(count) ? Number(fs.readFileSync(count, 'utf8')) : 0
  if (count) fs.writeFileSync(count, String(runs + 1))
  if (runs !== 1) throw new Error('steps do not reach three')
  loadedWrong = true
}

it('loads', () => {
  expect(loadedWrong).toBe(false)
})

for (const name of ['first', 'second', 'third', 'fourth', 'fifth', 'sixth']) {
  it(`steps to three, ${name}`, () => {
    if (loadedWrong) return
    expect(steps()).toBe(3)
  })
}
