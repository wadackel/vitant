import childProcess from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { basicRunMs } from '../helpers/basic.ts'
import { createE2E, root } from '../helpers/e2e.ts'
import type { RunResult } from '../../src/run.ts'
import { relative } from '../../src/session.ts'

const owner = createE2E('cache')
afterAll(() => owner.cleanup())
const { fixture, tool, reportPath } = owner

describe('reusing an earlier run', () => {
  // A copy inside the repository, so that it still resolves the repository's Vitest.
  const copy = path.join(owner.directory, 'incremental')
  const report = path.join(copy, 'report.json')
  const runCopy = () => {
    const cli = tool(['--root', copy, '--incremental', '--strict', '--report', report])
    expect(cli.status, cli.stderr).toBe(0)
    const reused = /(\d+) of \d+ test file\(s\) reused/.exec(cli.stderr)
    return { reused: Number(reused?.[1]), result: JSON.parse(fs.readFileSync(report, 'utf8')) as RunResult }
  }
  const statuses = (run: RunResult) => run.mutants.map((m) => `${m.file}:${m.id}:${m.status}:${m.coveredBy}`)

  beforeAll(() => {
    fs.rmSync(copy, { recursive: true, force: true })
    fs.cpSync(fixture('basic'), copy, {
      recursive: true,
      filter: (source) => !source.includes('node_modules'),
    })
  })

  it('gives the same report without running anything when nothing changed', () => {
    const first = runCopy()
    expect(first.reused).toBe(0)
    // Among them one a run of its file failed with and a later one passed: `frames.ts`.
    expect(first.result.mutants.some((mutant) => mutant.wavered)).toBe(true)
    const second = runCopy()
    expect(second.reused).toBe(first.result.testFiles)
    expect(second.result.rounds).toBe(0)
    expect(statuses(second.result)).toEqual(statuses(first.result))
  }, basicRunMs)

  it('remembers which test killed a mutant, under a key that survives edits elsewhere in the file', () => {
    const cache = JSON.parse(fs.readFileSync(path.join(copy, 'node_modules/.vitant/cache.json'), 'utf8'))
    const [key] = Object.keys(cache.killers).filter((entry) =>
      entry.startsWith('src/math.ts|EqualityOperator|value >= min|'),
    )
    expect(key).toBeDefined()
    expect(key).not.toMatch(/\|\d+\|/)
    expect(cache.killers[key][0]).toMatch(/^test\/math\.test\.ts\n/)
  })

  it('runs again only the test files that load a changed file', () => {
    const before = runCopy().result
    // A statement with nothing to mutate, which the module still runs.
    fs.appendFileSync(path.join(copy, 'src/counter.ts'), '\nexport {}\n')
    const after = runCopy()
    // Only counter.test.ts imports counter.ts.
    expect(after.reused).toBe(before.testFiles - 1)
    expect(after.result.counts).toEqual(before.counts)
  }, 180_000)

  it('reuses every test file after an edit of comments and types alone, at the moved positions', () => {
    const before = runCopy().result
    const file = path.join(copy, 'src/math.ts')
    fs.writeFileSync(file, `// about the limits\ntype Bound = number\n\n${fs.readFileSync(file, 'utf8')}`)
    const after = runCopy()
    expect(after.reused).toBe(before.testFiles)
    expect(statuses(after.result)).toEqual(statuses(before))
    const line = (run: RunResult) => run.mutants.find((m) => m.file === 'src/math.ts')!.location.start.line
    expect(line(after.result)).toBe(line(before) + 3)
  }, 180_000)

  it('picks up a new test that kills a mutant the cached run left alive', () => {
    const before = runCopy().result
    expect(before.mutants.some((m) => m.status === 'Survived' && m.replacement === 'value % 2 !== 0')).toBe(true)
    fs.appendFileSync(
      path.join(copy, 'test/math.test.ts'),
      "\nit('tells even from odd', () => {\n  expect(isEven(2)).toBe(true)\n  expect(isEven(3)).toBe(false)\n})\n",
    )
    const after = runCopy()
    expect(after.reused).toBe(before.testFiles - 1)
    const mutant = after.result.mutants.find((m) => m.replacement === 'value % 2 !== 0')!
    expect(mutant.status).toBe('Killed')
  }, 180_000)
})

describe('reusing a run made with or without --strict', () => {
  const copy = path.join(owner.directory, 'modes')
  const report = path.join(copy, 'report.json')
  const reused = (mode: string[]) => {
    const cli = tool(['--root', copy, '--incremental', ...mode, '--mutate', 'src/math.ts', '--report', report, 'test/math.test.ts'])
    expect(cli.status, cli.stderr).toBe(0)
    return Number(/(\d+) of \d+ test file\(s\) reused/.exec(cli.stderr)?.[1])
  }

  // What a lead or a run beside other files' runs settled is not what `--strict` takes.
  it('reuses a run only in the mode it was made in', () => {
    fs.rmSync(copy, { recursive: true, force: true })
    fs.cpSync(fixture('basic'), copy, { recursive: true, filter: (source) => !source.includes('node_modules') })
    expect(reused([])).toBe(0)
    expect(reused([])).toBe(1)
    expect(reused(['--strict'])).toBe(0)
    expect(reused(['--strict'])).toBe(1)
    expect(reused([])).toBe(0)
  }, 180_000)
})

describe('reusing a run that gave up on a test file', () => {
  const copy = path.join(owner.directory, 'restless')
  const report = path.join(copy, 'report.json')
  const runCopy = () => {
    const cli = tool(['--root', copy, '--incremental', '--mutate', 'src/reserve.ts', '--report', report, 'test/reserve.test.ts'], {
      env: { ...process.env, RESERVE_SERVER_DOWN: '1' },
    })
    expect(cli.status, cli.stdout.slice(-2000)).toBe(1)
    const reused = /(\d+) of \d+ test file\(s\) reused/.exec(cli.stderr)
    return { reused: Number(reused?.[1]), result: JSON.parse(fs.readFileSync(report, 'utf8')) as RunResult }
  }

  it('stores nothing of it, so that the next run gives up on the file again', () => {
    fs.rmSync(copy, { recursive: true, force: true })
    fs.cpSync(fixture('basic'), copy, { recursive: true, filter: (source) => !source.includes('node_modules') })
    const first = runCopy()
    expect(first.result.abandonedFiles.map(({ file, cause }) => [relative(copy, file), cause])).toEqual([['test/reserve.test.ts', 'restless']])
    expect(fs.existsSync(path.join(copy, 'node_modules/.vitant/cache.json'))).toBe(false)
    const second = runCopy()
    expect(second.reused).toBe(0)
    expect(second.result.abandonedFiles.map(({ file, cause }) => [relative(copy, file), cause])).toEqual([['test/reserve.test.ts', 'restless']])
    expect(second.result.counts.Pending).toBe(second.result.mutants.length)
  }, 180_000)
})

describe('reusing a run with a test left out for failing with no mutant on', () => {
  const copy = path.join(owner.directory, 'left-out')
  const report = path.join(copy, 'report.json')
  const runCopy = (files: string[], env: Record<string, string>) => {
    const cli = tool(['--root', copy, '--strict', '--incremental', '--static', '--mutate', 'src/postage.ts', '--report', report, ...files], { env: { ...process.env, ...env } })
    expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
    const reused = /(\d+) of \d+ test file\(s\) reused/.exec(cli.stderr)
    return { reused: Number(reused?.[1]), result: JSON.parse(fs.readFileSync(report, 'utf8')) as RunResult }
  }
  const verdicts = (run: RunResult) => run.mutants.map((m) => `${m.id} ${m.status} ${m.leftOut?.join('; ') ?? ''}`)
  beforeAll(() => {
    fs.rmSync(copy, { recursive: true, force: true })
    fs.cpSync(fixture('basic'), copy, { recursive: true, filter: (source) => !source.includes('node_modules') })
  })

  it('leaves open the same mutants as the run it reuses where the test never passed', () => {
    const files = ['test/postage.test.ts', 'test/postage-tracking.test.ts']
    const first = runCopy(files, { POSTAGE_RATES_DOWN: '1' })
    expect(first.result.counts.Unconfirmed).toBeGreaterThan(0)
    const second = runCopy(files, { POSTAGE_RATES_DOWN: '1' })
    expect(second.reused).toBe(2)
    expect(second.result.rounds).toBe(0)
    expect(verdicts(second.result)).toEqual(verdicts(first.result))
  }, 180_000)

  it('runs again a file whose test was left out after it had passed', () => {
    fs.rmSync(path.join(copy, 'node_modules/.vitant/cache.json'), { force: true })
    const env = { POSTAGE_RATES_QUOTA: path.join(copy, 'quota') }
    const first = runCopy(['test/postage-quota.test.ts'], env)
    expect(first.result.neverPassedTests).toEqual([])
    expect(first.result.counts.Unconfirmed).toBeGreaterThan(0)
    fs.rmSync(env.POSTAGE_RATES_QUOTA)
    const second = runCopy(['test/postage-quota.test.ts'], env)
    expect(second.reused).toBe(0)
    expect(verdicts(second.result)).toEqual(verdicts(first.result))
  }, 180_000)
})

describe('a project that keeps transformed modules on disk', () => {
  // Inside the repository, so that it resolves the repository's Vitest; the cache stays in the copy.
  const project = path.join(owner.directory, 'cached')
  const cache = path.join(project, '.vitest-cache')
  const verdicts = (mutate: string[]) => {
    const report = path.join(project, 'report.json')
    const cli = tool(['--root', project, '--strict', ...mutate.flatMap((file) => ['--mutate', file]), '--report', report])
    expect(cli.status, cli.stderr).toBe(0)
    const run = JSON.parse(fs.readFileSync(report, 'utf8')) as RunResult
    return run.mutants.map((m) => `${m.file}:${m.location.start.line}:${m.location.start.column}:${m.mutator}:${m.replacement}:${m.status}`)
  }

  it('gets the same verdicts after a run that mutated other files as with nothing cached', () => {
    fs.rmSync(project, { recursive: true, force: true })
    fs.cpSync(fixture('basic'), project, { recursive: true, filter: (source) => !source.includes('node_modules') })
    fs.writeFileSync(
      path.join(project, 'vitest.config.ts'),
      "import { defineConfig } from 'vitest/config'\nexport default defineConfig({ test: { include: ['test/**/*.test.ts'], fsModuleCache: true, fsModuleCachePath: '.vitest-cache' } })\n",
    )
    // The first run numbers the sites of words.ts after those of math.ts; the second has words.ts alone.
    verdicts(['src/math.ts', 'src/words.ts'])
    const after = verdicts(['src/words.ts'])
    fs.rmSync(cache, { recursive: true, force: true })
    const fresh = verdicts(['src/words.ts'])
    expect(fresh.some((verdict) => verdict.endsWith(':Killed'))).toBe(true)
    expect(after).toEqual(fresh)
  }, 180_000)
})

describe('limiting round 1 of a run over a diff by the last run at the ref', () => {
  const project = path.join(owner.directory, 'diff')
  const report = reportPath('diff')
  const shapes = path.join(project, 'src/shapes.ts')
  const base = [
    'export function area(width: number, height: number): number {',
    "  if (width < 0 || height < 0) throw new Error('negative')",
    '  return width * height',
    '}',
    '',
    'export function perimeter(width: number, height: number): number {',
    '  return 2 * (width + height)',
    '}',
    '',
    'export function unused(value: number): number {',
    '  return value + 1',
    '}',
    '',
  ].join('\n')
  const git = (...args: string[]) => childProcess.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: project, encoding: 'utf8' })
  const run = (args: string[]) => {
    const cli = tool(['--root', project, '--report', report, ...args])
    expect(cli.status, cli.stderr.slice(-2000)).toBe(0)
    const result = JSON.parse(fs.readFileSync(report, 'utf8')) as RunResult
    return { log: cli.stderr, result, verdicts: result.mutants.map((m) => `${m.location.start.line}:${m.mutator}:${m.replacement}:${m.status}`) }
  }
  /** A run with the cache made at HEAD, and one with none, over the same diff. */
  const both = (source: string) => {
    fs.writeFileSync(shapes, base)
    run(['--incremental'])
    fs.writeFileSync(shapes, source)
    const limited = run(['--incremental', '--changed', 'HEAD'])
    const plain = run(['--changed', 'HEAD'])
    expect(limited.verdicts).toEqual(plain.verdicts)
    expect(limited.verdicts.length).toBeGreaterThan(0)
    return limited
  }

  beforeAll(() => {
    fs.rmSync(project, { recursive: true, force: true })
    fs.mkdirSync(path.join(project, 'test'), { recursive: true })
    fs.mkdirSync(path.join(project, 'src'))
    fs.writeFileSync(path.join(project, '.gitignore'), 'node_modules\n')
    fs.writeFileSync(path.join(project, 'vitest.config.ts'), "import { defineConfig } from 'vitest/config'\nexport default defineConfig({ test: { include: ['test/**/*.test.ts'] } })\n")
    fs.writeFileSync(shapes, base)
    fs.writeFileSync(
      path.join(project, 'test/area.test.ts'),
      "import { expect, it } from 'vitest'\nimport { area } from '../src/shapes'\n\nit('multiplies', () => {\n  expect(area(2, 3)).toBe(6)\n})\n\nit('refuses a negative side', () => {\n  expect(() => area(-1, 1)).toThrow()\n})\n",
    )
    fs.writeFileSync(
      path.join(project, 'test/perimeter.test.ts'),
      "import { expect, it } from 'vitest'\nimport { perimeter } from '../src/shapes'\n\nit('adds', () => {\n  expect(perimeter(2, 3)).toBe(10)\n})\n",
    )
    git('init', '-q')
    git('add', '-A')
    git('commit', '-qm', 'base')
  })

  it('runs only the test files whose tests reached the changed function, with the verdicts of a run that runs them all', () => {
    const limited = both(base.replace('if (width < 0 ||', 'if (width <= 0 ||'))
    expect(limited.log).toMatch(/round 1 limited by the last run's coverage to 1 of 2 test file\(s\): 1 whose 2 test\(s\)/)
    expect(limited.result.testFiles).toBe(1)
    // The file left out keeps what it reached at the ref for the next run over a diff.
    const cache = JSON.parse(fs.readFileSync(path.join(project, 'node_modules/.vitant/cache.json'), 'utf8'))
    expect(Object.keys(cache.files).sort()).toEqual(['test/area.test.ts', 'test/perimeter.test.ts'])
  }, 180_000)

  it('runs every related file where a mutant is in a function the last run did not see', () => {
    const limited = both(`${base}export function diagonal(width: number, height: number): number {\n  return Math.sqrt(width * width + height * height)\n}\n`)
    expect(limited.log).toMatch(/round 1 not limited by the last run's coverage: src\/shapes\.ts:1[34] is in no function/)
    expect(limited.result.testFiles).toBe(2)
  }, 180_000)

  it('runs no test file where no test reached the changed function, and leaves its mutants uncovered', () => {
    const limited = both(base.replace('return value + 1', 'return value + 2'))
    expect(limited.log).toMatch(/round 1 limited by the last run's coverage to 0 of 2 test file\(s\)/)
    expect(new Set(limited.result.mutants.map((m) => m.status))).toEqual(new Set(['NoCoverage']))
  }, 180_000)

  // A test that reads a changed file without loading it is not seen, which `--strict` does not take.
  it('runs every related file with --strict', () => {
    fs.writeFileSync(shapes, base)
    run(['--strict', '--incremental'])
    fs.writeFileSync(shapes, base.replace('return value + 1', 'return value + 2'))
    const strict = run(['--strict', '--incremental', '--changed', 'HEAD'])
    expect(strict.log).toContain("round 1 not limited by the last run's coverage: that is not made with --strict")
    expect(strict.result.testFiles).toBe(2)
  }, 180_000)
})
