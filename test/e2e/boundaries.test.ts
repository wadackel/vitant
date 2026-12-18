import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createE2E, root } from '../helpers/e2e.ts'
import { addonTarget } from '../../src/platform.ts'
import type { RunResult } from '../../src/run.ts'
import { COPIES_LOST_FOR_GOOD, relative } from '../../src/session.ts'

const owner = createE2E('boundaries')
afterAll(() => owner.cleanup())
const { fixture, tool, reportPath } = owner

describe('limits on a run of a whole file', () => {
  // With the tool's own limits cut to a fraction of the defaults, as a slow
  // machine leaves them against what a file takes: the project gives every
  // test and hook a minute.
  it('ends no run sooner than the suite would, nor sooner than loading the file and its hooks take', () => {
    const report = reportPath('limits')
    const cli = tool(['--root', fixture('limits'), '--no-clone', '--timeout-ms', '100', '--timeout-factor', '1', '--report', report])
    expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
    const result: RunResult = JSON.parse(fs.readFileSync(report, 'utf8'))
    const status = (file: string, line: number, replacement: string) =>
      result.mutants.find((m) => m.file === file && m.location.start.line === line && m.replacement === replacement)?.status
    // The test keeps the processor busy for a second or more without the memo.
    expect(status('src/fib.ts', 6, 'false')).toBe('Survived')
    // The file takes a second in `beforeAll` and a millisecond in its test.
    expect(status('src/scale.ts', 2, 'v / 2')).toBe('Survived')
    // Four seconds by the clock under a limit of five, and more than five on the processor.
    expect(status('src/settle.ts', 2, "mode !== 'quick'")).toBe('Survived')
    expect(status('src/settle.ts', 2, 'false')).toBe('Survived')
  }, 300_000)

  // A limit by the clock on the run as a whole would come here to five times
  // the file's few milliseconds and 100 ms, and the project's five seconds:
  // under six, where the file takes ten with the mutant and the suite passes.
  it('ends no run of a whole file by the clock while its tests are each within their limit', () => {
    const report = reportPath('wait')
    const cli = tool(['--root', fixture('wait'), '--no-clone', '--timeout-ms', '100', '--timeout-factor', '1', '--report', report])
    expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
    const result: RunResult = JSON.parse(fs.readFileSync(report, 'utf8'))
    const status = (replacement: string) => result.mutants.find((m) => m.location.start.line === 2 && m.replacement === replacement)?.status
    expect(status("mode !== 'quick'")).toBe('Survived')
    expect(status('false')).toBe('Survived')
    expect(status('""')).toBe('Survived')
  }, 300_000)
})

describe('a mutant that keeps a test file from ever finishing to load', () => {
  it('is a timeout, and the run ends', () => {
    const report = reportPath('stuck')
    const project = fixture('stuck')
    const start = Date.now()
    const cli = tool(['--root', project, '--strict', '--report', report])
    const took = Date.now() - start
    expect(cli.status, cli.stderr).toBe(0)
    const stuck: RunResult = JSON.parse(fs.readFileSync(report, 'utf8'))
    expect(stuck.mutants.map((mutant) => mutant.status)).toEqual(['Timeout'])
    // Two runs of the file with the mutant, the second to confirm the first,
    // each ended by the clock at five times the limit a try has over the
    // file's time (defaults 4 and 3,000 ms) and Vitest's hook timeout: 25 s
    // and twenty times the file's time, which a slow runner makes seconds.
    // The plan takes the shortest time a run of the file has had so far; the
    // longest of them all is not under it whichever round it planned.
    const results = path.join(project, 'node_modules/.vitant/session/results')
    const fileMs = Math.max(...fs.readdirSync(results)
      .flatMap((name) => fs.readFileSync(path.join(results, name), 'utf8').split('\n'))
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; complete?: boolean; wallMs?: number })
      .filter((record) => record.type === 'file' && record.complete)
      .map((record) => record.wallMs!))
    expect(fileMs).toBeGreaterThan(0)
    expect(took).toBeLessThan(2 * (5 * (fileMs * 4 + 3_000) + 10_000) + 30_000)
  }, 600_000)
})

describe('test files whose runs do not stand each other, or that fail now and then', () => {
  const clash = fixture('clash')
  const verdicts = (run: RunResult) =>
    run.mutants.map((m) => `${m.file}:${m.location.start.line}:${m.location.start.column} ${m.replacement} ${m.status}`)
  const runClash = (name: string, env: Record<string, string> = {}): RunResult => {
    const report = reportPath(name)
    const cli = tool(['--root', clash, '--strict', '--report', report], { env: { ...process.env, VITANT_DEBUG: '1', ...env } })
    // Which runs of a file meet depends on the machine; what each run did and
    // when is kept beside the report, as the next run of the fixture overwrites it.
    fs.writeFileSync(report.replace(/\.json$/, '.log'), cli.stdout)
    fs.cpSync(path.join(clash, 'node_modules/.vitant/session/results'), report.replace(/\.json$/, '-records'), { recursive: true })
    expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
    return JSON.parse(fs.readFileSync(report, 'utf8'))
  }
  let plain: RunResult

  it('runs a file one process at a time once its runs have failed each other, and blames no mutant for it', () => {
    plain = runClash('clash')
    expect(plain.exclusiveFiles, JSON.stringify({ failedBaselines: plain.failedBaselines, flaky: plain.flakyTests, counts: plain.counts, rounds: plain.rounds, wholeRuns: plain.wholeRuns })).toEqual(['test/slot.test.ts'])
    expect(fs.readFileSync(reportPath('clash').replace(/\.json$/, '.log'), 'utf8')).toContain('1 test file(s) were run one at a time: their runs failed each other\n  test/slot.test.ts\n')
    // The test that takes the slot reaches none of the code; whatever it fails says nothing of a mutant.
    const blamed = plain.mutants.filter((mutant) => mutant.evidence?.some((entry) => entry.kind !== 'lead' && entry.test === 'has the slot to itself'))
    expect(blamed.map((mutant) => mutant.replacement)).toEqual([])
    const survivors = plain.mutants.filter((mutant) => mutant.file === 'src/slot.ts' && mutant.status === 'Survived')
    expect(survivors.length).toBeGreaterThan(5)
  }, 120_000)

  it('gives the same verdicts when a test fails every few executions for reasons of its own', () => {
    const unlucky = runClash('clash-unlucky', { CLASH_RUN: `${process.pid}-${Date.now()}` })
    expect(verdicts(unlucky)).toEqual(verdicts(plain))
  }, 120_000)

  it('does not call a mutant survived that a test left out for failing by itself reaches', () => {
    const run = runClash('clash-gauge', { CLASH_GAUGE: `${process.pid}-${Date.now()}` })
    const test = 'test/gauge.test.ts > reads the gauge'
    const killed = new Set(plain.mutants.filter((mutant) => mutant.file === 'src/gauge.ts' && mutant.status === 'Killed').map((mutant) => mutant.id))
    expect(killed.size).toBeGreaterThan(5)
    // Whether the test is found out depends on which of its executions the
    // failures fall on, which the machine's speed decides. Where it is, the
    // one test that detects these mutants was not run with them, or failed
    // with them as it fails without, and nothing says they survive; where
    // it is not, it detects them.
    for (const mutant of run.mutants.filter((mutant) => killed.has(mutant.id))) {
      if (mutant.status === 'Killed') {
        expect([mutant.leftOut, mutant.doubted]).toEqual([undefined, undefined])
      } else {
        expect(mutant.status).toBe('Unconfirmed')
        expect(mutant.leftOut ?? mutant.doubted).toEqual([test])
      }
    }
    expect(verdicts(run).filter((line) => !line.startsWith('src/gauge.ts'))).toEqual(verdicts(plain).filter((line) => !line.startsWith('src/gauge.ts')))
  }, 120_000)

  it('does not call a mutant survived that failed a run of a file in a test that reaches it, though another run passed', () => {
    const run = runClash('clash-lever', { CLASH_LEVER: `${process.pid}-${Date.now()}` })
    const halved = run.mutants.find((mutant) => mutant.file === 'src/lever.ts' && mutant.replacement === 'turns / 2')!
    expect(plain.mutants.find((mutant) => mutant.id === halved.id)!.status).toBe('Killed')
    expect(halved.status).toBe('Unconfirmed')
    expect(halved.wavered).toEqual(['test/lever.test.ts > pulls the lever'])
    expect(fs.readFileSync(reportPath('clash-lever').replace(/\.json$/, '.log'), 'utf8')).toContain('failed in one run of their file and not in another: test/lever.test.ts > pulls the lever')
    expect(verdicts(run).filter((line) => !line.includes('turns / 2'))).toEqual(verdicts(plain).filter((line) => !line.includes('turns / 2')))
  }, 120_000)

  it('takes a detection no lead vouches for only from one test failing twice, or the worker dying twice', () => {
    const run = runClash('clash-scatter', { CLASH_SCATTER: `${process.pid}-${Date.now()}` })
    const judged = (result: RunResult, source: string) =>
      result.mutants.filter((mutant) => mutant.file === source && mutant.status !== 'Static')
    for (const source of ['src/drift.ts', 'src/scatter.ts', 'src/steady.ts', 'src/alive.ts']) expect(judged(run, source).length, source).toBeGreaterThan(0)
    // Without the variable nothing fails with the mutants of drift.ts and scatter.ts, as in the suite.
    for (const source of ['src/drift.ts', 'src/scatter.ts']) expect(judged(plain, source).map((mutant) => mutant.status)).toEqual(judged(plain, source).map(() => 'Survived'))
    // Two tests failed once each, in two runs: neither is a detection.
    for (const mutant of judged(run, 'src/drift.ts')) expect(['Survived', 'Unconfirmed']).toContain(mutant.status)
    // A third test failed the third run: open, with each named.
    for (const mutant of judged(run, 'src/scatter.ts')) {
      expect(mutant.status).toBe('Unconfirmed')
      expect(mutant.scattered?.map((entry) => entry.replace(/: (failed|timed out).*$/, ''))).toEqual(
        ['first', 'second', 'third'].map((ordinal) => `test/scatter.test.ts > scatters on the ${ordinal} run`),
      )
    }
    expect(fs.readFileSync(reportPath('clash-scatter').replace(/\.json$/, '.log'), 'utf8')).toContain('failed runs of a test file in no one test twice: test/scatter.test.ts > scatters on the first run: failed')
    // One test failing every run, and a worker dying every run, are detections with the variable or without.
    for (const result of [run, plain]) {
      for (const source of ['src/steady.ts', 'src/alive.ts']) expect(judged(result, source).map((mutant) => mutant.status)).toEqual(judged(result, source).map(() => 'Killed'))
    }
    expect(judged(run, 'src/alive.ts').flatMap((mutant) => mutant.evidence?.map((entry) => entry.kind) ?? [])).toContain('died')
    const others = (result: RunResult) => verdicts(result).filter((line) => !line.startsWith('src/drift.ts') && !line.startsWith('src/scatter.ts'))
    expect(others(run)).toEqual(others(plain))
  }, 120_000)

  // How long a process waited for a processor comes from the addon.
  it.skipIf(!addonTarget())('keeps a file side by side whose test only ran out of its time for want of a processor, and not one whose test waited on a lock', () => {
    const id = `${process.pid}-${Date.now()}`
    const run = runClash('clash-crowd', { CLASH_CROWD: id, CLASH_LATCH: id })
    expect([...run.exclusiveFiles].sort()).toEqual(['test/latch.test.ts', 'test/slot.test.ts'])
    for (const [source, test] of [['src/crowd.ts', 'test/crowd.test.ts > seats the crowd'], ['src/latch.ts', 'test/latch.test.ts > lets the guests in']]) {
      const judged = run.mutants.filter((mutant) => mutant.file === source)
      expect(judged.length, source).toBeGreaterThan(0)
      expect(plain.mutants.filter((mutant) => mutant.file === source).map((mutant) => mutant.status)).toEqual(judged.map(() => 'Survived'))
      // Timed out next to another run of the file and passed with nothing else running, as any test that fails one run and passes another.
      for (const mutant of judged) {
        expect(mutant.status).toBe('Unconfirmed')
        expect(mutant.wavered).toEqual([test])
      }
    }
    const others = (result: RunResult) => verdicts(result).filter((line) => !line.startsWith('src/crowd.ts') && !line.startsWith('src/latch.ts'))
    expect(others(run)).toEqual(others(plain))
  }, 120_000)

  // `apart`'s test runs out of its time with the mutant only where V8 has one
  // thread, as in a copy, and passes in the run made with nothing else
  // running, whose worker has V8's threads. Its file writes and starts nothing,
  // so no other run was in its way, whatever the processor time says.
  it.skipIf(!addonTarget())('keeps a file side by side whose runs reach nothing outside them, the run made alone counted with the rest', () => {
    const project = fixture('apart')
    const report = reportPath('apart')
    for (const mode of [[], ['--strict']]) {
      const cli = tool(['--root', project, '--static', ...mode, '--report', report], { timeout: 110_000 })
      expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
      const result: RunResult = JSON.parse(fs.readFileSync(report, 'utf8'))
      const wholes = said(project).filter((record) => record.type === 'whole')
      const shown = JSON.stringify({ mode, wholes: wholes.map(({ verdict, by, quiet, outward }) => ({ verdict, by, quiet, outward })) })
      expect(wholes.some((record) => record.verdict === 'timeout' && !record.quiet), shown).toBe(true)
      expect(wholes.some((record) => record.verdict === 'passed' && record.quiet), shown).toBe(true)
      expect(result.exclusiveFiles, shown).toEqual([])
      expect(result.mutants.map((mutant) => `${mutant.replacement} ${mutant.status}`), shown).toEqual(['true Unconfirmed'])
      // Each run says whether it reached outside, the one made alone included: one that did not left the file given away.
      expect(wholes.map((record) => record.outward), shown).toEqual(wholes.map(() => false))
    }
  }, 240_000)
})

// The fixture's `bundle.test.ts` ends any copy of a worker it runs in with
// SIGSEGV, as a library that cannot run in a copy does; `fingerprint.test.ts`
// runs in copies as any file does.
it.skipIf(!addonTarget())('stops copying a worker for a test file once a few copies of one kind have ended by a signal, and gives the verdicts the suite does', () => {
  const project = fixture('unforkable')
  const report = reportPath('unforkable')
  const cli = tool(['--root', project, '--strict', '--max-workers', '2', '--report', report], { timeout: 110_000 })
  expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
  const result: RunResult = JSON.parse(fs.readFileSync(report, 'utf8'))
  const results = path.join(project, 'node_modules/.vitant/session/results')
  const records = fs.readdirSync(results)
    .flatMap((name) => fs.readFileSync(path.join(results, name), 'utf8').split('\n'))
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { type: string; file: string; by?: string; lost?: string })
  const lost = new Map<string, number>()
  for (const record of records) {
    if (record.type !== 'plain' || !record.lost?.startsWith('signal ')) continue
    expect(relative(project, record.file)).toBe('test/bundle.test.ts')
    lost.set(record.by!, (lost.get(record.by!) ?? 0) + 1)
  }
  // Each of the file's 38 runs would otherwise lose a copy first. The other
  // worker may have one under way as the last that may be lost is.
  expect(lost.size).toBeGreaterThan(0)
  for (const [by, count] of lost) expect(count, by).toBeLessThanOrEqual(COPIES_LOST_FOR_GOOD + 1)
  expect(result.wholeRuns.lost).toBe([...lost.values()].reduce((sum, count) => sum + count, 0))
  const copied = records.filter((record) => record.type === 'whole' && record.by !== 'started')
  expect(copied.length).toBeGreaterThan(0)
  expect(copied.filter((record) => relative(project, record.file) !== 'test/fingerprint.test.ts')).toEqual([])
  // What `pnpm test:truth` finds the suite does with each mutant written into the source.
  expect(result.mutants.filter((mutant) => mutant.status !== 'Killed').map((mutant) => `${mutant.status} ${mutant.file}:${mutant.location.start.line}:${mutant.location.start.column} ${mutant.replacement}`)).toEqual([
    'Survived src/bundle.ts:15:9 notAfter <= now',
    "Survived src/bundle.ts:19:9 names.every((name) => name === wanted || (name.startsWith('*.') && wanted.endsWith(name.slice(1))))",
    'Survived src/bundle.ts:19:66 ""',
    'Survived src/fingerprint.ts:2:43 hash * 31 - char.charCodeAt(0)',
    'Survived src/fingerprint.ts:2:43 hash / 31',
  ])
  expect(result.mutants.length).toBe(47)
}, 120_000)

// Where whole-file runs start a worker each, as on a platform without the
// addon, the runs of a file with no mutant on and nothing else running are
// made in such workers too, and these checks hold there as well.
const startedOnly = ['--no-clone']

// The file is replayed, and its last test cannot run twice in one process.
// Once a process has found that, the processes after it run the tests before
// it once and copy themselves before it for each of its tries; each copy is
// one that had run them.
it.skipIf(!addonTarget())('copies a process before a test it cannot run twice for each of its tries', () => {
  const report = reportPath('banner')
  const cli = tool(['--root', fixture('basic'), '--strict', '--mutate', 'src/banner.ts', '--max-workers', '2', '--report', report, 'test/banner.test.ts'], { timeout: 110_000 })
  expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
  const result: RunResult = JSON.parse(fs.readFileSync(report, 'utf8'))
  const statusOf = (line: number, replacement: string) => result.mutants.find((m) => m.location.start.line === line && m.replacement === replacement)?.status
  expect(statusOf(19, 'n / 2')).toBe('Killed')
  expect(statusOf(17, 'n <= 0')).toBe('Survived')
  expect(statusOf(15, 'printed -= 1')).toBe('Survived')
  expect(statusOf(19, 'prefix')).toBe('Survived')
  const records = path.join(fixture('basic'), 'node_modules/.vitant/session/results')
  const said = fs.readdirSync(records).flatMap((name) => fs.readFileSync(path.join(records, name), 'utf8').split('\n'))
    .filter((line) => line.includes('test/banner.test.ts'))
    .map((line) => JSON.parse(line) as { type: string; nonRepeatable?: boolean; replayMs?: number; why?: string; copies?: number; attempts?: number; suspected?: number[] })
  const anchors = said.filter((record) => record.type === 'anchor')
  expect(anchors.filter((record) => record.why !== undefined)).toEqual([])
  expect(anchors.length).toBeGreaterThan(0)
  // The copies made there came to the test without running the 85 ms of tests before it.
  const found = said.filter((record) => record.type === 'test' && record.nonRepeatable)
  expect(found.filter((record) => (record.replayMs ?? Infinity) < 50).length).toBeGreaterThan(0)
  expect(found.filter((record) => (record.replayMs ?? 0) >= 85).length).toBeGreaterThan(0)
  // A try after one that passed is the test's second run in its process, which
  // fails whatever is on, and names no mutant as one the test failed with.
  const second = found.filter((record) => (record.attempts ?? 0) > 2)
  expect(second.length).toBeGreaterThan(0)
  expect(second.filter((record) => (record.suspected ?? []).length > 0)).toEqual([])
}, 120_000)

describe('a test in doubt, after a test that does not leave it what the suite does', () => {
  // Which detected mutants end led and which killed follows the machine's timing.
  const detected = (status: string) => (status === 'Killed' || status === 'Led' || status === 'Timeout' ? 'detected' : status)
  const statuses = (result: RunResult) => result.mutants.map((mutant) => `${mutant.location.start.line}:${mutant.location.start.column} ${mutant.replacement} ${detected(mutant.status)}`)

  // `kiosk.test.ts`: the printer test fails every time, in the suite too, and
  // the ticket test after it cannot run twice. Taken to leave the ticket test
  // other than the suite does, that failure kept every process from marking
  // it, and its seven mutants stayed open after three rounds that added nothing.
  it('marks a test that cannot run twice after one that fails every time', () => {
    const report = reportPath('kiosk')
    const cli = tool(['--root', fixture('doubt'), '--mutate', 'src/kiosk.ts', '--report', report, 'test/kiosk.test.ts'], { timeout: 110_000 })
    expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
    const result: RunResult = JSON.parse(fs.readFileSync(report, 'utf8'))
    expect(result.nonRepeatableTests).toEqual(["test/kiosk.test.ts > issues the day's ticket"])
    expect(statuses(result)).toEqual([
      '1:13 true Static',
      '4:43 {} detected',
      '5:6 true detected',
      '5:6 false Unconfirmed',
      '5:30 "" NoCoverage',
      '6:11 false Unconfirmed',
      '7:9 `` detected',
    ])
  }, 120_000)

  // `desk.test.ts`: a hook skips the window test, which never comes to its
  // body, in the suite either, and the test after it cannot run twice. Taken
  // not to have run as the suite runs it, the window test kept every process
  // from marking the one after it, and its mutants stayed open; so did 232 of
  // hono's router mutants, whose shared cases are skipped so.
  it('marks a test that cannot run twice after one a hook skips', () => {
    const report = reportPath('desk')
    const cli = tool(['--root', fixture('doubt'), '--mutate', 'src/desk.ts', '--report', report, 'test/desk.test.ts'], { timeout: 110_000 })
    expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
    const result: RunResult = JSON.parse(fs.readFileSync(report, 'utf8'))
    expect(result.nonRepeatableTests).toEqual(['test/desk.test.ts > serves the one customer'])
    expect(statuses(result)).toEqual([
      '1:13 true Static',
      '4:43 {} detected',
      '5:6 true detected',
      '5:6 false Survived',
      '5:30 "" NoCoverage',
      '6:11 false Survived',
      '7:9 `` detected',
    ])
  }, 120_000)

  // `desk.around.test.ts`: as `desk.test.ts`, with the window test skipped
  // from `aroundEach`, which Vitest runs before any hook the runner has for
  // a try. Never seen to start, the window test kept the test after it in
  // doubt, and with no record of the window test's probe its file never
  // counted as probed: all seven mutants stayed pending.
  it('marks a test that cannot run twice after one an aroundEach hook skips', () => {
    const report = reportPath('desk.around')
    const cli = tool(['--root', fixture('doubt'), '--mutate', 'src/desk.ts', '--report', report, 'test/desk.around.test.ts'], { timeout: 110_000 })
    expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
    const result: RunResult = JSON.parse(fs.readFileSync(report, 'utf8'))
    expect(result.nonRepeatableTests).toEqual(['test/desk.around.test.ts > serves the one customer'])
    expect(statuses(result)).toEqual([
      '1:13 true Static',
      '4:43 {} detected',
      '5:6 true detected',
      '5:6 false Survived',
      '5:30 "" NoCoverage',
      '6:11 false Survived',
      '7:9 `` detected',
    ])
  }, 120_000)

  // `till.test.ts`: a hook fails the receipt test every time, in the suite
  // too, and Vitest never comes to its body; the till test after it cannot run
  // twice. Taken not to have run as the suite runs it, the receipt test kept
  // every process from marking the till test, and its mutants stayed open.
  it('marks a test that cannot run twice after one a hook fails every time', () => {
    const report = reportPath('till')
    const cli = tool(['--root', fixture('doubt'), '--mutate', 'src/till.ts', '--report', report, 'test/till.test.ts'], { timeout: 110_000 })
    expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
    const result: RunResult = JSON.parse(fs.readFileSync(report, 'utf8'))
    expect(result.nonRepeatableTests).toEqual(['test/till.test.ts > opens the till'])
    expect(statuses(result)).toEqual([
      '1:13 true Static',
      '4:42 {} detected',
      '5:6 true detected',
      '5:6 false Unconfirmed',
      '5:30 "" NoCoverage',
      '6:11 false Unconfirmed',
      '7:9 `` detected',
    ])
  }, 120_000)

  // `queue.test.ts`: the first test skips itself in every process after the
  // first, on a marker the first left, where the suite's one run lets the
  // second customer in; the test after it runs twice only where it did. Taken
  // to have run as the suite runs it, the skip had that test marked as one
  // that cannot run twice in 2 of 2 runs.
  it('counts no run of a test in doubt after a test that skipped itself where the suite runs it', () => {
    const report = reportPath('queue')
    const marker = report.replace(/\.json$/, '.marker')
    fs.rmSync(marker, { force: true })
    const cli = tool(['--root', fixture('doubt'), '--mutate', 'src/queue.ts', '--report', report, 'test/queue.test.ts'], {
      env: { ...process.env, QUEUE_MARKER: marker },
      timeout: 110_000,
    })
    expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
    const result: RunResult = JSON.parse(fs.readFileSync(report, 'utf8'))
    expect(result.nonRepeatableTests).toEqual([])
    expect(statuses(result)).toEqual([
      '1:20 [] Static',
      '1:21 "" Static',
      '3:32 ["Stryker was here"] Static',
      '7:32 {} detected',
      '9:6 next !== undefined detected',
      '9:6 true detected',
      '9:6 false Survived',
      '9:42 "" NoCoverage',
      '10:2 count -= 1 Survived',
      '11:14 `` Survived',
      '12:6 line.length !== 0 Survived',
      '12:6 true Survived',
      '12:6 false Survived',
      '12:37 "" NoCoverage',
      '13:9 `` detected',
    ])
  }, 120_000)

  // `booth.test.ts`: the quota test passes once a run and fails after, so
  // no process after the first leaves the seat test what the suite does, and
  // none can find that it cannot run twice. Kept in doubt, its mutants stayed
  // open; left to runs of the whole file, they get the suite's verdicts.
  it('leaves to runs of its file the mutants of a test that no process can run as the suite does', () => {
    const report = reportPath('booth')
    const quota = report.replace(/\.json$/, '.quota')
    fs.rmSync(quota, { force: true })
    const cli = tool(['--root', fixture('doubt'), '--mutate', 'src/booth.ts', '--report', report, 'test/booth.test.ts'], {
      env: { ...process.env, BOOTH_QUOTA: quota },
      timeout: 110_000,
    })
    expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
    const result: RunResult = JSON.parse(fs.readFileSync(report, 'utf8'))
    expect(result.nonRepeatableTests).toEqual([])
    expect(statuses(result)).toEqual([
      '1:11 true Static',
      '4:42 {} detected',
      '5:6 true detected',
      '5:6 false Survived',
      '5:28 "" NoCoverage',
      '6:9 false Survived',
      '7:9 `` detected',
    ])
  }, 120_000)

  // `stall.test.ts`: the quota test fails in the suite's one run and passes
  // in every process after, handing a seat back as it does; the test after
  // it runs twice only where the quota test failed. Held to tests that fail
  // in every process, not to how the suite's run ends each, the pass was
  // taken for the suite's, and the seat test was marked as one that cannot
  // run twice in 2 of 2 runs.
  it('holds the tests before a test in doubt to how they end in the suite\'s run', () => {
    const report = reportPath('stall')
    const quota = report.replace(/\.json$/, '.quota')
    fs.rmSync(quota, { force: true })
    const cli = tool(['--root', fixture('doubt'), '--mutate', 'src/stall.ts', '--report', report, 'test/stall.test.ts'], {
      env: { ...process.env, STALL_QUOTA: quota },
      timeout: 110_000,
    })
    expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
    const result: RunResult = JSON.parse(fs.readFileSync(report, 'utf8'))
    expect(result.nonRepeatableTests).toEqual([])
    expect(statuses(result)).toEqual([
      '1:21 [] Static',
      '1:22 "" Static',
      '1:31 "" Static',
      '3:30 ["Stryker was here"] Static',
      '7:32 {} detected',
      '8:9 "" detected',
      '12:31 {} detected',
      '14:6 seat !== undefined detected',
      '14:6 true detected',
      '14:6 false Survived',
      '14:42 "" NoCoverage',
      '15:2 count -= 1 Survived',
      '16:12 `` Survived',
      '17:6 seats.length !== 0 Survived',
      '17:6 true Survived',
      '17:6 false Survived',
      '17:36 "" Survived',
      '18:9 `` detected',
    ])
  }, 120_000)

  // `shelf.test.ts`: the stock test's one mutant stays open until the third
  // round, where the other file's stock test fails with it first; a process
  // that then takes the shelf's stock test has nothing to try and skips it,
  // and the shelf is empty for the test in doubt after it. Counted, its run
  // with no mutant on there had it stumble in every such run of the fixture.
  it('counts no run of a test in doubt after a test the process skipped', () => {
    const project = fixture('doubt')
    const report = reportPath('shelf')
    const signal = report.replace(/\.json$/, '.signal')
    for (const file of [signal, `${signal}.armed`]) fs.rmSync(file, { force: true })
    const cli = tool(['--root', project, '--mutate', 'src/shelf.ts', '--cheap-ms', '50', '--report', report, 'test/shelf.test.ts', 'test/stock.test.ts'], {
      env: { ...process.env, SHELF_SIGNAL: signal },
      timeout: 110_000,
    })
    expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
    const result: RunResult = JSON.parse(fs.readFileSync(report, 'utf8'))
    expect(result.nonRepeatableTests).toEqual([])
    // A copy writes to the file of the process it was copied from, under a pid of its own.
    const byProcess = Map.groupBy(said(project).filter((record) => record.type === 'test') as (Said & { stumbled?: boolean; nonRepeatable?: boolean; unclean?: string })[], (record) => record.pid)
    const after = [...byProcess.values()].flatMap((tests) => {
      const skipped = tests.findIndex((record) => record.name === 'stocks the shelf' && record.attempts === 0)
      return skipped === -1 ? [] : tests.slice(skipped + 1).filter((record) => record.name === 'takes a jar and puts it back')
    })
    // The case was met: a process skipped the stock test and ran the one in doubt after it.
    expect(after.length).toBeGreaterThan(0)
    for (const record of after) {
      expect([record.stumbled, record.nonRepeatable, record.unclean]).toEqual([undefined, false, '"stocks the shelf" was driven or skipped by this runner'])
    }
  }, 120_000)
})

// `ward.test.ts`: the admitting test is in doubt after the first round, and
// with one worker the process that tries the cleaning test's mutants in the
// second comes to it next, after one that passed and left the ward closed to
// patients. `--strict` tries them one at a time in order, where the default's
// come in another, and a later one lets patients in again; `--cheap-ms` keeps
// the cleaning test slow and the admitting one quick on a busy machine too.
it('keeps a test in doubt that fails its first run after another test\'s mutant passed', () => {
  const report = reportPath('ward')
  const cli = tool(['--root', fixture('basic'), '--mutate', 'src/ward.ts', '--strict', '--max-workers', '1', '--cheap-ms', '50', '--report', report, 'test/ward.test.ts'], { timeout: 110_000 })
  expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
  const result: RunResult = JSON.parse(fs.readFileSync(report, 'utf8'))
  const mutant = (line: number, replacement: string) => result.mutants.find((m) => m.location.start.line === line && m.replacement === replacement)!
  const closing = mutant(39, 'true')
  expect(closing.status).toBe('Killed')
  expect(mutant(37, 'false').status).toBe('Survived')
  expect(result.nonRepeatableTests).toEqual([])
  const admitting = 'admits a patient and discharges them'
  const records = path.join(fixture('basic'), 'node_modules/.vitant/session/results')
  const byProcess = fs.readdirSync(records).map((name) => fs.readFileSync(path.join(records, name), 'utf8').split('\n')
    .filter((line) => line.includes('"type":"test"')).map((line) => JSON.parse(line) as Said & { twice?: boolean }))
  // The case was met: in one process the admitting test ran once, and failed, right after the cleaning test passed with the mutant.
  const met = byProcess.some((tests) => {
    const after = tests.findIndex((record) => record.survived?.includes(closing.id))
    const next = after === -1 ? undefined : tests.slice(after + 1).find((record) => record.name === admitting)
    return next?.attempts === 1 && next.stop === 'tainted'
  })
  expect(met).toBe(true)
  // And a later process passed it twice with no mutant on.
  expect(byProcess.flat().some((record) => record.name === admitting && record.twice)).toBe(true)
}, 120_000)

type Said = {
  type: string
  round?: number
  at: number
  mode?: string
  name?: string
  stop?: string
  attempts?: number
  rss?: number
  replayMs?: number
  pid?: number
  survived?: number[]
  killed?: number[]
  timedOut?: number[]
  unverified?: number[]
  unreached?: number[]
  verdict?: string
  by?: string
  quiet?: boolean
  outward?: boolean
}
const said = (project: string): Said[] => {
  const records = path.join(project, 'node_modules/.vitant/session/results')
  return fs.readdirSync(records).flatMap((name) => fs.readFileSync(path.join(records, name), 'utf8').split('\n')).filter(Boolean)
    .map((line) => JSON.parse(line) as Said)
    .sort((a, b) => a.at - b.at)
}

// As vue's `customElement.spec.ts`: the first round's worker stops at the
// test after one whose try left a number behind, and the tests after it are
// left without their unmutated run.
it('gives the tests a worker of the first round left out their run in a pass that tries nothing, which gets to the end', () => {
  const project = fixture('reprobe')
  const report = reportPath('reprobe')
  const cli = tool(['--root', project, '--strict', '--max-workers', '1', '--report', report], { timeout: 110_000 })
  expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
  const result: RunResult = JSON.parse(fs.readFileSync(report, 'utf8'))
  expect(result.counts).toMatchObject({ Killed: 17, Survived: 4, Pending: 0 })
  const records = said(project)
  const first = records.find((record) => record.type === 'round' && record.round === 1)!
  const probes = records.filter((record) => record.type === 'test' && record.mode === 'probe')
  expect(probes.filter((record) => record.at <= first.at).map((record) => [record.name, record.stop])).toEqual([['runs', 'tainted']])
  // Trying there, the pass stopped at each next test as the first round had, one test a round.
  expect(probes.filter((record) => record.at > first.at).map((record) => [record.name, record.stop, record.attempts])).toEqual([
    ['runs again', 'done', 1],
    ['small', 'done', 1],
    ['large', 'done', 1],
  ])
}, 120_000)

// `ballast`'s test file holds 128 MB, twice the limit given, before any try,
// and one of its mutants keeps 64 MB more with each call.
it('lets a process its own file took past its memory limit go only once its tries add to what it held, while the machine has room for that', () => {
  const project = fixture('ballast')
  const report = reportPath('ballast')
  const cli = tool(['--root', project, '--strict', '--max-workers', '1', '--recycle-heap-mb', '64', '--report', report], { timeout: 110_000 })
  expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
  const result: RunResult = JSON.parse(fs.readFileSync(report, 'utf8'))
  expect(result.counts).toMatchObject({ Killed: 13, Survived: 5, Pending: 0 })
  // Let go at its limit, the processes after the one that kept 64 MB had made eight tries each.
  const tries = () => said(project).filter((record) => record.type === 'test' && record.name === 'loads' && (record.attempts ?? 0) > 1)
  const shown = () => JSON.stringify(tries().map(({ stop, attempts, rss, pid }) => ({ stop, attempts, rss, pid })))
  expect(tries().map((record) => record.stop), shown()).toEqual(['memory', 'done'])
  // With a ceiling on what the run's processes hold together, no room is known
  // to be left for what tries add, and each process goes once it holds more.
  const ceiled = tool(['--root', project, '--strict', '--max-workers', '1', '--recycle-heap-mb', '64', '--memory-mb', '100000', '--report', report], { timeout: 110_000 })
  expect(ceiled.status, ceiled.stdout.slice(-2000)).toBe(0)
  expect(tries().filter((record) => record.stop === 'memory').length, shown()).toBeGreaterThan(1)
}, 120_000)

// `relay`'s test file holds 128 MB before any try and each run of its test 4 MB
// more, and every mutant passes it: with no room for what tries add, each
// process is let go after eight tries, as tailwindcss's were with four of them
// filling a runner.
it('gives the next process the rest of a chunk a process let go for its memory had not tried', () => {
  const project = fixture('relay')
  const report = reportPath('relay')
  const cli = tool(['--root', project, '--strict', '--max-workers', '1', '--recycle-heap-mb', '64', '--memory-mb', '100000', '--report', report], { timeout: 110_000 })
  expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
  const result: RunResult = JSON.parse(fs.readFileSync(report, 'utf8'))
  expect(result.counts).toMatchObject({ Killed: 2, Survived: 12, Pending: 0 })
  const planned = said(project).filter((record) => record.type === 'test' && record.name === 'spreads' && record.mode === 'planned')
  const shown = JSON.stringify(planned.map(({ stop, attempts, survived, pid }) => ({ stop, attempts, survived, pid })))
  expect(planned.some((record) => record.stop === 'memory'), shown).toBe(true)
  // Started over, the chunk had 50 processes of a round make the same eight tries.
  const tried = planned.flatMap((record) => [
    ...(record.survived ?? []), ...(record.killed ?? []), ...(record.timedOut ?? []), ...(record.unverified ?? []), ...(record.unreached ?? []),
  ])
  expect(tried.length, shown).toBe(new Set(tried).size)
}, 120_000)

// `replay`'s last test needs the tests before it, which fill the heap with
// some 150 MB of objects, past what its processes are let hold with
// `--recycle-heap-mb 64`: once a process that skipped them has failed it,
// every process runs them before its first try, as tailwindcss's do.
it('lets a process that ran its file up to its first try go on trying while it holds what that left it', () => {
  const project = fixture('replay')
  const report = reportPath('replay')
  const cli = tool(['--root', project, '--strict', '--max-workers', '1', '--recycle-heap-mb', '64', '--report', report], { timeout: 110_000 })
  expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
  const result: RunResult = JSON.parse(fs.readFileSync(report, 'utf8'))
  expect(result.counts).toMatchObject({ Killed: 4, Survived: 32, Pending: 0 })
  const replayed = said(project).filter((record) => record.type === 'test' && record.name === 'spreads' && record.replayMs !== undefined)
  const shown = JSON.stringify(replayed.map(({ stop, attempts, rss, pid }) => ({ stop, attempts, rss, pid })))
  expect(replayed.length, shown).toBeGreaterThan(0)
  // Held against the heap the file's load left, two of the three processes that ran the file were let go for their memory.
  expect(replayed.filter((record) => record.stop === 'memory'), shown).toEqual([])
}, 120_000)

describe('a test file that fails outside its tests with no mutant on', () => {
  const givenUp = (name: string, options: string[]) => {
    const report = reportPath(name)
    const cli = tool(['--root', fixture('basic'), '--mutate', 'src/reserve.ts', '--report', report, ...options, 'test/reserve.test.ts'], {
      env: { ...process.env, RESERVE_SERVER_DOWN: '1' },
      timeout: 110_000,
    })
    expect(cli.error, 'the run did not end in time').toBeUndefined()
    expect(cli.status, cli.stdout.slice(-2000)).toBe(1)
    expect(cli.stdout).toContain('gave up on 1 test file(s)')
    expect(cli.stdout).toContain('test/reserve.test.ts: failed with no mutant on and nothing else running, with no test to name')
    const result: RunResult = JSON.parse(fs.readFileSync(report, 'utf8'))
    expect(result.abandonedFiles.map(({ file, cause }) => [relative(fixture('basic'), file), cause])).toEqual([['test/reserve.test.ts', 'restless']])
    expect(result.counts.Pending).toBe(result.mutants.length)
    // Runs planned again and again in the file give up too, at the cap of 200
    // rounds: here in a minute, on mikro-orm in some ten hours.
    expect(result.rounds).toBeLessThan(20)
  }

  it('is given up on, and the run ends', () => givenUp('restless', []), 120_000)

  it('is given up on, and the run ends, with a worker started per whole-file run', () => givenUp('restless-started', startedOnly), 120_000)
})

describe('a test that, tried with its file to itself, does not reach the mutant it is given', () => {
  const weigh = (name: string, options: string[]) => {
    const report = reportPath(name)
    const cli = tool(['--root', fixture('basic'), '--strict', '--mutate', 'src/weigh.ts', '--report', report, ...options, 'test/weigh.test.ts'], { timeout: 110_000 })
    expect(cli.error, 'the run did not end in time').toBeUndefined()
    return { cli, result: JSON.parse(fs.readFileSync(report, 'utf8')) as RunResult }
  }

  // Where it was given that try round after round, three rounds that came to
  // nothing gave the file up with every mutant still waiting on it pending.
  it('leaves the file to a run with nothing else running, and every mutant gets its verdict', () => {
    const { cli, result } = weigh('weigh', [])
    expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
    expect(result.abandonedFiles).toEqual([])
    // The test weighs 420 g, which neither of these changes.
    const survived = result.mutants.filter((mutant) => mutant.status === 'Survived').map((mutant) => mutant.replacement)
    expect(survived.sort()).toEqual(['false', 'grams >= 1000'])
    expect(result.counts.Killed).toBe(result.mutants.length - 2)
  }, 120_000)

  it('is given up on at the cap of rounds, which the report names as the cause', () => {
    const { cli, result } = weigh('weigh-cap', ['--max-rounds', '2'])
    expect(cli.status).toBe(1)
    expect(cli.stdout).toContain('test/weigh.test.ts: still had runs to make after 2 rounds')
    expect(result.abandonedFiles.map(({ file, cause }) => [relative(fixture('basic'), file), cause])).toEqual([['test/weigh.test.ts', 'round cap']])
    expect(result.counts.Pending).toBeGreaterThan(0)
  }, 120_000)
})

describe('a test that fails in every run with no mutant on', () => {
  it('leaves every mutant its file reaches unconfirmed, naming the test, where the suite would detect them', () => {
    let stdout = ''
    const run = (name: string, env: Record<string, string> = {}): RunResult => {
      const report = reportPath(name)
      const cli = tool(['--root', fixture('basic'), '--strict', '--mutate', 'src/postage.ts', '--static', '--report', report, 'test/postage.test.ts', 'test/postage-tracking.test.ts'], {
        env: { ...process.env, ...env },
      })
      expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
      stdout = cli.stdout
      return JSON.parse(fs.readFileSync(report, 'utf8'))
    }
    const plain = run('postage')
    expect(plain.mutants.map((mutant) => mutant.status)).toEqual(plain.mutants.map(() => 'Killed'))
    const down = run('postage-down', { POSTAGE_RATES_DOWN: '1' })
    const test = 'test/postage.test.ts > charges more for a parcel'
    expect(down.failedBaselines).toEqual([test])
    expect(down.neverPassedTests).toEqual([test])
    const unconfirmed = down.mutants.filter((mutant) => mutant.status === 'Unconfirmed').length
    expect(stdout).toContain(`1 of them never passed, and ${unconfirmed} mutant(s) in the sources their files load are unconfirmed for that alone:\n  ${test}\n`)
    const open = down.mutants.filter((mutant) => mutant.status !== 'Killed')
    // The one at load among them, which no test's own record holds, and one
    // that only another file's test was seen to reach.
    expect(open.map((mutant) => mutant.replacement)).toEqual(expect.arrayContaining(['50 / 2', 'grams >= 500']))
    for (const mutant of open) expect([mutant.replacement, mutant.status, mutant.leftOut]).toEqual([mutant.replacement, 'Unconfirmed', [test]])
  }, 120_000)

  const leftOpen = (name: string, options: string[]) => {
    const report = reportPath(name)
    const quota = report.replace(/\.json$/, '.quota')
    fs.rmSync(quota, { force: true })
    const cli = tool(['--root', fixture('basic'), '--mutate', 'src/postage.ts', '--static', '--report', report, ...options, 'test/postage-quota.test.ts'], {
      env: { ...process.env, POSTAGE_RATES_QUOTA: quota },
    })
    expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
    const result: RunResult = JSON.parse(fs.readFileSync(report, 'utf8'))
    expect(result.neverPassedTests).toEqual([])
    const loaded = result.mutants.find((mutant) => mutant.replacement === '50 / 2')!
    expect([loaded.status, loaded.leftOut]).toEqual(['Unconfirmed', ['test/postage-quota.test.ts > charges more for a parcel within the quota']])
  }

  it('leaves open, for a test left out after it passed, a mutant of a value its file made while loading', () => leftOpen('postage-quota', []), 120_000)

  it('leaves open, for a test left out after it passed, a mutant of a value its file made while loading, with a worker started per whole-file run', () => leftOpen('postage-quota-started', startedOnly), 120_000)
})

describe('a run in which no test runs', () => {
  it('says so and fails, where every mutant would read as not covered', () => {
    const cli = tool(['--root', fixture('basic'), '--mutate', 'src/math.ts', 'no-such-test-file'])
    expect(cli.stdout).toContain('no test ran')
    expect(cli.status).toBe(1)
  }, 180_000)
})

describe('tests that leave a file under version control changed', () => {
  // Inside the repository, so that it resolves the repository's Vitest, and a repository of its own.
  const project = path.join(owner.directory, 'written')

  it('get their verdicts with the files named and a failing exit code', () => {
    fs.rmSync(project, { recursive: true, force: true })
    fs.mkdirSync(path.join(project, 'src'), { recursive: true })
    fs.mkdirSync(path.join(project, 'test'))
    fs.writeFileSync(path.join(project, 'package.json'), '{ "name": "fixture-written", "private": true, "type": "module" }\n')
    fs.copyFileSync(path.join(root, 'fixtures/basic/vitest.config.ts'), path.join(project, 'vitest.config.ts'))
    fs.writeFileSync(path.join(project, 'data.txt'), 'as committed\n')
    fs.writeFileSync(path.join(project, 'src/add.ts'), 'export const add = (a: number, b: number): number => a + b\n')
    fs.writeFileSync(
      path.join(project, 'test/add.test.ts'),
      [
        "import fs from 'node:fs'",
        "import { expect, it } from 'vitest'",
        "import { add } from '../src/add'",
        "it('adds, and leaves a line in a file of the project', () => {",
        "  fs.appendFileSync(new URL('../data.txt', import.meta.url), 'a run was here\\n')",
        '  expect(add(1, 2)).toBe(3)',
        '})',
        '',
      ].join('\n'),
    )
    const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd: project })
    git('init', '-q')
    git('add', '.')
    expect(git('commit', '-q', '-m', 'as committed').status).toBe(0)

    const cli = tool(['--root', project])
    expect(cli.stdout).toContain('1 file(s) under version control differ from before the run')
    expect(cli.stdout).toContain('data.txt')
    expect(cli.status).toBe(1)
  }, 180_000)
})

describe('a project that has Vitest check types with its tests', () => {
  const project = path.join(owner.directory, 'typed')

  it('is told that this is not done, and its tests run without it', () => {
    fs.rmSync(project, { recursive: true, force: true })
    fs.mkdirSync(path.join(project, 'src'), { recursive: true })
    fs.mkdirSync(path.join(project, 'test'))
    fs.writeFileSync(path.join(project, 'package.json'), '{ "name": "fixture-typed", "private": true, "type": "module" }\n')
    fs.writeFileSync(
      path.join(project, 'vitest.config.ts'),
      "import { defineConfig } from 'vitest/config'\nexport default defineConfig({ test: { include: ['test/**/*.test.ts'], typecheck: { enabled: true } } })\n",
    )
    fs.writeFileSync(path.join(project, 'src/add.ts'), 'export const add = (a: number, b: number): number => a + b\n')
    fs.writeFileSync(
      path.join(project, 'test/add.test.ts'),
      "import { expect, it } from 'vitest'\nimport { add } from '../src/add'\nit('adds', () => {\n  expect(add(1, 2)).toBe(3)\n})\n",
    )
    const report = reportPath('typed')
    const cli = tool(['--root', project, '--strict', '--report', report])
    expect(cli.status, cli.stderr).toBe(0)
    expect(cli.stdout).toContain('check types along with its tests')
    const typed = JSON.parse(fs.readFileSync(report, 'utf8')) as RunResult
    expect(typed.leftOut.typeCheck).toBe(true)
    expect(typed.counts.Killed).toBeGreaterThan(0)
  }, 180_000)
})

describe("a file the project's own plugins compile from its source and not once instrumented", () => {
  // The fixture's plugin compiles `box` only as written, and its test holds
  // only for the compiled function. Instrumented, the test failed with no
  // mutant on and the file's mutants were reported as covered by no test,
  // where the suite fails with each of them.
  it.each(['vitest3', 'vitest', 'vitest51'])('is left out and named with why, and the other file is mutated, with %s', (version) => {
    const project = path.join(owner.directory, `compiled-${version}`)
    fs.rmSync(project, { recursive: true, force: true })
    fs.cpSync(path.join(root, 'fixtures/compiled'), project, { recursive: true, filter: (source) => path.basename(source) !== 'node_modules' })
    fs.mkdirSync(path.join(project, 'node_modules'))
    fs.symlinkSync(path.join(root, 'node_modules', version), path.join(project, 'node_modules/vitest'), 'junction')
    const report = reportPath(`compiled-${version}`)
    const cli = tool(['--root', project, '--strict', '--mutate', 'src/{box,double}.js', '--report', report])
    expect(cli.status, cli.stdout + cli.stderr).toBe(0)
    const result = JSON.parse(fs.readFileSync(report, 'utf8')) as RunResult
    const reason = "the project's plugins do not compile its instrumented code as they compile its source (only its source imports /src/memoize.js), so its tests would not run the code the suite runs"
    expect(result.skippedFiles).toEqual([{ file: 'src/box.js', reason }])
    expect(cli.stdout).toContain(`1 file(s) could not be mutated and were left out:\n  src/box.js: ${reason}`)
    expect(result.failedBaselines).toEqual([])
    expect(result.mutants.map((mutant) => `${mutant.file} ${mutant.replacement} ${mutant.status}`).sort()).toEqual(['src/double.js value / 2 Killed', 'src/double.js {} Killed'])
  }, 180_000)
})
