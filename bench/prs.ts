// Replays commits of a benchmark target as pull requests: each commit is
// checked out in turn and every tool runs over the lines it changed against
// its first parent (`--changed <commit>~1`) within the scope's globs, to
// compare the variants of this tool over many real diffs rather than the
// one commit a `pr` scope holds.
//
//   node bench/prs.ts <target> [--scope <scope>] [--count N] [--tool vitant,vitant-fast,...] [--workers N] [--limit MINUTES] [--records] [--truth] [--warm]
//
// The commits are the first `--count` (10) on the first-parent line back from
// the pinned commit, itself included, that change a file the scope mutates
// (by default the target's first scope with globs), change no file that
// shapes the install or the config (`shapesInstall`: every commit runs with
// the pinned commit's install), and whose changed lines in the scope hold a
// mutant. History is fetched deeper as needed, up to a thousand commits back.
// `--tool`, `--workers`, `--limit` and `--records` are as bench/run.ts takes
// them, for the variants of this tool; `-base` ones run the checkout that
// VITANT_BASE names. `--truth` makes ground truth for the mutants of
// `vitant`'s report of each commit, with `--related` where the scope's stored
// ground truth was made with it, and holds every report against it.
// `--warm` adds `vitant-fast-warm`: before a commit's runs this tool runs
// with `--fast --incremental` over the whole scope at the commit's parent,
// which fills the cache as a run on the branch a pull request is made
// against would, and is timed apart from the runs compared; then
// `vitant-fast-warm` is `vitant-fast` with `--incremental` over that cache.
//
// Results land in bench/results/prs/<target>/: `<commit>/<tool>.json` and
// `.log` for each run, `<commit>/truth.json`, and `summary.json` and
// `table.txt` over all. The clone is put back at the pinned commit, with what
// its setup changed in tracked files, at the end and on failure.

import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { changedLines } from '../src/changed.ts'
import { defaultExclude, generate } from '../src/mutate/generate.ts'
import type { RunResult } from '../src/run.ts'
import { differences, holdAgainstTruth, inScope, quantile, shapesInstall, type TruthTally } from './prs-rules.ts'
import { projectDir, targets, toolWorkers } from './targets.ts'
import { runLimited, toolCheckout, vitantArgs, vitantTools } from './tools.ts'

const usage = 'usage: node bench/prs.ts <target> [--scope <scope>] [--count N] [--tool vitant,vitant-fast,...] [--workers N] [--limit MINUTES] [--records] [--truth] [--warm]'
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    scope: { type: 'string' },
    count: { type: 'string', default: '10' },
    tool: { type: 'string', default: 'vitant,vitant-fast' },
    workers: { type: 'string' },
    limit: { type: 'string' },
    records: { type: 'boolean', default: false },
    truth: { type: 'boolean', default: false },
    warm: { type: 'boolean', default: false },
  },
})
function fail(message: string): never {
  console.error(`${message}\n${usage}`)
  process.exit(2)
}
const [targetName] = positionals
const target = targets[targetName]
if (!target || positionals.length !== 1) fail(`no target ${targetName ?? ''} in bench/targets.ts`)
const scopeName = values.scope ?? Object.entries(target.scopes).find(([, scope]) => 'mutate' in scope)?.[0]
const scope = scopeName === undefined ? undefined : target.scopes[scopeName]
if (!scope || !('mutate' in scope)) fail(`${targetName} has no scope ${scopeName ?? ''} with globs to mutate`)
const globs = (scope as { mutate: string[] }).mutate
const count = Number(values.count)
if (!Number.isInteger(count) || count < 1) fail(`--count takes a whole number of commits, not ${values.count}`)
const given = values.tool.split(',')
for (const tool of given) {
  if (!vitantTools.includes(tool)) fail(`${tool}: this replays the variants of this tool alone, ${vitantTools.join(', ')}`)
  if (!toolCheckout(tool)) fail(`${tool}: VITANT_BASE is to name the checkout of the tool to compare with`)
}
/** `vitant-fast` over the cache of a run at the commit's parent, see `--warm`. */
const warmTool = 'vitant-fast-warm'
const tools = values.warm ? [...given, warmTool] : given
const argsOf = (tool: string, options: Omit<Parameters<typeof vitantArgs>[1], 'checkout'>) =>
  tool === warmTool ? vitantArgs('vitant-fast', { ...options, checkout: toolCheckout('vitant-fast')!, incremental: true }) : vitantArgs(tool, { ...options, checkout: toolCheckout(tool)! })
if (values.truth && !tools.includes('vitant')) fail('--truth makes ground truth for the mutants of the report of vitant, which --tool leaves out')
/** What every other tool's time is divided by. */
const reference = tools.includes('vitant') ? 'vitant' : tools[0]
const workers = toolWorkers(target, os.availableParallelism(), values.workers)
const limitMs = values.limit ? Math.max(Number(values.limit), target.limit ?? 0) * 60_000 : undefined
const stored = path.join(import.meta.dirname, 'truth', `${targetName}-${scopeName}.json`)
const related = fs.existsSync(stored) && (JSON.parse(fs.readFileSync(stored, 'utf8')) as { command: string }).command === 'related'

const dir = fs.realpathSync.native(projectDir(targetName))
const git = (args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 30 }).trim()
const pinned = target.commit
if (git(['rev-parse', 'HEAD']) !== pinned) fail(`${dir} is not at the pinned commit ${pinned}: run node bench/setup.ts ${targetName}`)
const top = git(['rev-parse', '--show-toplevel'])
const gitDir = git(['rev-parse', '--absolute-git-dir'])

// The setup changes tracked files, as adding StrykerJS does to the manifest
// and the lockfile, and a checkout of another commit drops those changes.
const kept = new Map<string, Buffer | undefined>()
for (const file of git(['diff', '--name-only', '-z', 'HEAD']).split('\0').filter(Boolean)) {
  const at = path.join(top, file)
  kept.set(at, fs.existsSync(at) ? fs.readFileSync(at) : undefined)
}
let restored = false
function restore(): void {
  if (restored) return
  restored = true
  execFileSync('git', ['checkout', '-q', '--force', pinned], { cwd: dir })
  for (const [file, content] of kept) {
    if (content === undefined) fs.rmSync(file, { force: true })
    else fs.writeFileSync(file, content)
  }
}
process.on('exit', restore)
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    restore()
    process.exit(130)
  })
}
// Every step is synchronous, and a signal's handler runs only once the event
// loop gets a turn: without one after each run, an interrupted replay went on
// to the next run and the next commit.
const handleSignals = () => new Promise((resolve) => setImmediate(resolve))

interface Commit {
  sha: string
  subject: string
  /** Files of the scope the commit changed. */
  files: number
  /** Mutants on the lines it changed in them, as the tool generates them. */
  mutants: number
}

const picked: Commit[] = []
const skipped = { install: 0, outsideScope: 0, noMutant: 0 }
let scanned = 0
{
  const scanLimit = 1000
  const depths = [64, 256, 1024]
  const seen = new Set<string>()
  for (let deepened = 0; ; deepened++) {
    const shallow = new Set(fs.existsSync(path.join(gitDir, 'shallow')) ? fs.readFileSync(path.join(gitDir, 'shallow'), 'utf8').split('\n') : [])
    let boundary = false
    for (const sha of git(['rev-list', '--first-parent', `--max-count=${scanLimit}`, pinned]).split('\n')) {
      if (picked.length >= count) break
      if (seen.has(sha)) continue
      // A commit at the edge of a shallow history has its parent not fetched yet.
      if (shallow.has(sha)) {
        boundary = true
        break
      }
      seen.add(sha)
      if (git(['rev-list', '--parents', '-n', '1', sha]).split(' ').length < 2) continue
      scanned++
      const files = git(['diff', '--name-only', '--no-renames', `${sha}~1`, sha]).split('\n').filter(Boolean)
      if (files.some(shapesInstall)) {
        skipped.install++
        continue
      }
      const own = files.map((file) => path.relative(dir, path.join(top, file))).filter((file) => !file.startsWith('..') && inScope(file, globs))
      if (own.length === 0) {
        skipped.outsideScope++
        continue
      }
      // Counted as the tool counts them, from the files as the commit has them.
      git(['checkout', '-q', '--force', sha])
      const mutants = generate({ root: dir, include: globs, exclude: defaultExclude, lines: changedLines(dir, `${sha}~1`) }).mutants.length
      if (mutants === 0) {
        skipped.noMutant++
        continue
      }
      picked.push({ sha, subject: git(['log', '-1', '--format=%s', sha]), files: own.length, mutants })
    }
    if (picked.length >= count || !boundary || deepened === depths.length) break
    console.log(`fetching history ${depths[deepened]} commits deep`)
    git(['fetch', '-q', '--depth', String(depths[deepened]), 'origin', pinned])
  }
}
console.log(
  `${targetName} ${scopeName}: ${picked.length} commit(s) of ${scanned} scanned; skipped ${skipped.install} that change the install or config, ` +
    `${skipped.outsideScope} that change no file of the scope, ${skipped.noMutant} whose changed lines hold no mutant`,
)
if (picked.length === 0) process.exit(1)

interface Run {
  seconds: number
  exitCode: number | null
  signal?: string
  mutants?: number
  counts?: RunResult['counts']
  failedBaselines?: number
  wholeRuns?: RunResult['wholeRuns']
  work?: RunResult['work']
  /** Mutants whose verdict differs from the reference tool's report of the commit. */
  differences?: number
  truth?: Omit<TruthTally, 'wrong'> & { wrong: number }
  selection?: RunResult['selection']
}

interface Row extends Commit {
  runs: Record<string, Run>
  truth?: { exitCode: number | null; entries?: number }
  /** The run at the parent that filled the cache, see `--warm`. */
  warmup?: { seconds: number; exitCode: number | null; signal?: string }
}

const resultsDir = path.join(import.meta.dirname, 'results', 'prs', targetName)
// Commits an earlier replay picked would otherwise lie beside this one's, outside its summary.
fs.rmSync(resultsDir, { recursive: true, force: true })
fs.mkdirSync(resultsDir, { recursive: true })
const machine = { platform: `${process.platform}-${process.arch}`, cpu: os.cpus()[0].model, cores: os.cpus().length, node: process.version, ...(workers ? { workers } : {}) }
console.log(`machine: ${JSON.stringify(machine)}`)
const rows: Row[] = []
const writeSummary = () =>
  fs.writeFileSync(
    path.join(resultsDir, 'summary.json'),
    JSON.stringify({ target: targetName, scope: scopeName, mutate: globs, pinned, tools, reference, related, warm: values.warm, machine, scanned, skipped, commits: rows, stats: stats() }, null, 2),
  )

for (const [index, commit] of picked.entries()) {
  const out = path.join(resultsDir, commit.sha)
  fs.rmSync(out, { recursive: true, force: true })
  fs.mkdirSync(out, { recursive: true })
  const row: Row = { ...commit, runs: {} }
  rows.push(row)
  if (values.warm) {
    git(['checkout', '-q', '--force', `${commit.sha}~1`])
    const args = vitantArgs('vitant-fast', { checkout: toolCheckout('vitant-fast')!, dir, report: path.join(out, 'warmup.json'), target, workers, mutate: globs, incremental: true })
    fs.rmSync(path.join(dir, 'node_modules/.vitant/compile-cache'), { recursive: true, force: true })
    const startedAt = performance.now()
    const log = fs.openSync(path.join(out, 'warmup.log'), 'w')
    const result = runLimited({ command: process.execPath, args, dir, target, log, limitMs, hang: path.join(out, 'warmup.hang.txt') })
    fs.closeSync(log)
    row.warmup = { seconds: Number(((performance.now() - startedAt) / 1000).toFixed(1)), exitCode: result.status, ...(result.signal ? { signal: result.signal } : {}) }
    console.log(`${commit.sha.slice(0, 10)} warm-up at its parent: ${row.warmup.seconds}s (exit ${result.status})`)
    await handleSignals()
  }
  git(['checkout', '-q', '--force', commit.sha])
  const reports: Record<string, RunResult> = {}
  // Each tool goes first as often as the others: the first run of a commit reads its files cold.
  for (const tool of tools.map((_, at) => tools[(at + index) % tools.length])) {
    const report = path.join(out, `${tool}.json`)
    const args = argsOf(tool, { dir, report, target, workers, changed: `${commit.sha}~1`, mutate: globs })
    // Node's compile cache that the tool keeps in the project, warm for whichever run follows another.
    fs.rmSync(path.join(dir, 'node_modules/.vitant/compile-cache'), { recursive: true, force: true })
    const startedAt = performance.now()
    const log = fs.openSync(path.join(out, `${tool}.log`), 'w')
    const result = runLimited({ command: process.execPath, args, dir, target, log, limitMs, hang: path.join(out, `${tool}.hang.txt`) })
    fs.closeSync(log)
    const run: Run = { seconds: Number(((performance.now() - startedAt) / 1000).toFixed(1)), exitCode: result.status, ...(result.signal ? { signal: result.signal } : {}) }
    row.runs[tool] = run
    const made = path.join(dir, 'node_modules/.vitant/session/results')
    if ((values.records || result.status !== 0) && fs.existsSync(made)) fs.cpSync(made, path.join(out, `${tool}-records`), { recursive: true })
    if (fs.existsSync(report)) {
      const parsed = (reports[tool] = JSON.parse(fs.readFileSync(report, 'utf8')) as RunResult)
      Object.assign(run, { mutants: parsed.mutants.length, counts: parsed.counts, failedBaselines: parsed.failedBaselines.length, wholeRuns: parsed.wholeRuns, work: parsed.work, selection: parsed.selection })
    }
    const selected = !run.selection ? '' : 'files' in run.selection ? `, round 1 on ${run.selection.files} of ${run.selection.of} test files` : `, round 1 not limited: ${run.selection.reason}`
    console.log(`${commit.sha.slice(0, 10)} ${tool}: ${run.seconds}s (exit ${result.status}), ${run.mutants ?? 'no report of'} mutants${selected}`)
    writeSummary()
    await handleSignals()
  }
  for (const tool of tools) {
    if (tool !== reference && reports[tool] && reports[reference]) row.runs[tool].differences = differences(reports[tool].mutants, reports[reference].mutants).length
  }
  if (values.truth && reports.vitant) {
    const truthFile = path.join(out, 'truth.json')
    const log = fs.openSync(path.join(out, 'truth.log'), 'w')
    const make = spawnSync(
      process.execPath,
      [path.join(import.meta.dirname, 'truth.ts'), 'make', '--target', targetName, '--report', path.join(out, 'vitant.json'), '--out', truthFile, ...(related ? ['--related'] : [])],
      { stdio: ['ignore', log, log] },
    )
    fs.closeSync(log)
    await handleSignals()
    row.truth = { exitCode: make.status }
    if (fs.existsSync(truthFile)) {
      const entries = (JSON.parse(fs.readFileSync(truthFile, 'utf8')) as { mutants: Parameters<typeof holdAgainstTruth>[0] }).mutants
      row.truth.entries = entries.length
      for (const tool of tools) {
        if (!reports[tool]) continue
        const tally = holdAgainstTruth(entries, reports[tool].mutants)
        row.runs[tool].truth = { ...tally, wrong: tally.wrong.length }
        for (const line of tally.wrong.slice(0, 20)) console.log(`  ${tool} wrong: ${line}`)
      }
    }
    console.log(`${commit.sha.slice(0, 10)} truth: ${row.truth.entries ?? 'none made'} entries (exit ${make.status})`)
  }
  writeSummary()
}
restore()

/** Each other tool's time over the reference's, for the commits where both exited with 0. */
function stats() {
  return Object.fromEntries(
    tools.filter((tool) => tool !== reference).map((tool) => {
      const both = rows.filter((row) => row.runs[tool]?.exitCode === 0 && row.runs[reference]?.exitCode === 0)
      const ratios = both.map((row) => row.runs[tool].seconds / row.runs[reference].seconds)
      const seconds = both.reduce((sum, row) => sum + row.runs[tool].seconds, 0)
      const referenceSeconds = both.reduce((sum, row) => sum + row.runs[reference].seconds, 0)
      return [tool, ratios.length === 0 ? { commits: 0 } : {
        commits: ratios.length,
        median: quantile(ratios, 0.5),
        p90: quantile(ratios, 0.9),
        seconds,
        referenceSeconds,
        ofSums: seconds / referenceSeconds,
      }]
    }),
  )
}

const others = tools.filter((tool) => tool !== reference)
const shown = [reference, ...others]
const ratio = (value: number | undefined) => (value === undefined ? '' : value.toFixed(2))
const time = (run: Run | undefined) => (run === undefined ? '' : `${run.seconds.toFixed(1)}${run.exitCode === 0 ? '' : '*'}`)
const verdicts = (run: Run | undefined) => (run === undefined ? '' : values.truth ? (run.truth ? String(run.truth.wrong) : '?') : String(run.differences ?? ''))
const round1 = (run: Run | undefined) => (run?.selection && 'files' in run.selection ? `${run.selection.files}/${run.selection.of}` : run?.selection ? 'all' : '')
const header = [
  'commit',
  'mutants',
  ...(values.warm ? ['warm-up s', `${warmTool} round 1`] : []),
  ...shown.map((tool) => `${tool} s`),
  ...others.map((tool) => `${tool}/${reference}`),
  ...(values.truth ? shown : others).map((tool) => (values.truth ? `${tool} wrong` : `${tool} differ`)),
]
const lines: string[][] = [header]
for (const row of rows) {
  lines.push([
    row.sha.slice(0, 10),
    String(row.mutants),
    ...(values.warm ? [row.warmup ? `${row.warmup.seconds.toFixed(1)}${row.warmup.exitCode === 0 ? '' : '*'}` : '', round1(row.runs[warmTool])] : []),
    ...shown.map((tool) => time(row.runs[tool])),
    ...others.map((tool) => (row.runs[tool]?.exitCode === 0 && row.runs[reference]?.exitCode === 0 ? ratio(row.runs[tool].seconds / row.runs[reference].seconds) : '')),
    ...(values.truth ? shown : others).map((tool) => verdicts(row.runs[tool])),
  ])
}
const summary = stats() as Record<string, { commits: number; median?: number; p90?: number; seconds?: number; referenceSeconds?: number; ofSums?: number }>
const blank = (cells: number) => Array.from({ length: cells }, () => '')
const tail = blank(values.truth ? shown.length : others.length)
const warmBlank = blank(values.warm ? 2 : 0)
lines.push(['median', '', ...warmBlank, ...blank(shown.length), ...others.map((tool) => ratio(summary[tool].median)), ...tail])
lines.push(['p90', '', ...warmBlank, ...blank(shown.length), ...others.map((tool) => ratio(summary[tool].p90)), ...tail])
const sumOf = (tool: string) => rows.reduce((sum, row) => sum + (row.runs[tool]?.seconds ?? 0), 0).toFixed(1)
lines.push([
  'sum',
  String(rows.reduce((sum, row) => sum + row.mutants, 0)),
  ...(values.warm ? [rows.reduce((sum, row) => sum + (row.warmup?.seconds ?? 0), 0).toFixed(1), ''] : []),
  ...shown.map(sumOf),
  ...others.map((tool) => ratio(summary[tool].ofSums)),
  ...(values.truth ? shown : others).map((tool) => String(rows.reduce((sum, row) => sum + Number(values.truth ? row.runs[tool]?.truth?.wrong ?? 0 : row.runs[tool]?.differences ?? 0), 0))),
])
const widths = header.map((_, column) => Math.max(...lines.map((line) => line[column].length)))
const table = [
  `${targetName} ${scopeName} at ${pinned.slice(0, 10)}, ${rows.length} commit(s), ${machine.cpu}, ${workers ?? 'default'} workers`,
  ...lines.map((line) => line.map((cell, column) => (column === 0 ? cell.padEnd(widths[column]) : cell.padStart(widths[column]))).join('  ')),
  '',
  `Ratios are of the commits where both runs exited with 0 (${others.map((tool) => `${tool} ${summary[tool].commits}`).join(', ')}); the sum's is of their seconds; * exited otherwise.`,
  ...(values.warm
    ? [`warm-up: the run at the commit's parent that filled the cache ${warmTool} reads, not counted in any ratio; round 1: the test files it ran of those related, "all" where not limited.`]
    : []),
  values.truth
    ? 'wrong: verdicts the suite disagrees with, a Led mutant counted as detected and an Unconfirmed one as survived.'
    : `differ: mutants whose verdict differs from ${reference}'s, a Led mutant counted as detected and an Unconfirmed one as survived.`,
].join('\n')
console.log(`\n${table}`)
fs.writeFileSync(path.join(resultsDir, 'table.txt'), `${table}\n`)
writeSummary()
console.log(`${dir} is back at ${git(['rev-parse', 'HEAD'])}`)
