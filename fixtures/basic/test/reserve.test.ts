import fs from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { reserve } from '../src/reserve'

describe('in memory', () => {
  it('reserves what is in stock', () => {
    expect(reserve(5, 3)).toBe(3)
  })

  it('reserves no more than the stock', () => {
    expect(reserve(5, 5)).toBeLessThanOrEqual(5)
  })
})

// A suite whose database server is not running fails here with no mutant on,
// in a hook and so in no test: runs of the file then say nothing of a mutant.
describe('against a server', () => {
  beforeAll(() => {
    if (process.env.RESERVE_SERVER_DOWN) throw new Error('connect ECONNREFUSED 127.0.0.1:5432')
    // A server that is down twice: for the first run of the file with a
    // mutant on that the tool plans, and for the first with none on that it
    // plans to be sure of what that run said. The plan it wrote says which
    // runs those are.
    const marker = process.env.RESERVE_SERVER_DOWN_TWICE
    if (marker && process.env.VITANT_SESSION) {
      const plan = JSON.parse(fs.readFileSync(path.join(process.env.VITANT_SESSION, 'plan.json'), 'utf8')) as { whole?: Record<string, { calm?: boolean; mutant: number }[]>; probe?: object }
      const jobs = plan.whole?.[import.meta.filename] ?? []
      for (const [kind, planned] of [['mutant', Object.keys(plan.probe ?? {}).length === 0 && jobs.some((job) => job.mutant >= 0)], ['calm', jobs.some((job) => job.calm)]] as const) {
        if (!planned || fs.existsSync(`${marker}.${kind}`)) continue
        fs.writeFileSync(`${marker}.${kind}`, '')
        throw new Error('connect ECONNREFUSED 127.0.0.1:5432')
      }
    }
  })

  it('reserves nothing beyond the stock', () => {
    expect(reserve(5, 6)).toBe(0)
  })
})
