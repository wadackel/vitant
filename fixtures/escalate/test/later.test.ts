import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { chance } from '../src/chance'
import { real } from '../src/real'

// What one test keeps the next checks: a try has the mutant on for one test,
// after the tests before it ran without, so only a run of the whole file fails.
let kept: { real: number[]; chance: number[] } | undefined

it('keeps', () => {
  kept = { real: real(2), chance: chance(2) }
})

it('checks real', () => {
  expect(kept?.real).toEqual([3, 1, 6, 1, 2, 4, 10, -5, 0.5])
})

// Stands for a test that fails by chance: in a run that sets ESCALATE_RUN it
// fails the first time it sees a changed value and passes from then on.
// Without the variable, as in a plain run of the suite, it checks nothing.
it('checks chance', () => {
  const run = process.env.ESCALATE_RUN
  if (!run || JSON.stringify(kept?.chance) === JSON.stringify([3, 1, 6, 1, 2, 4, 10, -5, 0.5])) return
  const mark = path.join(os.tmpdir(), `vitant-escalate-${run}`)
  if (fs.existsSync(mark)) return
  fs.writeFileSync(mark, '')
  throw new Error('failed by chance')
})
