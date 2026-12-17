// Holds the default's reports of a whole bench run against bench/truth/ with
// the bounds of AGENTS.md priority 1, which no one job sees: wrong detections
// at most 1 in 10,000 detections and 2 a scope; wrong survivors, Unconfirmed
// included, at most 1.5% of the mutants reported undetected; of a scope's
// mutants reported Survived, at most 3% wrong where it has 100 or more, else 3.
// Each runner is held to them apart. A mutant whose bench/truth/ entry has a
// note counts among the mutants and never as wrong, as the bounds were measured.
//
//   node bench/budget.ts <dir> [--truth <dir>] [--enforce]
//
// <dir> holds the run's artifacts, each a scope's bench/results/ directory,
// in a directory named as bench.yml names it, or flat where there is one.
// Every report whose mode is the default is held, but those of `-base`
// tools, another commit's. With `--enforce` the bounds exceeded exit 1;
// without it the table is all. Each job's own check, in bench/run.ts, fails
// on any wrong Killed, Timeout, Led or Survived whatever these allow.

import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

interface Reported {
  file: string
  location: { start: { line: number; column: number }; end: { line: number; column: number } }
  mutator: string
  replacement: string
  status: string
}

interface Entry {
  file: string
  start: [number, number]
  end: [number, number]
  mutator: string
  replacement: string
  suite: string
  note?: string
}

/** What one scope's reports, or one runner's, came to against the suite. */
export interface Tally {
  detected: number
  wrongDetected: number
  undetected: number
  wrongUndetected: number
  survived: number
  wrongSurvived: number
}

const empty = (): Tally => ({ detected: 0, wrongDetected: 0, undetected: 0, wrongUndetected: 0, survived: 0, wrongSurvived: 0 })

export function tally(mutants: Reported[], truth: Entry[]): Tally {
  const key = (file: string, start: number[], end: number[], mutator: string, replacement: string) => [file, ...start, ...end, mutator, replacement].join('|')
  const suite = new Map(truth.map((entry) => [key(entry.file, entry.start, entry.end, entry.mutator, entry.replacement), entry]))
  const counts = empty()
  for (const mutant of mutants) {
    const { start, end } = mutant.location
    const entry = suite.get(key(mutant.file, [start.line, start.column], [end.line, end.column], mutant.mutator, mutant.replacement))
    if (!entry) continue
    const fails = entry.suite !== 'pass' && !entry.note
    const passes = entry.suite === 'pass' && !entry.note
    if (mutant.status === 'Killed' || mutant.status === 'Timeout' || mutant.status === 'Led') {
      counts.detected++
      if (passes) counts.wrongDetected++
    } else if (mutant.status === 'Survived' || mutant.status === 'Unconfirmed') {
      counts.undetected++
      if (fails) counts.wrongUndetected++
      if (mutant.status === 'Survived') {
        counts.survived++
        if (fails) counts.wrongSurvived++
      }
    }
  }
  return counts
}

/** The bounds a scope's tally exceeds. */
export function scopeOver(counts: Tally): string[] {
  const over: string[] = []
  if (counts.wrongDetected > 2) over.push(`${counts.wrongDetected} wrong detections, over 2`)
  const allowed = counts.survived >= 100 ? counts.survived * 0.03 : 3
  if (counts.wrongSurvived > allowed) over.push(`${counts.wrongSurvived} of ${counts.survived} reported Survived wrong, over ${counts.survived >= 100 ? '3%' : '3'}`)
  return over
}

/** The bounds a runner's tally over every scope exceeds. */
export function runOver(counts: Tally): string[] {
  const over: string[] = []
  if (counts.wrongDetected > counts.detected * 1e-4) over.push(`${counts.wrongDetected} wrong of ${counts.detected} detections, over 1 in 10,000`)
  if (counts.wrongUndetected > counts.undetected * 0.015) {
    over.push(`${counts.wrongUndetected} wrong of ${counts.undetected} reported undetected, over 1.5%`)
  }
  return over
}

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { truth: { type: 'string', default: path.join(import.meta.dirname, 'truth') }, enforce: { type: 'boolean', default: false } },
  })
  const [dir] = positionals
  if (!dir) {
    console.error('usage: node bench/budget.ts <dir> [--truth <dir>] [--enforce]')
    process.exit(2)
  }
  const found: string[] = []
  const walk = (at: string) => {
    for (const item of fs.readdirSync(at, { withFileTypes: true })) {
      if (item.isDirectory()) walk(path.join(at, item.name))
      else if (item.name === 'summary.json') found.push(at)
    }
  }
  walk(dir)
  // Per runner, per scope, job and tool, the mutants of its shares together.
  const runs = new Map<string, Map<string, { mutants: Reported[]; truth: Entry[] }>>()
  const unchecked = new Set<string>()
  for (const at of found) {
    const summary = JSON.parse(fs.readFileSync(path.join(at, 'summary.json'), 'utf8')) as { target: string; scope: string; machine: { platform: string }; reports?: Record<string, unknown> }
    const scope = `${summary.target}-${summary.scope}`
    const named = /^(.+?)-(\d+)-(?:shard-\d+-of-\d+-)?\d+$/.exec(path.basename(at).slice(`bench-${scope}-`.length))
    const runner = path.basename(at).startsWith(`bench-${scope}-`) && named ? named[1] : summary.machine.platform
    const job = named?.[2] ?? '1'
    const truthFile = path.join(values.truth!, `${scope}.json`)
    for (const tool of Object.keys(summary.reports ?? {})) {
      const file = path.join(at, `${tool}.json`)
      if (!tool.startsWith('vitant') || tool.endsWith('-base') || !fs.existsSync(file)) continue
      const report = JSON.parse(fs.readFileSync(file, 'utf8')) as { mode?: string; mutants: Reported[] }
      if (report.mode !== 'default') continue
      if (!fs.existsSync(truthFile)) {
        unchecked.add(scope)
        continue
      }
      const scopes = runs.get(runner) ?? new Map()
      runs.set(runner, scopes)
      const name = `${scope} ${tool}${job === '1' ? '' : ` job ${job}`}`
      const held = scopes.get(name) ?? { mutants: [], truth: (JSON.parse(fs.readFileSync(truthFile, 'utf8')) as { mutants: Entry[] }).mutants }
      held.mutants.push(...report.mutants)
      scopes.set(name, held)
    }
  }
  let over = false
  console.log('### Against the bounds of AGENTS.md priority 1\n')
  for (const [runner, scopes] of [...runs].sort(([a], [b]) => a.localeCompare(b))) {
    const total = empty()
    const lines: string[] = []
    for (const [name, { mutants, truth }] of [...scopes].sort(([a], [b]) => a.localeCompare(b))) {
      const counts = tally(mutants, truth)
      for (const field of Object.keys(total) as (keyof Tally)[]) total[field] += counts[field]
      for (const reason of scopeOver(counts)) lines.push(`- ${name}: ${reason}`)
      if (counts.wrongDetected > 0 || counts.wrongUndetected > 0) {
        lines.push(`  - ${name}: ${counts.wrongDetected} wrong of ${counts.detected} detected, ${counts.wrongUndetected} wrong of ${counts.undetected} undetected (${counts.wrongSurvived} of ${counts.survived} Survived)`)
      }
    }
    const reasons = runOver(total)
    const scopeReasons = lines.filter((line) => line.startsWith('- ')).length
    over ||= reasons.length > 0 || scopeReasons > 0
    console.log(
      `**${runner}**, ${scopes.size} report(s): ${total.wrongDetected} wrong of ${total.detected} detections, ` +
        `${total.wrongUndetected} wrong of ${total.undetected} reported undetected (${((total.wrongUndetected / Math.max(total.undetected, 1)) * 100).toFixed(2)}%), ` +
        `${total.wrongSurvived} of them reported Survived: ${reasons.length === 0 && scopeReasons === 0 ? 'within the bounds' : 'over the bounds'}\n`,
    )
    for (const reason of reasons) console.log(`- ${reason}`)
    for (const line of lines) console.log(line)
    console.log('')
  }
  if (unchecked.size > 0) console.log(`No stored truth, not held: ${[...unchecked].sort().join(', ')}\n`)
  if (runs.size === 0) console.log('No report of the default to hold.\n')
  if (over && values.enforce) process.exit(1)
}

if (import.meta.main) main()
