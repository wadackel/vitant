// Tries that turn several mutants on at once, without `--strict`: what may go
// together, the order that lets it, and what a worker leaves word of while a
// group is on. Shared by the main process and the runner, which must not
// import Vitest.

/** In a worker's word of what it tries, see `paths.trying`: several mutants are on, listed after their count. */
export const GROUPED = -3

/**
 * How many mutants a try may have on at once without `--strict`. Counted over the
 * benchmark scopes' records, eight would save 7% more processor time than
 * four, and in the tests of 100 ms or more, which take most of it, a group of
 * four that passed had run 2.6 to 2.8 of its members: more of them would add
 * members that do not run, and more members for one to mask.
 */
export const GROUP_SIZE = 4

/**
 * Where each site stands, from `writeMutants`: per site, its outermost
 * function, and the nearest site with mutants that encloses it, -1 for none.
 */
export interface SiteTree {
  outer: Int32Array
  parent: Int32Array
}

/** Reads the session's `tree.bin`: the sites' `outer` and then their `parent`. */
export function readTree(words: Int32Array, siteCount: number): SiteTree {
  return { outer: words.subarray(0, siteCount), parent: words.subarray(siteCount, siteCount * 2) }
}

/** Whether site `inner` lies within site `outer`. */
export function within(tree: SiteTree, inner: number, outer: number): boolean {
  for (let site = tree.parent[inner]; site !== -1; site = tree.parent[site]) if (site === outer) return true
  return false
}

/**
 * Whether a mutant at `site` may be on beside those at `others`: no two in
 * one outermost function, where one most often feeds the other or decides
 * whether it runs, and none within another's site, where a mutation spliced
 * in as plain text leaves the switches of the sites inside it out.
 */
export function fits(tree: SiteTree, site: number, others: readonly number[]): boolean {
  for (const other of others) {
    if (other === site || tree.outer[other] === tree.outer[site]) return false
    if (within(tree, site, other) || within(tree, other, site)) return false
  }
  return true
}

/**
 * Whether a test's tries may have several mutants on, by what its run with
 * none did: not where it reached fewer than 200 sites and looped fewer than
 * 10 times. Counted rather than timed, so that whether a member can be
 * masked does not depend on the machine. Over the benchmark scopes such
 * tests held 548 of the 905 members that passed in a group and failed alone,
 * and 1,445 of the 7,413 processor seconds grouping saved.
 */
export function groupable(work: { sites: number; loops: number }): boolean {
  return work.sites >= 200 || work.loops >= 10
}

/**
 * The mutants in turns by outermost function, the first of each function,
 * then the second of each, in the order the functions first come: mutants
 * that come in a row are then of different functions, and a group can be
 * made of the next few.
 */
export function interleave(mutants: readonly number[], outerOf: (mutant: number) => number): number[] {
  const byOuter = new Map<number, number[]>()
  for (const mutant of mutants) {
    const key = outerOf(mutant)
    const list = byOuter.get(key)
    if (list) list.push(mutant)
    else byOuter.set(key, [mutant])
  }
  if (byOuter.size <= 1) return [...mutants]
  const lists = [...byOuter.values()]
  const out: number[] = []
  for (let turn = 0; out.length < mutants.length; turn++) for (const list of lists) if (turn < list.length) out.push(list[turn])
  return out
}

/** What a worker leaves word of before a try: one mutant, -1 for none, or a group. */
export function tryingWords(on: number | readonly number[]): Int32Array {
  if (typeof on === 'number') return Int32Array.of(on)
  return Int32Array.of(GROUPED, on.length, ...on)
}

/**
 * What a worker's word says it had on: a mutant it can be taken to have
 * died of, or a group none of whose members it can, whose members are to
 * be tried one at a time.
 */
export function readTrying(words: Int32Array): { mutant: number } | { group: number[] } {
  if (words[0] !== GROUPED) return { mutant: words[0] ?? -1 }
  const count = words[1] ?? 0
  return { group: [...words.subarray(2, 2 + count)] }
}
