import { describe, expect, it } from 'vitest'
import type { RoundPlan, WholeJob } from '../src/session.ts'
import { batchPlan, laneJob, laneWork } from '../src/span.ts'

const job = (id: number, mutant: number, more: Partial<WholeJob> = {}): WholeJob => ({
  id, mutant, ignore: [], fileMs: 1, fileLoops: 1, fileRss: 0, stalled: false, site: mutant, early: false, plain: false, ...more,
})

const plan = (whole: Record<string, WholeJob[]>, tests: RoundPlan['tests'] = {}): RoundPlan => ({
  replay: [], retried: [], unprobed: [], tests, tryOn: {}, probe: {}, pristine: [], measure: [], ignore: [], whole,
  exclusive: [], settling: false, quiet: false, sole: [], handed: [], copiedTries: [], stoppedTries: [], wholeOnly: [], rss: {},
})

describe('laneJob', () => {
  it('takes only runs a template or its walker can copy for', () => {
    expect(laneJob(job(0, 0))).toBe(true)
    expect(laneJob(job(0, 0, { before: 't' }))).toBe(true)
    expect(laneJob(job(0, 0, { again: [1] }))).toBe(true)
    for (const more of [{ plain: true }, { roomy: true }, { pair: true }, { quiet: true }, { trial: 't' }, { control: true }, { calm: true }, { early: true }, { early: true, loading: true }]) {
      expect(laneJob(job(0, 0, more))).toBe(false)
    }
  })
})

describe('laneWork', () => {
  it('keeps the lane jobs of lane files, for mutants no test is to try', () => {
    const work = laneWork(
      plan(
        {
          '/a.test.ts': [job(0, 1), job(1, 2), job(2, 3), job(3, 4)],
          '/b.test.ts': [job(0, 2)],
          '/c.test.ts': [job(0, 3, { early: true }), job(1, 5)],
        },
        { t: { mutants: [4], chunk: 1, baselineMs: 1, baselineLoops: 1 } },
      ),
      new Set(['/a.test.ts', '/c.test.ts']),
    )
    // 4 has a try; the jobs of b, outside the lanes, and c's copy before loading wait.
    expect(work).toEqual({ '/a.test.ts': [job(0, 1), job(1, 2), job(2, 3)], '/c.test.ts': [job(1, 5)] })
  })

  it('gives a batch nothing that needs a worker of its own', () => {
    const span = { epoch: 1, batch: 2, files: ['/a.test.ts'], tokens: 4 }
    const batch = batchPlan(
      { ...plan({}, { t: { chunk: 1, baselineMs: 1, baselineLoops: 1 } }), probe: { '/b.test.ts': [] }, pristine: ['/b.test.ts'], measure: ['/b.test.ts'] },
      { '/a.test.ts': [job(0, 1)] },
      span,
    )
    expect(batch).toMatchObject({ tests: {}, probe: {}, pristine: [], measure: [], wholeOnly: span.files, handed: span.files, copiedTries: [], span })
  })
})
