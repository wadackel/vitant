import fs from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { basicRunMs, runBasic } from '../helpers/basic.ts'
import { createE2E, root } from '../helpers/e2e.ts'
import { faultedBeforeBeat } from '../helpers/lost.ts'
import { addonTarget } from '../../src/platform.ts'
import type { MutantResult, RunResult } from '../../src/run.ts'

const owner = createE2E('basic')
afterAll(() => owner.cleanup())
const { fixture, tool, reportPath } = owner

let result: RunResult
/** What that run and its workers wrote. */
let output = ''
/** What each worker of that run said of the tests it drove. */
let tests: { file: string; id: string; name: string; mode?: string; baseline?: string; nonRepeatable?: boolean; needsReplay?: boolean; probedOverran?: boolean }[] = []
/** Each run of that run made again in a worker started for it, its copy having ended without a verdict: its test file, and how the copy ended. */
let lost: { file: string; lost?: string }[] = []
/** What that run's workers wrote of `intake.test.ts`. */
let intake: { type: string; by?: string; why?: string }[] = []
/** What that run's workers wrote of `journal.test.ts`. */
let journal: { type: string; by?: string; why?: string; fit?: number; from?: number; mutant?: number }[] = []
/** What that run's workers wrote of `dice.test.ts`. */
let dice: { type: string; name?: string; mode?: string; drew?: boolean; covered?: number[]; mutant?: number; verdict?: string }[] = []
/** What that run's workers wrote of `dice-hook.test.ts`. */
let diceHook: { type: string; hookMutants?: number[] }[] = []
type Said = { type: string; file?: string; name?: string; pid: number; at: number; mode?: string; stop?: string; clock?: boolean; copied?: boolean; template?: boolean; whole?: boolean; baselineMs?: number }
/** What that run's workers wrote of the tests they drove and the files they loaded. */
let said: Said[] = []
/** That run's rounds, as the main process wrote them. */
let rounds: { round: number; startedAt: number; at: number }[] = []
/** What that run's workers wrote of `latch.test.ts`. */
let latch: Said[] = []
/** What that run's workers wrote of `echo.test.ts`. */
let echo: Said[] = []
/** What that run's workers wrote of `warmup.test.ts`. */
let warmup: { type: string; site?: number; settles?: boolean; mutant?: number; by?: string; at: number }[] = []
/** What that run's workers wrote of `inert.test.ts`. */
let inert: { type: string; mutant?: number; verdict?: string; inert?: boolean }[] = []
/** What that run's workers wrote of `wake.test.ts`. */
let wake: Said[] = []
/** The stops the watchdogs of that run's workers wrote. */
let stalls: { id: string; mutant: number; cold?: boolean; repeat?: string }[] = []

function statusOf(file: string, line: number, replacement: string): string {
  const matches = result.mutants.filter(
    (m: MutantResult) =>
      m.file === file && m.location.start.line === line && m.replacement === replacement,
  )
  expect(matches, `${file}:${line} ${replacement}`).toHaveLength(1)
  return matches[0].status
}

beforeAll(() => {
  ({ result, output } = runBasic(owner))
  // Read now: the other runs of the fixture below replace them.
  const records = path.join(fixture('basic'), 'node_modules/.vitant/session/results')
  const lines = fs.readdirSync(records).flatMap((name) => fs.readFileSync(path.join(records, name), 'utf8').split('\n'))
  tests = lines.filter((line) => line.includes('"type":"test"')).map((line) => JSON.parse(line))
  lost = lines.filter((line) => line.includes('"type":"plain"')).map((line) => JSON.parse(line) as { file: string; memory?: boolean; lost?: string })
    .filter((record) => !record.memory)
  intake = lines.filter((line) => line.includes('test/intake.test.ts')).map((line) => JSON.parse(line))
  journal = lines.filter((line) => line.includes('test/journal.test.ts')).map((line) => JSON.parse(line))
  dice = lines.filter((line) => line.includes('test/dice.test.ts')).map((line) => JSON.parse(line))
  diceHook = lines.filter((line) => line.includes('test/dice-hook.test.ts')).map((line) => JSON.parse(line))
  said = lines.filter((line) => line.includes('"type":"test"') || line.includes('"type":"loaded"')).map((line) => JSON.parse(line))
  rounds = lines.filter((line) => line.includes('"type":"round"')).map((line) => JSON.parse(line))
  latch = lines.filter((line) => line.includes('test/latch.test.ts')).map((line) => JSON.parse(line))
  echo = lines.filter((line) => line.includes('test/echo.test.ts')).map((line) => JSON.parse(line))
  warmup = lines.filter((line) => line.includes('test/warmup.test.ts')).map((line) => JSON.parse(line))
  inert = lines.filter((line) => line.includes('test/inert.test.ts')).map((line) => JSON.parse(line))
  wake = lines.filter((line) => line.includes('test/wake.test.ts')).map((line) => JSON.parse(line))
  stalls = lines.filter((line) => line.includes('"type":"stall"')).map((line) => JSON.parse(line))
}, basicRunMs)

describe('running the fixture project', () => {


  // `trust.test.ts` reads what the system trusts, the first time in a copy
  // of a worker; macOS ends such a copy unless its check is off, and says
  // so. The run is then made by a worker started for it and the verdicts
  // are the same, so only the message shows it.
  it('loses no copy of a worker to what macOS checks in one', () => {
    expect(output).not.toContain('when fork() was called')
  })

  // Every mutant the test fails on leaves the latch held and ends the process
  // that tries it. Until one has, the file's tries are made in processes that
  // load it, where a copy made for them would save nothing; from the next
  // process for the file on, in copies of a process that loaded it for them,
  // with no load of their own.
  it.skipIf(!addonTarget())('goes on with the tries a mutant cut short in a copy of the process that loaded the file', () => {
    const loads = latch.filter((record) => record.type === 'loaded').sort((a, b) => a.at - b.at)
    const own = new Set(loads.map((record) => record.pid))
    const tried = latch.filter((record) => record.type === 'test' && record.mode === 'planned' && !record.copied).sort((a, b) => a.at - b.at)
    const first = tried.findIndex((record) => record.stop === 'tainted')
    expect(first).not.toBe(-1)
    expect(tried.slice(0, first + 1).filter((record) => !own.has(record.pid))).toEqual([])
    const roundOf = (at: number) => rounds.find((round) => at > round.startedAt && at <= round.at)?.round ?? Infinity
    const stopped = tried[first]
    // In the round of that first stop, any later process for the file loads it
    // to copy itself; where the stop left none of the file's tries, none loads it.
    const next = loads.filter((load) => !load.whole && load.at > stopped.at && roundOf(load.at) === roundOf(stopped.at))
    expect(next.filter((load) => !load.template)).toEqual([])
    const later = tried.filter((record) => roundOf(record.at) > roundOf(stopped.at))
    expect(later.some((record) => !own.has(record.pid) && record.stop === 'tainted')).toBe(true)
    expect(statusOf('src/latch.ts', 4, 'true')).toBe('Killed')
    expect(statusOf('src/latch.ts', 3, '{}')).toBe('Survived')
    expect(statusOf('src/latch.ts', 8, '{}')).toBe('Survived')
  })

  // With `if (true)` the test starts a child process in such a copy, whose
  // clocks stood still: the copy says nothing of that try and ends, and the
  // file's tries go to a process that loads it.
  it.skipIf(!addonTarget())('leaves a try that started a child process in a copy of a loaded file unsaid', (context) => {
    expect(statusOf('src/echo.ts', 4, 'true')).toBe('Survived')
    expect(statusOf('src/echo.ts', 3, '{}')).toBe('Killed')
    // The copy is made only where the file's first test tried its mutants in
    // the first round, which it does only in less than the default
    // `--cheap-ms`, 20 ms. It takes about 1 ms; a busy machine once took 45,
    // and the file's tries then went to a process that loaded it.
    const first = echo.find((record) => record.type === 'test' && record.mode === 'probe' && record.name === 'shares out while it holds the latch')
    expect(first?.baselineMs).toBeDefined()
    if (first!.baselineMs! >= 20) context.skip(`the first test of echo.test.ts took ${first!.baselineMs!.toFixed(1)} ms with no mutant, too long to try its mutants in the first round`)
    const withdrawn = echo.filter((record) => record.type === 'test' && record.stop === 'clock')
    expect(withdrawn.length).toBeGreaterThan(0)
    expect(echo.filter((record) => record.type === 'early' && record.clock && record.pid === withdrawn[0].pid)).toHaveLength(1)
  })

  // `wake.test.ts` fails wherever a repeating timer fires while it sleeps,
  // as one that ended idle tries every 100 ms did: the run with no mutant
  // that follows a try's failure failed too, and left its worker tainted.
  it('fires no repeating timer of its own while a test runs', () => {
    expect(wake.filter((record) => record.type === 'test').length).toBeGreaterThan(0)
    expect(wake.filter((record) => record.type === 'test' && record.stop === 'tainted')).toEqual([])
    expect(statusOf('src/wake.ts', 2, '{}')).toBe('Killed')
    expect(statusOf('src/wake.ts', 3, 'false')).toBe('Survived')
  })

  // A copy made for a file's tries saves a load only where a test is left
  // broken after it; where none ever is, it is a fork and the page faults of
  // the tries in it, for nothing.
  it.skipIf(!addonTarget())('tries a file in copies of a loaded process only once a try of it has stopped on a broken test', () => {
    const stopped = new Set(said.filter((record) => record.stop === 'tainted').map((record) => record.file))
    const own = new Set(said.filter((record) => record.type === 'loaded').map((record) => record.pid))
    const tried = said.filter((record) => record.type === 'test' && record.mode === 'planned' && !record.copied)
    expect(tried.filter((record) => !stopped.has(record.file)).length).toBeGreaterThan(0)
    expect(tried.filter((record) => !stopped.has(record.file) && !own.has(record.pid)).map((record) => record.file)).toEqual([])
  })

  // Hosted CI machines have three or four cores; what holds a worker while it waits for another shows there.
  it('gives every mutant the same verdict with two workers, and gives up on no file', () => {
    const report = reportPath('two-workers')
    const cli = tool(['--root', fixture('basic'), '--strict', '--max-workers', '2', '--report', report])
    expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
    const few: RunResult = JSON.parse(fs.readFileSync(report, 'utf8'))
    expect(few.abandonedFiles).toEqual([])
    const verdicts = (run: RunResult) =>
      run.mutants.map((m) => `${m.file}:${m.location.start.line}:${m.location.start.column} ${m.replacement} ${m.status}`)
    expect(verdicts(few)).toEqual(verdicts(result))
  }, basicRunMs)

  // Without this a build that quietly fell back to starting workers would pass every other test.
  it.skipIf(!addonTarget())('makes the whole-file runs in copies of a worker', () => {
    const runs = result.wholeRuns
    expect(runs['copied before load']).toBeGreaterThan(0)
    expect(runs['copied while loading']).toBeGreaterThan(0)
    expect(runs['copied after load']).toBeGreaterThan(0)
    // A copy that ends without a verdict is run again in a worker started for
    // it: the one `guard.ts` ends with SIGKILL in every run, and on macOS now
    // and then one made without V8's compiled code, which faults before its
    // first heartbeat (design.md, item 13). A copy not made because the
    // mutant's code ran while it waited, as `queue-ready.ts` makes it, is
    // none, though its run was claimed: it is made before the file loads.
    const faulted = lost.filter((record) => faultedBeforeBeat(record))
    expect(runs.lost - faulted.length).toBeLessThan(3)
    expect(faulted.length).toBeLessThan(3)
    expect(lost.filter((record) => !faulted.includes(record) && record.file.endsWith('test/queue.test.ts'))).toEqual([])
    // What is left to workers started for the run, besides the runs made with
    // nothing else running, which each have one (design.md, item 8): mutants
    // that block or end the process; the count varies by a few between runs.
    expect(runs.started - result.quietRuns.failed - result.quietRuns.passed).toBeLessThan(12)
  })

  // The file imports `node:process` before `intake.ts` begins, which has Node
  // make the worker's standard input; refused for that pipe, every run of
  // the file was made in a copy taken before it loads.
  it.skipIf(!addonTarget())('makes copies while a file loads that had Node make the standard input', () => {
    expect(intake.filter((record) => record.type === 'loading')).toEqual([])
    expect(intake.filter((record) => record.type === 'whole' && record.by === 'copied while loading').length).toBeGreaterThan(0)
    expect(intake.filter((record) => record.type === 'whole' && record.by === 'copied before load')).toEqual([])
    expect(statusOf('src/intake.ts', 2, 'size >= 10')).toBe('Survived')
    expect(statusOf('src/intake.ts', 2, 'size <= 10')).toBe('Killed')
  })

  // `journal.ts` opens a file as the test file loads, before `stock.ts`
  // begins, and a copy made as `stock.ts` begins would share it: the runs of
  // its mutants that run while it loads are copies made as `journal.ts`
  // begins, where they had been made before the file loads.
  it.skipIf(!addonTarget())('makes copies at an earlier module\'s begin where a later one would share what was opened', () => {
    const stock = new Set(result.mutants.filter((mutant) => mutant.file === 'src/stock.ts').map((mutant) => mutant.id))
    expect(journal.filter((record) => record.type === 'loading').map((record) => record.fit)).not.toContain(undefined)
    expect(journal.filter((record) => record.type === 'whole' && record.from !== undefined && stock.has(record.mutant!)).length).toBeGreaterThan(0)
    expect(journal.filter((record) => record.type === 'whole' && record.by === 'copied before load')).toEqual([])
    expect(statusOf('src/stock.ts', 9, 'count >= 0')).toBe('Survived')
    expect(statusOf('src/stock.ts', 9, 'count <= 0')).toBe('Killed')
  })

  it('kills a mutant a test fails on and keeps one no test notices', () => {
    expect(statusOf('src/math.ts', 4, 'value >= min')).toBe('Killed')
    expect(statusOf('src/math.ts', 19, 'value % 2 !== 0')).toBe('Survived')
  })

  it('does not take a test for one that cannot run twice because it failed the run after a mutant\'s try', () => {
    // fixtures/basic/test/badge.desk.test.ts: taken for one, the test had one run in a copy, made after the
    // staff's test, which fails with the mutant.
    expect(result.nonRepeatableTests).not.toContain('test/badge.desk.test.ts > lends a visitor two badges and takes them back')
    expect(['Survived', 'Unconfirmed']).toContain(statusOf('src/badge.ts', 12, 'next - 1'))
  })

  it('preserves application error-listener management during whole-file runs', () => {
    const mutants = result.mutants.filter((mutant) => mutant.file === 'src/process-listeners.ts')
    expect(mutants).toHaveLength(10)
    expect(mutants.filter((mutant) => mutant.status === 'Killed')).toHaveLength(2)
    expect(mutants.filter((mutant) => mutant.status === 'Survived')).toHaveLength(8)
  })

  it('credits every test that reaches a mutant, not just the first', () => {
    const mutant = result.mutants.find(
      (m) => m.file === 'src/math.ts' && m.location.start.line === 4 && m.replacement === 'value >= min',
    )!
    expect(mutant.coveredBy).toBe(3)
  })

  it('reports a mutant whose value never differed as survived without having to run it', () => {
    // No test calls `clamp` with a value equal to the bound.
    expect(statusOf('src/math.ts', 4, 'value <= min')).toBe('Survived')
  })

  it('stops a mutant that loops forever or never settles', () => {
    expect(statusOf('src/math.ts', 12, 'i--')).toBe('Timeout')
    expect(statusOf('src/counter.ts', 13, '() => undefined')).toBe('Timeout')
  })

  it('leaves a snapshot file as it was when a mutant fails a test before the snapshot', () => {
    expect(statusOf('src/copies.ts', 2, 'count <= 1')).toBe('Killed')
    const snap = 'test/__snapshots__/copies.test.ts.snap'
    expect(fs.readFileSync(path.join(fixture('basic'), snap), 'utf8')).toBe(fs.readFileSync(path.join(root, 'fixtures/basic', snap), 'utf8'))
  })

  // The unmutated run of a test that draws from `Math.random` says what one
  // draw gave: in renovate that cleared a mutant of a test that fails with it
  // nine runs in ten, and its file was never run with it.
  it('clears no mutant by the values of a test that drew random numbers, and does by those of a mock', () => {
    const divided = result.mutants.find((m) => m.file === 'src/dice.ts' && m.replacement === 'Math.random() / sides')!
    const probes = (name: string) => dice.filter((record) => record.type === 'test' && record.mode === 'probe' && record.name === name)
    const drawing = probes('a die of one side always shows one')
    expect(drawing.length).toBeGreaterThan(0)
    for (const record of drawing) {
      expect(record.drew).toBe(true)
      expect(record.covered).toContain(divided.id)
    }
    const mocked = probes('a die of two sides shows one for the lowest draw')
    expect(mocked.length).toBeGreaterThan(0)
    for (const record of mocked) {
      expect(record.drew).toBeUndefined()
      expect(record.covered).not.toContain(divided.id)
    }
    expect(dice.filter((record) => record.type === 'whole' && record.mutant === divided.id).map((record) => record.verdict)).toContain('passed')
    expect(divided.status).toBe('Survived')
    // A hook that drew clears nothing either.
    const hooked = diceHook.filter((record) => record.type === 'file')
    expect(hooked.length).toBeGreaterThan(0)
    expect(hooked.some((record) => record.hookMutants?.includes(divided.id))).toBe(true)
  })

  // Vitest aborts the signal of a test that runs out of its time and hands
  // the same one to every later attempt in the process: Effect's tests then
  // end at once, and one that ran out of its time with the probes on never
  // passed, its mutants left with no test.
  it('makes the unmutated run of a test that ran out of its time with the probes on again in a fresh worker, without them', () => {
    const name = 'mixes the values in its time'
    const overran = tests.filter((record) => record.name === name && record.probedOverran)
    expect(overran.length).toBeGreaterThan(0)
    const passed = tests.filter((record) => record.name === name && record.mode === 'probe' && record.baseline === 'pass')
    expect(passed.length).toBeGreaterThan(0)
    expect(passed.every((record) => !record.probedOverran)).toBe(true)
    expect(result.neverPassedTests).not.toContain(`test/mix.test.ts > ${name}`)
    const mutants = result.mutants.filter((mutant) => mutant.file === 'src/mix.ts')
    expect(mutants.length).toBeGreaterThan(0)
    expect(mutants.map((mutant) => mutant.status)).toEqual(mutants.map(() => 'Killed'))
  })

  it('separates code no test reaches from code that only runs at import', () => {
    expect(statusOf('src/math.ts', 23, 'value')).toBe('NoCoverage')
    expect(statusOf('src/math.ts', 1, '{}')).toBe('Static')
  })

  it('counts a failure that only shows while an aroundEach hook tears down', () => {
    expect(statusOf('src/ledger.ts', 3, '{}')).toBe('Killed')
  })

  it('judges code that only the hooks cleaning up after a test reach', () => {
    // `total` is called by the hook alone, once the test is over.
    expect(statusOf('src/ledger.ts', 9, 'sum -= amount')).toBe('Killed')
  })

  it('judges code that only afterEach reaches, where the next test is what fails', () => {
    expect(statusOf('src/pool.ts', 9, 'false')).toBe('Killed')
    expect(statusOf('src/pool.ts', 13, 'true')).toBe('Killed')
  })

  it('runs afterEach only after a beforeEach while tests try mutants', () => {
    // Each test of the file holds what its `beforeEach` took and `afterEach`
    // gives back; one `afterEach` too many after the first test's tries left
    // the second holding nothing, and it failed with no mutant on.
    const lease = tests.filter((test) => test.file.endsWith('test/lease.test.ts'))
    expect(lease.map((test) => test.name)).toContain('charges for the hours of the lease')
    expect(lease.filter((test) => test.baseline === 'fail').map((test) => test.name)).toEqual([])
    expect(statusOf('src/lease.ts', 2, 'hours / 3')).toBe('Killed')
  })

  it('counts the assertions of each try of a test apart', () => {
    // The test asks the `expect` of its context for one assertion; counted
    // over its tries, it failed with no mutant on from its second try on.
    expect(result.nonRepeatableTests).not.toContain('test/tip.test.ts > adds a fifth for the tip')
    const tip = tests.filter((test) => test.file.endsWith('test/tip.test.ts'))
    expect(tip.map((test) => test.name)).toContain('adds a fifth for the tip')
    expect(tip.filter((test) => test.nonRepeatable || test.needsReplay)).toEqual([])
    expect(statusOf('src/tip.ts', 2, 'amount * 5')).toBe('Killed')
  })

  it('makes no copy while work handed to libuv\'s pool is under way', () => {
    // A copy never hears the work end, and its hook waits until its time runs out.
    expect(statusOf('src/warmup.ts', 11, '``')).toBe('Survived')
  })

  it('judges the code of a file that held work under way as it loaded', () => {
    expect(statusOf('src/warmup.ts', 15, '``')).toBe('Survived')
    expect(statusOf('src/warmup.ts', 14, '{}')).toBe('Killed')
  })

  it.skipIf(!addonTarget())('copies before a later test a file that held only work under way as it loaded', () => {
    // The first test's hook waited the work out: `farewell`, which the third test reaches first, has its runs copied before that test.
    const killed = result.mutants.find((m: MutantResult) => m.file === 'src/warmup.ts' && m.location.start.line === 14)
    expect(killed?.evidence?.map((evidence: { by?: string }) => evidence.by)).toContain('copied before a test')
    // Planned so in a round after the file was found holding work as it loaded, not only by the process that found it.
    const held = warmup.filter((record) => record.type === 'early' && record.site === -1)
    expect(held.length).toBeGreaterThan(0)
    expect(held.every((record) => record.settles === true)).toBe(true)
    const survived = result.mutants.find((m: MutantResult) => m.file === 'src/warmup.ts' && m.location.start.line === 15)!
    const runs = warmup.filter((record) => record.type === 'whole' && record.mutant === survived.id)
    const roundOf = (at: number) => rounds.find((round) => round.startedAt <= at && at <= round.at)!
    const found = Math.min(...held.map((record) => record.at))
    expect(runs.some((run) => run.by === 'copied before a test' && roundOf(run.at).startedAt > found)).toBe(true)
  })

  it('has a run say when its mutant changed nothing in it', () => {
    expect(statusOf('src/inert.ts', 2, 'entry.label')).toBe('Survived')
    expect(statusOf('src/inert.ts', 2, "entry?.label && 'none'")).toBe('Killed')
    const id = (replacement: string) => result.mutants.find((m: MutantResult) => m.file === 'src/inert.ts' && m.replacement === replacement)!.id
    const runs = (mutant: number) => inert.filter((record) => record.type === 'whole' && record.mutant === mutant)
    // The object of the optional read is never null or undefined.
    expect(runs(id('entry.label')).length).toBeGreaterThan(0)
    expect(runs(id('entry.label')).every((record) => record.inert === true)).toBe(true)
    // `'a' && 'none'` is not `'a'`.
    expect(runs(id("entry?.label && 'none'")).every((record) => record.inert === undefined)).toBe(true)
  })

  it('judges code that only a hook after the last test reaches', () => {
    expect(statusOf('src/handles.ts', 7, '{}')).toBe('Killed')
    expect(statusOf('src/handles.ts', 12, 'true')).toBe('Killed')
  })

  it('judges code that only the teardown of a fixture shared by the file reaches', () => {
    expect(statusOf('src/scope.ts', 2, 'value / 2')).toBe('Killed')
  })

  it('leaves tests that are retried or repeated to run as the project has them', () => {
    // The first try throws before the call and the first run does not look at the result.
    expect(statusOf('src/again.ts', 2, 'value - 1')).toBe('Killed')
    expect(result.failedBaselines).toEqual([])
  })

  // A test stubs the variable, which the module reads only where Vitest has
  // rewritten `import.meta.env`: with that text in pieces the test failed
  // with no mutant on, and was left out.
  it('reads the environment of the worker through import.meta.env in a replaced condition', () => {
    expect(statusOf('src/volume.ts', 2, 'false')).toBe('Killed')
    expect(statusOf('src/volume.ts', 2, '""')).toBe('Killed')
  })

  it('judges what a test that skipped itself had reached', () => {
    expect(statusOf('src/flags.ts', 2, 'true')).toBe('Killed')
  })

  it('does not take a loop for endless because it is long', () => {
    // Three million iterations in place of two, done in milliseconds.
    expect(statusOf('src/scan.ts', 3, 'i < values.length || i < cap')).toBe('Survived')
    expect(statusOf('src/scan.ts', 3, 'i--')).toBe('Timeout')
    // The loop runs in `beforeAll`, with or without the mutant.
    expect(statusOf('src/setup.ts', 8, 'value - 1')).toBe('Survived')
  })

  it('does not detect a loop whose caller accepts its VM deadline', () => {
    expect(statusOf('src/vm-deadline.ts', 2, '{}')).toBe('Survived')
  })

  it('detects a looping finalizer even when its caller catches errors', () => {
    expect(statusOf('src/caught-finalizer.ts', 2, '{}')).toBe('Timeout')
  })

  it('preserves caller interruption within explicit and disabled hook deadlines', () => {
    expect(statusOf('src/hook-vm.ts', 2, '{}')).toBe('Survived')
    expect(statusOf('src/untimed-hook-vm.ts', 2, '{}')).toBe('Survived')
  })

  it('keeps internal hook contexts out of application spies', () => {
    expect(statusOf('src/hook-context.ts', 1, '{}')).toBe('Survived')
    expect(statusOf('src/hook-context.ts', 1, 'false')).toBe('Survived')
  })

  it('detects a mutant that makes a test run out of its time, though no control follows the try', () => {
    expect(statusOf('src/delay.ts', 2, 'false')).toBe('Timeout')
    expect(statusOf('src/delay.ts', 2, 'true')).toBe('Survived')
  })

  it('counts a mutant that ends the process as detected and goes on with the rest of the file', () => {
    expect(statusOf('src/guard.ts', 2, 'true')).toBe('Killed')
    expect(statusOf('src/guard.ts', 2, 'false')).toBe('Survived')
    expect(statusOf('src/guard.ts', 3, '""')).toBe('Killed')
    expect(result.abandonedFiles).toEqual([])
  })

  it('does not take a pass for an answer when a filled cache kept the mutant from running', () => {
    expect(statusOf('src/cache.ts', 4, '40 - 2')).toBe('Killed')
  })

  it('counts a failure whose error Vitest cannot serialise', () => {
    // The error holds a revoked proxy. Thrown by the test, Vitest ends the
    // attempt there; thrown by a hook, it also skips what follows the hook.
    expect(statusOf('src/view.ts', 10, 'true')).toBe('Killed')
    expect(statusOf('src/view.ts', 14, 'true')).toBe('Killed')
  })

  it('runs the whole file with a mutant that changes what the file computes while it loads', () => {
    // The one test that calls `double` cannot tell the mutant apart; the
    // one that can only compares a list built before any test ran.
    expect(statusOf('src/registry.ts', 4, 'value / 2')).toBe('Killed')
  })

  it('judges what only the first run in a process can show with the mutant on from the start', () => {
    // The registry keeps the first value it is given; in a worker that ran
    // the test unmutated first, the mutated value is built and dropped.
    expect(statusOf('src/registry.ts', 8, '10 - 10')).toBe('Killed')
  })

  it('confirms a failure no lead vouches for in a worker that runs V8 as the suite\'s workers do', () => {
    // Each fails its test only where V8 runs on one thread, as in a copy; the suite passes with both.
    expect(statusOf('src/frames.ts', 3, '{}')).not.toBe('Killed')
    expect(statusOf('src/frames.ts', 3, 'true')).not.toBe('Killed')
    expect(statusOf('src/frames.ts', 2, '{}')).toBe('Killed')
  })

  // The test cannot run twice in a process, so its one run is made in a copy, and the mutant has it
  // compare the process id with the one the file was loaded in, which only a copy changes: the
  // suite passes with it. Its failures are all in copies, a lead's and a run of the file's, and no
  // run in a worker started for it has failed: not a failure seen twice. The file passing with it
  // says nothing of the two mutants that break the function for real, and the same test kills them.
  it('does not settle a failure that only copies gave, nor hold it against a mutant the suite fails with', () => {
    expect(['Survived', 'Unconfirmed']).toContain(statusOf('src/home.ts', 5, 'true'))
    expect(statusOf('src/home.ts', 4, '{}')).toBe('Killed')
    const returned = result.mutants.find((m) => m.file === 'src/home.ts' && m.location.start.line === 6 && m.location.start.column === 44)!
    expect(returned.status).toBe('Killed')
  })

  it('keeps an uncaught loop interruption as a timeout', () => {
    expect(statusOf('src/uncaught-loop.ts', 2, 'true')).toBe('Timeout')
  })

  // The loop also fills the memory, so which limit ends a run of it first,
  // and Timeout or Killed with it, depends on the machine.
  it('detects a loop whose end from outside leaves callbacks that never let the event loop turn', () => {
    expect(['Killed', 'Timeout']).toContain(statusOf('src/unwind.ts', 3, 'index++'))
  })

  it('counts an error nothing handles, which fails a run whose tests all pass', () => {
    expect(statusOf('src/notify.ts', 3, 'strict || listeners.length === 0')).toBe('Killed')
  })

  // The loop of `nest.test.ts` is the test's own, which no count of the
  // tool's ends: at the default limits each mutant's run of the file waits
  // about 18 s on a CI runner for the watchdog, in every run of a fixture that
  // holds it. What stops the run is the same at any limit.
  const nestLimits = ['--timeout-factor', '1', '--timeout-ms', '100']
  // A mutant that leaves a level open fails no test it reaches: only the run
  // of the whole file, where the second test then loops, shows it.
  const nestVerdicts = [
    '4:44 {} Killed',
    '5:2 open-- Timeout',
    '6:6 {} Killed',
    '8:12 {} Timeout',
    '9:4 open++ Timeout',
    '14:34 {} Timeout',
    '15:9 open !== 0 Timeout',
    '15:9 true Survived',
    '15:9 false Timeout',
  ]
  function nestRun(name: string, options: string[]): string[] {
    const cli = tool(['--root', fixture('nest'), ...nestLimits, ...options, '--report', reportPath(name)])
    expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
    const run: RunResult = JSON.parse(fs.readFileSync(reportPath(name), 'utf8'))
    return run.mutants.map((m) => `${m.location.start.line}:${m.location.start.column} ${m.replacement} ${m.status}`)
  }

  // The run would not end: a try of the first test leaves a level open, and
  // the second test then loops for good with no mutant on. Whether a run of
  // the whole fixture meets that depends on the machine: the first test tries
  // its mutants in the first round only if it took less than `--cheap-ms`,
  // and later a worker may take the second test's own mutants after them. A
  // run of the first round alone, with every test cheap, always meets it.
  it('ends a test that what an earlier try left makes endless with no mutant on', () => {
    expect(nestRun('nest', ['--strict'])).toEqual(nestVerdicts)
    const records = path.join(fixture('nest'), 'node_modules/.vitant/session/results')
    const read = () => fs.readdirSync(records).flatMap((name) => fs.readFileSync(path.join(records, name), 'utf8').split('\n')).filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; name?: string; id?: string; mutant?: number; cold?: boolean; survived?: number[]; pid: number })
    // Read now: the run below replaces them.
    const endless = read().find((record) => record.type === 'test' && record.name === 'finds every level closed')!.id
    const cli = tool(['--root', fixture('nest'), '--cheap-ms', '1000', '--max-rounds', '1', ...nestLimits, '--report', reportPath('nest-round-1')])
    expect(cli.stdout).toContain('test/nest.test.ts: still had runs to make after 1 rounds')
    const seen = read()
    // The mutants that survive the first test are those that leave a level open.
    const tried = seen.find((record) => record.type === 'test' && record.name === 'returns what the work returns')!
    expect(tried.survived?.length, JSON.stringify(tried)).toBeGreaterThan(0)
    const stopped = seen.filter((record) => record.type === 'stall' && record.pid === tried.pid)
    expect(stopped.map(({ id, mutant, cold }) => ({ id, mutant, cold }))).toEqual([{ id: endless, mutant: -1, cold: true }])
  }, basicRunMs)

  // `--no-clone` takes the path of a platform without the addon: each run of
  // the whole file is made in a worker started for it, which a stop ends.
  it('gives the mutants that an earlier try makes endless the same verdicts without copies of a worker', () => {
    expect(nestRun('nest-no-clone', ['--strict', '--no-clone'])).toEqual(nestVerdicts)
  }, basicRunMs)

  it('gives the mutants that an earlier try makes endless the same verdicts with two workers, and detects the same ones by default', () => {
    expect(nestRun('nest-two-workers', ['--strict', '--max-workers', '2'])).toEqual(nestVerdicts)
    // A led mutant counts as detected, as Killed and Timeout do.
    const detected = (verdicts: string[]) => verdicts.map((verdict) => verdict.replace(/ (Killed|Timeout|Led)$/, ' detected'))
    expect(detected(nestRun('nest-default', []))).toEqual(detected(nestVerdicts))
  }, basicRunMs)

  it('does not go by what a test reached in a worker a mutant had left its mark on', () => {
    // With the module a level off, the test that fails on this mutant returns before the line.
    expect(statusOf('src/depth.ts', 20, 'true')).toBe('Killed')
  })

  it('makes no copy once a file has loaded whose loading set a timer, kept alive or not', () => {
    // A copy made later met the timer done, passed the test with the mutant
    // and failed it without, and the mutant was left unconfirmed.
    expect(statusOf('src/warm.ts', 7, 'x - 1')).toBe('Killed')
  })

  it('keeps what it needs out of reach of a walk from globalThis', () => {
    // With the runtime a property of globalThis the test saw it change, failed
    // with no mutant on, and every mutant of the file was reported as one no test covers.
    expect(result.neverPassedTests).not.toContain('test/sign.test.ts > changes nothing reachable from globalThis')
    expect(statusOf('src/sign.ts', 3, 'value <= 0')).toBe('Killed')
    expect(statusOf('src/sign.ts', 4, 'value >= 0')).toBe('Killed')
    // No test passes NaN. Were the tool's state seen to change while a mutant is on, this one would be counted as Killed.
    expect(statusOf('src/sign.ts', 2, 'false')).toBe('Survived')
  })

  it('runs the tests with NODE_ENV set to test, as the vitest command does', () => {
    // Otherwise the rejection the module leaves outside a test environment fails every run of the file.
    expect(result.abandonedFiles).toEqual([])
    expect(statusOf('src/watch.ts', 2, 'true')).toBe('Killed')
    expect(statusOf('src/watch.ts', 2, 'false')).toBe('Survived')
  })

  it('settles what only a test that cannot be re-run sees by running the whole file', () => {
    // The test that passes only once the module's timer has turned `early` off
    // may be found or not: a second run in place finds it done, and on a slow
    // runner so does the first. The tests a mutant leaves broken for their next
    // run, the pool's, the one left a level off, the latch's, echo's first and
    // the ward's, pass twice with no mutant on, and are only ever in doubt.
    const elsewhere = result.nonRepeatableTests.filter((name) => !name.startsWith('test/warm.test.ts'))
    expect(elsewhere.sort()).toEqual([
      'test/banner.test.ts > prints the banner once',
      'test/gate.test.ts > opens the gate with the password',
      'test/home.test.ts > is entered once, in the process that loaded the file',
      'test/sequence.test.ts > starts at one',
      'test/stamp.once.test.ts > stamps a single count once',
      'test/tickets.test.ts > hands out every ticket',
      'test/words.test.ts > reads the first word from the start of the file',
    ])
    // Re-running the test in place fails with or without the mutant; a worker
    // running the file once shows the mutant breaks it.
    expect(statusOf('src/sequence.ts', 5, 'next -= 1')).toBe('Killed')
  })

  // A process in which no mutant has been on stops the second of its runs with
  // none, which waits for good, as it would a run without the mutant after a try.
  it('stops a test\'s second run with no mutant on that does not end, and judges what it reaches', () => {
    expect(statusOf('src/tickets.ts', 4, '{}')).toBe('Killed')
    expect(statusOf('src/tickets.ts', 5, 'left !== 0')).toBe('Timeout')
    expect(statusOf('src/tickets.ts', 5, 'false')).toBe('Survived')
    expect(statusOf('src/tickets.ts', 6, 'left++')).toBe('Killed')
  })

  // The same where the second run waits in a loop of the test's own, which
  // only the watchdog ends: what a stop makes of the test is decided as the run
  // starts, as `settle` would decide a failure.
  it('has the watchdog stop a test\'s second run with no mutant on that does not end, and mark the test', () => {
    const gate = new Set(tests.filter((test) => test.file.endsWith('test/gate.test.ts')).map((test) => test.id))
    expect(gate.size).toBe(1)
    const marks = stalls.filter((stall) => gate.has(stall.id) && stall.repeat !== undefined).map((stall) => stall.repeat)
    expect([...new Set(marks)].sort()).toEqual(['once', 'stumble'])
    expect(statusOf('src/gate.ts', 3, '""')).toBe('Killed')
    expect(statusOf('src/gate.ts', 2, '{}')).toBe('Killed')
  })

  // The file is replayed, and its last test cannot run twice in one process.
  it('judges the code only a test that cannot run twice in a replayed file reaches', () => {
    expect(statusOf('src/banner.ts', 19, '``')).toBe('Killed')
    expect(statusOf('src/banner.ts', 19, 'n / 2')).toBe('Killed')
    expect(statusOf('src/banner.ts', 18, 'n % 2 !== 0')).toBe('Killed')
    expect(statusOf('src/banner.ts', 17, 'n <= 0')).toBe('Survived')
    expect(statusOf('src/banner.ts', 17, 'n >= 0')).toBe('Killed')
    // With it the test passes however often it runs, and so does the suite.
    expect(statusOf('src/banner.ts', 15, 'printed -= 1')).toBe('Survived')
    // Its file fails in the test that cannot run twice, which then fails in its one run in a copy.
    expect(statusOf('src/stamp.ts', 11, 'count >= 1')).toBe('Killed')
  })

  it('keeps the modules Vitest hands its workers out of reach of a test that removes the temp directory, and says it was removed', () => {
    // `sweep.test.ts` lets the mutant at the temp directory only where this file marks it.
    const temp = fs.mkdtempSync(path.join(owner.directory, 'temp-'))
    fs.writeFileSync(path.join(temp, 'vitant-sweep-sandbox'), '')
    const report = reportPath('sweep')
    const cli = tool(['--root', fixture('basic'), '--mutate', 'src/sweep.ts', '--report', report], {
      env: { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp },
    })
    expect(fs.existsSync(temp), 'the mutant removed the temp directory').toBe(false)
    // The runs after it have no temp directory to make one in, which the suite never sees.
    expect(cli.status, cli.stdout.slice(-2000)).toBe(1)
    expect(cli.stdout).toContain(`tests removed the temp directory they were given, ${temp}; the verdicts may rest on it`)
    const swept: RunResult = JSON.parse(fs.readFileSync(report, 'utf8'))
    expect(swept.removedTempDirs).toEqual([temp])
    // Vitest's files for the workers were not in it: every later run still loaded its modules.
    expect(swept.abandonedFiles).toEqual([])
    expect(swept.suiteErrors).toEqual([])
    // What the verdicts are rests on the removal: the test fails with no mutant on from then on.
    expect(swept.mutants.map((m) => m.status)).not.toContain('Pending')
  }, 180_000)
})
