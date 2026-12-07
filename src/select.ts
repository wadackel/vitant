// Which test files the first round of a run over a diff has to load, read
// from what the tests of the last run reached, made at the ref the diff is
// taken against. A test file runs at the working tree as it ran at the ref
// until it runs code the diff changed, and to get into a function it has to
// run that function's body, whose site its run at the ref then recorded. So
// a file whose tests, hooks and load reached no site of a function the diff
// changes, and that loads no other file the diff changes, can reach no
// mutant on the changed lines, and the round leaves it out. A file that
// loads one of these files runs where the diff changes code no function
// holds there, as it loads or in a function the ref did not have. What a test
// reads from disk without loading it as a module is not seen, as with
// `--incremental`. The tests of a file it runs all run: a test the last run
// saw reach none of that code can still call a closure, or read a value,
// that a test before it made in changed code.

import fs from 'node:fs'
import path from 'node:path'
import { parseSync } from 'oxc-parser'
import { type Cache, type CachedFile, hashContent, hashFile, isTypeOnly } from './cache.ts'
import type { Diff, Hunk } from './changed.ts'
import { instrument } from './mutate/instrument.ts'
import { relative } from './session.ts'

/**
 * The lines at the ref that line `line` of the working tree stands for: the
 * same line moved, or the lines a hunk replaced. `hunks` are in order.
 */
export function baseLines(hunks: readonly Hunk[], line: number): [number, number] {
  let delta = 0
  for (const hunk of hunks) {
    if (line < (hunk.newCount > 0 ? hunk.newStart : hunk.newStart + 1)) break
    if (hunk.newCount > 0 && line < hunk.newStart + hunk.newCount) {
      // Lines added between two: the function has to hold both.
      return hunk.oldCount > 0 ? [hunk.oldStart, hunk.oldStart + hunk.oldCount - 1] : [hunk.oldStart, hunk.oldStart + 1]
    }
    const nextOld = hunk.oldCount > 0 ? hunk.oldStart + hunk.oldCount : hunk.oldStart + 1
    const nextNew = hunk.newCount > 0 ? hunk.newStart + hunk.newCount : hunk.newStart + 1
    delta = nextOld - nextNew
  }
  return [line + delta, line + delta]
}

interface Fn {
  start: number
  end: number
  bodyStart: number
  startLine: number
  endLine: number
}

interface Parsed {
  source: string
  lineStarts: number[]
  /** Functions with a block for a body: running one runs that block, the site of its `BlockStatement` mutant. */
  functions: Fn[]
  /** Comments and what only TypeScript reads. */
  inert: [number, number][]
}

function parse(file: string, source: string): Parsed | undefined {
  const parsed = parseSync(file, source)
  if (parsed.errors.some((error) => error.severity === 'Error')) return undefined
  const lineStarts = [0]
  for (let at = source.indexOf('\n'); at !== -1; at = source.indexOf('\n', at + 1)) lineStarts.push(at + 1)
  const lineOf = (offset: number) => {
    let low = 0
    let high = lineStarts.length - 1
    while (low < high) {
      const mid = (low + high + 1) >> 1
      if (lineStarts[mid] <= offset) low = mid
      else high = mid - 1
    }
    return low + 1
  }
  const functions: Fn[] = []
  const inert: [number, number][] = parsed.comments.map((comment) => [comment.start, comment.end])
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const child of value) visit(child)
      return
    }
    if (!value || typeof value !== 'object') return
    const node = value as { type?: unknown; start: number; end: number; body?: { type: string; start: number }; declaration?: unknown }
    if (typeof node.type === 'string') {
      if (isTypeOnly(node) || (node.type === 'ExportNamedDeclaration' && isTypeOnly(node.declaration))) {
        inert.push([node.start, node.end])
        return
      }
      if ((node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') && node.body?.type === 'BlockStatement') {
        functions.push({ start: node.start, end: node.end, bodyStart: node.body.start, startLine: lineOf(node.start), endLine: lineOf(Math.max(node.start, node.end - 1)) })
      }
    }
    for (const child of Object.values(node)) if (child && typeof child === 'object') visit(child)
  }
  visit(parsed.program)
  return { source, lineStarts, functions, inert }
}

/** Offsets of the code on lines `from` to `to`, each line from its first character that is not white space to its last. */
function extents(parsed: Parsed, from: number, to: number): [number, number][] {
  const result: [number, number][] = []
  for (let line = from; line <= to && line <= parsed.lineStarts.length; line++) {
    const start = parsed.lineStarts[line - 1]
    const end = line < parsed.lineStarts.length ? parsed.lineStarts[line] : parsed.source.length
    const text = parsed.source.slice(start, end)
    const first = text.search(/\S/)
    if (first === -1) continue
    const last = text.length - text.trimEnd().length
    result.push([start + first, end - last])
  }
  return result
}

/** Whether lines `start` to `start + count - 1` hold nothing but comments and what only TypeScript reads. */
function inertLines(parsed: Parsed, start: number, count: number): boolean {
  return extents(parsed, start, start + count - 1).every(([from, to]) => {
    for (let at = from; at < to; at++) {
      if (/\s/.test(parsed.source[at])) continue
      if (!parsed.inert.some(([s, e]) => s <= at && at < e)) return false
    }
    return true
  })
}

interface Region {
  from: number
  to: number
  /** Where lines were added or taken away, between two lines. */
  point: boolean
}

function region(parsed: Parsed, start: number, count: number): Region {
  const lineStart = (line: number) => (line <= parsed.lineStarts.length ? parsed.lineStarts[line - 1] : parsed.source.length)
  if (count === 0) {
    const at = lineStart(start + 1)
    return { from: at, to: at, point: true }
  }
  const code = extents(parsed, start, start + count - 1)
  if (code.length === 0) return { from: lineStart(start), to: lineStart(start + count), point: false }
  return { from: code[0][0], to: code[code.length - 1][1], point: false }
}

/**
 * Whether the region is in the function's body. Its parameters run before
 * its body does, and a default that throws leaves the body unrun, so a change
 * there is held by the function the call is made from, which made this one.
 */
function holds(fn: Fn, region: Region): boolean {
  return region.point ? fn.bodyStart < region.from && region.from < fn.end : fn.bodyStart < region.from && region.to <= fn.end
}

/** What a hunk can change: nothing, the run of one function, at the ref these offsets, or more than can be told. */
export type Reach = { kind: 'inert' } | { kind: 'function'; span: [number, number] } | { kind: 'opaque' }

/**
 * Per hunk of a file, the function at the ref whose run is needed to run
 * what the hunk changed: the innermost function with a block for a body
 * around it, or the next one out where that has no counterpart at the ref
 * with a mutant at its body. Code a closure or a class made in a function
 * runs only once that function has, so the function around it will do.
 * Undefined where either version does not parse.
 */
export function resolveHunks(file: string, current: string, base: string, hunks: readonly Hunk[], entries: ReadonlySet<number>): Reach[] | undefined {
  const now = parse(file, current)
  const then = parse(file, base)
  if (!now || !then) return undefined
  const size = (fn: Fn) => fn.end - fn.start
  return hunks.map((hunk): Reach => {
    if (inertLines(now, hunk.newStart, hunk.newCount) && inertLines(then, hunk.oldStart, hunk.oldCount)) return { kind: 'inert' }
    const changed = region(now, hunk.newStart, hunk.newCount)
    const was = region(then, hunk.oldStart, hunk.oldCount)
    for (const fn of now.functions.filter((fn) => holds(fn, changed)).sort((a, b) => size(a) - size(b))) {
      const [firstFrom, firstTo] = baseLines(hunks, fn.startLine)
      const [lastFrom, lastTo] = baseLines(hunks, fn.endLine)
      const counterpart = then.functions
        .filter((old) => old.startLine >= firstFrom && old.startLine <= firstTo && old.endLine >= lastFrom && old.endLine <= lastTo && holds(old, was) && entries.has(old.bodyStart))
        .sort((a, b) => size(b) - size(a))[0]
      if (counterpart) return { kind: 'function', span: [counterpart.start, counterpart.end] }
    }
    return { kind: 'opaque' }
  })
}

export type Selection =
  | {
      /** The test files round 1 runs. */
      files: Set<string>
      /** Of those, the files a test, a hook or the load of which reached a changed function, and how many tests did. */
      reached: number
      tests: number
      /** Those that load a changed file the last run's coverage does not map. */
      loaded: number
      /** Those the last run says nothing of that holds at the ref. */
      unknown: number
    }
  | { reason: string }

const SCRIPT = /\.(m|c)?[jt]sx?$/

/**
 * The test files of `files` that round 1 has to run, by `cache` from a run
 * made at the ref `diff` is taken against, or why that cannot be told.
 */
export function selectTestFiles({ cache, root, files, mutants, diff }: {
  cache: Cache
  root: string
  /** Absolute. */
  files: readonly string[]
  /** The run's mutants, all on changed lines. */
  mutants: readonly { file: string; line: number }[]
  diff: Diff
}): Selection {
  const changed = new Map(diff.files.map((entry) => [relative(root, entry.file), entry]))
  /** Changed files whose changes are mapped to functions at the ref, with their mutants' keys there. */
  const mapped = new Map<string, { keys: Set<string>; spans: [number, number][]; hunks: { hunk: Hunk; reach: Reach }[] }>()
  /** Changed files that any test file loading them has to run for. */
  const opaque = new Set<string>()
  const why = new Map<string, string>()
  for (const [source, entry] of changed) {
    const cached = cache.mutants[source]
    if (entry.added || entry.deleted || !cached || !SCRIPT.test(source)) {
      opaque.add(source)
      why.set(source, entry.added ? `${source} is new` : `the last run did not mutate ${source}`)
      continue
    }
    const base = diff.atRef(entry.file)
    const instrumented = base === undefined ? undefined : instrument(base, entry.file, { siteBase: 0, mutantBase: 0 })
    const keys = new Set(instrumented?.mutants.map((mutant) => `${source}|${mutant.start}|${mutant.end}|${mutant.mutator}|${mutant.replacement}`))
    if (!instrumented || keys.size !== new Set(cached).size || !cached.every((key) => keys.has(key))) {
      opaque.add(source)
      why.set(source, `the last run mutated ${source} as it was at another commit, or only some of its lines`)
      continue
    }
    const entries = new Set(instrumented!.mutants.filter((mutant) => mutant.mutator === 'BlockStatement').map((mutant) => mutant.start))
    const reaches = resolveHunks(entry.file, fs.readFileSync(entry.file, 'utf8'), base!, entry.hunks, entries)
    if (!reaches) {
      opaque.add(source)
      why.set(source, `${source} does not parse`)
      continue
    }
    const hunks = entry.hunks.map((hunk, i) => ({ hunk, reach: reaches[i] }))
    if (reaches.some((reach) => reach.kind === 'opaque')) opaque.add(source)
    mapped.set(source, { keys, spans: reaches.flatMap((reach) => (reach.kind === 'function' ? [reach.span] : [])), hunks })
  }
  for (const mutant of mutants) {
    const source = relative(root, mutant.file)
    const file = mapped.get(source)
    if (!file) return { reason: why.get(source) ?? `the last run did not mutate ${source}` }
    const at = file.hunks.find(({ hunk }) => hunk.newStart <= mutant.line && mutant.line < hunk.newStart + hunk.newCount)
    // A mutant in a hunk no function maps, as it loads or in a function new to the diff, is reached
    // only by a test that loads its file, and every test file that loads one such runs.
    if (!at || at.reach.kind === 'inert') return { reason: `${source}:${mutant.line} is on no line the diff maps` }
  }

  const atRef = new Map<string, string>()
  const hashAtRef = (dep: string) => {
    let hash = atRef.get(dep)
    if (hash === undefined) {
      const file = path.join(root, dep)
      const entry = changed.get(dep)
      const text = entry ? diff.atRef(file) : undefined
      hash = !entry ? hashFile(file) : text === undefined ? 'missing' : hashContent(file, text)
      atRef.set(dep, hash)
    }
    return hash
  }
  const selected = new Set<string>()
  let reached = 0
  let tests = 0
  let loaded = 0
  let unknown = 0
  for (const file of files) {
    const entry: CachedFile | undefined = cache.files[relative(root, file)]
    // A test whose run did not pass had no reach recorded.
    if (!entry || Object.values(entry.tests).some((test) => test.baseline !== 'pass') || Object.entries(entry.deps).some(([dep, hash]) => hashAtRef(dep) !== hash)) {
      selected.add(file)
      unknown++
      continue
    }
    if (Object.keys(entry.deps).some((dep) => opaque.has(dep))) {
      selected.add(file)
      loaded++
      continue
    }
    const sources = Object.keys(entry.deps).filter((dep) => mapped.has(dep))
    const keysOf = (list: string[]) => list.filter((key) => sources.some((source) => key.startsWith(`${source}|`)))
    const all = [...entry.staticSites, ...entry.hookSites, ...Object.values(entry.tests).flatMap((test) => test.sites)]
    // Keys of another version of a source than the ref's would be read at the wrong offsets.
    if (keysOf(all).some((key) => !mapped.get(key.slice(0, key.indexOf('|')))!.keys.has(key))) {
      selected.add(file)
      unknown++
      continue
    }
    const inChanged = (key: string) => {
      const [source, start] = key.split('|')
      const offset = Number(start)
      return mapped.get(source)!.spans.some(([from, to]) => from <= offset && offset < to)
    }
    const hits = Object.values(entry.tests).filter((test) => keysOf(test.sites).some(inChanged)).length
    if (hits > 0 || keysOf([...entry.staticSites, ...entry.hookSites]).some(inChanged)) {
      selected.add(file)
      reached++
      tests += hits
    }
  }
  return { files: selected, reached, tests, loaded, unknown }
}
