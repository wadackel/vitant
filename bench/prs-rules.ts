// What bench/prs.ts decides without running anything: which commits it may
// replay, how a status counts against the suite, and the statistics it prints.

import path from 'node:path'
import { defaultExclude } from '../src/mutate/generate.ts'
import type { MutantResult } from '../src/run.ts'
import { keyOf } from './truth-shards.ts'

/**
 * A file whose change makes the pinned commit's install, which every
 * replayed commit runs with, not the commit's own, or changes how Vitest
 * resolves and runs the tests: dependency manifests, lockfiles,
 * package-manager settings and patches, and Vite, Vitest and TypeScript configs.
 */
export function shapesInstall(file: string): boolean {
  const name = path.posix.basename(file)
  return (
    /^(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|\.yarnrc\.yml|\.npmrc|bun\.lockb?|tsconfig[^/]*\.json)$/.test(name) ||
    /^(vite|vitest)\.[^/]*\.[cm]?[jt]s$/.test(name) ||
    /(^|\/)(\.yarn|patches)\//.test(file)
  )
}

/** Whether a path relative to the project is one the scope's globs mutate, spec files and the rest the tool never mutates left out. */
export function inScope(file: string, globs: string[]): boolean {
  return globs.some((glob) => path.matchesGlob(file, glob)) && !defaultExclude.some((glob) => path.matchesGlob(file, glob))
}

/** The value at `q` of the sorted values, by nearest rank. */
export function quantile(values: number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)]
}

/**
 * What a status says the suite does: a Led mutant counts as detected, as
 * the score of `--fast` counts it, and an Unconfirmed one as survived, as
 * every score does. Static, Unstable and Pending say nothing.
 */
export function verdictOf(status: string): 'detected' | 'undetected' | undefined {
  if (status === 'Killed' || status === 'Timeout' || status === 'Led') return 'detected'
  if (status === 'Survived' || status === 'NoCoverage' || status === 'Unconfirmed') return 'undetected'
  return undefined
}

type Reported = Pick<MutantResult, 'file' | 'mutator' | 'replacement' | 'status' | 'location'>

const reportedKey = (mutant: Reported) =>
  keyOf({
    file: mutant.file,
    start: [mutant.location.start.line, mutant.location.start.column],
    end: [mutant.location.end.line, mutant.location.end.column],
    mutator: mutant.mutator,
    replacement: mutant.replacement,
  })

/** Mutants with a verdict in both reports whose verdicts differ, by `verdictOf`. */
export function differences(report: Reported[], reference: Reported[]): Reported[] {
  const was = new Map(reference.map((mutant) => [reportedKey(mutant), verdictOf(mutant.status)]))
  return report.filter((mutant) => {
    const verdict = verdictOf(mutant.status)
    const other = was.get(reportedKey(mutant))
    return verdict !== undefined && other !== undefined && verdict !== other
  })
}

export interface TruthTally {
  agree: number
  /** Each `file:line:column mutator: status, suite …`. */
  wrong: string[]
  /** In the truth with Static or Pending in the report. */
  noVerdict: number
  /** In the truth and not in the report. */
  missing: number
}

/** Holds a report against ground truth that bench/truth.ts made, each status counted by `verdictOf`. */
export function holdAgainstTruth(
  truth: { file: string; start: [number, number]; end: [number, number]; mutator: string; replacement: string; suite: string }[],
  report: Reported[],
): TruthTally {
  const byKey = new Map(report.map((mutant) => [reportedKey(mutant), mutant]))
  const tally: TruthTally = { agree: 0, wrong: [], noVerdict: 0, missing: 0 }
  for (const entry of truth) {
    const mutant = byKey.get(keyOf(entry))
    if (!mutant) tally.missing++
    else if (verdictOf(mutant.status) === undefined) tally.noVerdict++
    else if ((verdictOf(mutant.status) === 'detected') === (entry.suite !== 'pass')) tally.agree++
    else tally.wrong.push(`${entry.file}:${entry.start.join(':')} ${entry.mutator}: ${mutant.status}, suite ${entry.suite}`)
  }
  return tally
}
