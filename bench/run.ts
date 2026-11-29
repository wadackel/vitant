// Runs StrykerJS and this tool over the same files of a benchmark target and
// records wall-clock time, mutant counts and how often the verdicts agree.
//
//   node bench/run.ts <target> <scope> [--tool stryker,vitant,vitant-no-clone,vitant-base,vitant-no-clone-base,vitant-confirm4,vitant-led,vitant-fast,vitant-base-fast] [--runs N] [--limit MINUTES] [--shard i/n]
//
// `--limit` ends a run of this tool that goes on for that long, having first
// written down what its processes were doing (`<tool>.hang.txt`); a target's
// own `limit` takes its place where it is longer.
// `vitant-no-clone` is this tool starting a worker for every whole-file run.
// `vitant-base` is the tool as another checkout has it, named by VITANT_BASE:
// two commits are compared on one machine, CI runners differing by a third
// from one job to the next. `vitant-no-clone-base` is that checkout with `--no-clone`.
// `vitant-confirm4`, `vitant-led` and `vitant-fast` are it with `--confirm 4`, `--led` and `--fast`, held against the scope's report of `vitant`.
// `--workers N` gives both tools N processes at once, as a CI runner with N
// cores would; where it is left out each takes its own default, but this tool
// takes what the target's `workers` says for the machine's processors.
// `--shard i/n` gives this tool's every run the same share of the files; StrykerJS has none.
// Results land in bench/results/<target>-<scope>/. Where bench/truth/ has
// what the suite does with the scope's mutants, each report of this tool is
// checked against it, and a verdict that disagrees fails the run.

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { changedLines } from '../src/changed.ts'
import { defaultExclude } from '../src/mutate/generate.ts'
import { projectDir, targetEnv, targets, toolWorkers, vitestArgs } from './targets.ts'
import { assertStrykerRestored, prepareStrykerSandbox } from './sandbox.ts'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    tool: { type: 'string', default: 'stryker,vitant' },
    runs: { type: 'string', default: '1' },
    limit: { type: 'string' },
    records: { type: 'boolean', default: false },
    workers: { type: 'string' },
    shard: { type: 'string' },
  },
})
const [targetName, scopeName] = positionals
const scope = targets[targetName]?.scopes[scopeName]
if (!scope) {
  console.error('usage: node bench/run.ts <target> <scope> [--tool stryker,vitant,vitant-no-clone,vitant-base,vitant-no-clone-base,vitant-confirm4,vitant-led,vitant-fast,vitant-base-fast] [--runs N] [--limit MINUTES] [--records] [--workers N] [--shard i/n]')
  process.exit(1)
}

const dir = fs.realpathSync(projectDir(targetName))
assertStrykerRestored(dir)
const outDir = path.join(import.meta.dirname, 'results', `${targetName}-${scopeName}`)
fs.mkdirSync(outDir, { recursive: true })
const repoRoot = path.dirname(import.meta.dirname)
const tools = new Set(values.tool === 'both' ? ['stryker', 'vitant'] : values.tool.split(','))
const workers = toolWorkers(targets[targetName], os.availableParallelism(), values.workers)
if (values.shard && tools.has('stryker')) {
  console.error('--shard: StrykerJS would mutate every file while this tool mutates a share of them')
  process.exit(1)
}

interface Timing {
  tool: string
  seconds: number[]
  exitCodes: (number | null)[]
}

function time(tool: string, command: string, args: string[], cwd: string): Timing {
  const timing: Timing = { tool, seconds: [], exitCodes: [] }
  timings.push(timing)
  for (let i = 0; i < Number(values.runs); i++) {
    // A run of StrykerJS that failed leaves its copy of the project, tests and all, where the next run finds them.
    prepareStrykerSandbox(dir)
    writeSummary({ tool, run: i + 1, of: Number(values.runs), startedAt: new Date().toISOString() })
    const startedAt = performance.now()
    const log = fs.openSync(path.join(outDir, `${tool}.log`), 'w')
    const limitMs = values.limit && tool !== 'stryker' ? Math.max(Number(values.limit), targets[targetName].limit ?? 0) * 60_000 : undefined
    // A run that never ends says nothing of why once the job's own limit has
    // ended it: the processes are looked at while they are still there, by a
    // process of its own, this one being held by the run.
    const watcher = limitMs === undefined ? undefined : spawn('sh', ['-c', hangReport(limitMs / 1000, path.join(outDir, `${tool}.hang.txt`))], { detached: true, stdio: 'ignore' })
    watcher?.unref()
    const result = spawnSync(command, args, {
      cwd,
      stdio: ['ignore', log, log],
      timeout: limitMs === undefined ? undefined : limitMs + 120_000,
      killSignal: 'SIGKILL',
      // The log then says what each round was made of.
      env: { ...targetEnv(targets[targetName], { dir }), VITANT_DEBUG: '1' },
    })
    if (watcher?.pid) {
      try {
        process.kill(-watcher.pid, 'SIGKILL')
      } catch {}
    }
    // What the run had started outlives it where it was ended from outside.
    if (result.signal) spawnSync('pkill', ['-9', '-f', `${dir}/`])
    fs.closeSync(log)
    if (tool === 'stryker') assertStrykerRestored(dir)
    // The next run writes over both, and the records kept after the last run
    // are that run's: a run of several that failed is kept as it was.
    if (result.status !== 0 && tool !== 'stryker') {
      fs.copyFileSync(path.join(outDir, `${tool}.log`), path.join(outDir, `${tool}.run${i + 1}.log`))
      const made = path.join(dir, 'node_modules/.vitant/session/results')
      if (fs.existsSync(made)) fs.cpSync(made, path.join(outDir, `${tool}-records-run${i + 1}`), { recursive: true })
    }
    timing.seconds.push(Number(((performance.now() - startedAt) / 1000).toFixed(1)))
    timing.exitCodes.push(result.status)
    writeSummary()
    console.log(`${tool} run ${i + 1}: ${timing.seconds.at(-1)}s (exit ${result.status})`)
  }
  return timing
}

/** A shell script that waits and then writes down what every Node process is doing. */
function hangReport(seconds: number, out: string): string {
  const each =
    process.platform === 'darwin'
      ? 'sample "$pid" 1 2>&1 | head -n 120; lsof -p "$pid" 2>/dev/null | awk \'{print $4, $5, $9}\' | grep -vE "dylib|/usr/lib|/System" | head -n 40'
      : 'cat "/proc/$pid/wchan" 2>/dev/null; echo; grep -E "^(State|Threads|VmRSS)" "/proc/$pid/status"; cat /proc/$pid/task/*/comm 2>/dev/null | sort | uniq -c; ls -l "/proc/$pid/fd" 2>/dev/null | tail -n +2 | awk \'{print $NF}\' | sort | uniq -c | sort -rn | head -n 15'
  // The mutant each process last said it had on for a test, -1 for none, -2 where its watchdog stopped it cold.
  const trying = path.join(dir, 'node_modules/.vitant/session/trying')
  return [
    `sleep ${seconds}`,
    `exec > '${out}' 2>&1`,
    'date',
    'ps -axo pid,ppid,stat,etime,time,command | grep -E "PID|node" | grep -v grep | cut -c1-260',
    `for f in '${trying}'/*; do echo "trying $(basename "$f") $(od -An -i "$f")"; done`,
    `for pid in $(pgrep -f node); do echo "== $pid"; ${each}; done`,
  ].join('\n')
}

/** The same mutants for StrykerJS: its `file:start-end` ranges keep a mutant only if it lies inside. */
function strykerMutate(): string[] {
  // StrykerJS mutates whatever the globs match, spec files next to the sources included.
  if (!('changed' in scope)) return [...scope.mutate, ...defaultExclude.map((glob) => `!${glob}`)]
  const patterns: string[] = []
  for (const [file, lines] of changedLines(dir, scope.changed)) {
    const relative = path.relative(dir, file)
    if (!/\.[cm]?[jt]sx?$/.test(relative)) continue
    if (defaultExclude.some((glob) => path.matchesGlob(relative, glob))) continue
    const sorted = [...lines].sort((a, b) => a - b)
    for (let i = 0; i < sorted.length; ) {
      let j = i
      while (sorted[j + 1] === sorted[j] + 1) j++
      patterns.push(`${relative}:${sorted[i]}-${sorted[j]}`)
      i = j + 1
    }
  }
  return patterns
}

const timings: Timing[] = []
const strykerReport = path.join(outDir, 'stryker.json')
const vitantReport = path.join(outDir, 'vitant.json')
const truth = path.join(import.meta.dirname, 'truth', `${targetName}-${scopeName}.json`)
/** What this tool's reports say besides the verdicts, and whether those hold. */
const reports: Record<string, unknown> = {}
let wrong = false

const skipped = tools.has('stryker') ? targets[targetName].strykerSkip : undefined

const summaryPath = path.join(outDir, 'summary.json')
// The target's setting is recorded on a run of StrykerJS alone as well: recorded only where this tool ran, the
// machine would differ between the two halves of a scope run one tool at a time, and the second would drop the first.
const machine = { platform: `${process.platform}-${process.arch}`, cpu: os.cpus()[0].model, cores: os.cpus().length, node: process.version, ...(workers ? { workers, workersOf: values.workers ? 'both tools' : 'this tool' } : {}) }
console.log(`machine: ${JSON.stringify(machine)}`)
// Times taken on another machine do not belong next to these.
const earlier = fs.existsSync(summaryPath) ? JSON.parse(fs.readFileSync(summaryPath, 'utf8')) : {}
const previous = JSON.stringify(earlier.machine) === JSON.stringify(machine) ? earlier : {}
// Nor does an earlier time of StrykerJS belong next to the reason it was left out this time.
if (skipped && previous.timings) delete previous.timings.stryker
// Nor the times of a run that was ended part way, beside counts its report did not get to write.
if (previous.running) {
  delete previous.timings?.[previous.running.tool]
  delete previous.reports?.[previous.running.tool]
}

/**
 * Written before every run as well as at the end: a job that its own limit
 * ends never reaches the end of this script, and would otherwise leave no
 * word of the machine or of what was done by then.
 */
function writeSummary(running?: { tool: string; run: number; of: number; startedAt: string }): void {
  const summary = {
    ...previous,
    target: targetName,
    scope: scopeName,
    commit: targets[targetName].commit,
    machine,
    timings: { ...previous.timings, ...Object.fromEntries(timings.map((t) => [t.tool, t])) },
    reports: { ...previous.reports, ...reports },
    ...(skipped ? { notRun: { ...previous.notRun, stryker: skipped } } : {}),
    running,
  }
  fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2))
}

if (skipped) {
  console.log(`stryker not run: ${skipped}`)
  // A report of an earlier run would otherwise be compared as if it were of this one.
  fs.rmSync(strykerReport, { force: true })
} else if (tools.has('stryker')) {
  const config = path.join(dir, `stryker.${scopeName}.json`)
  // StrykerJS has no way to name the Vitest projects to run; it gets a config that holds only those.
  const { projects, config: named, strykerPool: pool } = targets[targetName]
  const wrapper = path.join(dir, 'vitest.stryker.config.mjs')
  if (projects) {
    const own = named ?? ['ts', 'mts', 'js', 'mjs'].map((ext) => `vitest.config.${ext}`).find((name) => fs.existsSync(path.join(dir, name)))
    fs.writeFileSync(
      wrapper,
      `import base from './${own}'\n` +
        `const config = await (typeof base === 'function' ? base({ mode: 'test', command: 'serve' }) : base)\n` +
        `const names = ${JSON.stringify(projects)}\n` +
        `export default { ...config, test: { ...config.test, projects: config.test.projects.filter((project) => names.includes(project.test?.name)) } }\n`,
    )
  }
  fs.writeFileSync(
    config,
    JSON.stringify(
      {
        testRunner: 'vitest',
        plugins: ['@stryker-mutator/vitest-runner'],
        ...(targets[targetName].strykerIgnore ? { ignorePatterns: targets[targetName].strykerIgnore } : {}),
        ...(targets[targetName].strykerInPlace ? { inPlace: true } : {}),
        // With no wrapper, the target's config as the relative path it is given: StrykerJS resolves it in the sandbox, the copy it mutates.
        ...(projects || named || pool
          ? { vitest: { ...(projects || named ? { configFile: projects ? wrapper : named } : {}), ...(pool ? { pool } : {}) } }
          : {}),
        mutate: strykerMutate(),
        ...('strykerTestFiles' in scope && scope.strykerTestFiles ? { testFiles: scope.strykerTestFiles } : {}),
        coverageAnalysis: 'perTest',
        // Matches this tool, which does not run mutants that are only
        // evaluated while a module loads.
        ignoreStatic: true,
        // The default of 5 minutes stops the run before any mutant on the
        // slower application suites on a 4-core CI runner.
        dryRunTimeoutMinutes: 60,
        reporters: ['json', 'clear-text'],
        clearTextReporter: { reportMutants: false, reportTests: false, logTests: false },
        jsonReporter: { fileName: strykerReport },
        tempDirName: '.stryker-tmp',
        ...(values.workers ? { concurrency: Number(values.workers) } : {}),
      },
      null,
      2,
    ),
  )
  time('stryker', 'npx', [...(targets[targetName].strykerForce ? ['--force'] : []), 'stryker', 'run', config], dir)
}

interface Reported {
  file: string
  mutator: string
  replacement: string
  status: string
  location: { start: { line: number; column: number }; end: { line: number; column: number } }
}
const keyOf = (mutant: Reported) =>
  [mutant.file, mutant.location.start.line, mutant.location.start.column, mutant.location.end.line, mutant.location.end.column, mutant.mutator, mutant.replacement].join('|')
// A mutant that both fails a test and loops is Killed in one run and Timeout in another.
const kind = (status: string) => (status === 'Killed' || status === 'Timeout' ? 'detected' : status)

for (const tool of ['vitant-no-clone-base', 'vitant-no-clone', 'vitant-base', 'vitant', 'vitant-confirm4', 'vitant-led', 'vitant-fast', 'vitant-base-fast']) {
  if (!tools.has(tool)) continue
  const report = path.join(outDir, `${tool}.json`)
  const toolRoot = tool === 'vitant-base' || tool === 'vitant-no-clone-base' || tool === 'vitant-base-fast' ? process.env.VITANT_BASE : repoRoot
  if (!toolRoot) {
    console.error(`${tool}: VITANT_BASE is to name the checkout of the tool to compare with`)
    process.exit(1)
  }
  const args = [path.join(toolRoot, 'src/cli.ts'), '--root', dir, '--report', report, ...vitestArgs(targets[targetName])]
  if (workers) args.push('--max-workers', String(workers))
  if (tool === 'vitant-no-clone' || tool === 'vitant-no-clone-base') args.push('--no-clone')
  if (values.shard) args.push('--shard', values.shard)
  if (tool === 'vitant-confirm4') args.push('--confirm', '4')
  if (tool === 'vitant-led') args.push('--led')
  if (tool === 'vitant-fast' || tool === 'vitant-base-fast') args.push('--fast')
  if ('changed' in scope) args.push('--changed', scope.changed)
  else for (const glob of scope.mutate) args.push('--mutate', glob)
  // What the last run of the scope said, to hold this one against. Two runs
  // of one mutant that differ are one of them wrong, whatever changed in
  // between and also where nothing did: the wrong Survived in vue that the
  // stored ground truth had no entry for showed as such a difference first.
  const before = fs.existsSync(report) ? (JSON.parse(fs.readFileSync(report, 'utf8')) as { mutants: Reported[] }).mutants : undefined
  fs.rmSync(report, { force: true })
  // From the project, as its own scripts run: configs resolve paths against the working directory.
  const timing = time(tool, process.execPath, args, dir)
  // What the workers wrote down goes with a run that went wrong: the report
  // says what came of it, and only this says how. The next run of the
  // project writes over it, and on a CI runner it is gone with the job.
  const records = path.join(outDir, `${tool}-records`)
  fs.rmSync(records, { recursive: true, force: true })
  const copy = () => {
    const made = path.join(dir, 'node_modules/.vitant/session/results')
    if (fs.existsSync(made) && !fs.existsSync(records)) fs.cpSync(made, records, { recursive: true })
  }
  const keep = () => {
    wrong = true
    copy()
  }
  // A run that is only slow went right by every check here, and why it was slow is in the same place.
  if (values.records && tool !== 'stryker') copy()
  // The tool exits with 1 when it gave up on a test file.
  if (timing.exitCodes.some((code) => code !== 0)) keep()
  if (!fs.existsSync(report)) continue
  const { counts, wholeRuns, work, quietRuns, rounds, abandonedFiles, mutants } = JSON.parse(fs.readFileSync(report, 'utf8')) as {
    counts: unknown
    wholeRuns: unknown
    work: unknown
    quietRuns: { failed: number; passed: number }
    rounds: number
    abandonedFiles: unknown[]
    mutants: Reported[]
  }
  reports[tool] = { counts, wholeRuns, work, quiet: quietRuns.failed + quietRuns.passed, rounds, abandonedFiles: abandonedFiles.length }
  if (tool === 'vitant-confirm4' || tool === 'vitant-led' || tool === 'vitant-fast' || tool === 'vitant-base-fast') {
    // A limit leaves runs out and guesses nothing: a mutant is unconfirmed or as the run without the limit has it.
    // A led mutant is held against the same run, by what that run has it as.
    if (!fs.existsSync(vitantReport)) {
      console.log(`${tool}: no report of a run without the limit to compare with`)
      continue
    }
    const full = new Map((JSON.parse(fs.readFileSync(vitantReport, 'utf8')) as { mutants: Reported[] }).mutants.map((mutant) => [keyOf(mutant), mutant.status]))
    const open: Record<string, number> = {}
    const differing = mutants.filter((mutant) => {
      const was = full.get(keyOf(mutant))
      if (was === undefined) return false
      if (mutant.status === 'Unconfirmed' || mutant.status === 'Led') {
        open[kind(was)] = (open[kind(was)] ?? 0) + 1
        return kind(was) !== 'detected' && was !== 'Survived'
      }
      return kind(was) !== kind(mutant.status)
    })
    console.log(`${tool}: ${tool === 'vitant-confirm4' ? 'unconfirmed' : 'led or unconfirmed'}, by what the run without the limit has: ${JSON.stringify(open)}; ${differing.length} mutant(s) differ otherwise`)
    for (const mutant of differing.slice(0, 20)) {
      console.log(`  ${mutant.file}:${mutant.location.start.line}:${mutant.location.start.column} ${mutant.mutator}: ${full.get(keyOf(mutant))} without the limit, ${mutant.status} with it`)
    }
    ;(reports[tool] as { unconfirmed?: unknown }).unconfirmed = open
    if (differing.length > 0) keep()
    continue
  }
  if (before) {
    const was = new Map(before.map((mutant) => [keyOf(mutant), mutant.status]))
    const changed = mutants.filter((mutant) => was.has(keyOf(mutant)) && kind(was.get(keyOf(mutant))!) !== kind(mutant.status))
    ;(reports[tool] as { changed?: number }).changed = changed.length
    if (changed.length > 0) {
      console.log(`${tool}: ${changed.length} mutant(s) are not as the last run of this scope had them`)
      for (const mutant of changed.slice(0, 20)) {
        console.log(`  ${mutant.file}:${mutant.location.start.line}:${mutant.location.start.column} ${mutant.mutator} -> ${mutant.replacement.slice(0, 40).replace(/\n/g, ' ')}: ${was.get(keyOf(mutant))} then, ${mutant.status} now`)
      }
    }
  }
  if (!fs.existsSync(truth)) continue
  const check = spawnSync(
    process.execPath,
    [path.join(import.meta.dirname, 'truth.ts'), 'check', '--report', report, '--truth', truth],
    { encoding: 'utf8' },
  )
  console.log(`${tool}: ${check.stdout.trim()}`)
  ;(reports[tool] as { truth?: string }).truth = check.stdout.split('\n')[0]
  if (check.status !== 0) keep()
}

writeSummary()

if (fs.existsSync(strykerReport) && fs.existsSync(vitantReport)) {
  const compare = spawnSync(
    process.execPath,
    [path.join(import.meta.dirname, 'compare.ts'), strykerReport, vitantReport, '--list'],
    { encoding: 'utf8' },
  )
  fs.writeFileSync(path.join(outDir, 'compare.txt'), compare.stdout)
  console.log(compare.stdout.split('\n').filter((line) => !line.startsWith('packages')).join('\n'))
}
process.exit(wrong ? 1 : 0)
