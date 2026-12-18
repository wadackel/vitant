import { describe, expect, it } from 'vitest'
import { doubts, headway, inspect, type SessionRecord } from '../src/run.ts'

const file = '/project/a.test.ts'
const MUTANT_KILLED = 1
const MUTANT_TIMEOUT = 2

let at = 0
const whole = (mutant: number, verdict: 'failed' | 'passed' | 'timeout', more: object = {}): SessionRecord =>
  ({ type: 'whole', file, mutant, verdict, by: 'copied after load', at: at++, ...more }) as SessionRecord

/** A test that failed with the mutant while trying it and passed again without it. */
const lead = (mutant: number, id: string, sole = true): SessionRecord =>
  ({
    type: 'test',
    file,
    id,
    name: id,
    mode: 'planned',
    baselineMs: 1,
    baselineLoops: 0,
    baselineRetry: false,
    nonRepeatable: false,
    needsReplay: false,
    replayed: true,
    ms: 1,
    cpuMs: 1,
    attempts: 1,
    sites: [],
    covered: [],
    cleanup: [],
    sole,
    killed: [mutant],
    timedOut: [],
    survived: [],
    unverified: [],
    at: at++,
  }) as unknown as SessionRecord

describe('what the runs of whole files settle', () => {
  it('replays a file whose hook failed before a planned test could run', () => {
    const record = {
      type: 'file', file, tests: [], staticSites: [], complete: false, needsReplay: true, at: at++,
    } as SessionRecord
    const status = inspect([record])
    expect([...status.replay]).toEqual([file])
    expect(status.detected.size).toBe(0)
  })

  it('takes one failure in the test that gave the lead', () => {
    const status = inspect([lead(0, 't1'), whole(0, 'failed', { test: 't1' })])
    expect(status.detected.get(0)).toBe(MUTANT_KILLED)
  })

  it('does not take a lead made next to other runs of the file for more than a hint', () => {
    const status = inspect([lead(0, 't1', false), whole(0, 'failed', { test: 't1' })])
    expect(status.suspects.get(0)?.has(file)).toBe(true)
    expect(status.detected.has(0)).toBe(false)
  })

  it('takes a run that went on past another failure to the test that gave the lead', () => {
    const status = inspect([lead(0, 't3'), whole(0, 'failed', { test: 't2', tests: ['t2', 't3'] })])
    expect(status.detected.get(0)).toBe(MUTANT_KILLED)
    // The lead's test ran and passed: the other failure stands alone.
    expect(inspect([lead(0, 't3'), whole(0, 'failed', { test: 't2', tests: ['t2'] })]).detected.has(0)).toBe(false)
  })

  it('takes nothing on the word of a test one of whose leads came to nothing', () => {
    const killed = [lead(0, 't1'), whole(0, 'failed', { test: 't1' })]
    expect(inspect(killed).detected.get(0)).toBe(MUTANT_KILLED)
    // The same test failed with another mutant too, and the file passed with that one.
    const status = inspect([...killed, lead(1, 't1'), whole(1, 'passed')])
    expect([...status.refuted]).toEqual(['t1'])
    expect(status.detected.has(0)).toBe(false)
    expect(inspect([...killed, lead(1, 't1'), whole(1, 'passed'), whole(0, 'failed', { test: 't1', alone: true, quiet: true })]).detected.get(0)).toBe(MUTANT_KILLED)
  })

  it('takes a test that tried the mutant on its one run in a copy for a witness once it passed in a copy with none', () => {
    const copied = { ...lead(0, 't1'), copied: true } as SessionRecord
    const apart = (verdict: 'failed' | 'passed') => ({ type: 'apart', file, test: 't1', verdict, at: at++ }) as SessionRecord
    const runs = [whole(0, 'failed', { test: 't1', by: 'started' }), whole(0, 'failed', { test: 't1' })]
    expect(inspect([...runs, copied]).detected.has(0)).toBe(false)
    // Nothing that failed ran outside a copy: a lead made in one and runs of the file made in them are not a failure seen twice.
    const copies = [whole(0, 'failed', { test: 't1' }), whole(0, 'failed', { test: 't1', by: 'copied before load' })]
    expect(inspect([...copies, copied, apart('passed')]).detected.has(0)).toBe(false)
    expect(inspect([...runs, copied, apart('passed')]).detected.get(0)).toBe(MUTANT_KILLED)
    // What a copy does to the test is not the mutant's doing.
    expect(inspect([...runs, copied, apart('failed')]).detected.has(0)).toBe(false)
    expect(inspect([...runs, copied, apart('passed'), apart('failed')]).detected.has(0)).toBe(false)
    // And such a test is found out like any other: by a mutant it fails with in a worker that its file passes with.
    expect(inspect([...runs, copied, apart('passed'), lead(1, 't1'), whole(1, 'passed')]).detected.has(0)).toBe(false)
    // Not by one it fails with in a copy only: that is what a test does that fails in copies and nowhere else, and it says nothing of the other mutants.
    const harmless = { ...lead(1, 't1'), copied: true } as SessionRecord
    const passes = [whole(1, 'failed', { test: 't1', by: 'copied before load', alone: true }), whole(1, 'passed', { by: 'started', alone: true })]
    // The runs of the mutant it kills are made alone, as the run of a file that fails in one place and passes in another is asked for.
    const alone = [whole(0, 'failed', { test: 't1', by: 'started', alone: true, quiet: true }), whole(0, 'failed', { test: 't1', alone: true })]
    expect(inspect([...alone, copied, apart('passed'), harmless, ...passes]).detected.get(0)).toBe(MUTANT_KILLED)
    // A copy that did not get to say what the test did left word that it was asked, and no more.
    const untold = { ...lead(1, 't1'), copied: true, killed: [], suspected: [1] } as unknown as SessionRecord
    const told = inspect([...runs, copied, apart('passed'), untold, whole(1, 'passed')])
    expect(told.detected.get(0)).toBe(MUTANT_KILLED)
    expect(told.triedSole.get(1)?.has('t1')).toBe(true)
  })

  it('holds no second failure without the mutant against a test', () => {
    const again = (nonRepeatable: boolean) =>
      ({ ...lead(1, 't1', false), killed: [], suspected: [1], nonRepeatable }) as unknown as SessionRecord
    const killed = [lead(0, 't1'), whole(0, 'failed', { test: 't1' })]
    // Failed with a mutant, failed again without it, and the file passes with that mutant: the mutant left the worker so.
    for (const nonRepeatable of [false, true]) {
      const status = inspect([...killed, again(nonRepeatable), whole(1, 'passed')])
      expect(status.refuted.size).toBe(0)
      expect(status.detected.get(0)).toBe(MUTANT_KILLED)
    }
  })

  it('does not let a lead from one test vouch for the failure of another', () => {
    const runs = [lead(0, 't1'), whole(0, 'failed', { test: 't2' }), whole(0, 'failed', { test: 't2' })]
    expect(inspect(runs).detected.has(0)).toBe(false)
    // The test that failed tries the mutant, fails with it and passes without: its failure counts.
    expect(inspect([...runs, lead(0, 't2')]).detected.get(0)).toBe(MUTANT_KILLED)
    // Or one of the failures is made with nothing else running.
    expect(inspect([...runs, whole(0, 'failed', { test: 't2', alone: true, quiet: true })]).detected.get(0)).toBe(MUTANT_KILLED)
  })

  it('wants one of the failures made with nothing else running where no test ever failed on the mutant', () => {
    const runs = [whole(0, 'failed', { test: 't2' }), whole(0, 'failed', { test: 't2' })]
    expect(inspect(runs).detected.has(0)).toBe(false)
    expect(inspect([...runs, whole(0, 'failed', { test: 't2', alone: true, quiet: true })]).detected.get(0)).toBe(MUTANT_KILLED)
    const passed = inspect([...runs, whole(0, 'passed', { alone: true, quiet: true })])
    expect(passed.detected.has(0)).toBe(false)
    expect(passed.whole.get(`0\n${file}`)?.passed).toBe(1)
  })

  it('wants the same test to fail twice where no lead vouches for either failure', () => {
    // As in excalidraw: one test timed out next to other runs, another failed with nothing else running.
    const runs = [whole(0, 'timeout', { test: 't1' }), whole(0, 'failed', { test: 't2', alone: true, quiet: true })]
    const two = inspect(runs)
    expect(two.detected.has(0)).toBe(false)
    expect(two.scattered.has(0)).toBe(false)
    // One more run with nothing else running that repeats either settles it.
    expect(inspect([...runs, whole(0, 'timeout', { test: 't1', alone: true, quiet: true })]).detected.get(0)).toBe(MUTANT_KILLED)
    expect(inspect([...runs, whole(0, 'failed', { test: 't2', alone: true, quiet: true })]).detected.get(0)).toBe(MUTANT_KILLED)
    // A run that failed in more tests repeats each of them.
    expect(inspect([...runs, whole(0, 'failed', { test: 't3', tests: ['t3', 't1'], alone: true, quiet: true })]).detected.get(0)).toBe(MUTANT_KILLED)
    // One that fails in yet another test leaves the mutant open in that file, with every failure named.
    const third = inspect([...runs, whole(0, 'failed', { test: 't3', alone: true, quiet: true })])
    expect(third.detected.has(0)).toBe(false)
    expect(third.scattered.get(0)).toEqual([{
      file,
      failures: [
        { keys: ['t1'], quiet: false, how: 'timed out' },
        { keys: ['t2'], quiet: true, how: 'failed' },
        { keys: ['t3'], quiet: true, how: 'failed' },
      ],
    }])
    // Where that run passes, the tests that failed are ones that fail by chance, and named for it.
    const passed = inspect([...runs, whole(0, 'passed', { alone: true, quiet: true })])
    expect([passed.detected.has(0), passed.scattered.has(0), [...(passed.doubted.get(0) ?? [])]]).toEqual([false, false, ['t2']])
    const apart = [whole(0, 'timeout', { test: 't1', alone: true }), whole(0, 'failed', { test: 't2', alone: true, quiet: true })]
    expect([...(inspect([...apart, whole(0, 'passed', { alone: true, quiet: true })]).doubted.get(0) ?? [])]).toEqual(['t1', 't2'])
    // Where neither failure was made with nothing else running, a run made so that passes settles it, as before.
    const busy = inspect([whole(0, 'timeout', { test: 't1' }), whole(0, 'failed', { test: 't2' }), whole(0, 'passed', { alone: true, quiet: true })])
    expect([busy.detected.has(0), busy.scattered.has(0), busy.whole.get(`0\n${file}`)?.passed]).toEqual([false, false, 1])
    // Two failures of one test next to other runs want one with nothing else running among them still.
    const beside = [whole(1, 'failed', { test: 't1' }), whole(1, 'failed', { test: 't1' }), whole(1, 'failed', { test: 't2', alone: true, quiet: true })]
    expect(inspect(beside).detected.has(1)).toBe(false)
    expect(inspect(beside).scattered.has(1)).toBe(false)
    expect(inspect([...beside, whole(1, 'failed', { test: 't1', alone: true, quiet: true })]).detected.get(1)).toBe(MUTANT_KILLED)
    expect(inspect([...beside, whole(1, 'failed', { test: 't3', alone: true, quiet: true })]).scattered.has(1)).toBe(true)
  })

  it('takes a worker dying twice, or a file failing twice with no test named, as the same failure, and neither for a test failing', () => {
    const died = (more: object = {}) => whole(0, 'failed', { died: true, ...more })
    expect(inspect([died(), died({ alone: true, quiet: true })]).detected.get(0)).toBe(MUTANT_KILLED)
    expect(inspect([died(), whole(0, 'failed', { test: 't1', alone: true, quiet: true })]).detected.has(0)).toBe(false)
    const unnamed = (verdict: 'failed' | 'timeout', more: object = {}) => whole(0, verdict, { tests: [], ...more })
    expect(inspect([unnamed('timeout'), unnamed('timeout', { alone: true, quiet: true })]).detected.get(0)).toBe(MUTANT_TIMEOUT)
    expect(inspect([unnamed('failed'), unnamed('failed', { alone: true, quiet: true })]).detected.get(0)).toBe(MUTANT_KILLED)
    expect(inspect([unnamed('timeout'), died({ alone: true, quiet: true })]).detected.has(0)).toBe(false)
    expect(inspect([unnamed('timeout'), whole(0, 'timeout', { test: 't1', alone: true, quiet: true })]).detected.has(0)).toBe(false)
  })

  it('takes a lead\'s failure of its own test as before, whatever else failed', () => {
    expect(inspect([lead(0, 't1'), whole(0, 'failed', { test: 't2', tests: ['t2', 't1'] })]).detected.get(0)).toBe(MUTANT_KILLED)
    expect(inspect([lead(0, 't1'), whole(0, 'failed', { test: 't1' }), whole(0, 'failed', { test: 't2', alone: true, quiet: true })]).scattered.size).toBe(0)
  })

  it('does not count the failures of a test that failed and passed with another mutant', () => {
    // With mutant 0 the test failed a run of its file and not the next: it can fail by chance.
    const chance = [whole(0, 'failed', { test: 't2' }), whole(0, 'passed', { alone: true, quiet: true })]
    // The file is run one process at a time from there on, and only such runs count.
    const runs = [whole(1, 'failed', { test: 't2', alone: true }), whole(1, 'failed', { test: 't2', alone: true, quiet: true })]
    expect(inspect(runs).detected.get(1)).toBe(MUTANT_KILLED)
    const status = inspect([...chance, ...runs])
    expect(status.detected.has(1)).toBe(false)
    expect([...(status.doubted.get(1) ?? [])]).toEqual(['t2'])
    // It stays in the runs: a mutant may be what made it a matter of chance.
    expect([...status.flaky]).toEqual([])
    // Whenever that came out.
    expect(inspect([...runs, ...chance]).detected.has(1)).toBe(false)
    // What it fails after failing with the mutant while trying it, and passing without, counts.
    expect(inspect([...chance, ...runs, lead(1, 't2')]).detected.get(1)).toBe(MUTANT_KILLED)
    // So does a run in which a test failed that never did such a thing.
    const both = whole(1, 'failed', { tests: ['t2', 't3'], test: 't2', alone: true, quiet: true })
    expect(inspect([...chance, ...runs, both, both]).detected.get(1)).toBe(MUTANT_KILLED)
  })

  it('leaves a failure at that when its run made alone failed only in a test that fails by chance', () => {
    const chance = [whole(0, 'failed', { test: 't2' }), whole(0, 'passed', { alone: true, quiet: true })]
    // A run with the file to itself that failed in t3 as well, which counts, and a run with nothing else running that failed in t2 only.
    const failure = whole(1, 'failed', { tests: ['t2', 't3'], test: 't2', alone: true })
    const quiet = whole(1, 'failed', { test: 't2', alone: true, quiet: true })
    const status = inspect([...chance, failure, quiet])
    expect(status.detected.has(1)).toBe(false)
    expect(status.whole.get(`1\n${file}`)).toMatchObject({ failed: 1, quiet: 0, quietDoubted: 1 })
    expect([...(status.doubted.get(1) ?? [])]).toEqual(['t2'])
    // Where the run made alone fails in t3 too, it settles the failure.
    const both = whole(1, 'failed', { tests: ['t2', 't3'], test: 't2', alone: true, quiet: true })
    expect(inspect([...chance, failure, both]).detected.get(1)).toBe(MUTANT_KILLED)
  })

  it('wants a run made alone for what a witness fails that failed and passed a run of its file with one mutant', () => {
    const chance = [whole(0, 'failed', { test: 't2' }), whole(0, 'passed', { alone: true, quiet: true })]
    const failure = whole(1, 'failed', { test: 't2', alone: true })
    expect(inspect([lead(1, 't2'), failure]).detected.get(1)).toBe(MUTANT_KILLED)
    const status = inspect([...chance, lead(1, 't2'), failure])
    expect(status.detected.has(1)).toBe(false)
    expect(status.whole.get(`1\n${file}`)?.failed).toBe(1)
    expect(inspect([...chance, lead(1, 't2'), failure, whole(1, 'failed', { test: 't2', alone: true, quiet: true })]).detected.get(1)).toBe(MUTANT_KILLED)
  })

  it('wants a run made alone for what a witness fails whose try ran out of the time a test is given', () => {
    const slow = (cause: string) => ({ ...lead(0, 't1'), killed: [], timedOut: [0], timeoutCauses: [cause] }) as unknown as SessionRecord
    const copied = { ...lead(0, 't1'), copied: true, overran: true } as unknown as SessionRecord
    const apart = { type: 'apart', file, test: 't1', verdict: 'passed' } as SessionRecord
    const failure = whole(0, 'timeout', { test: 't1' })
    expect(inspect([slow('loop'), failure]).detected.get(0)).toBe(MUTANT_TIMEOUT)
    const status = inspect([copied, apart, failure])
    expect(status.detected.has(0)).toBe(false)
    expect(status.whole.get(`0\n${file}`)?.timedOut).toBe(1)
    expect(inspect([copied, apart, failure, whole(0, 'timeout', { test: 't1', alone: true, quiet: true })]).detected.get(0)).toBe(MUTANT_TIMEOUT)
  })

  it('does not count runs a limit ended in a file where such a run passed another time', () => {
    // The limit ends whichever test is running, so the test named says nothing here.
    const chance = [whole(0, 'timeout', { test: 't3' }), whole(0, 'passed', { alone: true, quiet: true })]
    const runs = [whole(1, 'timeout', { test: 't4', alone: true }), whole(1, 'timeout', { test: 't4', alone: true, quiet: true })]
    expect(inspect(runs).detected.get(1)).toBe(MUTANT_TIMEOUT)
    const status = inspect([...chance, ...runs])
    expect(status.detected.has(1)).toBe(false)
    expect([...(status.doubted.get(1) ?? [])]).toEqual([file])
    // A failure of a test is no such run.
    const failures = [whole(1, 'failed', { test: 't4', alone: true }), whole(1, 'failed', { test: 't4', alone: true, quiet: true })]
    expect(inspect([...chance, ...failures]).detected.get(1)).toBe(MUTANT_KILLED)
    // A mutant that had blocked a worker under a test of the file is what the limit ended.
    const stall = { type: 'stall', id: 't4', mutant: 1, at: at++ } as SessionRecord
    expect(inspect([...chance, ...runs, { ...lead(9, 't4'), killed: [] } as SessionRecord, stall]).detected.get(1)).toBe(MUTANT_TIMEOUT)
  })

  it('takes nothing from a test that fails with no mutant on and nothing else running', () => {
    const calm = (verdict: 'failed' | 'passed', tests: string[] = []): SessionRecord =>
      ({ type: 'calm', file, verdict, tests, at: at++ }) as SessionRecord
    const runs = [whole(0, 'failed', { test: 't2' }), whole(0, 'failed', { test: 't2' }), whole(0, 'failed', { test: 't2', alone: true, quiet: true })]
    expect(inspect([...runs, calm('passed')]).detected.get(0)).toBe(MUTANT_KILLED)
    // The file fails in that test by itself where the machine has nothing else to do: so it did with the mutant.
    const status = inspect([...runs, calm('passed'), calm('failed', ['t2'])])
    expect(status.detected.has(0)).toBe(false)
    expect([...status.flaky]).toEqual(['t2'])
    // Whenever that came out, and also for what the test had shown as a witness.
    expect(inspect([calm('failed', ['t2']), lead(0, 't2'), whole(0, 'failed', { test: 't2' })]).detected.has(0)).toBe(false)
    // A failure in another test stands.
    expect(inspect([...runs, calm('failed', ['t9'])]).detected.get(0)).toBe(MUTANT_KILLED)
    // With no test to name once is a flake: the failures of tests stand, and a run with the machine to itself is to say more.
    const once = inspect([...runs, calm('failed')])
    expect(once.detected.get(0)).toBe(MUTANT_KILLED)
    expect([...once.restless]).toEqual([])
    expect([...once.recheck]).toEqual([file])
    // Passing that run settles it, and it passes beside other files' runs as well.
    expect([...inspect([...runs, calm('failed'), calm('passed')]).recheck]).toEqual([])
    const beside = (verdict: 'failed' | 'passed', error?: string): SessionRecord =>
      ({ type: 'calm', file, verdict, tests: [], together: true, ...(error ? { error } : {}), at: at++ }) as SessionRecord
    const alone = (verdict: 'failed' | 'passed'): SessionRecord => ({ type: 'calm', file, verdict, tests: [], together: false, at: at++ }) as SessionRecord
    const flake = inspect([...runs, calm('passed'), beside('failed', 'connect ECONNREFUSED'), calm('passed')])
    expect([...flake.restless, ...flake.recheck]).toEqual([])
    expect(flake.outsideErrors.get(file)).toBe('connect ECONNREFUSED')
    expect(inspect([...runs, beside('failed'), beside('passed')]).recheck.has(file)).toBe(true)
    expect(inspect([...runs, beside('failed'), alone('passed')]).restless.has(file)).toBe(false)
    // Failing again with the machine to itself, or in every run there was, gives the file up.
    for (const failed of [[beside('failed'), alone('failed')], [alone('failed'), alone('failed')], [beside('failed'), beside('failed')]]) {
      const restless = inspect([...runs, ...failed])
      expect(restless.detected.has(0)).toBe(false)
      expect([...restless.restless]).toEqual([file])
    }
    expect(inspect([...runs, beside('passed'), beside('failed'), beside('failed')]).restless.has(file)).toBe(false)
  })

  it('has a file run alone once a run failed and another of the same mutant passed, and drops what ran side by side', () => {
    const status = inspect([
      // Another mutant, failed twice while runs of the file were side by side.
      whole(1, 'failed', { test: 't2' }),
      whole(1, 'failed', { test: 't2' }),
      // And one that passed side by side, which says as little.
      whole(2, 'passed'),
      whole(0, 'failed', { test: 't2' }),
      whole(0, 'passed', { alone: true }),
    ])
    expect([...status.exclusive]).toEqual([file])
    expect(status.flaky.size).toBe(0)
    expect(status.detected.size).toBe(0)
    expect(status.whole.get(`0\n${file}`)?.passed).toBe(1)
    expect(status.whole.get(`2\n${file}`)?.passed).toBe(0)
  })

  it('lets a file run side by side again once only tests that fail and pass on their own had given it away', () => {
    const records = [
      whole(0, 'failed', { test: 't2' }),
      whole(0, 'passed', { alone: true }),
      // Another mutant, run side by side before the file was taken to be one to run alone.
      whole(2, 'passed'),
    ]
    expect([...inspect(records).exclusive]).toEqual([file])
    const released = [...records, whole(1, 'failed', { test: 't2', alone: true }), whole(1, 'passed', { alone: true })]
    const status = inspect(released)
    expect(status.exclusive.size).toBe(0)
    // What ran side by side before stays dropped; what runs side by side from here on counts.
    expect(status.whole.get(`2\n${file}`)?.passed).toBe(0)
    expect(inspect([...released, whole(2, 'passed')]).whole.get(`2\n${file}`)?.passed).toBe(1)
    // A failure that was no test's, or another test's, keeps it alone.
    const kept = inspect([...released, whole(3, 'failed', { test: 't3' }), whole(3, 'passed')])
    expect([...kept.exclusive]).toEqual([file])
  })

  it('keeps a file side by side where a test only ran out of its time beside other runs, on a processor or ready for one, doing the same work', () => {
    // A run of another mutant that passed side by side, which counts as long as the file is not given away.
    const before = whole(2, 'passed')
    const slow = (more: object = {}) => whole(0, 'timeout', { test: 't1', tests: ['t1'], overran: ['t1'], spent: { t1: [5200, 1500, 3600] }, ...more })
    const alone = (more: object = {}) => whole(0, 'passed', { alone: true, quiet: true, spent: { t1: [1400, 1300, 20] }, ...more })
    const status = inspect([before, slow(), alone()])
    expect(status.exclusive.size).toBe(0)
    expect(status.whole.get(`2\n${file}`)?.passed).toBe(1)
    expect(status.detected.has(0)).toBe(false)
    expect(status.whole.get(`0\n${file}`)?.passed).toBe(1)
    const given = (records: SessionRecord[]) => [...inspect([before, ...records]).exclusive]
    // Asleep for most of it, as a run waiting on a lock another run holds.
    expect(given([slow({ spent: { t1: [5200, 100, 300] } }), alone({ spent: { t1: [1400, 100, 20] } })])).toEqual([file])
    // More work than where it passed, as a run made to by what another run wrote.
    expect(given([slow({ spent: { t1: [5200, 5000, 100] } }), alone()])).toEqual([file])
    expect(given([slow(), alone({ spent: { t1: [5200, 4800, 20] } })])).toEqual([file])
    // Where the system does not say how long the process waited for a processor.
    expect(given([slow({ spent: { t1: [5200, 1500] } }), alone()])).toEqual([file])
    // Where the run that passed did not keep the test's time, as for one far quicker there.
    expect(given([slow(), alone({ spent: undefined })])).toEqual([file])
    // Every run made alone that passed is to show the same work.
    expect(given([slow(), alone(), alone({ spent: { t1: [400, 300, 10] } })])).toEqual([file])
    // A failure other than Vitest's own time limit: an assertion, the tool's limit, a death.
    expect(given([slow({ verdict: 'failed', overran: undefined }), alone()])).toEqual([file])
    expect(given([slow({ overran: undefined }), alone()])).toEqual([file])
    expect(given([slow({ verdict: 'failed', died: true }), alone()])).toEqual([file])
    // A hook of a suite, or the file, that failed as well.
    expect(given([slow({ outside: true }), alone()])).toEqual([file])
    // Another test that failed in the run by an assertion.
    expect(given([slow({ tests: ['t1', 't2'], spent: { t1: [5200, 1500, 3600], t2: [10, 10, 0] } }), alone()])).toEqual([file])
    // Passes made beside other runs only: nothing to set the work against.
    expect(given([slow(), whole(0, 'passed', { spent: { t1: [1400, 1300, 20] } })])).toEqual([file])
  })

  it('leaves a test out for every mutant only once it failed and passed alone with mutants in two places', () => {
    const one = [whole(0, 'failed', { test: 't2', alone: true }), whole(0, 'passed', { alone: true })]
    const other = [whole(1, 'failed', { test: 't2', alone: true }), whole(1, 'failed', { test: 't2', alone: true, quiet: true })]
    // One mutant may have made the test a matter of chance: it stays in the runs, and what it alone fails is not counted.
    expect(inspect([...one, ...other]).flaky.size).toBe(0)
    expect(inspect([...one, ...other]).detected.has(1)).toBe(false)
    const two = [...one, whole(2, 'failed', { test: 't2', alone: true }), whole(2, 'passed', { alone: true })]
    // Mutants 0 and 2 at one place in the code are one observation, at two places two.
    expect(inspect([...two, ...other], [0, 1, 0]).flaky.size).toBe(0)
    const status = inspect([...two, ...other], [0, 1, 2])
    expect([...status.flaky]).toEqual(['t2'])
    expect(status.detected.size).toBe(0)
  })

  it('takes a timeout for the mutant having blocked a worker only in the same file', () => {
    const stall = (id: string) => ({ type: 'stall', id, mutant: 0, at: at++ }) as SessionRecord
    const seen = (id: string, where: string) => ({ ...lead(9, id), file: where, killed: [] }) as SessionRecord
    const timeout = whole(0, 'timeout')
    expect(inspect([seen('t1', file), stall('t1'), timeout]).detected.has(0)).toBe(true)
    expect(inspect([seen('t9', '/project/other.test.ts'), stall('t9'), timeout]).detected.has(0)).toBe(false)
  })

  it('asks for two unmutated runs at once where a mutant failed without a lead, and goes by them', () => {
    const pair = (verdict: 'failed' | 'passed', met = true): SessionRecord =>
      ({ type: 'pair', file, verdict, met, at: at++ }) as SessionRecord
    const runs = [whole(0, 'failed', { test: 't2' })]
    expect([...inspect(runs).pairWanted]).toEqual([file])
    expect(inspect([lead(0, 't1'), whole(0, 'failed', { test: 't1' })]).pairWanted.size).toBe(0)

    const fine = inspect([...runs, pair('passed'), pair('passed'), whole(0, 'failed', { test: 't2', alone: true, quiet: true })])
    expect(fine.pairWanted.size).toBe(0)
    expect(fine.detected.get(0)).toBe(MUTANT_KILLED)

    // A run whose other half never came says nothing, and is asked for once more only.
    const asked = { type: 'pairing', file, at: at++ } as SessionRecord
    expect(inspect([...runs, asked, pair('failed', false)]).pairWanted.size).toBe(1)
    expect(inspect([...runs, asked, asked, pair('failed', false)]).pairWanted.size).toBe(0)

    const clash = inspect([...runs, pair('failed'), pair('passed')])
    expect([...clash.exclusive]).toEqual([file])
    expect(clash.detected.size).toBe(0)
    expect(clash.pairWanted.size).toBe(0)
  })

  it('stops believing copies of a file two of them failed with no mutant on', () => {
    const control = (verdict: 'failed' | 'passed'): SessionRecord =>
      ({ type: 'control', file, verdict, by: 'copied after load', at: at++ }) as SessionRecord
    const runs = [lead(0, 't1'), whole(0, 'failed', { test: 't1' })]
    expect(inspect([...runs, control('failed')]).detected.get(0)).toBe(MUTANT_KILLED)
    const status = inspect([...runs, control('failed'), control('failed')])
    expect(status.detected.size).toBe(0)
    expect(status.uncopied.has(file)).toBe(true)
    expect(status.plain.has(`0\n${file}`)).toBe(true)
  })
})

describe('a round that got somewhere', () => {
  it('counts completed whole-file runs when provisional detections are withdrawn', () => {
    const state = new Uint8Array(4).fill(MUTANT_KILLED)
    const records = Array.from(state, (_, mutant) => whole(mutant, 'failed'))
    let previous = headway(inspect(records), state)

    for (let mutant = 0; mutant < 3; mutant++) {
      records.push(whole(mutant, 'failed', { alone: true }))
      state[mutant] = 0
      const current = headway(inspect(records), state)
      expect(current).not.toEqual(previous)
      previous = current
    }
  })

  it('counts a mutation-state change even without another result record', () => {
    const status = inspect([])
    expect(headway(status, new Uint8Array([MUTANT_KILLED]))).not.toEqual(headway(status, new Uint8Array(1)))
  })

  it('does not count another inspection of unchanged work as progress', () => {
    const status = inspect([whole(0, 'failed')])
    const state = new Uint8Array(1)
    expect(headway(status, state)).toEqual(headway(status, state))
  })

  it('is one in which a test tried, with its file to itself, a mutant it had tried next to other runs', () => {
    const state = new Uint8Array(1)
    const before = [lead(0, 't1', false), lead(0, 't2', false), whole(0, 'failed'), lead(0, 't1')]
    expect(headway(inspect([...before, lead(0, 't2')]), state).work).toBeGreaterThan(headway(inspect(before), state).work)
  })
})

describe('tests that leave a mutant open', () => {
  type Tests = Parameters<typeof doubts>[0]['tests']
  const test = (name: string, covered: number[], pristine = true) =>
    ({ file, name, pristine, coverage: { sites: 1, covered, cleanup: [], baselineMs: 1, baselineLoops: 0, rss: 0 } }) as unknown as Tests extends Map<string, infer State> ? State : never
  const label = (state: { name: string }) => state.name
  const nothing = () => ({ loading: [], reached: [] })

  it('names a test left out for failing by itself for the mutants it reaches, and for all where that is not known', () => {
    const tests: Tests = new Map([
      ['t1', test('t1', [0, 2])],
      ['t2', test('t2', [1])],
      ['t3', test('t3', [1], false)],
    ])
    const reached = doubts({ flaky: new Set(['t1']), tests }, [], label, nothing)
    expect([...reached.leftOutOf]).toEqual([
      [0, ['t1']],
      [2, ['t1']],
    ])
    expect(reached.everywhere).toEqual([])
    expect(doubts({ flaky: new Set(['t3']), tests }, [], label, nothing).everywhere).toEqual(['t3'])
  })

  it('names a test whose unmutated run failed after it had passed once, as it is left out the same way', () => {
    const tests: Tests = new Map([
      ['t1', { ...test('t1', [0]), failed: true }],
      ['t2', test('t2', [1])],
    ])
    expect([...doubts({ flaky: new Set(), tests }, [], label, nothing).leftOutOf]).toEqual([[0, ['t1']]])
  })

  it('names a test whose unmutated run never passed for every mutant its file reaches, as what it reaches is not known', () => {
    const tests: Tests = new Map([
      ['t1', { file, name: 't1', failed: true, pristine: false } as unknown as Tests extends Map<string, infer State> ? State : never],
      ['t2', test('t2', [1])],
    ])
    const reach = (of: string) => (of === file ? { loading: [4], reached: [1, 2, 4] } : { loading: [], reached: [9] })
    const { leftOutOf, everywhere } = doubts({ flaky: new Set(), tests }, [], label, reach)
    expect([...leftOutOf]).toEqual([
      [1, ['t1']],
      [2, ['t1']],
      [4, ['t1']],
    ])
    expect(everywhere).toEqual([])
  })

  it('names a test left out after it had passed for what it reached and what its file did while it loaded, not for all its file reaches', () => {
    const tests: Tests = new Map([['t1', test('t1', [0])]])
    expect([...doubts({ flaky: new Set(['t1']), tests }, [], label, () => ({ loading: [3], reached: [0, 3, 5] })).leftOutOf]).toEqual([
      [0, ['t1']],
      [3, ['t1']],
    ])
  })

  it('names a test that failed a run of its file with a mutant it reaches, and not one that does not reach it', () => {
    const tests: Tests = new Map([
      ['t1', test('t1', [0])],
      ['t2', test('t2', [1])],
    ])
    const runs = [whole(0, 'failed', { test: 't1', tests: ['t1', 't2'] }), whole(0, 'passed'), whole(1, 'passed')]
    const { waveredIn } = doubts({ flaky: new Set(), tests }, runs, label, nothing)
    expect([...waveredIn].map(([mutant, names]) => [mutant, [...names]])).toEqual([[0, ['t1']]])
  })
})
