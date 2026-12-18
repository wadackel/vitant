import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { besideLeft, beyondLimit, drawSamples, escalate, headway, inspect, newWidening, planLeads, planRound, planSamples, runsInLine, type SessionRecord, stalledRound } from '../src/run.ts'
import { COPIES_LOST_FOR_GOOD } from '../src/session.ts'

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

describe('a file whose copies of one kind end by a signal', () => {
  // As freelens's, whose copies made before they load read the keychain on
  // macOS through libdispatch, which a copy cannot use. The lost runs are of
  // other mutants: a lost run of the mutant itself makes its next run plain.
  const lead = probe(loading, loading, { mode: 'planned', killed: [0], attempts: 1, at: 3 })
  const records = [...history().filter((record) => record.type !== 'whole' && record.type !== 'pair'), lead]
  const lostCopies = (count: number, lost = 'signal 11 after 120 beats', by = 'copied before load') =>
    Array.from({ length: count }, (_, i) => ({ type: 'plain', file: loading, mutant: i + 1, by, lost, at: 4 }) as SessionRecord)
  const job = (more: SessionRecord[]) => next([...records, ...more], 1).plan.whole[loading]?.find((planned) => planned.mutant === 0)
  beforeEach(() => planLeads({ leads: false, cloning: true }))
  afterEach(() => planLeads({ leads: false, cloning: false }))

  it('has its runs made in started workers where that kind would make them, once as many as the limit have', () => {
    expect(job(lostCopies(COPIES_LOST_FOR_GOOD - 1))).toMatchObject({ early: true, loading: false, plain: false })
    expect(job(lostCopies(COPIES_LOST_FOR_GOOD))).toMatchObject({ early: true, loading: false, plain: true })
    expect([...inspect([...records, ...lostCopies(COPIES_LOST_FOR_GOOD)]).lostForGood]).toEqual([`copied before load\n${loading}`])
  })

  it('counts no copy of another kind, nor one that ended otherwise', () => {
    expect(job(lostCopies(COPIES_LOST_FOR_GOOD, 'signal 11 after 120 beats', 'copied after load'))?.plain).toBe(false)
    for (const lost of ['still', 'late', 'exited 1 after 4 beats']) expect(job(lostCopies(COPIES_LOST_FOR_GOOD, lost))?.plain, lost).toBe(false)
  })

  it('takes no verdict from a copy of that kind, and takes one from another kind', () => {
    const passed = (mutant: number, by: string) => ({ type: 'whole', file: loading, mutant, verdict: 'passed', by, at: 5 }) as SessionRecord
    const status = inspect([...records, ...lostCopies(COPIES_LOST_FOR_GOOD), passed(7, 'copied before load'), passed(8, 'copied after load')])
    expect(status.plain.has(`7\n${loading}`)).toBe(true)
    expect(status.plain.has(`8\n${loading}`)).toBe(false)
  })
})

describe('mutants whose module begins after the file opened something a copy would share', () => {
  // As in homepage's widget files, where winston opens its log file as the
  // first logger is made, before the modules that make the others begin.
  const lead = probe(loading, loading, { mode: 'planned', killed: [0], attempts: 1, at: 3 })
  const records = [...history().filter((record) => record.type !== 'whole' && record.type !== 'pair'), lead]
  const job = (more: object[]) =>
    next([...records, ...more.map((fields) => ({ type: 'loading', file: loading, why: 'held', ms: 9, at: 4, ...fields }) as SessionRecord)], 1)
      .plan.whole[loading]?.find((planned) => planned.mutant === 0)

  it('have their runs copied at the last module begin before it where a copy could be made', () => {
    expect(job([{ fit: 7, fitMs: 5 }])).toMatchObject({ early: true, loading: true, from: 7, module: [0, 1] })
    // Whichever process said so last.
    expect(job([{ fit: 7 }, { fit: 3 }])?.from).toBe(3)
    expect(job([{ fit: 3 }, { fit: 7 }])?.from).toBe(3)
  })

  it('have them copied before the file loads where no module began fit for a copy', () => {
    const planned = job([{}])
    expect(planned).toMatchObject({ early: true, loading: false })
    expect(planned?.from).toBeUndefined()
  })

  it('have them copied before the file loads once that begin was refused for what the process held', () => {
    expect(job([{ fit: 7 }, { why: 'descriptors', fit: 3, from: true }])).toMatchObject({ early: true, loading: false })
  })

  it('have only the run of a mutant whose module ran before that begin copied before the file loads', () => {
    expect(job([{ fit: 7 }, { why: 'ran', mutants: [0] }])).toMatchObject({ early: true, loading: false })
    expect(job([{ fit: 7 }, { why: 'ran', mutants: [1] }])).toMatchObject({ early: true, loading: true, from: 7 })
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

  const calm = (together: boolean, failed: string[] = []) =>
    ({ type: 'calm', file, verdict: failed.length > 0 ? 'failed' : 'passed', tests: failed, together, at: 6 }) as SessionRecord
  const kinds = (more: SessionRecord[] = []) => plan(more).whole[file]?.map((job) => (job.calm ? 'calm' : job.mutant))

  it('have runs with no mutant on around the first such run', () => {
    expect(planRound(inspect(records.slice(0, -1)), new Uint8Array([0]), [file], new Map(), [0], [0]).plan.whole[file]?.map((job) => (job.calm ? 'calm' : job.mutant)))
      .toEqual(['calm', 'calm', 0, 'calm'])
  })

  it('make none before it where the first such round made them, and one after it', () => {
    expect(kinds([calm(true), calm(true), calm(true)])).toEqual([0, 'calm'])
    expect(kinds([calm(true), calm(true)])).toEqual([0, 'calm'])
    expect(kinds([calm(true)])).toEqual(['calm', 0, 'calm'])
  })

  it('count none that failed, nor one made otherwise alone than the run to come', () => {
    expect(kinds()).toEqual(['calm', 'calm', 0, 'calm'])
    expect(kinds([calm(false), calm(false), calm(false)])).toEqual(['calm', 'calm', 0, 'calm'])
    expect(kinds([calm(true), calm(true, [t3]), calm(true, [t3])])).toEqual(['calm', 0, 'calm'])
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

describe('a file copies of which waited for another process', () => {
  // As mikro-orm's `EntityManager.sqlite.test.ts`: its setup holds each test
  // file with a lock file, and copies waited for another process's.
  const file = '/project/locked.test.ts'
  const other = '/project/other.test.ts'
  const records: SessionRecord[] = [
    { type: 'file', file, tests: ['t1'], staticSites: [], complete: true, at: 0 } as SessionRecord,
    { type: 'whole', file, mutant: 0, verdict: 'failed', test: 't1', tests: ['t1'], alone: false, by: 'copied before load', at: 1 } as SessionRecord,
    { type: 'whole', file, mutant: 1, verdict: 'passed', alone: false, by: 'copied before load', at: 2 } as SessionRecord,
  ]
  const polling = [3, 4].map((at) => ({ type: 'polling', file, at }) as SessionRecord)

  it('has its runs made one after another once two copies did', () => {
    expect(runsInLine(inspect([...records, ...polling]), { whole: {} }, file)).toBe(true)
    expect(runsInLine(inspect([...records, ...polling]), { whole: {} }, other)).toBe(false)
    expect(runsInLine(inspect([...records, polling[0]]), { whole: {} }, file)).toBe(false)
    expect(runsInLine(inspect(records), { whole: {} }, file)).toBe(false)
  })

  it('is judged as before, and not given away as one whose runs got in each other\'s way', () => {
    const status = inspect([...records, ...polling])
    expect([...status.exclusive]).toEqual([])
    expect(status.detected.get(0)).toEqual(inspect(records).detected.get(0))
    expect(status.detected.has(1)).toBe(false)
  })
})

describe('without --strict, a mutant a worker was stopped on while a test tried it', () => {
  // As in h3's `cookies.test.ts`: one test looped with the mutant next to
  // other runs of its file, and a worker trying it in another test, one still
  // to say what it reaches, was stopped. Held back for the first test to try
  // it alone, the mutant was pending again each round, and the other test was
  // stopped on it each round until the file was given up on.
  const file = '/project/chunks.test.ts'
  const records: SessionRecord[] = [
    probe(file, 'looped'),
    probe(file, 'looped', { mode: 'planned', sole: false, timedOut: [0], timeoutCauses: ['loop'], attempts: 1, at: 2 }),
  ]
  const stop = (more: object = {}) => ({ type: 'stall', id: 'stopped', mutant: 0, cold: false, whole: false, by: 'cpu', at: 3, ...more }) as SessionRecord

  it('is held back for the test that looped with it while no worker has been stopped on it', () => {
    expect(besideLeft(inspect(records), 0)).toEqual(['looped'])
  })

  it('is not once a worker was stopped with it on, though the test it tried has no record', () => {
    expect(besideLeft(inspect([...records, stop()]), 0)).toEqual([])
  })

  it('is not once a worker died with it on', () => {
    expect(besideLeft(inspect([...records, { type: 'died', mutant: 0, at: 3 } as SessionRecord]), 0)).toEqual([])
  })

  it('is held back as before where the stop said nothing of the mutant', () => {
    expect(besideLeft(inspect([...records, stop({ cold: true })]), 0)).toEqual(['looped'])
  })
})

describe('with a limit on the files a mutant is run against, a sample held back by a mutant that may still pass the nearest file', () => {
  // Mutants 1 to 8 passed `near`, the nearest file, and one of them is drawn
  // to be run against `far` as well, unless mutant 0, first by key, may
  // still come to pass `near` and be the one drawn.
  const near = '/p/a.test.ts'
  const far = '/p/b.test.ts'
  const ids = [...Array(9).keys()]
  const MUTANT_KILLED = 1
  const records: SessionRecord[] = [
    ...[near, far].map((file) => ({ type: 'file', file, tests: [file], staticSites: [], complete: true, at: 0 }) as SessionRecord),
    ...[near, far].map((file) => probe(file, file, { sites: ids, covered: ids, at: 1 })),
    probe(near, near, { mode: 'planned', survived: ids.slice(1), attempts: 8, at: 2 }),
    probe(far, far, { mode: 'planned', survived: ids, attempts: 9, at: 2 }),
    ...ids.slice(1).map((mutant) => ({ type: 'whole', file: near, mutant, verdict: 'passed', by: 'copied after load', at: 3 }) as SessionRecord),
  ]
  const restless = { type: 'calm', file: near, verdict: 'failed', tests: [], at: 4 } as SessionRecord
  /** A lead of `near`'s test with mutant 0, its trial still to be made. */
  const lead = [
    probe(near, near, { mode: 'planned', killed: [0], attempts: 1, at: 2 }),
    { type: 'apart', file: near, test: near, verdict: 'passed', at: 2 } as SessionRecord,
  ]
  const trial = probe(near, near, { mode: 'planned', baseline: 'skip', copied: true, sole: true, killed: [0], attempts: 1, at: 3 })
  const tried = probe(near, near, { mode: 'planned', survived: [0], attempts: 1, at: 2 })
  const drawn = (more: SessionRecord[], state = 0) => {
    planSamples(ids.map((id) => String(id).padStart(2, '0')))
    const { plan } = planRound(inspect([...records, ...more]), new Uint8Array([state, ...ids.slice(1).map(() => 0)]), [near, far], new Map(), ids, ids.map(() => 0))
    return (plan.whole[far] ?? []).map((job) => job.mutant)
  }
  beforeEach(() => planLeads({ leads: true, cloning: true, confirm: 1 }))
  afterEach(() => {
    planLeads({ leads: false, cloning: false })
    planSamples([])
  })

  it('waits while that mutant is pending a run of the nearest file', () => {
    expect(drawn([tried])).toEqual([])
  })

  it('does not wait for one whose nearest file runs no more, failing with no mutant on', () => {
    expect(drawn([tried, restless])).toEqual([1])
  })

  it('waits while a failure of that mutant is still to be settled, by its trial or a run of its file', () => {
    expect(drawn(lead, MUTANT_KILLED)).toEqual([])
  })

  it('does not wait for a failure nothing is left to settle, the file of its lead running no more', () => {
    expect(drawn([...lead, restless], MUTANT_KILLED)).toEqual([1])
  })

  it('does not wait for a mutant led', () => {
    expect(drawn([...lead, trial], MUTANT_KILLED)).toEqual([1])
  })
})

describe('with a limit on the files a mutant is run against, the files beyond it it is run against all the same', () => {
  const files = ['/p/a.test.ts', '/p/b.test.ts', '/p/c.test.ts', '/p/d.test.ts', '/p/e.test.ts']
  const mutant = (id: number, more: Partial<Parameters<typeof beyondLimit>[1]> = {}) =>
    ({ id, source: 0, loading: false, ranked: files, within: new Set(files.slice(0, 1)), passedWithin: true, ...more })
  const failure = (inert = 0) => ({ failed: 1, timedOut: 0, died: 0, inert, passed: 0 })
  const pass = { failed: 0, timedOut: 0, died: 0, inert: 0, passed: 1 }
  const runs = (whole: [string, ReturnType<typeof failure>][], led: [number, string[]][] = []) =>
    ({ whole: new Map(whole), led: new Map(led.map(([mutant, tests]) => [mutant, new Set(tests)])), fileOf: (test: string) => test.split(' > ')[0] })
  /** Keys in the order of the ids. */
  const inOrder = Array.from({ length: 2000 }, (_, id) => String(id).padStart(6, '0'))
  const none = new Map<number, number[]>()

  it('are every file for a load-time mutant whose module three files or fewer load, before any has passed', () => {
    const state = newWidening(inOrder)
    const few = files.slice(0, 3)
    expect(beyondLimit(state, mutant(0, { loading: true, ranked: few, passedWithin: false }))).toEqual(few.slice(1))
    expect(state.why.get(0)).toBe('few')
    expect(beyondLimit(state, mutant(1, { loading: true, passedWithin: false }))).toEqual([])
    expect(beyondLimit(state, mutant(2, { ranked: few, passedWithin: false }))).toEqual([])
  })

  it('are, for one more of them, the file the most others of its source failed in once the nearest passed, ties by path', () => {
    const state = newWidening(inOrder)
    const failedLoading = new Map([[files[4], 2], [files[2], 3], [files[3], 3]])
    expect(beyondLimit(state, mutant(0, { loading: true, passedWithin: false, failedLoading }))).toEqual([])
    expect(beyondLimit(state, mutant(0, { loading: true, failedLoading }))).toEqual([files[2]])
    expect(beyondLimit(state, mutant(0, { loading: true, failedLoading: new Map([...failedLoading].reverse()) }))).toEqual([files[2]])
    expect(state.why.get(0)).toBe('affinity')
    // A file within the limit is not one to add.
    expect(beyondLimit(state, mutant(1, { loading: true, within: new Set(files.slice(0, 3)), failedLoading }))).toEqual([files[3]])
    expect(beyondLimit(state, mutant(2, { loading: true }))).toEqual([])
    expect(drawSamples(state, none)).toEqual([])
  })

  it('are every file for the first of a source file\'s mutants that passed the nearest, one for every eight, up to eight', () => {
    const state = newWidening(inOrder)
    const seen = (ids: number[], source = 0) => {
      for (const id of ids) {
        // A mutant still to pass the nearest is not counted, and one seen again in a later round counts once.
        beyondLimit(state, mutant(1000 + id, { source, passedWithin: false }))
        expect(beyondLimit(state, mutant(id, { source }))).toEqual([])
        beyondLimit(state, mutant(id, { source }))
      }
      return drawSamples(state, none)
    }
    expect(seen([...Array(7).keys()])).toEqual([])
    expect(seen([7, 8, 9])).toEqual([0])
    expect(seen(Array.from({ length: 100 }, (_, i) => 10 + i))).toEqual([1, 2, 3, 4, 5, 6, 7])
    // Another source file draws its own.
    expect(seen(Array.from({ length: 8 }, (_, i) => 200 + i), 1)).toEqual([200])
    // A sampled mutant stays so in the rounds after, before it has passed the nearest too.
    expect(beyondLimit(state, mutant(3, { passedWithin: false }))).toEqual(files.slice(1))
    expect(state.why.get(3)).toBe('sampled')
  })

  it('are the same mutants whichever order and rounds the mutants passed the nearest in', () => {
    // Keys in the reverse order of the ids: mutant 15 comes first.
    const keys = Array.from({ length: 16 }, (_, id) => String(15 - id).padStart(2, '0'))
    const drawn = (rounds: number[][]) => {
      const state = newWidening(keys)
      return rounds.flatMap((round, index) => {
        for (const id of round) beyondLimit(state, mutant(id))
        return drawSamples(state, new Map([[0, rounds.slice(index + 1).flat()]]))
      }).sort((a, b) => a - b)
    }
    const ids = [...Array(16).keys()]
    expect(drawn([ids])).toEqual([14, 15])
    // Two of sixteen, and one of the first eight, which may not be one of the two while 15 may still pass.
    expect(drawn([ids.slice(0, 8), ids.slice(8)])).toEqual([14, 15])
    expect(drawn([ids.slice(8), ids.slice(0, 8)])).toEqual([14, 15])
    expect(drawn([ids.slice(4, 12), ids.slice(12), ids.slice(0, 4)])).toEqual([14, 15])
    // A mutant that may still pass and then does not, detected, holds back no other.
    const state = newWidening(keys)
    for (const id of ids.slice(0, 15)) beyondLimit(state, mutant(id))
    expect(drawSamples(state, new Map([[0, [15]]]))).toEqual([])
    expect(drawSamples(state, none)).toEqual([14])
    // One that passed and has a failure still to settle, given among those that may still pass as well, counts once.
    const twice = newWidening(keys)
    for (const id of ids) beyondLimit(twice, mutant(id))
    expect(drawSamples(twice, new Map([[0, [15]]]))).toEqual([15, 14])
  })

  it('are every file for every mutant of a source once a sampled one failed a file beyond the nearest', () => {
    const state = newWidening(inOrder)
    for (let id = 0; id < 8; id++) beyondLimit(state, mutant(id))
    expect(drawSamples(state, none)).toEqual([0])
    const sourceOf = [0, 0, 0, 0, 0, 0, 0, 0, 1]
    // A failure of a mutant that was not sampled, or one that changed nothing, says nothing of the nearest.
    escalate(state, runs([['3\n' + files[2], failure()], ['0\n' + files[2], failure(1)], ['0\n' + files[3], pass]]), sourceOf)
    expect(state.escalated.size).toBe(0)
    expect(beyondLimit(state, mutant(3))).toEqual([])
    escalate(state, runs([['0\n' + files[3], failure()]]), sourceOf)
    expect([...state.escalated]).toEqual([[0, 0]])
    expect(beyondLimit(state, mutant(3))).toEqual(files.slice(1))
    expect(beyondLimit(state, mutant(20, { loading: true, passedWithin: false }))).toEqual(files.slice(1))
    expect(state.why.get(20)).toBe('escalated')
    expect(beyondLimit(state, mutant(8, { source: 1 }))).toEqual([])
  })

  // Drawn after a test that cannot run twice led it, the mutant has no run of that file to fail.
  it('are every file for every mutant of a source once a sampled one was led by a test of a file it has not passed', () => {
    const state = newWidening(inOrder)
    for (let id = 0; id < 8; id++) beyondLimit(state, mutant(id))
    expect(drawSamples(state, none)).toEqual([0])
    const sourceOf = [0, 0, 0, 0, 0, 0, 0, 0]
    escalate(state, runs([['0\n' + files[0], pass]], [[0, [`${files[0]} > near`]], [3, [`${files[2]} > far`]]]), sourceOf)
    expect(state.escalated.size).toBe(0)
    escalate(state, runs([['0\n' + files[0], pass]], [[0, [`${files[0]} > near`, `${files[2]} > far`]]]), sourceOf)
    expect([...state.escalated]).toEqual([[0, 0]])
  })
})

describe('without --strict, a lead a test gave with its file to itself', () => {
  // As solid's "swap backward edge" with `reactive` mutant 995: the test
  // failed with the mutant in a worker that had tried others before it, and
  // passed again without it, with no other run of its file under way. With
  // the mutant on from its start in a copy that tried nothing, it passes,
  // and so does the suite with the mutant written in.
  const file = '/project/edge.test.ts'
  const MUTANT_KILLED = 1
  const records: SessionRecord[] = [
    { type: 'file', file, tests: ['before', 'edge'], staticSites: [], complete: true, at: 0 } as SessionRecord,
    probe(file, 'before'),
    probe(file, 'edge'),
    probe(file, 'edge', { mode: 'planned', sole: true, killed: [0], attempts: 1, at: 2 }),
  ]
  const trial = (verdict: 'failed' | 'passed', apart: 'failed' | 'passed' = 'passed'): SessionRecord[] => [
    { type: 'apart', file, test: 'edge', verdict: apart, at: 3 } as SessionRecord,
    probe(file, 'edge', {
      mode: 'planned', baseline: 'skip', copied: true, sole: false, attempts: 1, at: 4,
      killed: verdict === 'failed' ? [0] : [], survived: verdict === 'passed' ? [0] : [],
    }),
  ]
  const next = (more: SessionRecord[]) => {
    const status = inspect([...records, ...more])
    return { status, plan: planRound(status, new Uint8Array([MUTANT_KILLED]), [file], new Map(), [0], [0]).plan }
  }
  beforeEach(() => planLeads({ leads: true, cloning: true }))
  afterEach(() => planLeads({ leads: false, cloning: false }))

  it('waits for its trial before it counts, with no run of the file meanwhile', () => {
    const { status, plan } = next([])
    expect(status.led.has(0)).toBe(false)
    expect([...status.awaiting.get(0)!]).toEqual(['edge'])
    expect(plan.whole[file].map((job) => [job.mutant, job.trial, job.checksLead])).toEqual([[0, 'edge', true]])
  })

  it('has its trial in a copy made before the test, the process that made it running the test with no mutant on', () => {
    const { plan } = next([])
    expect(plan.whole[file].map((job) => [job.mutant, job.before, job.early])).toEqual([[0, 'edge', false]])
  })

  it('has its trial go through the tests before it, with a copy of its own with no mutant on, where no copy was made before the test', () => {
    for (const walk of [{ type: 'walk', file, why: 'wrote' }, { type: 'walk', file, mutant: 0, why: 'held' }]) {
      const { plan } = next([{ ...walk, at: 3 } as SessionRecord])
      expect(plan.whole[file].map((job) => [job.mutant, job.trial, job.before])).toEqual([[-1, 'edge', undefined], [0, 'edge', undefined]])
    }
  })

  it('has its trial beside the file\'s other runs and tries, not with the file to itself', () => {
    const { status, plan } = next([])
    expect(runsInLine(status, plan, file)).toBe(false)
    expect(plan.whole[file].every((job) => !job.early)).toBe(true)
  })

  it('has its trial in a copy made before the file loads where loading leaves something open', () => {
    // As h3's test files that hold a server open once they have loaded.
    const { status, plan } = next([{ type: 'early', file, site: -1, at: 1 } as SessionRecord])
    expect(status.sharing.has(file)).toBe(true)
    expect(plan.whole[file].map((job) => [job.mutant, job.trial, job.early])).toEqual([[-1, 'edge', true], [0, 'edge', true]])
  })

  // As lobehub's PGlite files, which end loading in the middle of a read: a
  // later test finds it over, and a whole run of the file is copied there.
  const settling = { type: 'early', file, site: -1, settles: true, at: 1 } as SessionRecord

  it('has its trial in a copy made before the test where what loading left open is over by a later test', () => {
    const { status, plan } = next([settling])
    expect(status.sharing.has(file)).toBe(true)
    expect(status.sharingForGood.has(file)).toBe(false)
    expect(plan.whole[file].map((job) => [job.mutant, job.trial, job.before, job.early])).toEqual([[0, 'edge', 'edge', false]])
  })

  it('has its trial in a copy made before the file loads where the test is the first, which has no such point', () => {
    const { plan } = next([settling, probe(file, 'before', { mode: 'planned', sole: true, killed: [0], attempts: 1, at: 2 })])
    expect(plan.whole[file].filter((job) => job.trial === 'before').map((job) => [job.mutant, job.before, job.early])).toEqual([[-1, undefined, true], [0, undefined, true]])
  })

  it('has its trial in a copy made before the file loads where a copy before the test was refused or what loading left lasts', () => {
    for (const more of [
      [settling, { type: 'walk', file, mutant: 0, why: 'held', at: 3 }],
      [settling, { type: 'walk', file, why: 'wrote', at: 3 }],
      [settling, { type: 'early', file, site: -1, threads: true, at: 2 }],
    ] as SessionRecord[][]) {
      const { plan } = next(more)
      expect(plan.whole[file].map((job) => [job.mutant, job.trial, job.before, job.early])).toEqual([[-1, 'edge', undefined, true], [0, 'edge', undefined, true]])
    }
  })

  it('counts once the test fails with the mutant in that copy and passes without it in another', () => {
    const { status, plan } = next(trial('failed'))
    expect(status.led.get(0)).toEqual(new Set(['edge']))
    expect(status.awaiting.has(0)).toBe(false)
    expect(plan.whole[file]).toBeUndefined()
    const state = new Uint8Array([MUTANT_KILLED])
    expect(headway(status, state).work).toBeGreaterThan(headway(inspect(records), state).work)
  })

  it('is refuted by a trial the test passes: it neither counts nor vouches for a failure of its file', () => {
    const { status, plan } = next(trial('passed'))
    expect(status.led.has(0)).toBe(false)
    expect(status.awaiting.has(0)).toBe(false)
    expect(status.witnesses.get(0)?.has('edge') ?? false).toBe(false)
    expect(plan.whole[file].map((job) => [job.mutant, job.trial, job.witnesses])).toEqual([[0, undefined, []]])
  })

  it('does not take the test\'s other leads down with it once its file passes with the mutant', () => {
    const records2 = [
      ...records,
      probe(file, 'edge', { mode: 'planned', sole: true, killed: [1], attempts: 1, at: 2 }),
      ...trial('passed'),
      { type: 'whole', file, mutant: 0, verdict: 'passed', by: 'copied after load', at: 5 } as SessionRecord,
    ]
    const status = inspect(records2)
    expect(status.refuted.has('edge')).toBe(false)
    expect([...status.awaiting.get(1)!]).toEqual(['edge'])
    // With `--strict` a copy's pass changes nothing: the file's pass refutes the test.
    planLeads({ leads: false, cloning: true })
    expect(inspect(records2).refuted.has('edge')).toBe(true)
  })

  it('goes to a run of its file, as with --strict, where its test fails in a copy with no mutant on', () => {
    const { status, plan } = next(trial('failed', 'failed'))
    expect(status.led.has(0)).toBe(false)
    expect(status.awaiting.has(0)).toBe(false)
    expect(plan.whole[file].map((job) => [job.mutant, job.trial, job.witnesses])).toEqual([[0, undefined, ['edge']]])
  })

  it('goes to a run of its file where no copy can be made', () => {
    planLeads({ leads: true, cloning: false })
    const { status, plan } = next([])
    expect(status.led.has(0)).toBe(false)
    expect(status.awaiting.has(0)).toBe(false)
    expect(plan.whole[file].map((job) => [job.mutant, job.trial, job.witnesses])).toEqual([[0, undefined, ['edge']]])
  })
})

describe('a mutant held as detected while files a test led to are still to be run', () => {
  // As in freelens's `utils`: tests of twelve files failed with a mutant next
  // to other runs of their files, and the files were run one a round, each
  // round waiting on its slowest run, eleven of them after the first passed.
  const files = Array.from({ length: 4 }, (_, i) => `/project/lead-${i}.test.ts`)
  const records: SessionRecord[] = [
    ...files.map((file) => ({ type: 'file', file, tests: [file], staticSites: [], complete: true, at: 0 }) as SessionRecord),
    ...files.map((file) => probe(file)),
    ...files.map((file) => probe(file, file, { mode: 'planned', sole: false, suspected: [0], unverified: [0], attempts: 2, at: 2 })),
  ]
  const run = (file: string, verdict: 'passed' | 'failed', at: number) =>
    ({ type: 'whole', file, mutant: 0, verdict, test: file, by: 'copied after load', at }) as SessionRecord
  const planned = (more: SessionRecord[]) => {
    const { plan } = planRound(inspect([...records, ...more]), new Uint8Array([1]), files, new Map(), [0], [0])
    return Object.keys(plan.whole).filter((file) => plan.whole[file].some((job) => job.mutant === 0))
  }

  it('has them run one at a time while none has passed, since one that fails settles it', () => {
    expect(planned([])).toEqual([files[0]])
  })

  it('has more of them run at once after one passed', () => {
    expect(planned([run(files[0], 'passed', 3), run(files[1], 'passed', 4)])).toEqual([files[2], files[3]])
  })

  it('has one run at a time again while a run that failed is still to be settled', () => {
    expect(planned([run(files[0], 'passed', 3), run(files[1], 'passed', 4), run(files[2], 'failed', 5)])).toHaveLength(1)
  })
})

describe('a file whose first pass stopped part-way', () => {
  // As tailwindcss's `canonicalize-candidates.test.ts`: the worker of the
  // first round stopped for its memory at a test late in the file, and the
  // tests after it had no unmutated run. Every process of the next round that
  // went through the tests before its own reached that memory at that test.
  const file = '/project/heavy.test.ts'
  const records: SessionRecord[] = [probe(file, 'early'), probe(file, 'late', { stop: 'memory' })]
  const planned = (leads: boolean) => {
    planLeads({ leads, cloning: true })
    try {
      return planRound(inspect(records), new Uint8Array([0]), [file], new Map(), [0], [0]).plan
    } finally {
      planLeads({ leads: false, cloning: false })
    }
  }

  it('has the tests left without that run probed, in order, by one process of the file, and its tries made by others that go through no test they do not drive', () => {
    for (const leads of [false, true]) {
      const plan = planned(leads)
      expect(plan.probe[file]).toEqual(['early', 'late'])
      expect(plan.measure).toEqual([file])
      expect(Object.keys(plan.tests)).toContain('early')
      expect(plan.replay).not.toContain(file)
    }
  })
})

describe('with a limit on the files a mutant is run against, a mutant that passed its nearest file, where a test of a farther file cannot run twice', () => {
  // As mikro-orm's `batch-update-relation-only-pk.sqlite.test.ts`: the test
  // was found unable to run twice in its first try, of another mutant, and
  // tried nothing more; its file was beyond the limit, and the suite fails
  // in it with the mutant. `fixtures/basic/test/stamp.once.test.ts` keeps it.
  const wide = '/project/stamp.wide.test.ts'
  const once = '/project/stamp.once.test.ts'
  const records: SessionRecord[] = [
    { type: 'file', file: wide, tests: ['wide'], staticSites: [], complete: true, at: 0 } as SessionRecord,
    { type: 'file', file: once, tests: ['once'], staticSites: [], complete: true, at: 0 } as SessionRecord,
    probe(wide, 'wide', { sites: [0, 1, 2], covered: [0] }),
    probe(once, 'once', { sites: [0], covered: [0], nonRepeatable: true }),
    probe(wide, 'wide', { mode: 'planned', sole: true, survived: [0], attempts: 1, at: 2 }),
    { type: 'whole', file: wide, mutant: 0, verdict: 'passed', by: 'copied after load', at: 3 } as SessionRecord,
  ]
  const trial = (verdict: 'failed' | 'passed'): SessionRecord[] => [
    { type: 'apart', file: once, test: 'once', verdict: 'passed', at: 4 } as SessionRecord,
    probe(once, 'once', {
      mode: 'planned', baseline: 'skip', copied: true, sole: true, attempts: 1, at: 5,
      killed: verdict === 'failed' ? [0] : [], survived: verdict === 'passed' ? [0] : [],
    }),
  ]
  // Mutants 1 and 2, at the other sites the nearest file reaches, are settled.
  const next = (more: SessionRecord[], taken = true) => {
    const status = inspect([...records, ...more])
    const state = new Uint8Array([taken && status.led.has(0) ? 1 : 0, 1, 1])
    return { status, plan: planRound(status, state, [wide, once], new Map(), [0, 1, 2], [0, 0, 0]).plan }
  }
  beforeEach(() => planLeads({ leads: true, cloning: true, confirm: 1 }))
  afterEach(() => planLeads({ leads: false, cloning: false }))

  it('gives that test its one run with the mutant in a copy, with the file to itself, after a copy with no mutant', () => {
    const { plan } = next([])
    expect(plan.settling).toBe(true)
    expect(plan.whole[wide]).toBeUndefined()
    expect(plan.whole[once].map((job) => [job.mutant, job.trial, job.checksLead])).toEqual([[-1, 'once', undefined], [0, 'once', undefined]])
    // Both copied before the test by a process that ran the tests before it.
    expect(plan.whole[once].map((job) => job.before)).toEqual(['once', 'once'])
  })

  it('makes those copies go through the tests before the test themselves where a copy before it was refused', () => {
    expect(next([{ type: 'walk', file: once, why: 'wrote', at: 4 } as SessionRecord]).plan.whole[once].map((job) => job.before)).toEqual([undefined, undefined])
    // Refused for the mutant alone, the copy with no mutant on is still made before the test.
    expect(next([{ type: 'walk', file: once, mutant: 0, why: 'held', at: 4 } as SessionRecord]).plan.whole[once].map((job) => [job.mutant, job.before])).toEqual([
      [-1, 'once'],
      [0, undefined],
    ])
  })

  it('counts a failure there as a lead the test gave with its file to itself', () => {
    const { status, plan } = next(trial('failed'))
    expect(status.led.get(0)).toEqual(new Set(['once']))
    expect(plan.whole[once]).toBeUndefined()
  })

  it('asks no more of the test once it passed there', () => {
    const { status, plan } = next(trial('passed'))
    expect(status.led.has(0)).toBe(false)
    expect(plan.whole[once]).toBeUndefined()
  })

  it('is not asked of a test whose probes saw no value change, its run having drawn from Math.random', () => {
    const drawn = records.map((record) => (record.type === 'test' && record.id === 'once' ? { ...record, drew: true } : record))
    const status = inspect(drawn)
    const plan = planRound(status, new Uint8Array([0, 1, 1]), [wide, once], new Map(), [0, 1, 2], [0, 0, 0]).plan
    expect(plan.whole[once]).toBeUndefined()
  })

  it('is not asked of a test that tried the mutant before it was found unable to run twice', () => {
    const { plan } = next([probe(once, 'once', { mode: 'planned', sole: false, survived: [0], attempts: 1, at: 4 })])
    expect(plan.whole[once]).toBeUndefined()
  })

  it('sends the file to a run with the mutant once the test fails there, where no lead is taken at its word', () => {
    planLeads({ leads: false, cloning: true, confirm: 1 })
    expect(next([]).plan.whole[once].map((job) => [job.mutant, job.trial])).toEqual([[-1, 'once'], [0, 'once']])
    const { status, plan } = next(trial('failed'), false)
    expect([...status.suspects.get(0)!]).toEqual([once])
    expect(plan.whole[once].map((job) => [job.mutant, job.trial])).toEqual([[0, undefined]])
  })

  it('is not asked of the test without a limit, where the file is run whole', () => {
    planLeads({ leads: false, cloning: true })
    const { plan } = next([])
    expect(plan.whole[once].map((job) => [job.mutant, job.trial])).toEqual([[0, undefined]])
  })
})

describe('a mutant whose code a test file runs as it loads, and its tests reach', () => {
  // As element-plus mounts a table in a describe body: every test of the
  // file runs with what the mutant did there, which a test trying it once
  // the file has loaded without it does not show.
  const near = '/p/near.test.ts'
  const far = '/p/far.test.ts'
  const wide = '/p/wide.test.ts'
  const file = (name: string, loads: boolean): SessionRecord =>
    ({ type: 'file', file: name, tests: [name], staticSites: loads ? [0] : [], staticMutants: loads ? [0] : [], complete: true, at: 0 }) as SessionRecord
  const records = (more: SessionRecord[] = []): SessionRecord[] => [
    file(near, true),
    file(far, true),
    probe(near, near, { sites: [0, 1], baselineMs: 10 }),
    probe(far, far, { sites: [0], baselineMs: 20 }),
    ...more,
  ]
  const next = (more: SessionRecord[] = [], files = [near, far]) => {
    const status = inspect(records(more))
    return planRound(status, new Uint8Array([0, 0]), files, new Map(), [0, 1], [0, 0]).plan
  }
  const tried = (plan: ReturnType<typeof next>) => Object.entries(plan.tests).filter(([, entry]) => entry.mutants?.includes(0)).map(([id]) => id)
  const runs = (plan: ReturnType<typeof next>) => Object.entries(plan.whole).flatMap(([name, jobs]) => jobs.filter((job) => job.mutant === 0).map(() => name))
  afterEach(() => planLeads({ leads: false, cloning: false }))

  it('is not tried by those tests, and is run against the nearest such file alone first', () => {
    const plan = next()
    expect(tried(plan)).toEqual([])
    expect(runs(plan)).toEqual([near])
  })

  it('is run against the other files once that file has passed with it', () => {
    const plan = next([{ type: 'whole', file: near, mutant: 0, verdict: 'passed', by: 'copied after load', at: 2 } as SessionRecord])
    expect(runs(plan)).toEqual([far])
  })

  it('is tried by those tests once a run of the file failed with it, settling nothing, and one with nothing else running did too', () => {
    const failed = (at: number, quiet = false) => ({ type: 'whole', file: near, mutant: 0, verdict: 'failed', by: 'copied after load', quiet, at }) as SessionRecord
    expect(tried(next([failed(2), failed(3, true)]))).toEqual([near])
  })

  it('is not tried by them once the file has loaded, before the record that names what ran then', () => {
    const status = inspect([
      ...[near, far].map((name) => ({ type: 'file', file: name, tests: [name], complete: false, at: 0 }) as SessionRecord),
      { type: 'statics', file: near, sites: [0], at: 0 } as SessionRecord,
      probe(near, near, { sites: [0, 1] }),
      probe(far, far, { sites: [0], baselineMs: 20 }),
    ])
    const plan = planRound(status, new Uint8Array([0, 0]), [near, far], new Map(), [0, 1], [0, 0]).plan
    expect(tried(plan)).toEqual([far])
  })

  it('is tried by a file that reaches it only in its tests', () => {
    const plan = next([file(wide, false), probe(wide, wide, { sites: [0] })], [near, far, wide])
    expect(tried(plan)).toEqual([wide])
    expect(runs(plan)).toEqual([])
  })

  it('is not tried, with a limit, in any of three files known only by their sites to load it', () => {
    planLeads({ leads: true, cloning: true, confirm: 1 })
    const loaders = ['/p/a.test.ts', '/p/b.test.ts', '/p/c.test.ts']
    const status = inspect([
      ...loaders.map((name) => ({ type: 'file', file: name, tests: [name], complete: false, at: 0 }) as SessionRecord),
      ...loaders.map((name) => ({ type: 'statics', file: name, sites: [0], at: 0 }) as SessionRecord),
      ...loaders.map((name, index) => probe(name, name, { sites: index === 0 ? [0, 1] : [0] })),
    ])
    const plan = planRound(status, new Uint8Array([0, 0]), loaders, new Map(), [0, 1], [0, 0]).plan
    expect(tried(plan)).toEqual([])
  })

  it('is tried, with a limit, in a file beyond it, and not in the one within it', () => {
    planLeads({ leads: true, cloning: true, confirm: 1 })
    const loaders = ['/p/a.test.ts', '/p/b.test.ts', '/p/c.test.ts', '/p/d.test.ts']
    const status = inspect([
      ...loaders.map((name) => file(name, true)),
      ...loaders.map((name, index) => probe(name, name, { sites: index === 0 ? [0, 1] : [0] })),
    ])
    const plan = planRound(status, new Uint8Array([0, 0]), loaders, new Map(), [0, 1], [0, 0]).plan
    expect(tried(plan).sort()).toEqual(loaders.slice(1))
  })
})

describe('a run made to see whether a test can run twice, stopped by the watchdog', () => {
  const file = '/project/gate.test.ts'
  const doubted: SessionRecord[] = [
    { type: 'file', file, tests: [file], staticSites: [], complete: true, at: 0 } as SessionRecord,
    probe(file, file, { doubted: true, attempts: 3, unverified: [0], stop: 'tainted', at: 1 }),
  ]
  const stop = (repeat?: 'stumble' | 'once' | 'uncountable', at = 2): SessionRecord =>
    ({ type: 'stall', id: file, mutant: -1, cold: true, ...(repeat ? { repeat } : {}), by: 'cpu', at }) as SessionRecord
  it('marks nothing where the stop counts for nothing, and has the file replayed', () => {
    const status = inspect([...doubted, stop()])
    expect([status.tests.get(file)?.stumbled, status.tests.get(file)?.done]).toEqual([false, false])
    expect(status.replay.has(file)).toBe(true)
  })

  it('takes a first stop as a stumble', () => {
    const status = inspect([...doubted, stop('stumble')])
    expect([status.tests.get(file)?.stumbled, status.tests.get(file)?.done]).toEqual([true, false])
  })

  it('takes a stop that marks it as one that cannot run twice, whatever order the records come in', () => {
    const status = inspect([stop('once', 0), ...doubted, stop('stumble', 0)])
    expect(status.tests.get(file)?.done).toBe(true)
  })

  it('leaves every open mutant of the test to runs of their files where no run of it counts, as a failure of the run there does', () => {
    const status = inspect([doubted[0], probe(file, file, { covered: [0, 1, 2], survived: [1], doubted: true, attempts: 3, unverified: [0], stop: 'tainted', at: 1 }), stop('uncountable')])
    const test = status.tests.get(file)!
    expect([[...test.unverified].sort(), test.stumbled, test.done]).toEqual([[0, 2], false, false])
  })
})

describe("the suite's run of a file, which a run of a test in doubt is held to", () => {
  const file = '/project/queue.test.ts'
  it('is the order the first process collected, and the tests that skipped themselves there with no mutant on before them', () => {
    const status = inspect([
      { type: 'order', file, tests: ['lets', 'serves'], at: 0, pid: 1 } as SessionRecord,
      { type: 'order', file, tests: ['serves'], at: 1, pid: 2 } as SessionRecord,
      { type: 'file', file, tests: ['lets', 'serves'], staticSites: [], complete: true, at: 1 } as SessionRecord,
      probe(file, 'lets', { baseline: 'skip', at: 1, pid: 1 }),
      probe(file, 'lets', { baseline: 'pass', at: 2, pid: 2 }),
      probe(file, 'serves', { baseline: 'skip', pristine: false, at: 1, pid: 1 }),
      probe(file, 'serves', { baseline: 'skip', at: 2, pid: 2 }),
    ])
    const plan = planRound(status, new Uint8Array([0]), [file], new Map(), [0], [0]).plan
    expect([plan.suite, plan.skips]).toEqual([{ [file]: ['lets', 'serves'] }, ['lets']])
  })
})

describe('with a limit on the files a mutant is run against, a mutant one test failed with, where that failure came to nothing', () => {
  // As hono's mutant 518 in `router`: the test that fails with it only after
  // its own earlier runs came to it first, its trial and its file passed, and
  // the test of a farther file that detects it had not tried it.
  // `fixtures/basic/test/tokens.*.test.ts` keep it.
  const wide = '/project/tokens.wide.test.ts'
  const copy = '/project/tokens.copy.test.ts'
  const records: SessionRecord[] = [
    { type: 'file', file: wide, tests: ['wide'], staticSites: [], complete: true, at: 0 } as SessionRecord,
    { type: 'file', file: copy, tests: ['copy', 'tried', 'apart'], staticSites: [], complete: true, at: 0 } as SessionRecord,
    probe(wide, 'wide', { sites: [0, 1, 2], covered: [0], killed: [0], attempts: 1, at: 1 }),
    // Passed over, or never reached in the round: no record says which.
    probe(copy, 'copy', { sites: [0], covered: [0], at: 1 }),
    probe(copy, 'tried', { sites: [0], covered: [0], survived: [0], attempts: 1, at: 1 }),
    probe(copy, 'apart', { sites: [1], covered: [], at: 1 }),
    { type: 'apart', file: wide, test: 'wide', verdict: 'passed', at: 2 } as SessionRecord,
    probe(wide, 'wide', { mode: 'planned', baseline: 'skip', copied: true, sole: true, attempts: 1, survived: [0], at: 3 }),
    { type: 'whole', file: wide, mutant: 0, verdict: 'passed', by: 'copied after load', at: 4 } as SessionRecord,
  ]
  const plan = (more: SessionRecord[] = []) =>
    planRound(inspect([...records, ...more]), new Uint8Array([0]), [wide, copy], new Map(), [0], [0]).plan
  beforeEach(() => planLeads({ leads: true, cloning: true, confirm: 1 }))
  afterEach(() => planLeads({ leads: false, cloning: false }))

  it('gives a test that reaches it and has not tried it its try, whatever another test finds with it in the round', () => {
    expect(plan().tests.copy).toMatchObject({ mutants: [0], released: [0] })
    expect(plan().tests.wide).toBeUndefined()
  })

  it('gives it no test that has tried it or does not reach it', () => {
    expect(plan().tests.tried).toBeUndefined()
    expect(plan().tests.apart).toBeUndefined()
  })

  it('gives it the test once', () => {
    expect(plan([probe(copy, 'copy', { mode: 'planned', sole: true, survived: [0], attempts: 1, at: 5 })]).tests.copy).toBeUndefined()
  })

  it('gives it no test where its file has been run with the mutant', () => {
    expect(plan([{ type: 'whole', file: copy, mutant: 0, verdict: 'passed', by: 'copied after load', at: 5 } as SessionRecord]).tests.copy).toBeUndefined()
  })

  it('gives it no test once it has stopped or killed a worker, as it could stop one in each', () => {
    expect(plan([{ type: 'stall', id: 'tried', mutant: 0, cold: false, whole: false, by: 'cpu', at: 5 } as SessionRecord]).tests.copy).toBeUndefined()
    expect(plan([{ type: 'died', mutant: 0, at: 5 } as SessionRecord]).tests.copy).toBeUndefined()
  })

  it('gives it no test without a limit, where every file that reaches it is run whole', () => {
    planLeads({ leads: false, cloning: true })
    expect(plan().tests.copy).toBeUndefined()
  })
})
