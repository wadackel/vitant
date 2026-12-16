import path from 'node:path'
import { expect, it } from 'vitest'
import { differences, holdAgainstTruth, inScope, quantile, shapesInstall } from '../bench/prs-rules.ts'
import type { Target } from '../bench/targets.ts'
import { toolCheckout, vitantArgs } from '../bench/tools.ts'

const target: Target = { repo: '', commit: '', install: [], installStryker: '', projects: ['unit'], config: 'vitest.unit.config.ts', scopes: {} }

it('starts each variant with the command line bench/run.ts gave it', () => {
  const common = { checkout: '/tool', dir: '/project', report: '/out/r.json', target }
  expect(vitantArgs('vitant', { ...common, workers: 4, mutate: ['src/**/*.ts', 'lib/*.ts'] })).toEqual([
    path.join('/tool', 'src/cli.ts'), '--root', '/project', '--report', '/out/r.json', '--config', 'vitest.unit.config.ts', '--project', 'unit',
    '--max-workers', '4', '--mutate', 'src/**/*.ts', '--mutate', 'lib/*.ts',
  ])
  expect(vitantArgs('vitant-no-clone-base', { ...common, shard: '2/4', changed: 'HEAD~1' }).slice(9)).toEqual(['--no-clone', '--shard', '2/4', '--changed', 'HEAD~1'])
  expect(vitantArgs('vitant-strict-no-clone-base', { ...common, shard: '2/4' }).slice(9)).toEqual(['--no-clone', '--shard', '2/4', '--strict'])
  expect(vitantArgs('vitant-confirm4', { ...common, mutate: ['src/a.ts'] }).slice(9)).toEqual(['--confirm', '4', '--mutate', 'src/a.ts'])
  expect(vitantArgs('vitant-strict', common).slice(9)).toEqual(['--strict'])
  expect(vitantArgs('vitant-strict-base', { ...common, changed: 'abc~1', mutate: ['src/**/*.ts'] }).slice(9)).toEqual(['--strict', '--changed', 'abc~1', '--mutate', 'src/**/*.ts'])
  expect(vitantArgs('vitant', { ...common, changed: 'abc~1', incremental: true }).slice(9)).toEqual(['--changed', 'abc~1', '--incremental'])
  expect(toolCheckout('vitant-strict-no-clone-base')).toBe(process.env.VITANT_BASE)
  expect(toolCheckout('vitant-strict')).toBe(path.resolve(import.meta.dirname, '..'))
})

it('leaves out commits that change what the pinned install or config provides', () => {
  for (const file of ['package.json', 'packages/core/package.json', 'pnpm-lock.yaml', 'yarn.lock', 'package-lock.json', 'pnpm-workspace.yaml', '.npmrc', '.yarnrc.yml', 'bun.lock', 'bun.lockb',
    'tsconfig.json', 'packages/a/tsconfig.build.json', 'vitest.config.ts', 'vitest.workspace.mts', 'packages/a/vite.config.js', 'vitest.unit.config.ts', '.yarn/patches/x.patch', 'patches/x.patch']) {
    expect(shapesInstall(file), file).toBe(true)
  }
  for (const file of ['src/package.ts', 'src/vite.ts', 'src/config/vitest.ts', 'README.md', 'src/index.ts', 'test/setup.ts', 'docs/patches.md']) {
    expect(shapesInstall(file), file).toBe(false)
  }
})

it('takes a file into the scope by its globs, never a spec file', () => {
  expect(inScope('src/router/trie.ts', ['src/router/**/*.ts'])).toBe(true)
  expect(inScope('src/utils/url.ts', ['src/router/**/*.ts'])).toBe(false)
  expect(inScope('src/router/trie.test.ts', ['src/router/**/*.ts'])).toBe(false)
  expect(inScope('src/router/__tests__/trie.ts', ['src/router/**/*.ts'])).toBe(false)
})

it('takes the median and the 90th percentile by nearest rank', () => {
  expect(quantile([3, 1, 2], 0.5)).toBe(2)
  expect(quantile([4, 1, 3, 2], 0.5)).toBe(2)
  expect(quantile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBe(9)
  expect(quantile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], 0.9)).toBe(10)
  expect(quantile([7], 0.9)).toBe(7)
})

const mutant = (line: number, status: string) => ({
  file: 'src/a.ts',
  mutator: 'EqualityOperator',
  replacement: '!==',
  status: status as never,
  location: { start: { line, column: 4 }, end: { line, column: 7 } },
})

it('counts a Led mutant as detected and an Unconfirmed one as survived', () => {
  const reference = [mutant(1, 'Killed'), mutant(2, 'Survived'), mutant(3, 'Killed'), mutant(4, 'Survived'), mutant(5, 'Static')]
  const report = [mutant(1, 'Led'), mutant(2, 'Unconfirmed'), mutant(3, 'Unconfirmed'), mutant(4, 'Led'), mutant(5, 'Static')]
  expect(differences(report, reference).map((m) => m.location.start.line)).toEqual([3, 4])

  const truth = [1, 2, 3, 4, 5, 6].map((line) => ({
    file: 'src/a.ts', start: [line, 4] as [number, number], end: [line, 7] as [number, number], mutator: 'EqualityOperator', replacement: '!==', suite: line % 2 === 1 ? 'fail' : 'pass',
  }))
  const tally = holdAgainstTruth(truth, report)
  expect(tally).toEqual({ agree: 2, wrong: ['src/a.ts:3:4 EqualityOperator: Unconfirmed, suite fail', 'src/a.ts:4:4 EqualityOperator: Led, suite pass'], noVerdict: 1, missing: 1 })
})
