import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { type Cache, type CachedFile, type CachedTest, hashFile, mergeCaches } from '../src/cache.ts'
import type { Diff, FileDiff, Hunk } from '../src/changed.ts'
import { instrument } from '../src/mutate/instrument.ts'
import { baseLines, resolveHunks, selectTestFiles } from '../src/select.ts'

describe('the lines at the ref a line of the working tree stands for', () => {
  it('moves lines past lines replaced, added and taken away', () => {
    const replaced: Hunk[] = [{ oldStart: 5, oldCount: 2, newStart: 5, newCount: 3 }]
    expect(baseLines(replaced, 4)).toEqual([4, 4])
    expect(baseLines(replaced, 6)).toEqual([5, 6])
    expect(baseLines(replaced, 8)).toEqual([7, 7])
    const added: Hunk[] = [{ oldStart: 5, oldCount: 0, newStart: 6, newCount: 2 }]
    expect(baseLines(added, 5)).toEqual([5, 5])
    expect(baseLines(added, 7)).toEqual([5, 6])
    expect(baseLines(added, 8)).toEqual([6, 6])
    const removed: Hunk[] = [{ oldStart: 5, oldCount: 2, newStart: 4, newCount: 0 }]
    expect(baseLines(removed, 4)).toEqual([4, 4])
    expect(baseLines(removed, 5)).toEqual([7, 7])
    expect(baseLines([...removed, { oldStart: 10, oldCount: 1, newStart: 8, newCount: 1 }], 9)).toEqual([11, 11])
  })
})

/** The hunks of `git diff --unified=0` between two texts, worked out line by line where they differ in one stretch. */
function hunkOf(before: string, after: string): Hunk {
  const a = before.split('\n')
  const b = after.split('\n')
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const oldCount = a.length - head - tail
  const newCount = b.length - head - tail
  return { oldStart: oldCount === 0 ? head : head + 1, oldCount, newStart: newCount === 0 ? head : head + 1, newCount }
}

function entries(source: string): Set<number> {
  return new Set(instrument(source, 'm.ts', { siteBase: 0, mutantBase: 0 })!.mutants.filter((m) => m.mutator === 'BlockStatement').map((m) => m.start))
}

function reach(before: string, after: string) {
  const [result] = resolveHunks('m.ts', after, before, [hunkOf(before, after)], entries(before))!
  return result.kind === 'function' ? before.slice(result.span[0], result.span[1]).split('\n')[0] : result.kind
}

const base = `// limits
import { clamp } from './clamp'

export const limit = 3

export function count(items: string[]): number {
  const kept = items.filter((item) => item !== '')
  return Math.min(kept.length, limit)
}

export class Box {
  size = 2
  grow(by: number) {
    this.size += by
    return this.size
  }
}
`

describe('the function at the ref a change is in', () => {
  it('is the function around it, as it was at the ref', () => {
    expect(reach(base, base.replace('Math.min(kept.length, limit)', 'Math.max(kept.length, limit)'))).toBe('function count(items: string[]): number {')
    expect(reach(base, base.replace('this.size += by', 'this.size -= by'))).toBe('(by: number) {')
  })

  it('is the next function out where the change is in an arrow without a block, which runs only once that function has', () => {
    expect(reach(base, base.replace("item !== ''", "item.length > 0"))).toBe('function count(items: string[]): number {')
  })

  it('holds lines taken away and added inside it', () => {
    expect(reach(base, base.replace('  const kept = items.filter((item) => item !== \'\')\n', ''))).toBe('function count(items: string[]): number {')
    expect(reach(base, base.replace('    return this.size\n', '    if (by < 0) throw new Error()\n    return this.size\n'))).toBe('(by: number) {')
  })

  it('is no function for a change outside any, or a function that is new', () => {
    expect(reach(base, base.replace('export const limit = 3', 'export const limit = 4'))).toBe('opaque')
    expect(reach(base, base.replace('  size = 2', '  size = 3'))).toBe('opaque')
    // A default that throws runs where the body never does.
    expect(reach(base, base.replace('grow(by: number)', 'grow(by: number = fail())'))).toBe('opaque')
    const nested = 'export function make() {\n  return function at(index = 0) {\n    return index\n  }\n}\n'
    expect(reach(nested, nested.replace('index = 0', 'index = 1'))).toBe('function make() {')
    expect(reach(base, `${base}\nexport function twice(n: number) {\n  return n * 2\n}\n`)).toBe('opaque')
    // A body with nothing to mutate at the ref had no site to say it ran.
    const empty = 'export function noop() {\n}\n'
    expect(reach(empty, 'export function noop() {\n  return 1\n}\n')).toBe('opaque')
  })

  it('is nothing to run for comments and types alone', () => {
    expect(reach(base, base.replace('// limits', '// the limits of a count'))).toBe('inert')
    expect(reach(base, base.replace("import { clamp } from './clamp'\n", "import { clamp } from './clamp'\nexport type Count = number\n"))).toBe('inert')
    expect(reach(base, base.replace('import { clamp }', 'import { clamp, other }'))).toBe('opaque')
  })
})

describe('the test files round 1 runs', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vitant-select-')))
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), text)
  }
  const source = 'src/count.ts'
  const keysAt = (text: string) => instrument(text, path.join(dir, source), { siteBase: 0, mutantBase: 0 })!.mutants.map((m) => `${source}|${m.start}|${m.end}|${m.mutator}|${m.replacement}`)
  const siteKey = (text: string, needle: string) => {
    const at = text.indexOf(needle)
    return keysAt(text).find((key) => Number(key.split('|')[1]) === at)!
  }
  const test = (sites: string[], baseline: CachedTest['baseline'] = 'pass'): CachedTest => ({
    name: 't', baseline, baselineMs: 1, baselineLoops: 0, nonRepeatable: false, sites, covered: [], cleanup: [], killed: [], timedOut: [], survived: [],
  })
  const entry = (deps: string[], tests: CachedTest[], at: Record<string, string> = {}): CachedFile => ({
    deps: Object.fromEntries(deps.map((dep) => [dep, at[dep] ?? hashFile(path.join(dir, dep))])),
    staticSites: [], hookSites: [], staticMutants: [], whole: {}, reads: [],
    tests: Object.fromEntries(tests.map((t, i) => [`id${i}`, t])),
  })

  // Every test file is made as it was at the ref, the cache from a run there, then the sources changed.
  write(source, base)
  write('src/helper.ts', 'export const helper = 1\n')
  for (const name of ['count', 'grow', 'none', 'helper', 'skips', 'stale', 'other']) write(`test/${name}.test.ts`, `// ${name}\n`)
  const deps = (name: string, ...more: string[]) => [`test/${name}.test.ts`, source, ...more]
  const cache: Cache = {
    fingerprint: '',
    mutants: { [source]: keysAt(base) },
    watched: [],
    files: {
      'test/count.test.ts': entry(deps('count'), [test([siteKey(base, '{\n  const kept')])]),
      'test/grow.test.ts': entry(deps('grow'), [test([siteKey(base, '{\n    this.size')])]),
      'test/none.test.ts': entry(deps('none'), []),
      'test/helper.test.ts': entry(deps('helper', 'src/helper.ts'), [test([])]),
      'test/skips.test.ts': entry(deps('skips'), [test([], 'skip')]),
      'test/stale.test.ts': entry(deps('stale'), [test([])], { 'test/stale.test.ts': 'another' }),
      'test/other.test.ts': entry(['test/other.test.ts'], [test([])]),
    },
  }
  const changeTo = (text: string, helper = false): Diff => {
    write(source, text)
    if (helper) write('src/helper.ts', 'export const helper = 2\n')
    const files: FileDiff[] = [{ file: path.join(dir, source), added: false, deleted: false, hunks: [hunkOf(base, text)] }]
    if (helper) files.push({ file: path.join(dir, 'src/helper.ts'), added: false, deleted: false, hunks: [{ oldStart: 1, oldCount: 1, newStart: 1, newCount: 1 }] })
    return { files, atRef: (file) => (file === path.join(dir, source) ? base : file === path.join(dir, 'src/helper.ts') ? 'export const helper = 1\n' : undefined) }
  }
  const testFiles = Object.keys(cache.files).map((file) => path.join(dir, file))
  const select = (text: string, line: number, helper = false) =>
    selectTestFiles({ cache, root: dir, files: testFiles, mutants: [{ file: path.join(dir, source), line }], diff: changeTo(text, helper) })
  const names = (selection: ReturnType<typeof select>) => ('files' in selection ? [...selection.files].map((file) => path.basename(file)).sort() : selection.reason)

  it('leaves out the files whose tests reached no changed function, and runs those it cannot tell of', () => {
    const changed = base.replace('Math.min(kept.length, limit)', 'Math.max(kept.length, limit)')
    const selection = select(changed, changed.split('\n').findIndex((line) => line.includes('Math.max')) + 1)
    expect(names(selection)).toEqual(['count.test.ts', 'skips.test.ts', 'stale.test.ts'])
    expect(selection).toMatchObject({ reached: 1, tests: 1, loaded: 0, unknown: 2 })
  })

  it('runs every file that loads a changed file whose changes it cannot map', () => {
    const changed = base.replace('this.size += by', 'this.size -= by')
    // The last run did not mutate the helper, so what reached it is not known.
    const selection = select(changed, changed.split('\n').findIndex((line) => line.includes('-= by')) + 1, true)
    expect(names(selection)).toEqual(['grow.test.ts', 'helper.test.ts', 'skips.test.ts', 'stale.test.ts'])
    expect(selection).toMatchObject({ reached: 1, loaded: 1, unknown: 2 })
  })

  it('runs every file that loads the file of a mutant in a function new to the diff', () => {
    const changed = `${base}\nexport function twice(n: number) {\n  return n * 2\n}\n`
    const selection = select(changed, changed.split('\n').findIndex((line) => line.includes('n * 2')) + 1)
    expect(names(selection)).toEqual(['count.test.ts', 'grow.test.ts', 'helper.test.ts', 'none.test.ts', 'skips.test.ts', 'stale.test.ts'])
    expect(selection).toMatchObject({ reached: 0, loaded: 4, unknown: 2 })
  })

  it('is not made where the last run mutated the file as it was at another commit', () => {
    const changed = base.replace('Math.min', 'Math.max')
    const other = { ...cache, mutants: { [source]: keysAt(base).slice(1) } }
    const selection = selectTestFiles({ cache: other, root: dir, files: testFiles, mutants: [{ file: path.join(dir, source), line: 8 }], diff: changeTo(changed) })
    expect('reason' in selection && selection.reason).toMatch(/as it was at another commit/)
  })
})

describe('the cache a run over a diff leaves', () => {
  const file = (deps: string[]): CachedFile => ({ deps: Object.fromEntries(deps.map((dep) => [dep, 'h'])), staticSites: [], hookSites: [], staticMutants: [], whole: {}, tests: {}, reads: [] })
  const earlier: Cache = {
    fingerprint: 'f',
    mutants: { 'src/a.ts': ['a1', 'a2', 'a3'], 'src/b.ts': ['b1'] },
    files: { 'test/a.test.ts': file(['src/a.ts']), 'test/b.test.ts': file(['src/b.ts']), 'test/both.test.ts': file(['src/a.ts', 'src/b.ts']) },
    watched: ['src/a.ts#x', 'src/b.ts#y'],
    killers: { k1: ['t1'] },
  }
  const next: Cache = {
    fingerprint: 'f',
    mutants: { 'src/a.ts': ['a2', 'a4'] },
    files: { 'test/both.test.ts': file(['src/a.ts', 'src/b.ts']) },
    watched: ['src/a.ts#x', 'src/a.ts#z'],
    killers: { k2: ['t2'] },
  }
  const merged = mergeCaches(earlier, next)

  it('keeps the entries of the files the run did not run', () => {
    expect(Object.keys(merged.files).sort()).toEqual(['test/a.test.ts', 'test/b.test.ts', 'test/both.test.ts'])
    expect(merged.files['test/both.test.ts']).toBe(next.files['test/both.test.ts'])
    expect(merged.killers).toEqual({ k1: ['t1'], k2: ['t2'] })
  })

  it('keeps, per source, only the mutants and bindings every entry that loads it was run with', () => {
    // a.test.ts ran with a1 to a3, both.test.ts now with a2 and a4; nothing that ran now had b's mutants.
    expect(merged.mutants).toEqual({ 'src/a.ts': ['a2'], 'src/b.ts': [] })
    expect(merged.watched).toEqual(['src/a.ts#x'])
  })
})
