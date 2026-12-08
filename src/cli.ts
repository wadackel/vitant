#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { changedLines } from './changed.ts'
import { elementsPage, toElements } from './elements.ts'
import { mergeReports } from './merge.ts'
import { defaultExclude, defaultInclude, instrumentedGlob } from './mutate/generate.ts'
import { type MutantStatus, type RunResult, run } from './run.ts'
import { relative } from './session.ts'

const usage = `Usage: vitant [options] [test file filters]
       vitant merge --report <file> [--elements <file>] [--root <dir>] <report>...

Runs the project's Vitest suite against every mutant of its sources and says
for each one whether the suite detects it.

  --root <dir>            the project, where its Vitest config is (default: the current directory)
  --config <file>         the Vitest config file, a path relative to the root
                          (default: the one Vitest finds in the root, vitest.config.ts and the like)
  --mutate <glob>         files to mutate, repeatable (default: the sources under src)
  --exclude <glob>        files not to mutate, repeatable
  --changed <ref>         only mutants on lines changed since the git ref
  --shard <i>/<n>         only the i-th of n shares of the files to mutate, dealt so that each has about as
                          many mutants; \`vitant merge\` makes one report of the n reports
  --project <name>        the Vitest project to run, repeatable
  --report <file>         write the result as JSON
  --elements <file>       write it for mutation-testing-elements: a page for a name ending in .html, JSON otherwise
  --incremental           reuse the last run's results for test files nothing they load has changed in;
                          with --changed and --fast, and a last run made at the ref, the first round also
                          leaves out the test files whose tests reached no changed function in it
  --static                also run mutants in code that only runs while a module loads
  --confirm <n>           let a mutant go once it has passed the n test files nearest to it, and report it
                          as unconfirmed, not as survived, where others reach it (default: all of them)
  --led                   leave a mutant a test failed with while trying it at that, with no run of its
                          test file to confirm it, and report it as led, not as killed
  --fast                  --led and --confirm 1, where only a test that failed with its file to itself,
                          and again in a copy of a worker that had tried nothing, leads, and led mutants
                          count as detected in the score
  --strict                make the runs that confirm a failure no lead vouches for one at a time on the
                          whole machine, not one per test file beside other files' runs
  --no-related            run every test file, not only those that import a mutated file
  --no-clone              start a worker for every whole-file run instead of copying one
  --max-workers <n>       workers at once (default: the number of processors)
  --memory-mb <n>         megabytes the processes that run test files may be expected to hold together, from
                          the second round on: one waits for room before it starts on a file, going by what the
                          file held so far, and goes anyway where nothing else could give memory back (default:
                          what the machine has available, less a sixteenth of its memory)
  --timeout-factor <n>    a test may take this many times what it took unmutated (default: 4)
  --timeout-ms <n>        and this much on top, in milliseconds (default: 3000)
  --help, --version

The exit code is 1 when a test file had to be given up on, and its mutants are left pending,
when no test ran at all (but where the last run had none reach the changed code), when files
under version control are not as they were before the run,
and when tests removed the temp directory they were given.
For \`merge\`, when any share's run would have exited with 1.`

/** A run whose exit code is 1, see the usage. */
const unsoundRun = (result: RunResult) =>
  result.abandonedFiles.length > 0 || (result.tests === 0 && result.mutants.length > 0 && !ranNoneByChoice(result)) || result.changedFiles.length > 0 || result.removedTempDirs.length > 0

/** The last run's coverage had no test file reach the changed code: not running one is the answer, not a run that found no tests. */
const ranNoneByChoice = (result: RunResult) => result.selection !== undefined && 'files' in result.selection && result.selection.files === 0

if (process.argv[2] === 'merge') {
  const { values: options, positionals: files } = (() => {
    try {
      return parseArgs({
        args: process.argv.slice(3),
        allowPositionals: true,
        options: { report: { type: 'string' }, elements: { type: 'string' }, root: { type: 'string', default: process.cwd() } },
      })
    } catch (error) {
      console.error(`${(error as Error).message}\n\n${usage}`)
      process.exit(2)
    }
  })()
  if (!options.report || files.length === 0) {
    console.error(`merge takes --report and the reports of the shares\n\n${usage}`)
    process.exit(2)
  }
  let merged: RunResult
  try {
    merged = mergeReports(files.map((file) => JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')) as RunResult))
  } catch (error) {
    console.error((error as Error).message)
    process.exit(2)
  }
  fs.mkdirSync(path.dirname(path.resolve(options.report)), { recursive: true })
  fs.writeFileSync(path.resolve(options.report), JSON.stringify(merged, null, 2))
  if (options.elements) {
    const { version } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../package.json'), 'utf8')) as { version: string }
    const report = toElements(merged, fs.realpathSync.native(path.resolve(options.root)), version)
    fs.mkdirSync(path.dirname(path.resolve(options.elements)), { recursive: true })
    fs.writeFileSync(path.resolve(options.elements), options.elements.endsWith('.html') ? elementsPage(report) : JSON.stringify(report))
  }
  const statuses: MutantStatus[] = ['Killed', 'Timeout', 'Survived', 'Unconfirmed', 'Unstable', 'Led', 'NoCoverage', 'Static', 'Pending']
  console.log(`${files.length} shares, ${merged.mutants.length} mutants`)
  console.log(statuses.map((status) => `${status} ${merged.counts[status]}`).join('  '))
  process.exit(unsoundRun(merged) ? 1 : 0)
}

const { values, positionals } = (() => {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        help: { type: 'boolean', default: false },
        version: { type: 'boolean', default: false },
        root: { type: 'string', default: process.cwd() },
        config: { type: 'string' },
        mutate: { type: 'string', multiple: true },
        exclude: { type: 'string', multiple: true },
        changed: { type: 'string' },
        shard: { type: 'string' },
        project: { type: 'string', multiple: true },
        'no-related': { type: 'boolean', default: false },
        'timeout-factor': { type: 'string', default: '4' },
        'timeout-ms': { type: 'string', default: '3000' },
        'recycle-heap-mb': { type: 'string' },
        'memory-mb': { type: 'string', default: '0' },
        'loop-factor': { type: 'string', default: '50' },
        'loop-slack': { type: 'string', default: '1000000' },
        'budget-ms': { type: 'string', default: '30000' },
        'cheap-ms': { type: 'string', default: '20' },
        'max-rounds': { type: 'string', default: '200' },
        'max-workers': { type: 'string' },
        incremental: { type: 'boolean', default: false },
        'no-clone': { type: 'boolean', default: false },
        static: { type: 'boolean', default: false },
        confirm: { type: 'string' },
        led: { type: 'boolean', default: false },
        fast: { type: 'boolean', default: false },
        strict: { type: 'boolean', default: false },
        report: { type: 'string' },
        elements: { type: 'string' },
      },
    })
  } catch (error) {
    console.error(`${(error as Error).message}\n\n${usage}`)
    process.exit(2)
  }
})()
if (values.help) {
  console.log(usage)
  process.exit(0)
}
const { version } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../package.json'), 'utf8')) as { version: string }
if (values.version) {
  console.log(version)
  process.exit(0)
}

/**
 * Keeps all workers together within about half of the machine's memory, but
 * never below the point where every heavy test file would need a new worker.
 */
function recycleDefault(): number {
  const workers = Number(values['max-workers'] ?? os.availableParallelism())
  return Math.max(512, Math.min(1536, Math.floor((os.totalmem() / 1024 / 1024) * 0.5 / workers / 1.5)))
}

const shard = (() => {
  if (values.shard === undefined) return undefined
  const match = /^(\d+)\/(\d+)$/.exec(values.shard)
  const [index, count] = match ? [Number(match[1]), Number(match[2])] : [0, 0]
  if (!(count >= 1 && index >= 1 && index <= count)) {
    console.error(`--shard takes i/n with 1 <= i <= n, as 2/4\n\n${usage}`)
    process.exit(2)
  }
  return { index, count }
})()

const confirm = values.confirm === undefined ? (values.fast ? 1 : Infinity) : Number(values.confirm)
if (!(confirm === Infinity || (Number.isInteger(confirm) && confirm >= 1))) {
  console.error(`--confirm takes a whole number of files, 1 or more\n\n${usage}`)
  process.exit(2)
}

// Native, so that a Windows path with a short name in it (`RUNNER~1`) comes
// out as the long one Vitest gives its test files under.
const root = fs.realpathSync.native(path.resolve(values.root))
const config = values.config === undefined ? undefined : path.resolve(root, values.config)
if (config !== undefined && !fs.statSync(config, { throwIfNoEntry: false })?.isFile()) {
  console.error(`--config: no file ${config}\n\n${usage}`)
  process.exit(2)
}
const result = await run({
  root,
  config,
  // A diff already names the files, so by default any of them may be mutated.
  include: values.mutate ?? (values.changed ? [instrumentedGlob] : defaultInclude),
  exclude: [...defaultExclude, ...(values.exclude ?? [])],
  lines: values.changed ? changedLines(root, values.changed) : undefined,
  changed: values.changed,
  shard,
  filters: positionals,
  projects: values.project ?? [],
  related: !values['no-related'],
  timeoutFactor: Number(values['timeout-factor']),
  timeoutMs: Number(values['timeout-ms']),
  recycleHeapMb: Number(values['recycle-heap-mb'] ?? recycleDefault()),
  memoryMb: Number(values['memory-mb']),
  loopFactor: Number(values['loop-factor']),
  loopSlack: Number(values['loop-slack']),
  budgetMs: Number(values['budget-ms']),
  cheapMs: Number(values['cheap-ms']),
  maxRounds: Number(values['max-rounds']),
  incremental: values.incremental,
  clone: !values['no-clone'],
  static: values.static,
  led: values.led,
  fast: values.fast,
  strict: values.strict,
  confirm,
  // No more than there are processors: tests that wait on the clock fail on a machine that is behind.
  maxWorkers: Number(values['max-workers'] ?? os.availableParallelism()),
  log: (message) => console.error(message),
})

const { counts } = result
// With `--fast` a led mutant counts as detected: that is what the option is for.
const detected = counts.Killed + counts.Timeout + (values.fast ? counts.Led : 0)
// Unconfirmed counts as survived: a score that is to be relied on must not rest on runs that were not made.
// Unstable counts as neither: the suite fails some runs with it and may pass others.
const covered = detected + counts.Survived + counts.Unconfirmed + (values.fast ? 0 : counts.Led)
const percent = (part: number, whole: number) =>
  whole === 0 ? 'n/a' : `${((part / whole) * 100).toFixed(2)}%`

const some = (names: string[]) => (names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', '))

for (const mutant of result.mutants) {
  if (mutant.status === 'Unstable') {
    const { file, beside, quiet } = mutant.unstable!
    const { line, column } = mutant.location.start
    console.log(
      `Unstable (${file} failed in ${some(beside)} next to other runs and in ${some(quiet)} with nothing else running) ` +
        `${mutant.file}:${line}:${column + 1} ${mutant.mutator} -> ${mutant.replacement.split('\n')[0].slice(0, 60)}`,
    )
    continue
  }
  if (mutant.status !== 'Survived' && mutant.status !== 'Unconfirmed') continue
  const { line, column } = mutant.location.start
  const why = [
    ...(mutant.confirmed ? [`passed ${mutant.confirmed.passed} of ${mutant.confirmed.passed + mutant.confirmed.open} files`] : []),
    ...(mutant.leftOut ? [`${mutant.leftOut.length} test(s) that may reach it fail by themselves and were left out`] : []),
    ...(mutant.wavered ? [`failed in one run of their file and not in another: ${some(mutant.wavered)}`] : []),
    ...(mutant.doubted ? [`failed only in ${mutant.doubted.join(', ')}, which fails by chance`] : []),
    ...(mutant.scattered ? [`failed runs of a test file in no one test twice: ${some(mutant.scattered)}`] : []),
  ]
  const label = mutant.status === 'Unconfirmed' ? `Unconfirmed (${why.join('; ')})` : 'Survived'
  console.log(
    `${label} ${mutant.file}:${line}:${column + 1} ${mutant.mutator} -> ${mutant.replacement.split('\n')[0].slice(0, 60)}`,
  )
}

const order: MutantStatus[] = [
  'Killed',
  'Timeout',
  'Survived',
  ...(confirm === Infinity && counts.Unconfirmed === 0 ? [] : (['Unconfirmed'] as const)),
  ...(values.led || values.fast ? (['Led'] as const) : []),
  ...(values.fast ? (['Unstable'] as const) : []),
  'NoCoverage',
  'Static',
  'Pending',
]
console.log(order.map((status) => `${status} ${counts[status]}`).join('  '))
if (confirm !== Infinity) {
  console.log(
    `--confirm ${confirm}: ${result.mutants.filter((mutant) => mutant.confirmed).length} mutant(s) passed the test files nearest to them and were not run against the rest; they count as survived in the score`,
  )
  const { few, affinity, sampled, escalated, sources } = result.widened!
  if (few + affinity + sampled + escalated > 0) {
    console.log(
      `--confirm ${confirm}: run against files beyond the nearest all the same: ${few} load-time mutant(s) whose module few test files load, ` +
        `${affinity} load-time mutant(s) against the file the most others of their source file failed in, ${sampled} sampled mutant(s) that passed the nearest, ` +
        `and ${escalated} in ${sources.length} source file(s) where a sampled one failed a farther file${sources.length > 0 ? ` (${some(sources)})` : ''}`,
    )
  }
}
if (values.fast) {
  console.log(`--fast: ${counts.Led} mutant(s) failed a test with its file to itself and again in a copy that had tried nothing, and no run of a whole file confirmed it; they count as detected in the score`)
  if (counts.Unstable > 0) {
    console.log(
      `--fast: ${counts.Unstable} mutant(s) failed two runs of a test file in different tests, one with nothing else running, where the file passed every run with no mutant on; ` +
        'they are unstable, and count neither as detected nor as survived in the score',
    )
  }
} else if (values.led) {
  const sole = result.mutants.filter((mutant) => mutant.led?.sole).length
  console.log(
    `--led: ${counts.Led} mutant(s) failed a test while trying it and no run of a whole file confirmed it (${sole} with no other run of the test's file under way); ` +
      `they count as survived in the score, which with every one of them detected would be ${percent(detected + counts.Led, covered + counts.NoCoverage)} at most`,
  )
  const beside = result.mutants.filter((mutant) => mutant.besideOnly).length
  if (beside > 0) {
    console.log(`--led: ${beside} mutant(s) failed a run of a test file next to other runs, or had it stopped for its memory, and no run made with nothing else running settled it; they are unconfirmed and count as survived in the score`)
  }
}
console.log(
  `score ${percent(detected, covered + counts.NoCoverage)} (covered ${percent(detected, covered)})  ` +
    `${result.tests} tests in ${result.testFiles} files, vitest ${result.vitestVersion}`,
)
console.log(
  `time ${(result.timings.totalMs / 1000).toFixed(1)}s ` +
    `(generate ${(result.timings.generateMs / 1000).toFixed(1)}s, compare ${(result.timings.compareMs / 1000).toFixed(1)}s, run ${(result.timings.vitestMs / 1000).toFixed(1)}s, rounds ${result.rounds})`,
)
{
  const { started, lost, ...copied } = result.wholeRuns
  const copies = copied['copied before load'] + copied['copied while loading'] + copied['copied after load'] + copied['copied before a test']
  console.log(
    `whole-file runs ${started + copies}: ${copies} in copies of a worker ` +
      `(${copied['copied before load']} made before the file loaded, ${copied['copied while loading']} while it loaded, ${copied['copied after load']} after, ` +
      `${copied['copied before a test']} after the tests before the first to reach the mutant), ` +
      `${started} in workers started for them` +
      (lost > 0 ? `; ${lost} copies ended without a verdict and were run again` : ''),
  )
}
if (result.nearest) {
  const { detected: found, ms } = result.nearest
  const whole = result.work.wholeMs.passed + result.work.wholeMs.detected
  const past = (list: number[], limit: number) => list.slice(limit).reduce((sum, value) => sum + value, 0)
  const limits = [1, 2, 4, 8].filter((limit) => past(ms, limit) > 0)
  if (limits.length > 0) console.log('what --confirm would have left out of this run:')
  for (const limit of limits) {
    console.log(
      `  --confirm ${limit}: ${percent(past(ms, limit), whole)} of the time spent on whole-file runs, ` +
        `and up to ${past(found, limit)} mutant(s) detected here would be unconfirmed`,
    )
  }
}
if (counts.Static > 0) {
  console.log(`${counts.Static} mutant(s) only run while a module loads and were not run; --static runs them`)
}
if (result.skippedFiles.length > 0) {
  console.log(`${result.skippedFiles.length} file(s) could not be mutated and were left out:`)
  for (const { file, reason } of result.skippedFiles) console.log(`  ${file}: ${reason}`)
}
if (result.failedBaselines.length > 0) {
  console.log(`${result.failedBaselines.length} test(s) failed without any mutant and were ignored`)
}
if (result.neverPassedTests.length > 0) {
  const never = new Set(result.neverPassedTests)
  const only = result.mutants.filter(
    (mutant) => mutant.status === 'Unconfirmed' && mutant.leftOut?.every((test) => never.has(test)) && !mutant.wavered && !mutant.doubted && !mutant.scattered && !mutant.confirmed && !mutant.besideOnly,
  ).length
  console.log(`${result.neverPassedTests.length} of them never passed, and ${only} mutant(s) in the sources their files load are unconfirmed for that alone:`)
  for (const test of result.neverPassedTests.slice(0, 10)) console.log(`  ${test}`)
}
if (result.flakyTests.length > 0) {
  console.log(`${result.flakyTests.length} test(s) failed with a mutant and passed with the same one, and were not counted:`)
  for (const test of result.flakyTests.slice(0, 10)) console.log(`  ${test}`)
}
const unjudged = result.mutants.filter((mutant) => mutant.leftOut).length
if (unjudged > 0) {
  console.log(`${unjudged} mutant(s) such tests may reach passed their test files without them and are unconfirmed; they count as survived in the score`)
}
const doubted = result.mutants.filter((mutant) => mutant.doubted).length
if (doubted > 0) {
  console.log(`${doubted} mutant(s) failed only in tests or test files that fail by chance, and are unconfirmed; they count as survived in the score`)
}
const wavering = result.mutants.filter((mutant) => mutant.wavered).length
if (wavering > 0) {
  console.log(`${wavering} mutant(s) failed a run of a test file in a test that reaches them and passed another, and are unconfirmed; they count as survived in the score`)
}
const scattered = result.mutants.filter((mutant) => mutant.scattered).length
if (scattered > 0) {
  console.log(`${scattered} mutant(s) failed runs of a test file in a different test each time, one more run with nothing else running included, and are unconfirmed; they count as survived in the score`)
}
const leftOut = Object.entries(result.leftOut.projects)
if (result.leftOut.typeCheck) {
  console.log('the project has Vitest check types along with its tests, which is not done here: a mutant that only breaks types fails its suite and is reported as survived')
}
if (result.leftOut.poolArgv) {
  console.log(`the workers were given the arguments the config gives the pool of its first project and not those it gives ${result.leftOut.poolArgv.join(', ')}: before Vitest 4 every project gets one list, and a test that needs another may fail here with no mutant on`)
}
if (leftOut.length > 0 || result.leftOut.typeTests > 0 || result.leftOut.browserTests > 0) {
  console.log('not the whole suite: a mutant reported as survived was not run with')
  for (const [project, files] of leftOut) console.log(`  ${files} test file(s) of project ${project}, which the mutants could not be put into`)
  if (result.leftOut.typeTests > 0) console.log(`  ${result.leftOut.typeTests} file(s) of type tests, which run in the type checker`)
  if (result.leftOut.browserTests > 0) console.log(`  ${result.leftOut.browserTests} file(s) that run in a browser, which this tool does not`)
}
const quietRuns = result.quietRuns.failed + result.quietRuns.passed
if (quietRuns > 0) {
  console.log(`${quietRuns} run(s) were made with nothing else running, to see failures that had settled nothing; ${result.quietRuns.passed} passed`)
}
if (result.exclusiveFiles.length > 0) {
  console.log(`${result.exclusiveFiles.length} test file(s) were run one at a time: their runs failed each other`)
  for (const file of result.exclusiveFiles.slice(0, 10)) console.log(`  ${file}`)
}
if (result.unsureFiles.length > 0) {
  console.log(`${result.unsureFiles.length} test file(s) were run with every mutant: what their tests reach could not be measured apart from mutants`)
}
if (result.changedFiles.length > 0) {
  console.log(`${result.changedFiles.length} file(s) under version control differ from before the run; the verdicts may rest on them:`)
  for (const file of result.changedFiles.slice(0, 10)) console.log(`  ${file}`)
}
for (const dir of result.removedTempDirs) {
  console.log(`tests removed the temp directory they were given, ${dir}; the verdicts may rest on it`)
}
if (result.nonRepeatableTests.length > 0) {
  console.log(`${result.nonRepeatableTests.length} test(s) do not pass when re-run in the same worker`)
}
if (result.suiteErrors.length > 0) {
  console.log(`${result.suiteErrors.length} error(s) outside tests:`)
  for (const error of result.suiteErrors.slice(0, 10)) console.log(`  ${error}`)
}
if (result.abandonedFiles.length > 0) {
  console.log(`gave up on ${result.abandonedFiles.length} test file(s):`)
  const why = {
    restless: 'failed with no mutant on and nothing else running, with no test to name',
    'round cap': `still had runs to make after ${result.rounds} rounds`,
    'no headway': 'still had runs to make after three rounds in a row that added nothing',
  }
  for (const { file, cause, rounds } of result.abandonedFiles) {
    console.log(`  ${relative(root, file)}: ${why[cause]}`)
    const lines = (rounds ?? []).flatMap((round) => [
      ...round.tries.map((tried) => `round ${round.round}: ${tried.test} tried ${tried.mutants.join(', ') || 'no mutant'}: ${tried.ended}`),
      ...round.runs.map((run) => {
        const of = [run.mutant === undefined ? 'no mutant' : `mutant ${run.mutant}`, ...(run.test === undefined ? [] : [`for ${run.test}`])].join(' ')
        return `round ${round.round}: ${run.kind} run of the file, ${of}: ${run.ended}`
      }),
    ])
    for (const line of lines.slice(0, 10)) console.log(`    ${line}`)
    if (lines.length > 10) console.log(`    and ${lines.length - 10} more in the report`)
  }
}

if (values.report) {
  fs.mkdirSync(path.dirname(path.resolve(values.report)), { recursive: true })
  fs.writeFileSync(path.resolve(values.report), JSON.stringify(result, null, 2))
}
if (values.elements) {
  const report = toElements(result, root, version)
  fs.mkdirSync(path.dirname(path.resolve(values.elements)), { recursive: true })
  fs.writeFileSync(path.resolve(values.elements), values.elements.endsWith('.html') ? elementsPage(report) : JSON.stringify(report))
}

// A run in which no test ran says "not covered" of every mutant and looks
// like a result: a filter that matches no test file gives one, and so did
// Windows before the runner's path was compared as a path. Vitest fails a
// run without tests too.
if (result.tests === 0 && result.mutants.length > 0) console.log('no test ran: check the test file filters, --project and the Vitest config')

// Vitest sets a failing exit code whenever a test fails, which killed mutants
// make routine. Exiting outright, because workers the pool keeps in reserve
// can outlive its shutdown and would hold the process open.
// Tests that leave a file of the project changed ran, from then on, in a
// project no plain run starts from: the verdicts are printed with that
// said, and are not to pass for a result in a script.
process.exit(unsoundRun(result) ? 1 : 0)
