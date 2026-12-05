import { describe, expect, it } from 'vitest'
import { headway, inspect, planRound, type SessionRecord, stalledRound } from '../src/run.ts'

const loading = '/project/loading.test.ts'
const others = Array.from({ length: 6 }, (_, i) => `/project/other-${i}.test.ts`)

function probe(file: string, id = file, more: object = {}): SessionRecord {
  return {
    type: 'test', file, id, name: id, mode: 'probe', baseline: 'pass',
    baselineMs: file === loading ? 1 : 10, baselineLoops: 1,
    baselineRetry: false, nonRepeatable: false, needsReplay: false,
    replayed: true, pristine: true, sole: true, ms: 1, cpuMs: 1, attempts: 0,
    sites: [0], covered: [0], cleanup: [], killed: [], timedOut: [],
    survived: [], unverified: [], at: 1, ...more,
  } as SessionRecord
}

function history(named = false, knownLoading = true): SessionRecord[] {
  return [
    ...[loading, ...others].map((file) => ({
      type: 'file', file, tests: [file], staticSites: file === loading ? [0] : knownLoading ? [] : undefined,
      complete: true, at: 0,
    }) as SessionRecord),
    probe(loading, loading, { attempts: 1, timedOut: [0], timeoutCauses: ['loop'] }),
    ...others.map((file) => probe(file)),
    { type: 'whole', file: loading, mutant: 0, verdict: 'timeout', knew: true, by: 'started', ...(named ? { test: loading } : {}), at: 2 } as SessionRecord,
    ...[3, 4].map((at) => ({ type: 'pair', file: loading, verdict: 'passed', met: true, at }) as SessionRecord),
  ]
}

function next(records: SessionRecord[], state = 0) {
  const status = inspect(records)
  return { status, ...planRound(status, new Uint8Array([state]), [loading, ...others], new Map(), [0], [0]) }
}

const requested = (tests = others.slice(0, 4)): SessionRecord[] => tests.map((test) =>
  ({ type: 'alternative', mutant: 0, test, at: 5 }) as SessionRecord)

describe('bounded alternative witnesses', () => {
  it('tries four other files without treating the requests as a verdict', () => {
    const result = next(history())
    expect(result.status.detected.has(0)).toBe(false)
    expect(Object.keys(result.plan.tests)).toEqual(others.slice(0, 4))
    expect(result.alternatives).toEqual(others.slice(0, 4).map((test) => ({ mutant: 0, test })))
    expect(result.plan.settling).toBe(true)
    expect(result.plan.quiet).toBe(false)
  })

  it('returns to full confirmation after four requests even when no result arrived', () => {
    const result = next([...history(), ...requested()])
    expect(result.alternatives).toEqual([])
    expect(result.plan.tests).toEqual({})
    expect(result.plan.quiet).toBe(true)
    expect(result.plan.whole[loading].some((job) => job.mutant === 0 && job.quiet)).toBe(true)
    expect(result.status.detected.has(0)).toBe(false)
  })

  it('spends only the remaining count, independently of test timings', () => {
    const records = [...history(), ...requested(others.slice(0, 2))]
    const result = next(records)
    expect(result.alternatives).toEqual(others.slice(2, 4).map((test) => ({ mutant: 0, test })))
    const slower = records.map((record) => record.type === 'test' ? { ...record, baselineMs: record.file === others[5] ? 0.001 : 10000 } : record)
    expect(next(slower).alternatives).toEqual(result.alternatives)
  })

  it('uses distinct alternative files rather than spending the budget on one file', () => {
    const extra = `${others[0]}:extra`
    const result = next([...history(), probe(others[0], extra, { sites: [0, 1, 2], at: 3 })])
    expect(result.alternatives).toHaveLength(4)
    const files = result.alternatives.map(({ test }) => result.status.tests.get(test)!.file)
    expect(new Set(files).size).toBe(4)
    expect(result.alternatives.some(({ test }) => test === extra)).toBe(true)
  })

  it('gives a valid alternative lead a whole-file confirmation before the cheaper loading file', () => {
    const records = [...history(), ...requested(), probe(others[0], others[0], { mode: 'planned', killed: [0], attempts: 1, at: 6 })]
    const result = next(records, 1)
    expect(result.status.detected.has(0)).toBe(false)
    expect(result.plan.whole[others[0]].some((job) => job.mutant === 0 && job.witnesses?.includes(others[0]))).toBe(true)
    const confirmed = inspect([...records, { type: 'whole', file: others[0], mutant: 0, verdict: 'failed', test: others[0], by: 'started', at: 7 } as SessionRecord])
    expect(confirmed.detected.get(0)).toBe(1)
  })

  it('falls back after an alternative lead is refuted by its whole-file pass', () => {
    const result = next([
      ...history(), ...requested(), probe(others[0], others[0], { mode: 'planned', killed: [0], attempts: 1, at: 6 }),
      { type: 'whole', file: others[0], mutant: 0, verdict: 'passed', by: 'started', at: 7 } as SessionRecord,
    ])
    expect(result.status.detected.has(0)).toBe(false)
    expect(result.plan.quiet).toBe(true)
    expect(result.plan.whole[loading].some((job) => job.mutant === 0 && job.quiet)).toBe(true)
  })

  it('does not replace an existing named witness with a new search', () => {
    expect(next(history(true)).alternatives).toEqual([])
  })

  it('does not infer an alternative file is safe to load from missing coverage', () => {
    const result = next(history(false, false))
    expect(result.alternatives).toEqual([])
    expect(result.plan.quiet).toBe(true)
  })
})

describe('the memory a run made with nothing else running may hold', () => {
  const quietJob = (records: SessionRecord[]) => next(records).plan.whole[loading]?.find((job) => job.mutant === 0 && job.quiet)

  it('is the machine\'s for a mutant whose run of the file timed out', () => {
    expect(quietJob([...history(), ...requested()])?.roomy).toBe(true)
  })

  it('is the usual limit for a mutant whose run of the file failed', () => {
    const failed = history().map((record) => (record.type === 'whole' ? { ...record, verdict: 'failed' } : record) as SessionRecord)
    const job = quietJob([...failed, ...requested()])
    expect(job).toBeDefined()
    expect(job?.roomy).toBeUndefined()
  })
})

describe('files that fail with no mutant on and no test to name', () => {
  const restless = '/project/restless.test.ts'
  const other = '/project/other.test.ts'
  const failure = (at: number, more: object = {}) =>
    ({ type: 'whole', file: restless, mutant: 0, verdict: 'failed', tests: [], by: 'copied after load', at, ...more }) as SessionRecord
  const records: SessionRecord[] = [
    ...[restless, other].map((file) => ({ type: 'file', file, tests: [file], staticSites: [], complete: true, at: 0 }) as SessionRecord),
    probe(restless),
    probe(other),
    // Both tests tried the mutant and passed with it.
    probe(restless, restless, { mode: 'planned', survived: [0], attempts: 1 }),
    probe(other, other, { mode: 'planned', survived: [0], attempts: 1 }),
    failure(2),
    failure(3, { alone: true }),
    failure(4, { alone: true, quiet: true }),
    { type: 'calm', file: restless, verdict: 'failed', tests: [], at: 5 } as SessionRecord,
  ]
  const plan = (more: SessionRecord[] = []) => planRound(inspect([...records, ...more]), new Uint8Array([0]), [restless, other], new Map(), [0], [0])

  it('plans no more runs there, whose failures count for nothing, and goes on to the other files', () => {
    expect([...inspect(records).restless]).toEqual([restless])
    const next = plan().plan
    expect(next.whole[restless]).toBeUndefined()
    expect(next.whole[other]?.map((job) => job.mutant)).toEqual([0])
  })

  it('leaves the round empty once the other files have passed, so that the run ends', () => {
    const { plan: next, workByFile } = plan([{ type: 'whole', file: other, mutant: 0, verdict: 'passed', by: 'copied after load', at: 6 } as SessionRecord])
    expect(next.whole).toEqual({})
    expect(workByFile.size).toBe(0)
  })
})

describe('files whose tests read a clock other than the process\'s', () => {
  const lead = probe(loading, loading, { mode: 'planned', killed: [0], attempts: 1, at: 3 })
  const records = [...history().filter((record) => record.type !== 'whole' && record.type !== 'pair'), lead]
  const job = (more: SessionRecord[]) => next([...records, ...more], 1).plan.whole[loading]?.find((planned) => planned.mutant === 0)

  it('have their runs made in copies made before they load, never in ones made while they load', () => {
    expect(job([])).toMatchObject({ early: true, loading: true })
    const clock = { type: 'early', file: loading, site: -1, clock: true, at: 4 } as SessionRecord
    expect(job([clock])).toMatchObject({ early: true, loading: false })
  })
})

describe('a test that, with its file to itself, does not reach the mutant it is given', () => {
  // As in excalidraw's `textWysiwyg.test.tsx`: a test failed with the mutant
  // next to other runs of its file, the file failed in it with the mutant on,
  // and tried again with the file to itself it passed without reaching the
  // mutant's code. Given that try round after round, the file was given up on.
  const file = '/project/canvas.test.ts'
  const records: SessionRecord[] = [
    { type: 'file', file, tests: [file], staticSites: [], complete: true, at: 0 } as SessionRecord,
    probe(file),
    probe(file, file, { mode: 'planned', sole: false, killed: [0], attempts: 3, at: 2 }),
    { type: 'whole', file, mutant: 0, verdict: 'failed', test: file, tests: [file], by: 'copied before a test', at: 3 } as SessionRecord,
  ]
  const unreached = probe(file, file, { mode: 'planned', sole: true, unreached: [0], attempts: 1, at: 4 })
  const plan = (more: SessionRecord[]) => planRound(inspect([...records, ...more]), new Uint8Array([0]), [file], new Map(), [0], [0]).plan

  it('is given the mutant once with the file to itself', () => {
    const first = plan([])
    expect(first.settling).toBe(true)
    expect(first.tests[file]?.mutants).toEqual([0])
  })

  it('is not given it again, and the file is run with nothing else running instead', () => {
    const next = plan([unreached])
    expect(next.tests).toEqual({})
    expect(next.quiet).toBe(true)
    expect(next.whole[file]?.some((job) => job.mutant === 0 && job.quiet)).toBe(true)
    const state = new Uint8Array(1)
    expect(headway(inspect([...records, unreached]), state).work).toBeGreaterThan(headway(inspect(records), state).work)
  })

  it('says, for a round that came to nothing, what the file was given and how it went', () => {
    const round = { plan: plan([]), round: 7, from: 3.5, to: 5 }
    const status = inspect([...records, unreached])
    expect(stalledRound(round, file, [...records, unreached], status.tests)).toEqual({
      round: 7,
      tries: [{ test: file, mutants: [0], ended: 'unreached 0' }],
      runs: [],
    })
    expect(stalledRound({ ...round, to: 4 }, file, [...records, unreached], status.tests).tries[0].ended).toBe('no word')
  })
})

describe('a run made with nothing else of its file running, while other files have work left', () => {
  // As es-toolkit's `deburr` loop, which timed out while its file loaded
  // and waited three rounds for the run that confirms it, until nothing
  // else was left.
  const busy = `${others[0]}:busy`
  const elsewhere = probe(others[0], busy, { sites: [1], covered: [1] })
  const plan = (records: SessionRecord[]) =>
    planRound(inspect(records), new Uint8Array([0, 0]), [loading, ...others], new Map(), [0, 1], [0, 0]).plan
  const kinds = (jobs: { calm?: boolean; quiet?: boolean; mutant: number }[] = []) =>
    jobs.map((job) => (job.calm ? 'calm' : job.quiet ? job.mutant : `beside ${job.mutant}`))

  it('goes beside them, one of the file at a time, with its runs with no mutant on', () => {
    const next = plan([...history(), ...requested(), elsewhere])
    expect(next.quiet).toBe(false)
    expect(next.tests[busy]?.mutants).toEqual([1])
    expect(kinds(next.whole[loading])).toEqual(['calm', 'calm', 0, 'calm'])
    expect(next.together).toEqual([loading])
  })

  it('waits while its file has other work in the round', () => {
    const next = plan([...history(), ...requested(), elsewhere, probe(loading, `${loading}:busy`, { sites: [1], covered: [1] })])
    expect(next.tests[`${loading}:busy`]?.mutants).toEqual([1])
    expect(next.whole[loading]).toBeUndefined()
    expect(next.together ?? []).toEqual([])
  })

  it('waits while a test is still to try the mutant with its file to itself', () => {
    const next = plan([...history(), elsewhere])
    expect(next.tests[busy]?.mutants).toEqual([1])
    expect(next.whole[loading]).toBeUndefined()
  })

  it('is planned as before once nothing else is left', () => {
    const done = probe(others[0], busy, { sites: [1], covered: [1], mode: 'planned', survived: [1], attempts: 1, at: 6 })
    const passed = others.map((file) => ({ type: 'whole', file, mutant: 1, verdict: 'passed', by: 'started', at: 7 }) as SessionRecord)
    const next = plan([...history(), ...requested(), elsewhere, done, ...passed])
    expect(next.quiet).toBe(true)
    expect(kinds(next.whole[loading])).toEqual(['calm', 'calm', 0, 'calm'])
  })
})

describe('runs of a file that failed in a different test each time', () => {
  const file = '/project/text.test.ts'
  const [t1, t2, t3] = ['t1', 't2', 't3']
  const records: SessionRecord[] = [
    { type: 'file', file, tests: [t1, t2, t3], staticSites: [], complete: true, at: 0 } as SessionRecord,
    ...[t1, t2, t3].map((id) => probe(file, id)),
    ...[t1, t2, t3].map((id) => probe(file, id, { mode: 'planned', survived: [0], attempts: 1, at: 2 })),
    ...[3, 4].map((at) => ({ type: 'pair', file, verdict: 'passed', met: true, at }) as SessionRecord),
    { type: 'whole', file, mutant: 0, verdict: 'timeout', test: t1, tests: [t1], by: 'copied before a test', at: 5 } as SessionRecord,
    { type: 'whole', file, mutant: 0, verdict: 'failed', test: t2, tests: [t2], alone: true, quiet: true, by: 'started', at: 6 } as SessionRecord,
  ]
  const plan = (more: SessionRecord[] = []) => planRound(inspect([...records, ...more]), new Uint8Array([0]), [file], new Map(), [0], [0]).plan

  it('get one more run with nothing else running', () => {
    const next = plan()
    expect(next.quiet).toBe(true)
    expect(next.whole[file]?.filter((job) => job.mutant === 0).map((job) => job.quiet)).toEqual([true])
  })

  it('are given no further run once that one failed in yet another test', () => {
    const third = { type: 'whole', file, mutant: 0, verdict: 'failed', test: t3, tests: [t3], alone: true, quiet: true, by: 'started', at: 7 } as SessionRecord
    expect(inspect([...records, third]).scattered.has(0)).toBe(true)
    expect(plan([third]).whole[file]).toBeUndefined()
  })
})

describe('a mutant back for its tests after every file a test led to failed with it', () => {
  // As in fast-check's `NoRegression.spec.ts`: two mutants loop in every test
  // of the file, its runs with them timed out and died naming no test, and
  // each round the first test to try them made every later one pass them over.
  const file = '/project/regression.test.ts'
  const other = '/project/other.test.ts'
  const [t1, t2, t3] = ['t1', 't2', 't3']
  const records: SessionRecord[] = [
    { type: 'file', file, tests: [t1, t2], staticSites: [], complete: true, at: 0 } as SessionRecord,
    { type: 'file', file: other, tests: [t3], staticSites: [], complete: true, at: 0 } as SessionRecord,
    probe(file, t1),
    probe(file, t2),
    probe(other, t3),
    probe(file, t1, { mode: 'planned', timedOut: [0], timeoutCauses: ['loop'], attempts: 2, at: 2 }),
  ]
  const failed: SessionRecord[] = [
    { type: 'whole', file, mutant: 0, verdict: 'timeout', knew: true, by: 'started', at: 3 } as SessionRecord,
    { type: 'whole', file, mutant: 0, verdict: 'failed', died: true, alone: true, quiet: true, knew: true, by: 'started', at: 4 } as SessionRecord,
  ]
  const plan = (more: SessionRecord[]) => planRound(inspect([...records, ...more]), new Uint8Array([0]), [file, other], new Map(), [0], [0]).plan

  it('is left open to the tests after one that fails or loops with it in a file already run', () => {
    const next = plan(failed)
    expect(Object.keys(next.tests).sort()).toEqual([t2, t3])
    expect(next.tryOn).toEqual({ 0: [file] })
  })

  it('is passed over as before where a run of the file is still to come', () => {
    expect(plan([]).tryOn).toEqual({})
  })
})

describe('failures of a run whose mutant changed nothing', () => {
  // As hono's "Time in seconds" did: the test failed in two runs of its file
  // with a mutant whose optional read never met null, one of them with
  // nothing else running. Those runs were the run without the mutant.
  const file = '/project/logger.test.ts'
  const failed = (at: number, inert: boolean, quiet: boolean) =>
    ({ type: 'whole', file, mutant: 0, verdict: 'failed', test: 't1', tests: ['t1'], alone: quiet, quiet, by: 'copied after load', ...(inert ? { inert: true } : {}), at }) as SessionRecord
  const base: SessionRecord[] = [{ type: 'file', file, tests: ['t1'], staticSites: [], complete: true, at: 0 } as SessionRecord]

  it('settle nothing', () => {
    const status = inspect([...base, failed(1, true, false), failed(2, true, true)])
    expect(status.detected.has(0)).toBe(false)
  })

  it('leave a run in which the mutant did change something to count as before', () => {
    const status = inspect([...base, failed(1, false, false), failed(2, false, true)])
    expect(status.detected.get(0)).toBeDefined()
  })
})

describe('a time-out beside other runs of a file that passes alone', () => {
  // As on tailwindcss's `canonicalize-candidates.test.ts` on an AMD runner:
  // a test of a second ran out of its five beside three other runs, busy all
  // the while, and took under one alone; its collector and the memory the
  // runs share made the difference, not anything one run did to another.
  const file = '/project/heavy.test.ts'
  const records = (outward?: boolean): SessionRecord[] => [
    { type: 'file', file, tests: ['t1'], staticSites: [], complete: true, at: 0 } as SessionRecord,
    { type: 'whole', file, mutant: 0, verdict: 'timeout', test: 't1', tests: ['t1'], overran: ['t1'], spent: { t1: [5200, 4990, 100] }, alone: false, by: 'copied before a test', ...(outward === undefined ? {} : { outward }), at: 1 } as SessionRecord,
    { type: 'whole', file, mutant: 0, verdict: 'passed', spent: { t1: [900, 880, 0] }, alone: true, quiet: true, by: 'started', ...(outward === undefined ? {} : { outward }), at: 2 } as SessionRecord,
  ]

  it('leaves the file side by side where no run of it reached outside its process', () => {
    expect([...inspect(records(false)).exclusive]).toEqual([])
  })

  it('gives the file away by processor time where a run wrote outside the session or started a process, or that was not counted', () => {
    expect([...inspect(records(true)).exclusive]).toEqual([file])
    expect([...inspect(records()).exclusive]).toEqual([file])
  })
})
