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

describe('by default', () => {
  let cli: ReturnType<typeof tool>
  let run: RunResult
  /** What that run's workers wrote of `warmup.test.ts`. */
  let warmup: { type: string; pid: number; id?: string; test?: string; verdict?: string; copied?: boolean; killed?: number[] }[] = []
  beforeAll(() => {
    const report = reportPath('default')
    cli = tool(['--root', fixture('basic'), '--report', report])
    expect(cli.status, cli.stderr).toBe(0)
    run = JSON.parse(fs.readFileSync(report, 'utf8'))
    // Read now: the other runs of the fixture below replace them.
    const records = path.join(fixture('basic'), 'node_modules/.vitant/session/results')
    warmup = fs.readdirSync(records)
      .flatMap((name) => fs.readFileSync(path.join(records, name), 'utf8').split('\n'))
      .filter((line) => line.includes('test/warmup.test.ts'))
      .map((line) => JSON.parse(line))
  }, basicRunMs)

  // Without the addon no worker is copied, so no lead is taken.
  it.skipIf(!addonTarget())('leads only by tests that failed with their file to themselves', () => {
    expect(run.counts.Led).toBeGreaterThan(0)
    // The test that cannot run twice is in the farther file, which is not run with the mutant: its one run in a copy leads.
    const stamped = run.mutants.find((m) => m.file === 'src/stamp.ts' && m.replacement === 'count >= 1')!
    expect(result.mutants[stamped.id].status).toBe('Killed')
    expect(stamped.status).toBe('Led')
    expect(stamped.led).toEqual({ tests: ['test/stamp.once.test.ts > stamps a single count once'] })
    // Two tests fail with it, and only the one in the farther file in a run of its file: led by that one, whichever came to it first.
    const kept = run.mutants.find((m) => m.file === 'src/tokens.ts' && m.location.start.line === 6 && m.mutator === 'ArrayDeclaration')!
    expect(result.mutants[kept.id].status).toBe('Killed')
    expect(kept.status).toBe('Led')
    expect(kept.led).toEqual({ tests: ['test/tokens.copy.test.ts > hands every caller a copy of its own'] })
    expect(cli.stdout).toMatch(/\d+ mutant\(s\) failed a test with its file to itself and again in a copy that had tried nothing/)
    // The visitor's test fails its first try and the run without it after, and runs twice all the same: it
    // is not given the one run in a copy that, made after the staff's test, numbers a badge the staff hold.
    const counted = run.mutants.find((m) => m.file === 'src/badge.ts' && m.replacement === 'next - 1')!
    expect(result.mutants[counted.id].status).toBe('Survived')
    expect(['Survived', 'Unconfirmed']).toContain(counted.status)
  })

  it('settles failures next to other runs, runs a mutant against its nearest test file alone, and leaves no other verdict as --strict has it', () => {
    expect(run.mode).toBe('default')
    const runs = ({ started, lost, ...copied }: RunResult['wholeRuns']) => started + Object.values(copied).reduce((sum, count) => sum + count, 0)
    expect(runs(run.wholeRuns)).toBeLessThan(runs(result.wholeRuns))
    const kind = (status: string) => (status === 'Timeout' ? 'Killed' : status)
    for (const mutant of run.mutants) {
      const strict = kind(result.mutants[mutant.id].status)
      // With `--strict` the mutants of `frames.ts` are unconfirmed: they fail where V8 runs on one thread.
      if (mutant.status === 'Led') expect(['Killed', 'Survived', 'Unconfirmed']).toContain(strict)
      else if (mutant.status === 'Unconfirmed') expect(['Killed', 'Survived', 'Unconfirmed']).toContain(strict)
      else expect(`${mutant.id} ${kind(mutant.status)}`).toBe(`${mutant.id} ${strict}`)
    }
    // The suite passes with it and only a copy fails it: led, which is a lead's word and never Killed, which wants a failure outside a copy.
    const homed = run.mutants.find((m) => m.file === 'src/home.ts' && m.location.start.line === 5 && m.replacement === 'true')!
    expect(homed.status).toBe('Led')
    // And it leaves the mutants the suite fails with, which fail the same test, detected.
    for (const [line, replacement] of [[4, '{}'], [6, 'false']] as const) {
      const real = run.mutants.find((m) => m.file === 'src/home.ts' && m.location.start.line === line && m.replacement === replacement && m.status !== 'NoCoverage')!
      expect(['Killed', 'Led']).toContain(real.status)
    }
    // The delayed test leads to nothing, so its failure is made again alone as with `--strict`.
    const delayed = run.mutants.find((m) => m.file === 'src/delay.ts' && m.location.start.line === 2 && m.replacement === 'false')!
    expect(kind(delayed.status)).toBe(kind(result.mutants[delayed.id].status))
    // What the grid's file runs as it loads its test does not try: a run of the file says, with no lead.
    const laidOut = run.mutants.filter((m) => m.file === 'src/grid.ts')
    expect(laidOut.length).toBeGreaterThan(0)
    for (const mutant of laidOut) expect(`${mutant.id} ${kind(mutant.status)}`).toBe(`${mutant.id} Killed`)
    // Only the hook of the farther file fails with `reset` emptied; the nearest file passes.
    const emptied = run.mutants.find((m) => m.file === 'src/tally.ts' && m.location.start.line === 17)!
    expect(result.mutants[emptied.id].status).toBe('Killed')
    expect(emptied.status).toBe('Unconfirmed')
    expect(emptied.confirmed).toEqual({ passed: 1, open: 1 })
    expect(cli.stdout).toContain('Unconfirmed (passed 1 of 2 files) src/tally.ts:17')
    // What the run with `--strict` said the limit would leave out is an upper bound on what it did.
    const lost = run.mutants.filter((m) => m.status === 'Unconfirmed' && m.confirmed && ['Killed', 'Timeout'].includes(result.mutants[m.id].status)).length
    expect(result.nearest!.detected.slice(1).reduce((sum, count) => sum + count, 0)).toBeGreaterThanOrEqual(lost)
    expect(run.nearest).toBeUndefined()
    const { Killed, Timeout, Led, Survived, Unconfirmed, NoCoverage } = run.counts
    const score = ((Killed + Timeout + Led) / (Killed + Timeout + Led + Survived + Unconfirmed + NoCoverage)) * 100
    expect(cli.stdout).toContain(`score ${score.toFixed(2)}%`)
  })

  it.skipIf(!addonTarget())('makes the trial of a lead in a copy before its test where what the file held as it loaded is over by then', () => {
    // `warmup.test.ts` ends loading with work under way, which the first test's hook waits out.
    for (const line of [10, 14]) {
      const lead = run.mutants.find((m) => m.file === 'src/warmup.ts' && m.location.start.line === line && m.replacement === '{}')!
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

describe('with a mutant one test fails with only where it has run before in the process, and another in every run', () => {
  const spurious = 'splits a text into words'
  const genuine = 'hands every caller a copy of its own'
  const second = 'hands a second caller a copy of its own'
  const kept = (run: RunResult) => run.mutants.find((m) => m.file === 'src/tokens.ts' && m.location.start.line === 6 && m.mutator === 'ArrayDeclaration')!
  type Record = { type: string; mode?: string; name?: string; at: number; baseline?: string; killed?: number[] }
  // Which of the two comes to the mutant first is a matter of timing. With one
  // worker the first round takes the files biggest first, so padding one puts it first.
  const tokens = (name: string, options: { first: 'wide' | 'copy'; strict?: boolean; twice?: boolean }) => {
    const project = path.join(owner.directory, `tokens-${name}`)
    for (const file of ['package.json', 'vitest.config.ts', 'src/tokens.ts', 'test/tokens.wide.test.ts', 'test/tokens.copy.test.ts']) {
      fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true })
      fs.copyFileSync(path.join(fixture('basic'), file), path.join(project, file))
    }
    fs.appendFileSync(path.join(project, `test/tokens.${options.first}.test.ts`), `\n// ${'-'.repeat(2000)}\n`)
    if (options.twice) {
      fs.appendFileSync(
        path.join(project, 'test/tokens.copy.test.ts'),
        `\nit('${second}', () => {\n  tokens('c d').pop()\n  expect(tokens('c d')).toEqual(['c', 'd'])\n})\n`,
      )
    }
    const report = reportPath(`tokens-${name}`)
    const cli = tool(['--root', project, '--max-workers', '1', ...(options.strict ? ['--strict'] : []), '--report', report])
    expect(cli.status, cli.stderr).toBe(0)
    const results = path.join(project, 'node_modules/.vitant/session/results')
    const records = fs.readdirSync(results)
      .flatMap((name) => fs.readFileSync(path.join(results, name), 'utf8').split('\n'))
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record)
      .filter((record) => record.type === 'test')
      .sort((a, b) => a.at - b.at)
    const of = (mode: string, name: string) => records.filter((record) => record.mode === mode && record.name === name)
    return { run: JSON.parse(fs.readFileSync(report, 'utf8')) as RunResult, records, probe: (name: string) => of('probe', name)[0], planned: (name: string) => of('planned', name) }
  }

  it.skipIf(!addonTarget())('is led by the test that detects it whichever of them comes to it first, as the suite detects it', () => {
    expect(result.mutants[kept(result).id].status).toBe('Killed')
    for (const [first, failing, after] of [['wide', spurious, genuine], ['copy', genuine, spurious]] as const) {
      const { run, probe, planned } = tokens(`${first}-first`, { first })
      const mutant = kept(run)
      expect(probe(failing).killed).toContain(mutant.id)
      expect(probe(after).killed).not.toContain(mutant.id)
      expect(`${first} first: ${mutant.status}`).toBe(`${first} first: Led`)
      expect(mutant.led).toEqual({ tests: [`test/tokens.copy.test.ts > ${genuine}`] })
      if (first === 'wide') expect(planned(genuine).some((record) => record.baseline !== 'skip' && record.killed?.includes(mutant.id))).toBe(true)
    }
  }, 240_000)

  it.skipIf(!addonTarget())('is killed with --strict whichever of them comes to it first', () => {
    for (const first of ['wide', 'copy'] as const) {
      const mutant = kept(tokens(`${first}-first-strict`, { first, strict: true }).run)
      expect(`${first} first: ${mutant.status}`).toBe(`${first} first: Killed`)
    }
  }, 240_000)

  // The first of them to fail with it in that round would have the other pass it over, for one more round each.
  it.skipIf(!addonTarget())('is tried by each test that detects it once the first failure came to nothing, the later one too', () => {
    const { run, records, planned } = tokens('wide-first-twice', { first: 'wide', twice: true })
    const mutant = kept(run)
    // A trial runs the test in a copy with its baseline skipped.
    const tried = (name: string) => planned(name).filter((record) => record.baseline !== 'skip' && record.killed?.includes(mutant.id))
    expect(tried(genuine)).toHaveLength(1)
    expect(tried(second)).toHaveLength(1)
    // One process can write both in one millisecond: the sort keeps its order.
    expect(records.indexOf(tried(second)[0])).toBeGreaterThan(records.indexOf(tried(genuine)[0]))
    expect(mutant.status).toBe('Led')
  }, 240_000)
})

describe('in shares', () => {
  it('gives every mutant of two shares merged the verdict of one run of all of them', () => {
    const reports = [1, 2].map((index) => {
      const report = reportPath(`shard-${index}`)
      const cli = tool(['--root', fixture('basic'), '--strict', '--shard', `${index}/2`, '--report', report])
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
    const cli = tool(['--root', fixture('again'), '--strict', '--max-workers', '1', '--timeout-factor', '1', '--timeout-ms', '100', '--report', reportPath('again')], {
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
