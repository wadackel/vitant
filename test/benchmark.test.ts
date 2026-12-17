import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { runOver, scopeOver, tally } from '../bench/budget.ts'
import { assertStrykerRestored, prepareStrykerSandbox } from '../bench/sandbox.ts'
import { type Target, targetEnv, targets, toolWorkers, vitestArgs } from '../bench/targets.ts'

let root: string
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'vitant-benchmark-'))
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

it('preserves original-source backups after an interrupted in-place run', () => {
  const backup = path.join(root, '.stryker-tmp/backup-interrupted/src')
  fs.mkdirSync(backup, { recursive: true })
  fs.mkdirSync(path.join(root, 'src'))
  fs.writeFileSync(path.join(backup, 'value.ts'), 'export const value = 1\n')
  fs.writeFileSync(path.join(root, 'src/value.ts'), 'export const value = activeMutant ? 2 : 1\n')

  expect(() => assertStrykerRestored(root)).toThrow(/Stryker.*backup/)
  expect(() => prepareStrykerSandbox(root)).toThrow(/Stryker.*backup/)
  expect(fs.readFileSync(path.join(backup, 'value.ts'), 'utf8')).toBe('export const value = 1\n')
  expect(fs.readFileSync(path.join(root, 'src/value.ts'), 'utf8')).toContain('activeMutant')
})

it('removes an old sandbox when no original-source backup remains', () => {
  const sandbox = path.join(root, '.stryker-tmp/sandbox-completed')
  fs.mkdirSync(sandbox, { recursive: true })
  fs.writeFileSync(path.join(sandbox, 'value.ts'), 'instrumented')
  fs.writeFileSync(path.join(root, 'value.ts'), 'original')

  prepareStrykerSandbox(root)
  expect(fs.existsSync(path.join(root, '.stryker-tmp'))).toBe(false)
  expect(fs.readFileSync(path.join(root, 'value.ts'), 'utf8')).toBe('original')
  expect(() => prepareStrykerSandbox(root)).not.toThrow()
})

it('marks Stryker timings as incomparable when covered survivors ran no tests', () => {
  const target = `.summary-${process.pid}`
  const directory = path.join(import.meta.dirname, '../bench/results', `${target}-scope`)
  fs.mkdirSync(directory, { recursive: true })
  try {
    fs.writeFileSync(path.join(directory, 'summary.json'), JSON.stringify({
      machine: { platform: 'test', cores: 1, cpu: 'test', node: process.version },
      timings: { stryker: { seconds: [1], exitCodes: [0] } },
    }))
    const stryker = (testsCompleted: number) => ({
      files: { 'source.ts': { mutants: [
        { status: 'Survived', coveredBy: ['test'], testsCompleted },
        { status: 'NoCoverage', coveredBy: [], testsCompleted: 0 },
      ] } },
    })
    const summary = () => spawnSync(process.execPath, [path.join(import.meta.dirname, '../bench/summary.ts'), target, 'scope'], { encoding: 'utf8' })
    fs.writeFileSync(path.join(directory, 'stryker.json'), JSON.stringify(stryker(0)))
    const skipped = summary()
    expect(skipped.status, skipped.stderr).toBe(0)
    expect(skipped.stdout).toContain('1 covered mutant(s) were reported as survived without running a test')
    expect(skipped.stdout).toContain('not comparable')

    fs.writeFileSync(path.join(directory, 'stryker.json'), JSON.stringify(stryker(1)))
    const completed = summary()
    expect(completed.status, completed.stderr).toBe(0)
    expect(completed.stdout).not.toContain('not comparable')
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

it('lists a tool left out of a scope with its reason, unless a run of it was recorded', () => {
  const target = `.notrun-${process.pid}`
  const directory = path.join(import.meta.dirname, '../bench/results', `${target}-scope`)
  fs.mkdirSync(directory, { recursive: true })
  const write = (timings: object) =>
    fs.writeFileSync(path.join(directory, 'summary.json'), JSON.stringify({
      machine: { platform: 'test', cores: 1, cpu: 'test', node: process.version },
      timings,
      notRun: { stryker: 'it does not end within a job' },
    }))
  const summary = () => spawnSync(process.execPath, [path.join(import.meta.dirname, '../bench/summary.ts'), target, 'scope'], { encoding: 'utf8' })
  try {
    write({ vitant: { seconds: [1], exitCodes: [0] } })
    const left = summary()
    expect(left.status, left.stderr).toBe(0)
    expect(left.stdout).toContain('| stryker | not run: it does not end within a job |')
    write({ stryker: { seconds: [2], exitCodes: [0] } })
    expect(summary().stdout).not.toContain('not run')
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

it('says how far the run that a job was ended in had come, by its log', () => {
  const target = `.cut-${process.pid}`
  const directory = path.join(import.meta.dirname, '../bench/results', `${target}-scope`)
  fs.mkdirSync(directory, { recursive: true })
  const summary = () => spawnSync(process.execPath, [path.join(import.meta.dirname, '../bench/summary.ts'), target, 'scope'], { encoding: 'utf8' })
  const log = path.join(directory, 'vitant.log')
  try {
    const startedAt = new Date(Date.now() - 90_000)
    fs.writeFileSync(path.join(directory, 'summary.json'), JSON.stringify({
      machine: { platform: 'test', cores: 1, cpu: 'test', node: process.version },
      timings: { 'vitant-no-clone': { seconds: [3], exitCodes: [0] }, vitant: { seconds: [4], exitCodes: [0] } },
      reports: { 'vitant-no-clone': { counts: { Killed: 9 }, wholeRuns: {} } },
      running: { tool: 'vitant', run: 2, of: 2, startedAt: startedAt.toISOString() },
    }))
    fs.writeFileSync(log, '12 mutants in 2 files (5 ms)\nround 1 took 1.0s, 3 mutants detected so far\nround 2 took 2.0s, 7 mutants detected so far\n')
    fs.utimesSync(log, new Date(), new Date(startedAt.getTime() + 60_000))
    const cut = summary()
    expect(cut.status, cut.stderr).toBe(0)
    expect(cut.stdout).toContain('| vitant-no-clone | 3 s | Killed 9 |')
    expect(cut.stdout).toContain('| vitant | 4 s, ended in run 2 of 2, its log last written 1.0 min in | 7 of 12 detected after round 2 | | |')

    fs.writeFileSync(log, "12 mutants in 2 files (5 ms)\n1 file(s) left out, which the project's plugins do not compile instrumented as they compile them: 10 mutants in 1 files\nround 1 took 1.0s, 3 mutants detected so far\n")
    expect(summary().stdout).toContain('| 3 of 10 detected after round 1 |')
    fs.writeFileSync(log, '12 mutants in 2 files (5 ms)\n')
    expect(summary().stdout).toContain('| 12 mutants, no round done |')
    fs.writeFileSync(path.join(directory, 'summary.json'), JSON.stringify({
      machine: { platform: 'test', cores: 1, cpu: 'test', node: process.version },
      timings: { stryker: { seconds: [], exitCodes: [] } },
      running: { tool: 'stryker', run: 1, of: 1, startedAt: startedAt.toISOString() },
    }))
    fs.writeFileSync(path.join(directory, 'stryker.log'), 'INFO Instrumenter Instrumented 3 source file(s) with 95 mutant(s)\n')
    expect(summary().stdout).toMatch(/\| stryker \| ended in run 1 of 1, its log last written [\d.]+ min in \| 95 mutants \|/)
    fs.writeFileSync(path.join(directory, 'summary.json'), JSON.stringify({
      machine: { platform: 'test', cores: 1, cpu: 'test', node: process.version },
      timings: { 'vitant-no-clone': { seconds: [3], exitCodes: [0] }, vitant: { seconds: [4], exitCodes: [0] } },
      running: { tool: 'vitant', run: 2, of: 2, startedAt: startedAt.toISOString() },
    }))
    fs.rmSync(log)
    expect(summary().stdout).toContain('| vitant | 4 s, ended in run 2 of 2, with no log |')
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

it('gives a target its config, projects and filters on the command line', () => {
  const target: Target = { ...targets.ufo, config: 'config/unit.config.ts', projects: ['unit'], filters: ['sqlite.test.ts'] }
  expect(vitestArgs(target)).toEqual(['--config', 'config/unit.config.ts', '--project', 'unit', 'sqlite.test.ts'])
  expect(vitestArgs(targets.ufo)).toEqual([])
})

it("gives this tool the target's workers for the machine's processors, its default otherwise, unless told", () => {
  expect(toolWorkers(targets.headlamp, 3)).toBe(2)
  expect(toolWorkers(targets.headlamp, 4)).toBeUndefined()
  expect(toolWorkers(targets.shopify, 3)).toBeUndefined()
  expect(toolWorkers(targets.headlamp, 3, '3')).toBe(3)
  expect(toolWorkers(targets.shopify, 4, '1')).toBe(1)
  expect(Object.entries(targets).filter(([, target]) => target.workers).map(([name]) => name)).toEqual(['headlamp'])
})

it("sets and removes a target's variables over the environment it is given", () => {
  expect(targetEnv({ env: { TZ: 'UTC', CI: null } }, { dir: '/p', base: { CI: 'true', PATH: '/bin', TZ: 'Asia/Tokyo' } })).toEqual({ PATH: '/bin', TZ: 'UTC' })
  const base = { CI: 'true', PATH: '/bin' }
  expect(targetEnv(targets.ufo, { dir: '/p', base })).toEqual(base)
  expect(targetEnv(targets.ufo, { dir: '/p', base })).not.toBe(base)
})

// Under build/, so that the project resolves this repository's Vitest; the copies go next to it.
function truthProject(files: Record<string, string>, unused = false): string {
  fs.mkdirSync(path.join(import.meta.dirname, '../build'), { recursive: true })
  const project = fs.mkdtempSync(path.join(import.meta.dirname, '../build/truth-copies-'))
  for (const [file, text] of Object.entries({ 'package.json': '{ "type": "module" }\n', 'vitest.config.mjs': 'export default {}\n', ...files })) {
    fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true })
    // Inside a string of JavaScript, a Windows path's backslashes would read as escapes.
    fs.writeFileSync(path.join(project, file), text.replaceAll('<project>', project.split(path.sep).join('/')))
  }
  // `export const value = 1`, its `1` made `2`.
  const mutant = (file: string, status: string) =>
    ({ file, location: { start: { line: 1, column: 21 }, end: { line: 1, column: 22 } }, mutator: 'NumericLiteral', replacement: '2', status })
  const report = { mutants: [mutant('src/value.ts', 'Killed'), ...(unused ? [mutant('src/unused.ts', 'Survived')] : [])] }
  fs.writeFileSync(path.join(project, 'report.json'), JSON.stringify(report))
  return project
}

function makeTruth(project: string, ...args: string[]) {
  const truth = path.join(import.meta.dirname, '../bench/truth.ts')
  const copies = () => fs.readdirSync(path.dirname(project)).filter((name) => name.startsWith('.tmp-truth-'))
  const before = new Set(copies())
  const run = spawnSync(process.execPath, [truth, 'make', '--root', project, '--report', path.join(project, 'report.json'), '--jobs', '2', ...args], { encoding: 'utf8' })
  const left = copies().filter((name) => !before.has(name))
  return { ...run, source: fs.readFileSync(path.join(project, 'src/value.ts'), 'utf8'), left }
}

it('makes ground truth from copies whose tests run their own sources', { timeout: 60_000 }, () => {
  // `unused.ts` no test loads: a throw in it passes in the checkout as in the copy.
  const project = truthProject({
    'vitest.config.mjs': 'export default { test: { passWithNoTests: true } }\n',
    'src/value.ts': 'export const value = 1\n',
    'src/unused.ts': 'export const value = 1\n',
    'test/value.test.ts': "import { expect, it } from 'vitest'\nimport { value } from '../src/value.ts'\nit('is one', () => expect(value).toBe(1))\n",
  }, true)
  try {
    const made = makeTruth(project, '--related')
    expect(made.status, made.stderr).toBe(0)
    expect(made.stdout).toContain('2 mutants checked against the suite: 2 agree')
    expect(made.source).toBe('export const value = 1\n')
    expect(made.left).toEqual([])
  } finally {
    fs.rmSync(project, { recursive: true, force: true })
  }
})

it('refuses copies whose tests fail there with no mutant', { timeout: 60_000 }, () => {
  // As lint-staged's tests do, these need the `.git` that a copy is made without.
  const project = truthProject({
    '.git/HEAD': 'ref: refs/heads/main\n',
    'src/value.ts': 'export const value = 1\n',
    'test/value.test.ts':
      "import fs from 'node:fs'\nimport { expect, it } from 'vitest'\nimport { value } from '../src/value.ts'\n" +
      "it('is one in a checkout', () => expect([value, fs.existsSync(new URL('../.git', import.meta.url))]).toEqual([1, true]))\n",
  })
  try {
    const made = makeTruth(project, '--related')
    expect(made.status).not.toBe(0)
    expect(made.stderr).toMatch(/the probe with no mutant failed in the copy \S*\.tmp-truth-\d+-[01]: `vitest related --run src\/value\.ts` for src\/value\.ts fails there/)
    expect(made.stderr).toContain('make ground truth with --jobs 1')
    expect(made.source).toBe('export const value = 1\n')
    expect(made.left).toEqual([])
  } finally {
    fs.rmSync(project, { recursive: true, force: true })
  }
})

it("refuses copies whose tests load the original's sources", { timeout: 60_000 }, () => {
  // As lobehub's config does, this aliases the sources by a path that leaves a copy for the original.
  const project = truthProject({
    'vitest.config.mjs': "export default { resolve: { alias: { '@src': '<project>/src' } } }\n",
    'src/value.ts': 'export const value = 1\n',
    'test/value.test.ts': "import { expect, it } from 'vitest'\nimport { value } from '@src/value.ts'\nit('is one', () => expect(value).toBe(1))\n",
  })
  try {
    const made = makeTruth(project)
    expect(made.status).not.toBe(0)
    expect(made.stderr).toMatch(/the probe with a throw failed in the copy \S*\.tmp-truth-\d+-[01]: with a throw at the top of the checkout's src\/value\.ts, `vitest run` fails test\/value\.test\.ts there: the copy's tests load the checkout's file/)
    expect(made.source).toBe('export const value = 1\n')
    expect(made.left).toEqual([])
  } finally {
    fs.rmSync(project, { recursive: true, force: true })
  }
})

// As element-plus's components import its hooks by their package's name, which a copy's node_modules, the checkout's, links to the checkout's sources.
function linkedProject(files: Record<string, string>): string {
  const project = truthProject({ 'src/value.ts': 'export const value = 1\n', ...files })
  fs.mkdirSync(path.join(project, 'node_modules/@app'), { recursive: true })
  fs.symlinkSync('../../src', path.join(project, 'node_modules/@app/value'), 'junction')
  return project
}
const relativeTest = "import { expect, it } from 'vitest'\nimport { value } from '../src/value.ts'\nit('is one', () => expect(value).toBe(1))\n"

it("refuses copies where some of the related test files reach the checkout's sources through a package link", { timeout: 60_000 }, () => {
  const project = linkedProject({
    'test/value.test.ts': relativeTest,
    'test/named.test.ts': "import { expect, it } from 'vitest'\nimport { value } from '@app/value/value.ts'\nit('is one', () => expect(value).toBe(1))\n",
  })
  try {
    const made = makeTruth(project, '--related')
    expect(made.status).not.toBe(0)
    expect(made.stderr).toMatch(/the probe with a throw failed in the copy \S*\.tmp-truth-\d+-[01]: with a throw at the top of its src\/value\.ts, `vitest related --run src\/value\.ts` fails test\/named\.test\.ts in the checkout and not there/)
    expect(made.source).toBe('export const value = 1\n')
    expect(made.left).toEqual([])
  } finally {
    fs.rmSync(project, { recursive: true, force: true })
  }
})

it("refuses copies where a test file loads both the copy's sources and the checkout's", { timeout: 60_000 }, () => {
  const project = linkedProject({
    'test/value.test.ts':
      "import { expect, it } from 'vitest'\nimport { value } from '../src/value.ts'\nimport { value as named } from '@app/value/value.ts'\n" +
      "it('is one', () => expect([value, named]).toEqual([1, 1]))\n",
  })
  try {
    const made = makeTruth(project, '--related')
    expect(made.status).not.toBe(0)
    expect(made.stderr).toMatch(/the probe with a throw failed in the copy \S*\.tmp-truth-\d+-[01]: with a throw at the top of the checkout's src\/value\.ts, `vitest related --run src\/value\.ts` fails test\/value\.test\.ts there: the copy's tests load the checkout's file/)
    expect(made.source).toBe('export const value = 1\n')
    expect(made.left).toEqual([])
  } finally {
    fs.rmSync(project, { recursive: true, force: true })
  }
})

it('probes the copies for every mutated file without running a mutant, and names each file it refuses', { timeout: 60_000 }, () => {
  const project = linkedProject({
    'src/other.ts': 'export const value = 1\n',
    'test/value.test.ts': relativeTest,
    'test/named.test.ts': "import { expect, it } from 'vitest'\nimport { value } from '@app/value/value.ts'\nit('is one', () => expect(value).toBe(1))\n",
    'test/other.test.ts': "import { expect, it } from 'vitest'\nimport { value } from '../src/other.ts'\nit('is one', () => expect(value).toBe(1))\n",
    // A file more than there are copies.
    'src/third.ts': 'export const value = 1\n',
    'test/third.test.ts': "import { expect, it } from 'vitest'\nimport { value } from '../src/third.ts'\nit('is one', () => expect(value).toBe(1))\n",
  })
  const report = JSON.parse(fs.readFileSync(path.join(project, 'report.json'), 'utf8'))
  report.mutants.push({ ...report.mutants[0], file: 'src/other.ts', status: 'Survived' }, { ...report.mutants[0], file: 'src/third.ts', status: 'Survived' })
  fs.writeFileSync(path.join(project, 'report.json'), JSON.stringify(report))
  try {
    const truth = path.join(import.meta.dirname, '../bench/truth.ts')
    // Without `--related` too, where `make` probes one file a copy.
    for (const args of [['--related'], []]) {
      const run = spawnSync(process.execPath, [truth, 'probe', '--root', project, '--report', path.join(project, 'report.json'), '--jobs', '2', ...args], { encoding: 'utf8' })
      expect(run.status, run.stderr).toBe(1)
      expect(run.stdout).toContain('accepted: src/other.ts')
      expect(run.stdout).toContain('accepted: src/third.ts')
      // In a whole suite, the copy's run of `named.test.ts` fails with the throw in the checkout's file.
      expect(run.stdout).toMatch(/refused: src\/value\.ts: the probe with a throw failed in the copy \S+: with a throw at the top of (its|the checkout's) src\/value\.ts/)
      expect(run.stdout).not.toContain('mutants checked against the suite')
    }
    expect(fs.readdirSync(path.dirname(project)).filter((name) => name.startsWith('.tmp-truth-'))).toEqual([])
  } finally {
    fs.rmSync(project, { recursive: true, force: true })
  }
})

it('checks a second run of the tool against the same truth, and fails where either report is wrong', { timeout: 120_000 }, () => {
  // The tool finds nothing to mutate in `value.ts` and mutates `sign.ts`; `report.json` holds a mutant of `value.ts` alone.
  const project = truthProject({
    'src/value.ts': 'export const value = 1\n',
    'src/sign.ts': 'export const positive = (x: number) => x > 0\n',
    'test/value.test.ts': "import { expect, it } from 'vitest'\nimport { value } from '../src/value.ts'\nit('is one', () => expect(value).toBe(1))\n",
    'test/sign.test.ts': "import { expect, it } from 'vitest'\nimport { positive } from '../src/sign.ts'\nit('tells', () => expect([positive(1), positive(0)]).toEqual([true, false]))\n",
  })
  const also = path.join(import.meta.dirname, '../build', `${path.basename(project)}-also-1.json`)
  try {
    const right = makeTruth(project, '--also-tool=--max-workers=1')
    expect(right.status, right.stdout + right.stderr).toBe(0)
    const tool = JSON.parse(fs.readFileSync(also, 'utf8')) as { mutants: { status: string }[] }
    expect(tool.mutants.length).toBeGreaterThan(0)
    const lines = right.stdout.split('\n').filter((line) => line.includes('mutants checked against the suite'))
    expect(lines).toHaveLength(2)
    // Each report is checked on every mutant either holds: the tool's are not in `report.json`.
    expect(lines[0]).toMatch(/report\.json: \d+ mutants checked against the suite: 1 agree, \d+ not in the report$/)
    expect(lines[1]).toContain(`${path.basename(also)}: `)
    expect(lines[1]).not.toContain('wrong')
    // The suite kills the mutant this report says survived; the tool's own report is still checked.
    const report = JSON.parse(fs.readFileSync(path.join(project, 'report.json'), 'utf8'))
    report.mutants[0].status = 'Survived'
    fs.writeFileSync(path.join(project, 'report.json'), JSON.stringify(report))
    const wrong = makeTruth(project, '--also-tool=--max-workers=1')
    expect(wrong.status).toBe(1)
    const checked = wrong.stdout.split('\n').filter((line) => line.includes('mutants checked against the suite'))
    expect(checked[0]).toContain('1 wrong')
    expect(checked[1]).not.toContain('wrong')
    expect(wrong.source).toBe('export const value = 1\n')
  } finally {
    fs.rmSync(project, { recursive: true, force: true })
    fs.rmSync(also, { force: true })
  }
})

it('counts a lead as detected, and lets a report of the mode a list of known differences names get only those wrong', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'truth-known-'))
  try {
    const at = (line: number) => ({ file: 'src/a.ts', location: { start: { line, column: 1 }, end: { line, column: 2 } }, mutator: 'Flip', replacement: 'x' })
    const entry = (line: number, suite: string) => ({ file: 'src/a.ts', start: [line, 1], end: [line, 2], mutator: 'Flip', replacement: 'x', suite })
    fs.writeFileSync(path.join(dir, 'truth.json'), JSON.stringify({ command: 'run', mutants: [entry(1, 'fail'), entry(2, 'pass')] }))
    const listed = { ...entry(2, 'pass'), suite: undefined, reported: 'Led', why: 'a lead from a try the loop guard ended' }
    fs.writeFileSync(path.join(dir, 'known.json'), JSON.stringify({ mode: 'default', mutants: [listed] }))
    const check = (mode: string, statuses: string[], known = true) => {
      fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({ mode, mutants: statuses.map((status, index) => ({ ...at(index + 1), status })) }))
      const args = ['check', '--report', path.join(dir, 'report.json'), '--truth', path.join(dir, 'truth.json'), ...(known ? ['--known', path.join(dir, 'known.json')] : [])]
      return spawnSync(process.execPath, [path.join(import.meta.dirname, '../bench/truth.ts'), ...args], { encoding: 'utf8' })
    }
    const right = check('default', ['Led', 'Led'])
    expect(right.status, right.stdout + right.stderr).toBe(0)
    expect(right.stdout).toContain('2 mutants checked against the suite: 1 led, 1 known')
    // Without the list, the lead the suite passes with is wrong.
    const unlisted = check('default', ['Led', 'Led'], false)
    expect(unlisted.status).toBe(1)
    expect(unlisted.stdout).toContain('src/a.ts:2:1 Flip -> x: suite pass, reported Led')
    // A listed mutant reported right is named, as where no lead can be taken.
    const turned = check('default', ['Led', 'Survived'])
    expect(turned.status, turned.stdout).toBe(0)
    expect(turned.stdout).toContain('not wrong here: src/a.ts:2:1 Flip -> x: listed in')
    // Wrong with another status than the listed one, it fails.
    expect(check('default', ['Led', 'Killed']).status).toBe(1)
    // Any other wrong verdict still fails.
    expect(check('default', ['Survived', 'Led']).status).toBe(1)
    // The list holds for its mode alone.
    const strict = check('strict', ['Killed', 'Killed'])
    expect(strict.status).toBe(1)
    expect(strict.stdout).toContain('src/a.ts:2:1 Flip -> x: suite pass, reported Killed')
    expect(check('strict', ['Killed', 'Survived']).status).toBe(0)
    // A listed mutant the truth does not hold is a list to update.
    fs.writeFileSync(path.join(dir, 'known.json'), JSON.stringify({ mode: 'default', mutants: [listed, { ...listed, start: [3, 1], end: [3, 2] }] }))
    const stale = check('default', ['Led', 'Led'])
    expect(stale.status).toBe(1)
    expect(stale.stdout).toContain('src/a.ts:3:1 Flip -> x: listed in')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it("puts the project's node_modules/.bin first on PATH only for a target that asks for it", () => {
  const base = { PATH: ['/usr/bin', '/bin'].join(path.delimiter) }
  const bin = path.join('/p', 'node_modules', '.bin')
  expect(targetEnv({ binOnPath: true }, { dir: '/p', base })).toEqual({ PATH: [bin, '/usr/bin', '/bin'].join(path.delimiter) })
  expect(targetEnv({ binOnPath: true }, { dir: '/p', base: {} })).toEqual({ PATH: bin })
  expect(base).toEqual({ PATH: ['/usr/bin', '/bin'].join(path.delimiter) })
  for (const [name, target] of Object.entries(targets)) {
    if (!target.binOnPath) expect(targetEnv(target, { dir: '/p', base }).PATH, name).toBe(base.PATH)
  }
})

it('holds the default\'s reports of a whole run to the bounds of AGENTS.md priority 1, each runner apart, and counts no mutant whose entry has a note as wrong', () => {
  const at = (line: number) => ({ file: 'src/a.ts', location: { start: { line, column: 1 }, end: { line, column: 2 } }, mutator: 'Flip', replacement: 'x' })
  const entry = (line: number, suite: string, note?: string) => ({ file: 'src/a.ts', start: [line, 1] as [number, number], end: [line, 2] as [number, number], mutator: 'Flip', replacement: 'x', suite, ...(note ? { note } : {}) })
  const truth = [entry(1, 'pass'), entry(2, 'fail'), entry(3, 'fail'), entry(4, 'pass', 'a race'), entry(5, 'fail')]
  const counts = tally([{ ...at(1), status: 'Led' }, { ...at(2), status: 'Unconfirmed' }, { ...at(3), status: 'Survived' }, { ...at(4), status: 'Killed' }, { ...at(5), status: 'Static' }], truth)
  expect(counts).toEqual({ detected: 2, wrongDetected: 1, undetected: 2, wrongUndetected: 2, survived: 1, wrongSurvived: 1 })
  expect(scopeOver(counts)).toEqual([])
  expect(scopeOver({ ...counts, wrongDetected: 3 })).toEqual(['3 wrong detections, over 2'])
  expect(scopeOver({ ...counts, survived: 4, wrongSurvived: 4 })).toEqual(['4 of 4 reported Survived wrong, over 3'])
  expect(scopeOver({ ...counts, survived: 200, wrongSurvived: 6 })).toEqual([])
  expect(scopeOver({ ...counts, survived: 200, wrongSurvived: 7 })).toEqual(['7 of 200 reported Survived wrong, over 3%'])
  expect(runOver({ ...counts, detected: 10_000, undetected: 200, wrongUndetected: 3 })).toEqual([])
  expect(runOver({ ...counts, detected: 9_999, undetected: 200, wrongUndetected: 4 })).toEqual([
    '1 wrong of 9999 detections, over 1 in 10,000',
    '4 wrong of 200 reported undetected, over 1.5%',
  ])

  // Shares of a scope are held as one; a `-base` tool's report and one of --strict are not held.
  const scope = (dir: string, mutants: { status: string }[], tool = 'vitant', mode = 'default') => {
    fs.mkdirSync(path.join(root, 'run', dir), { recursive: true })
    fs.writeFileSync(path.join(root, 'run', dir, 'summary.json'), JSON.stringify({ target: 't', scope: 's', machine: { platform: 'linux' }, reports: { [tool]: {} } }))
    fs.writeFileSync(path.join(root, 'run', dir, `${tool}.json`), JSON.stringify({ mode, mutants }))
  }
  fs.mkdirSync(path.join(root, 'truth'))
  fs.writeFileSync(path.join(root, 'truth', 't-s.json'), JSON.stringify({ mutants: [1, 2, 3, 4, 5, 6].map((line) => entry(line, 'pass')) }))
  scope('bench-t-s-ubuntu-24.04-1-shard-1-of-2-1', [1, 2].map((line) => ({ ...at(line), status: 'Killed' })))
  scope('bench-t-s-ubuntu-24.04-1-shard-2-of-2-1', [3].map((line) => ({ ...at(line), status: 'Led' })))
  scope('bench-t-s-macos-15-1-1', [1, 2, 3].map((line) => ({ ...at(line), status: 'Survived' })))
  scope('bench-t-s-macos-15-1-2', [1, 2, 3, 4].map((line) => ({ ...at(line), status: 'Killed' })), 'vitant-base')
  const budget = (...args: string[]) => spawnSync(process.execPath, [path.join(import.meta.dirname, '../bench/budget.ts'), path.join(root, 'run'), '--truth', path.join(root, 'truth'), ...args], { encoding: 'utf8' })
  const held = budget('--enforce')
  expect(held.status, held.stdout + held.stderr).toBe(1)
  expect(held.stdout).toContain('**ubuntu-24.04**, 1 report(s): 3 wrong of 3 detections')
  expect(held.stdout).toContain('- t-s vitant: 3 wrong detections, over 2')
  expect(held.stdout).toContain('**macos-15**, 1 report(s): 0 wrong of 0 detections, 0 wrong of 3 reported undetected (0.00%), 0 of them reported Survived: within the bounds')
  expect(budget().status).toBe(0)
})
