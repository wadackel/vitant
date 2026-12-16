import { afterEach, describe, expect, it } from 'vitest'
import { fits, groupable, GROUPED, interleave, readTree, readTrying, tryingWords } from '../src/groups.ts'
import { instrument, RUNTIME_GLOBAL } from '../src/mutate/instrument.ts'
import { inspect, planGroups, planRound, type SessionRecord } from '../src/run.ts'
import { createRuntime, REACHED } from '../src/session.ts'

describe('what may be on together', () => {
  const source = [
    'export function add(a, b) { return a + b }',
    'export function pick(flag) { return flag ? add(1, 2) : add(3, 4) }',
    'export const total = (list) => list.length > 0 ? list[0] * 2 : 0',
    'export const top = 1 + 2',
    'export const other = 3 - 4',
  ].join('\n')
  const result = instrument(source, 'sample.js', { siteBase: 0, mutantBase: 0 })!
  const tree = readTree(Int32Array.from([...result.tree.outer, ...result.tree.parent]), result.siteCount)
  const siteOf = (replacement: string) => result.mutants.find((mutant) => mutant.replacement === replacement)!.site
  const pick = result.mutants.find((mutant) => mutant.loc.start.line === 2)!.site

  it('gives each function in no other a number of its own, and code in none 0', () => {
    expect(tree.outer[siteOf('a - b')]).toBe(1)
    expect(tree.outer[pick]).toBe(2)
    expect(tree.outer[siteOf('list.length >= 0')]).toBe(3)
    expect(tree.outer[siteOf('1 - 2')]).toBe(0)
    expect(tree.outer[siteOf('3 + 4')]).toBe(0)
  })

  it('names the site with mutants a site lies within', () => {
    const inner = siteOf('list[0] / 2')
    const around = tree.parent[inner]
    expect(around).not.toBe(-1)
    expect(result.mutants.filter((mutant) => mutant.site === around).map((mutant) => mutant.replacement)).toEqual(['() => undefined'])
    // Sites side by side in one function lie within neither.
    expect(tree.parent[siteOf('list.length >= 0')]).toBe(around)
  })

  it('keeps two of one function, or one within another, apart', () => {
    expect(fits(tree, siteOf('a - b'), [pick])).toBe(true)
    expect(fits(tree, siteOf('list[0] / 2'), [siteOf('a - b')])).toBe(true)
    expect(fits(tree, siteOf('list[0] / 2'), [siteOf('list.length >= 0')])).toBe(false)
    expect(fits(tree, siteOf('list[0] / 2'), [tree.parent[siteOf('list[0] / 2')]])).toBe(false)
    // Code in no function is one function for this.
    expect(fits(tree, siteOf('1 - 2'), [siteOf('3 + 4')])).toBe(false)
    expect(fits(tree, siteOf('1 - 2'), [siteOf('a - b')])).toBe(true)
  })

  it('has every mutant of a group on at once, and says which ran', () => {
    const mutant = (replacement: string) => result.mutants.find((candidate) => candidate.replacement === replacement)!
    const first = (site: number) => result.mutants.find((candidate) => candidate.site === site)!.id
    const runtime = createRuntime(result.siteCount, result.mutants.length)
    const exports = new Function(RUNTIME_GLOBAL, `${result.code.replaceAll('export ', '')}; return { add, pick, total }`)(runtime)
    runtime.a = 0
    const on = [mutant('a - b'), mutant('list[0] / 2')]
    for (const { id, site } of on) runtime.q[site] = id - first(site) + 1
    expect(exports.add(5, 3)).toBe(2)
    expect(exports.total([8])).toBe(4)
    expect(on.map(({ site }) => (runtime.q[site] & REACHED) !== 0)).toEqual([true, true])
    const quiet = createRuntime(result.siteCount, result.mutants.length)
    const untouched = new Function(RUNTIME_GLOBAL, `${result.code.replaceAll('export ', '')}; return { add, total }`)(quiet)
    quiet.a = 0
    for (const { id, site } of on) quiet.q[site] = id - first(site) + 1
    expect(untouched.total([])).toBe(0)
    // The other member's code did not run, and its switch says so.
    expect(on.map(({ site }) => (quiet.q[site] & REACHED) !== 0)).toEqual([false, false])
  })

  it('puts a test\'s mutants in turns by function, keeping each function\'s order', () => {
    const outer = [0, 0, 0, 1, 1, 2]
    expect(interleave([0, 1, 2, 3, 4, 5], (mutant) => outer[mutant])).toEqual([0, 3, 5, 1, 4, 2])
    expect(interleave([4, 3], (mutant) => outer[mutant])).toEqual([4, 3])
  })
})

describe('what a process leaves word of while it tries', () => {
  it('reads one mutant, none, and a group whose members are named but not blamed', () => {
    expect(readTrying(tryingWords(7))).toEqual({ mutant: 7 })
    expect(readTrying(tryingWords(-1))).toEqual({ mutant: -1 })
    expect(readTrying(new Int32Array(0))).toEqual({ mutant: -1 })
    expect(readTrying(tryingWords([3, 9, 12]))).toEqual({ group: [3, 9, 12] })
    expect(GROUPED).toBeLessThan(0)
  })

  it('reads a shorter group written over a longer one as the shorter', () => {
    const words = tryingWords([1, 2, 3, 4])
    words.set(tryingWords([5, 6]))
    expect(readTrying(words)).toEqual({ group: [5, 6] })
  })
})

describe('a group stopped, or gone with its process', () => {
  const file = '/project/sum.test.ts'
  const test = `${file} > sums`
  const records: SessionRecord[] = [
    { type: 'file', file, tests: [test], staticSites: [], complete: true, at: 0 } as SessionRecord,
    {
      type: 'test', file, id: test, name: test, mode: 'probe', baseline: 'pass', baselineMs: 10, baselineLoops: 10,
      baselineRetry: false, nonRepeatable: false, needsReplay: false, replayed: true, pristine: true, sole: true,
      ms: 1, cpuMs: 1, attempts: 1, sites: [0, 1, 2, 3], covered: [0, 1, 2, 3], cleanup: [], killed: [], timedOut: [],
      survived: [], unverified: [], at: 1,
    } as SessionRecord,
  ]
  afterEach(() => planGroups(undefined))

  it('marks no member as having blocked a worker, and has each tried alone', () => {
    const status = inspect([
      ...records,
      { type: 'stall', id: test, mutant: GROUPED, cold: false, whole: false, by: 'cpu', at: 2 } as SessionRecord,
      { type: 'ungroup', mutants: [0, 2], why: 'died', at: 3 } as SessionRecord,
    ])
    expect([...status.blocked.keys()]).toEqual([])
    expect([...status.stopped]).toEqual([])
    expect([...status.solo].sort()).toEqual([0, 2])
    planGroups({ size: 4, outerOf: [0, 0, 1, 2] })
    const { plan } = planRound(status, new Uint8Array(4), [file], new Map(), [0, 1, 2, 3], [0, 0, 0, 0])
    expect(plan.solo.sort()).toEqual([0, 2])
  })

  it('plans the tries of a test in turns by function, a group to a try in each chunk, and none for one that draws', () => {
    planGroups({ size: 4, outerOf: [0, 0, 1, 2] })
    const { plan } = planRound(inspect(records), new Uint8Array(4), [file], new Map(), [0, 1, 2, 3], [0, 0, 0, 0])
    const planned = plan.tests[test]!
    expect(new Set(planned.mutants)).toEqual(new Set([0, 1, 2, 3]))
    // In turns: the two of one function are never next to each other, but where the list wraps round.
    const at = (mutant: number) => planned.mutants!.indexOf(mutant)
    expect(Math.abs(at(0) - at(1)) === 1 && Math.min(at(0), at(1)) !== 0).toBe(false)
    expect(planned.chunk).toBe(4 * 25)
    expect(planned.single).toBeUndefined()
    const drawing = records.map((record) => (record.type === 'test' ? ({ ...record, drew: true } as SessionRecord) : record))
    const random = planRound(inspect(drawing), new Uint8Array(4), [file], new Map(), [0, 1, 2, 3], [0, 0, 0, 0]).plan.tests[test]!
    expect(random.single).toBe(true)
    expect(random.chunk).toBe(25)
  })

  it('has a test that reached few sites and hardly looped try one mutant at a time', () => {
    planGroups({ size: 4, outerOf: [0, 0, 1, 2] })
    const little = records.map((record) => (record.type === 'test' ? ({ ...record, baselineLoops: 9 } as SessionRecord) : record))
    const planned = planRound(inspect(little), new Uint8Array(4), [file], new Map(), [0, 1, 2, 3], [0, 0, 0, 0]).plan.tests[test]!
    expect(planned.single).toBe(true)
    expect(planned.chunk).toBe(25)
    expect(groupable({ sites: 199, loops: 9 })).toBe(false)
    expect(groupable({ sites: 200, loops: 0 })).toBe(true)
    expect(groupable({ sites: 0, loops: 10 })).toBe(true)
  })
})
