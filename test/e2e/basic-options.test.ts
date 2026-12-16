import fs from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { basicRunMs, runBasic } from '../helpers/basic.ts'
import { createE2E } from '../helpers/e2e.ts'
import { addonTarget } from '../../src/platform.ts'
import type { RunResult } from '../../src/run.ts'

const owner = createE2E('basic-options')
afterAll(() => owner.cleanup())
const { fixture, tool, reportPath } = owner

let result: RunResult
beforeAll(() => {
  result = runBasic(owner).result
}, basicRunMs)

describe('with a limit on the test files a mutant is run against', () => {
  it('reports a mutant with files left as unconfirmed, and no other verdict differently', () => {
    const report = reportPath('confirm')
    const cli = tool(['--root', fixture('basic'), '--confirm', '1', '--report', report])
    expect(cli.status, cli.stderr).toBe(0)
    const limited: RunResult = JSON.parse(fs.readFileSync(report, 'utf8'))
    // Only the hook of the farther file fails with `reset` emptied; the nearest file passes.
    const emptied = limited.mutants.find((m) => m.file === 'src/tally.ts' && m.location.start.line === 17)!
    expect(result.mutants[emptied.id].status).toBe('Killed')
    expect(emptied.status).toBe('Unconfirmed')
    expect(emptied.confirmed).toEqual({ passed: 1, open: 1 })
    expect(cli.stdout).toContain('Unconfirmed (passed 1 of 2 files) src/tally.ts:17')
    for (const mutant of limited.mutants) {
      if (mutant.status !== 'Unconfirmed') expect(`${mutant.id} ${mutant.status}`).toBe(`${mutant.id} ${result.mutants[mutant.id].status}`)
      else expect(['Killed', 'Timeout', 'Survived', 'Unconfirmed']).toContain(result.mutants[mutant.id].status)
    }
    // What the run without the limit said the limit would leave out is an upper bound on what it did.
    const lost = limited.mutants.filter((m) => m.status === 'Unconfirmed' && ['Killed', 'Timeout'].includes(result.mutants[m.id].status)).length
    expect(result.nearest!.detected.slice(1).reduce((sum, count) => sum + count, 0)).toBeGreaterThanOrEqual(lost)
    expect(limited.nearest).toBeUndefined()
  }, basicRunMs)
})

describe('with leads taken at their word', () => {
  it('reports a mutant a test failed with as led, and no other verdict differently', () => {
    const report = reportPath('led')
    const cli = tool(['--root', fixture('basic'), '--led', '--report', report])
    expect(cli.status, cli.stderr).toBe(0)
    const led: RunResult = JSON.parse(fs.readFileSync(report, 'utf8'))
    expect(led.counts.Led).toBeGreaterThan(0)
    const runs = ({ started, lost, ...copied }: RunResult['wholeRuns']) => started + Object.values(copied).reduce((sum, count) => sum + count, 0)
    expect(runs(led.wholeRuns)).toBeLessThan(runs(result.wholeRuns))
    const kind = (status: string) => (status === 'Timeout' ? 'Killed' : status)
    for (const mutant of led.mutants) {
      // A failure next to other runs is left at that too, and that mutant is
      // unconfirmed. Without the option the run made with nothing else running
      // settles it, but for those of `frames.ts`, which fail only where V8 runs
      // on one thread and pass there, in a worker started for it.
      if (mutant.besideOnly) {
        const settled = mutant.file === 'src/frames.ts' ? 'Unconfirmed' : 'Killed'
        expect(`${mutant.id} ${mutant.status} ${kind(result.mutants[mutant.id].status)}`).toBe(`${mutant.id} Unconfirmed ${settled}`)
      } else if (mutant.status !== 'Led') expect(`${mutant.id} ${kind(mutant.status)}`).toBe(`${mutant.id} ${kind(result.mutants[mutant.id].status)}`)
      else {
        expect(mutant.led!.tests.length).toBeGreaterThan(0)
        expect(['Killed', 'Timeout', 'Survived']).toContain(result.mutants[mutant.id].status)
      }
    }
    expect(cli.stdout).toMatch(/--led: \d+ mutant\(s\) failed a test while trying it/)
    // A try that ran out of the time Vitest gives the test has no control
    // run after it to say the test passes without the mutant: no lead.
    const delayed = led.mutants.find((m) => m.file === 'src/delay.ts' && m.location.start.line === 2 && m.replacement === 'false')!
    expect(`${delayed.status} ${delayed.besideOnly}`).toBe('Unconfirmed test/delay.test.ts')
  }, basicRunMs)
})

describe('with --fast', () => {
  let cli: ReturnType<typeof tool>
  let fast: RunResult
  /** What that run's workers wrote of `warmup.test.ts`. */
  let warmup: { type: string; pid: number; id?: string; test?: string; verdict?: string; copied?: boolean; killed?: number[] }[] = []
  beforeAll(() => {
    const report = reportPath('fast')
    cli = tool(['--root', fixture('basic'), '--fast', '--report', report])
    expect(cli.status, cli.stderr).toBe(0)
    fast = JSON.parse(fs.readFileSync(report, 'utf8'))
    // Read now: the other runs of the fixture below replace them.
    const records = path.join(fixture('basic'), 'node_modules/.vitant/session/results')
    warmup = fs.readdirSync(records)
      .flatMap((name) => fs.readFileSync(path.join(records, name), 'utf8').split('\n'))
      .filter((line) => line.includes('test/warmup.test.ts'))
      .map((line) => JSON.parse(line))
  }, basicRunMs)

  it('leads only by tests that failed with their file to themselves, and settles failures next to other runs', () => {
    expect(fast.counts.Led).toBeGreaterThan(0)
    const kind = (status: string) => (status === 'Timeout' ? 'Killed' : status)
    for (const mutant of fast.mutants) {
      expect(mutant.besideOnly).toBeUndefined()
      const plain = kind(result.mutants[mutant.id].status)
      // Without the option the mutants of `frames.ts` are unconfirmed: they fail where V8 runs on one thread.
      if (mutant.status === 'Led') {
        expect(mutant.led!.sole).toBe(true)
        expect(['Killed', 'Survived', 'Unconfirmed']).toContain(plain)
      } else if (mutant.status === 'Unconfirmed') expect(['Killed', 'Survived', 'Unconfirmed']).toContain(plain)
      else expect(`${mutant.id} ${kind(mutant.status)}`).toBe(`${mutant.id} ${plain}`)
    }
    // The delayed test leads to nothing, so its failure is made again alone as without the option.
    const delayed = fast.mutants.find((m) => m.file === 'src/delay.ts' && m.location.start.line === 2 && m.replacement === 'false')!
    expect(kind(delayed.status)).toBe(kind(result.mutants[delayed.id].status))
    // The test that cannot run twice is in the farther file, which is not run with the mutant: its one run in a copy leads.
    const stamped = fast.mutants.find((m) => m.file === 'src/stamp.ts' && m.replacement === 'count >= 1')!
    expect(result.mutants[stamped.id].status).toBe('Killed')
    expect(stamped.status).toBe('Led')
    expect(stamped.led).toEqual({ tests: ['test/stamp.once.test.ts > stamps a single count once'], sole: true })
    // What the grid's file runs as it loads its test does not try: a run of the file says, with no lead.
    const laidOut = fast.mutants.filter((m) => m.file === 'src/grid.ts')
    expect(laidOut.length).toBeGreaterThan(0)
    for (const mutant of laidOut) expect(`${mutant.id} ${kind(mutant.status)}`).toBe(`${mutant.id} Killed`)
    const { Killed, Timeout, Led, Survived, Unconfirmed, NoCoverage } = fast.counts
    const score = ((Killed + Timeout + Led) / (Killed + Timeout + Led + Survived + Unconfirmed + NoCoverage)) * 100
    expect(cli.stdout).toContain(`score ${score.toFixed(2)}%`)
    expect(cli.stdout).toMatch(/--fast: \d+ mutant\(s\) failed a test with its file to itself/)
  })

  it.skipIf(!addonTarget())('makes the trial of a lead in a copy before its test where what the file held as it loaded is over by then', () => {
    // `warmup.test.ts` ends loading with work under way, which the first test's hook waits out.
    for (const line of [10, 14]) {
      const lead = fast.mutants.find((m) => m.file === 'src/warmup.ts' && m.location.start.line === line && m.replacement === '{}')!
      expect(lead.status).toBe('Led')
      const trials = warmup.filter((record) => record.type === 'test' && record.copied && record.killed?.includes(lead.id))
      expect(trials).toHaveLength(1)
      // A copy made before the test loads nothing itself, and the process it
      // was copied from, which ran the tests before with no mutant on, passes the test.
      expect(warmup.some((record) => record.type === 'loaded' && record.pid === trials[0].pid)).toBe(false)
      expect(warmup.some((record) => record.type === 'apart' && record.test === trials[0].id && record.verdict === 'passed')).toBe(true)
    }
  })
})

describe('in shares', () => {
  it('gives every mutant of two shares merged the verdict of one run of all of them', () => {
    const reports = [1, 2].map((index) => {
      const report = reportPath(`shard-${index}`)
      const cli = tool(['--root', fixture('basic'), '--shard', `${index}/2`, '--report', report])
      expect(cli.status, cli.stderr).toBe(0)
      return report
    })
    const shares: RunResult[] = reports.map((report) => JSON.parse(fs.readFileSync(report, 'utf8')))
    const files = shares.map((share) => new Set(share.mutants.map((m) => m.file)))
    expect([...files[0]].filter((file) => files[1].has(file))).toEqual([])
    expect(shares.every((share) => share.mutants.length > 0)).toBe(true)

    const merged = reportPath('merged')
    const cli = tool(['merge', '--report', merged, ...reports])
    expect(cli.status, cli.stderr).toBe(0)
    const kind = (status: string) => (status === 'Timeout' ? 'Killed' : status)
    const verdicts = (run: RunResult) =>
      run.mutants.map((m) => `${m.id} ${m.file}:${m.location.start.line}:${m.location.start.column} ${m.replacement} ${kind(m.status)}`)
    expect(verdicts(JSON.parse(fs.readFileSync(merged, 'utf8')))).toEqual(verdicts(result))

    // A share left out would leave its mutants out of the score without a word.
    const partial = tool(['merge', '--report', reportPath('partial'), reports[0]])
    expect(partial.status).toBe(2)
    expect(partial.stderr).toContain('2 shares need each of 1, 2 once')
  }, 540_000)
})

describe('with a mutant put back after the runs of its file', () => {
  // A test that fails with a mutant has the tests after it in the round pass
  // the mutant over, which for one put back after its file's runs failed
  // without settling it leaves one more test a round: with one worker, the
  // five tests that step left after the first one's lead would fail with
  // it one a round, in rounds 5 to 9.
  it('lets the tests of a file already run with a mutant fail with it together, not one a round', () => {
    const counter = path.join(fs.mkdtempSync(path.join(owner.directory, 'again-')), 'runs')
    const cli = tool(['--root', fixture('again'), '--max-workers', '1', '--timeout-factor', '1', '--timeout-ms', '100', '--report', reportPath('again')], {
      env: { ...process.env, AGAIN_COUNT: counter },
    })
    expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
    const records = path.join(fixture('again'), 'node_modules/.vitant/session/results')
    const seen = fs.readdirSync(records).flatMap((name) => fs.readFileSync(path.join(records, name), 'utf8').split('\n')).filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; mode?: string; round?: number; startedAt?: number; at: number; killed?: number[]; timedOut?: number[] })
    const rounds = seen.filter((record) => record.type === 'round')
    const roundOf = (at: number) => rounds.find((round) => at > round.startedAt! && at <= round.at)?.round
    const leadRounds = new Map<number, Set<number | undefined>>()
    for (const record of seen) {
      if (record.type !== 'test' || record.mode !== 'planned') continue
      for (const mutant of [...(record.killed ?? []), ...(record.timedOut ?? [])]) {
        leadRounds.set(mutant, (leadRounds.get(mutant) ?? new Set()).add(roundOf(record.at)))
      }
    }
    // The fixture's second run in which `steps()` does not reach three as it
    // loads is one mutant's, which the six tests that step fail with: after
    // the first one's lead, one more tries it first, in a round of its own,
    // and the other four in the next.
    const shown = JSON.stringify([...leadRounds].map(([mutant, inRounds]) => [mutant, [...inRounds]]))
    expect([...leadRounds].filter(([, inRounds]) => inRounds.size > 2), shown).toEqual([])
    const leads = seen.filter((record) => record.type === 'test' && record.mode === 'planned' && (record.killed?.length ?? 0) + (record.timedOut?.length ?? 0) > 0)
    expect(leads.length, shown).toBeGreaterThanOrEqual(3)
    const run: RunResult = JSON.parse(fs.readFileSync(reportPath('again'), 'utf8'))
    expect(run.mutants.filter((m) => m.status === 'Pending')).toEqual([])
  }, basicRunMs)
})
