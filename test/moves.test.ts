import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { check, defaultSet, type Job, jobsOf, moveOf, movesBetween, type Pair, planSlots } from '../bench/moves.ts'
import { vitantTools } from '../bench/tools.ts'
import type { RunResult } from '../src/run.ts'

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vitant-moves-'))
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

it('tells a move between detected and undetected from the benign ones and from those without a verdict', () => {
  expect(moveOf('Killed', 'Killed')).toBeUndefined()
  expect(moveOf('Killed', 'Survived')).toBe('detection')
  expect(moveOf('NoCoverage', 'Timeout')).toBe('detection')
  expect(moveOf('Timeout', 'Killed')).toBe('detected alike')
  expect(moveOf('Killed', 'Led')).toBe('detected alike')
  expect(moveOf('Led', 'Survived')).toBe('detection')
  expect(moveOf('NoCoverage', 'Led')).toBe('detection')
  expect(moveOf('Led', 'Unconfirmed')).toBe('without a verdict')
  expect(moveOf('Survived', 'NoCoverage')).toBe('survived or no coverage')
  expect(moveOf('Killed', 'Static')).toBe('without a verdict')
  expect(moveOf('Unconfirmed', 'Survived')).toBe('without a verdict')
  expect(moveOf('Survived', 'Pending')).toBe('without a verdict')
})

it('plans a job a shard, with base and head in two where a scope is run apart', () => {
  const jobs = jobsOf([
    { target: 'n8n', scope: 'proxy', shards: 1, runner: 'ubuntu-24.04', path: 'copies', apart: true },
    { target: 'h3', scope: 'utils', shards: 2, runner: 'ubuntu-24.04', path: 'no-clone' },
  ])
  expect(jobs.map((job) => [job.artifact, job.shard, job.tools])).toEqual([
    ['compare-n8n-proxy-ubuntu-24.04-copies-base-1of1', '1/1', 'vitant-base'],
    ['compare-n8n-proxy-ubuntu-24.04-copies-head-1of1', '1/1', 'vitant'],
    ['compare-h3-utils-ubuntu-24.04-no-clone-1of2', '1/2', 'vitant-no-clone-base,vitant-no-clone'],
    ['compare-h3-utils-ubuntu-24.04-no-clone-2of2', '2/2', 'vitant-no-clone-base,vitant-no-clone'],
  ])
  // Each pair names a tool for either commit; the head of `default-to-strict` runs with `--strict`, its base without.
  const tools = (pair: Pair) => jobsOf([{ target: 'h3', scope: 'utils', shards: 1, runner: 'ubuntu-24.04', path: 'copies' }, { target: 'h3', scope: 'utils', shards: 1, runner: 'ubuntu-24.04', path: 'no-clone' }], pair).map((job) => job.tools)
  expect(tools('strict')).toEqual(['vitant-strict-base,vitant-strict', 'vitant-strict-no-clone-base,vitant-strict-no-clone'])
  expect(tools('default-to-strict')).toEqual(['vitant-base,vitant-strict', 'vitant-no-clone-base,vitant-strict-no-clone'])
  for (const tool of [...tools('strict'), ...tools('default-to-strict')].flatMap((pair) => pair.split(','))) expect(vitantTools).toContain(tool)
  const all = jobsOf(planSlots('', true))
  expect(new Set(all.map((job) => job.artifact)).size).toBe(all.length)
  expect(jobsOf(planSlots('', false)).every((job) => job.runner === 'ubuntu-24.04')).toBe(true)
  expect(planSlots('', true)).toEqual(defaultSet)
})

it('plans the scopes given in place of the set, and refuses one the benchmark does not have', () => {
  expect(planSlots(' ufo:all  n8n:proxy:3 ', true)).toEqual([
    { target: 'ufo', scope: 'all', shards: 1, runner: 'ubuntu-24.04', path: 'copies' },
    { target: 'n8n', scope: 'proxy', shards: 3, runner: 'ubuntu-24.04', path: 'copies' },
  ])
  expect(() => planSlots('ufo:nothing', false)).toThrow('no scope ufo nothing')
  expect(() => planSlots('ufo:all:0', false)).toThrow('shards must be a whole number above 0')
  expect(() => planSlots('h3:toString', false)).toThrow('no scope h3 toString')
  expect(() => planSlots('ufo:all ufo:all:2', false)).toThrow('ufo:all is given twice')
  expect(() => planSlots('headlamp:api:8', false)).toThrow('headlamp lets a run take 300 minutes, more than a compare job has')
})

const mutant = (file: string, line: number, status: string, end = 5) => ({
  id: 0, file, mutator: 'BooleanLiteral', replacement: 'false', status, static: false, coveredBy: 1, killedBy: 0,
  location: { start: { line, column: 4 }, end: { line, column: end } },
})

function report(index: number, count: number, mutants: ReturnType<typeof mutant>[]) {
  const counts = { Killed: 0, Survived: 0, Unconfirmed: 0, Led: 0, Timeout: 0, NoCoverage: 0, Static: 0, Pending: 0 } as Record<string, number>
  for (const { status } of mutants) counts[status]++
  return {
    mutants, counts, shard: { index, count }, vitestVersion: '5.1.0',
    timings: { generateMs: 1, compareMs: 1, vitestMs: 1, totalMs: 1 }, testFiles: 1, tests: 1,
    failedBaselines: [], neverPassedTests: [], flakyTests: [], leftOut: { projects: {}, typeTests: 0, browserTests: 0 },
    quietRuns: { failed: 0, passed: 0 }, exclusiveFiles: [], unsureFiles: [], changedFiles: [], removedTempDirs: [],
    nonRepeatableTests: [], suiteErrors: [], abandonedFiles: [], rounds: 1,
    wholeRuns: { started: 1, 'copied before load': 0, 'copied while loading': 0, 'copied after load': 2, 'copied before a test': 0, lost: 0 },
    work: { trials: 3, trialCpuMs: 1, wholeMs: { passed: 1, detected: 1 }, workers: 1 }, unplaced: 0, skippedFiles: [],
  }
}

/** Writes what a job of the compare workflow uploads: its summary and each tool's report. */
function job(entry: Job, reports: Record<string, ReturnType<typeof report>>, exitCode = 0) {
  const at = path.join(dir, entry.artifact)
  fs.mkdirSync(at, { recursive: true })
  const timings = Object.fromEntries(Object.keys(reports).map((tool) => [tool, { seconds: [10], exitCodes: [exitCode] }]))
  fs.writeFileSync(path.join(at, 'summary.json'), JSON.stringify({ machine: { cpu: 'Test CPU' }, timings }))
  for (const [tool, made] of Object.entries(reports)) fs.writeFileSync(path.join(at, `${tool}.json`), JSON.stringify(made))
}

// In this process rather than through the command: a slow runner busy with the other test files
// took seconds to start each `node`, and a case with several checks outran Vitest's timeout.
const compare = (jobs: Job[]) => check(jobs, dir)

/** Runs the command the compare workflow runs, for what only the process shows. */
function cli(jobs: Job[]) {
  const plan = path.join(dir, 'jobs.json')
  fs.writeFileSync(plan, JSON.stringify(jobs))
  return spawnSync(process.execPath, [path.join(import.meta.dirname, '../bench/moves.ts'), 'check', '--plan', plan, dir], { encoding: 'utf8' })
}

// A target with no stored ground truth, so that only the two commits are held against each other.
const slot = { target: '.moves-test', scope: 'scope', shards: 2, runner: 'ubuntu-24.04', path: 'copies' } as const

it('lists every moved mutant of the merged shares and fails on a move between detected and undetected', () => {
  const [first, second] = jobsOf([slot])
  job(first, {
    'vitant-base': report(1, 2, [mutant('a.ts', 1, 'Killed'), mutant('a.ts', 1, 'Survived', 9)]),
    vitant: report(1, 2, [mutant('a.ts', 1, 'Timeout'), mutant('a.ts', 1, 'Survived', 9)]),
  })
  // The head deals b.ts to the other share: shares are compared merged, not one by one.
  job(second, {
    'vitant-base': report(2, 2, [mutant('b.ts', 2, 'Survived'), mutant('c.ts', 3, 'Survived')]),
    vitant: report(2, 2, [mutant('c.ts', 3, 'NoCoverage')]),
  })
  fs.writeFileSync(path.join(dir, first.artifact, 'vitant.json'), JSON.stringify(report(1, 2, [mutant('a.ts', 1, 'Timeout'), mutant('a.ts', 1, 'Survived', 9), mutant('b.ts', 2, 'Killed')])))
  const run = compare([first, second])
  expect(run.passed, run.summary).toBe(false)
  expect(run.summary).toContain('**1 mutant(s) moved between detected and undetected; 0 other problem(s).**')
  expect(run.summary).toContain('- b.ts:2:5-2:6 BooleanLiteral `false`: Survived → Killed')
  expect(run.summary).toContain('Among Killed, Timeout and Led, benign: 1')
  expect(run.summary).toContain('- a.ts:1:5-1:6 BooleanLiteral `false`: Killed → Timeout')
  expect(run.summary).toContain('Between Survived and NoCoverage, which the suite passes alike: 1')
  expect(run.summary).not.toContain('a.ts:1:5-1:10')
  expect(run.summary).toContain('| vitant | Killed 1, Survived 1, Timeout 1, NoCoverage 1 | 6 whole-file runs, 6 trials | 10 s | Test CPU | no ground truth stored |')
})

it('lists apart a move of a mutant whose verdict the stored ground truth explains', () => {
  const base = report(1, 1, [mutant('a.ts', 1, 'Survived'), mutant('a.ts', 2, 'Survived')]) as unknown as RunResult
  const head = report(1, 1, [mutant('a.ts', 1, 'Timeout'), mutant('a.ts', 2, 'Timeout')]) as unknown as RunResult
  const explained = new Set([JSON.stringify(['a.ts', 1, 4, 1, 5, 'BooleanLiteral', 'false'])])
  expect(movesBetween(base, head, explained).moved.map(({ mutant, move }) => [mutant.location.start.line, move])).toEqual([[1, 'explained'], [2, 'detection']])
})

it('passes where only benign moves happened, and fails where a share or a run is missing', () => {
  const [first, second] = jobsOf([slot])
  job(first, { 'vitant-base': report(1, 2, [mutant('a.ts', 1, 'Killed')]), vitant: report(1, 2, [mutant('a.ts', 1, 'Timeout')]) })
  job(second, { 'vitant-base': report(2, 2, [mutant('b.ts', 1, 'Static')]), vitant: report(2, 2, [mutant('b.ts', 1, 'Killed')]) })
  const benign = compare([first, second])
  expect(benign.passed, benign.summary).toBe(true)
  expect(benign.summary).toContain('No mutant moved between detected and undetected in 1 scope runs, and every report holds against the suite; no stored ground truth for .moves-test scope.')
  expect(benign.summary).toContain('To or from a status without a verdict (Static, Unconfirmed, Pending): 1')

  fs.rmSync(path.join(dir, second.artifact), { recursive: true })
  const missing = compare([first, second])
  expect(missing.passed).toBe(false)
  expect(missing.summary).toContain(`**${second.name}: no results**`)
  expect(missing.summary).toContain('Not compared: a share of one commit is missing.')

  job(second, { 'vitant-base': report(2, 2, [mutant('b.ts', 1, 'Static')]), vitant: report(2, 2, [mutant('b.ts', 1, 'Killed')]) }, 1)
  const failed = compare([first, second])
  expect(failed.passed).toBe(false)
  expect(failed.summary).toContain(`**${second.name}: vitant exited with 1**`)
})

// Each case has one problem alone, so that the verdict says that this problem fails the run.
it('fails on a mutant left pending', () => {
  const [only] = jobsOf([{ ...slot, shards: 1 }])
  job(only, { 'vitant-base': report(1, 1, [mutant('a.ts', 1, 'Killed')]), vitant: report(1, 1, [mutant('a.ts', 1, 'Pending')]) })
  const run = compare([only])
  expect(run.passed).toBe(false)
  expect(run.summary).toContain('**0 mutant(s) moved between detected and undetected; 1 other problem(s).**')
  expect(run.summary).toContain(`**${only.name}: vitant left 1 mutant(s) pending**`)
})

it('fails on mutants of one commit only, of the base or of the head', () => {
  const [first, second] = jobsOf([slot])
  job(first, { 'vitant-base': report(1, 2, [mutant('a.ts', 1, 'Killed')]), vitant: report(1, 2, [mutant('a.ts', 1, 'Killed')]) })
  job(second, { 'vitant-base': report(2, 2, [mutant('b.ts', 1, 'Killed'), mutant('b.ts', 2, 'Killed')]), vitant: report(2, 2, []) })
  const dropped = compare([first, second])
  expect(dropped.passed).toBe(false)
  expect(dropped.summary).toContain('**0 mutant(s) moved between detected and undetected; 1 other problem(s).**')
  expect(dropped.summary).toContain('**Mutants of one commit only: 2 of the base (b.ts 2), 0 of the head.**')

  job(second, { 'vitant-base': report(2, 2, []), vitant: report(2, 2, [mutant('b.ts', 1, 'Killed')]) })
  const added = compare([first, second])
  expect(added.passed).toBe(false)
  expect(added.summary).toContain('**Mutants of one commit only: 0 of the base, 1 of the head (b.ts 1).**')
})

it('fails on a report that cannot be read or shares that cannot be merged, and still prints the other scopes', () => {
  const [first, second] = jobsOf([slot])
  const other = jobsOf([{ ...slot, scope: 'other', shards: 1 }])[0]
  job(first, { 'vitant-base': report(1, 2, [mutant('a.ts', 1, 'Killed')]), vitant: report(1, 2, [mutant('a.ts', 1, 'Killed')]) })
  job(second, { 'vitant-base': report(2, 2, [mutant('b.ts', 1, 'Killed')]), vitant: report(2, 2, [mutant('b.ts', 1, 'Killed')]) })
  job(other, { 'vitant-base': report(1, 1, [mutant('c.ts', 1, 'Killed')]), vitant: report(1, 1, [mutant('c.ts', 1, 'Killed')]) })
  expect(compare([first, second, other]).passed).toBe(true)

  fs.writeFileSync(path.join(dir, second.artifact, 'vitant.json'), '{"mutants": [')
  const unread = compare([first, second, other])
  expect(unread.passed).toBe(false)
  expect(unread.summary).toContain(`**${second.name}: no report of vitant that can be read**`)
  expect(unread.summary).toContain('### .moves-test other (ubuntu-24.04, copies), 1 shard')

  job(second, { 'vitant-base': report(2, 2, [mutant('b.ts', 1, 'Killed')]), vitant: { ...report(2, 2, [mutant('b.ts', 1, 'Killed')]), vitestVersion: '4.0.0' } })
  const unmerged = compare([first, second, other])
  expect(unmerged.passed).toBe(false)
  expect(unmerged.summary).toContain('**0 mutant(s) moved between detected and undetected; 1 other problem(s).**')
  expect(unmerged.summary).toContain('- **Not compared: the shares ran different versions of Vitest: 5.1.0, 4.0.0**')

  // A share that cannot be merged keeps the other problems of its scope in the summary.
  job(first, { 'vitant-base': report(1, 2, [mutant('a.ts', 1, 'Killed')]), vitant: report(1, 2, [mutant('a.ts', 1, 'Pending')]) })
  const both = compare([first, second, other])
  expect(both.summary).toContain('**0 mutant(s) moved between detected and undetected; 2 other problem(s).**')
  expect(both.summary).toContain(`**${first.name}: vitant left 1 mutant(s) pending**`)
  expect(both.summary).toContain('- **Not compared: the shares ran different versions of Vitest: 5.1.0, 4.0.0**')
  job(first, { 'vitant-base': report(1, 2, [mutant('a.ts', 1, 'Killed')]), vitant: report(1, 2, [mutant('a.ts', 1, 'Killed')]) })

  // JSON that is no report gets past the reading and fails inside the comparison of its scope.
  fs.writeFileSync(path.join(dir, second.artifact, 'vitant.json'), '{}')
  const broken = compare([first, second, other])
  expect(broken.passed).toBe(false)
  expect(broken.summary).toContain('**0 mutant(s) moved between detected and undetected; 1 other problem(s).**')
  expect(broken.summary).toContain('- **Not compared: ')
  expect(broken.summary).toContain('### .moves-test other (ubuntu-24.04, copies), 1 shard')
})

it('fails a scope where neither commit reported a mutant', () => {
  const [only] = jobsOf([{ ...slot, shards: 1 }])
  job(only, { 'vitant-base': report(1, 1, []), vitant: report(1, 1, []) })
  const run = compare([only])
  expect(run.passed).toBe(false)
  expect(run.summary).toContain('**Neither commit reported a mutant.**')
})

// These two cases and the two that store ground truth start processes, the command here and
// bench/truth.ts for each tool there, each of which can take seconds on such a runner.
it('exits with 0 where nothing fails the run', { timeout: 30_000 }, () => {
  const [only] = jobsOf([{ ...slot, shards: 1 }])
  job(only, { 'vitant-base': report(1, 1, [mutant('a.ts', 1, 'Killed')]), vitant: report(1, 1, [mutant('a.ts', 1, 'Timeout')]) })
  const run = cli([only])
  expect(run.status, run.stdout + run.stderr).toBe(0)
  expect(run.stdout).toContain('No mutant moved between detected and undetected in 1 scope runs')
})

it('prints the whole summary into a pipe however long it is', { timeout: 30_000 }, () => {
  const [only] = jobsOf([{ ...slot, shards: 1 }])
  const many = Array.from({ length: 4000 }, (_, i) => i + 1)
  job(only, {
    'vitant-base': report(1, 1, [...many.map((line) => mutant('a.ts', line, 'Killed')), mutant('z.ts', 1, 'Killed')]),
    vitant: report(1, 1, [...many.map((line) => mutant('a.ts', line, 'Timeout')), mutant('z.ts', 1, 'Survived')]),
  })
  const run = cli([only])
  expect(run.status).toBe(1)
  expect(run.stdout.length).toBeGreaterThan(200_000)
  expect(run.stdout).toContain('- z.ts:1:5-1:6 BooleanLiteral `false`: Killed → Survived')
  // The benign moves come last, the last line of all with them.
  expect(run.stdout.trimEnd().endsWith('- a.ts:4000:5-4000:6 BooleanLiteral `false`: Killed → Timeout')).toBe(true)
})

it('holds each merged report against the stored ground truth and passes a move the truth explains', { timeout: 30_000 }, () => {
  const truth = path.join(import.meta.dirname, '../bench/truth/.moves-test-scope.json')
  const entry = (line: number, suite: string, note?: string) =>
    ({ file: 'a.ts', start: [line, 4], end: [line, 5], mutator: 'BooleanLiteral', replacement: 'false', suite, ...(note ? { note } : {}) })
  const [only] = jobsOf([{ ...slot, shards: 1 }])
  try {
    fs.writeFileSync(truth, JSON.stringify({ mutants: [entry(1, 'pass', 'times out in some runs'), entry(2, 'fail')] }))
    job(only, {
      'vitant-base': report(1, 1, [mutant('a.ts', 1, 'Survived'), mutant('a.ts', 2, 'Killed')]),
      vitant: report(1, 1, [mutant('a.ts', 1, 'Timeout'), mutant('a.ts', 2, 'Killed')]),
    })
    const explained = compare([only])
    expect(explained.passed, explained.summary).toBe(true)
    expect(explained.summary).toContain('but 1 whose verdict bench/truth/ explains')
    expect(explained.summary).toContain('Between detected and undetected, of a mutant whose verdict bench/truth/ explains: 1')
    expect(explained.summary).toContain('- a.ts:1:5-1:6 BooleanLiteral `false`: Survived → Timeout; bench/truth/: the suite passes, times out in some runs')

    job(only, {
      'vitant-base': report(1, 1, [mutant('a.ts', 1, 'Survived'), mutant('a.ts', 2, 'Killed')]),
      vitant: report(1, 1, [mutant('a.ts', 1, 'Survived'), mutant('a.ts', 2, 'Survived')]),
    })
    const wrong = compare([only])
    expect(wrong.passed).toBe(false)
    expect(wrong.summary).toContain('**1 mutant(s) moved between detected and undetected; 1 other problem(s).**')
    expect(wrong.summary).toMatch(/\*\*2 mutants checked against the suite: 1 agree, 1 wrong/)
    expect(wrong.summary).toContain('- a.ts:2:5-2:6 BooleanLiteral `false`: Killed → Survived; bench/truth/: the suite fails')
  } finally {
    fs.rmSync(truth, { force: true })
  }
})

// Two mutants of one condition can share start, mutator and replacement, and the truth check
// judges only the one stored: a line naming the start alone reads as the stored one's.
it('names the end of a moved mutant and says where bench/truth/ has no entry for it', { timeout: 30_000 }, () => {
  const truth = path.join(import.meta.dirname, '../bench/truth/.moves-test-scope.json')
  const [only] = jobsOf([{ ...slot, shards: 1 }])
  try {
    fs.writeFileSync(truth, JSON.stringify({ mutants: [{ file: 'a.ts', start: [1, 4], end: [1, 5], mutator: 'BooleanLiteral', replacement: 'false', suite: 'pass' }] }))
    job(only, {
      'vitant-base': report(1, 1, [mutant('a.ts', 1, 'Survived'), mutant('a.ts', 1, 'Survived', 9)]),
      vitant: report(1, 1, [mutant('a.ts', 1, 'Survived'), mutant('a.ts', 1, 'Killed', 9)]),
    })
    const run = compare([only])
    expect(run.passed).toBe(false)
    expect(run.summary).toContain('**1 mutant(s) moved between detected and undetected; 0 other problem(s).**')
    expect(run.summary).toContain('1 mutants checked against the suite: 1 agree')
    expect(run.summary).toContain('- a.ts:1:5-1:10 BooleanLiteral `false`: Survived → Killed; not in bench/truth/')
  } finally {
    fs.rmSync(truth, { force: true })
  }
})
