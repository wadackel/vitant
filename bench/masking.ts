// How often a mutant that passed a test in a group fails it alone, from a
// benchmark run made with `VITANT_GROUP_AUDIT=1` and records: the bench
// workflow's `arm_env` input sets it for the arms of the branch. A masking
// event is a member of a group the test passed, which ran in it, that failed
// the test tried alone (a lead), ran out of Vitest's time alone, or left the
// worker unfit alone. Per scope, the events beside the members that passed;
// with `--truth`, how many of the masked mutants the suite detects; with
// `--ab`, how many of those another run's report, made without the audit,
// has as undetected.
//
//   node bench/masking.ts <artifacts> [--truth bench/truth] [--ab <artifacts>] [--tool vitant-fast] [--list]
//
// <artifacts> holds a bench run's artifacts as `gh run download` leaves them:
// a directory per job, with `<tool>-records` and `<tool>.json` in it.

import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import type { RunResult } from '../src/run.ts'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    truth: { type: 'string' },
    ab: { type: 'string' },
    tool: { type: 'string', default: 'vitant-fast' },
    list: { type: 'boolean', default: false },
  },
})
const root = positionals[0]
if (!root) {
  console.error('usage: node bench/masking.ts <artifacts> [--truth bench/truth] [--ab <artifacts>] [--tool vitant-fast] [--list]')
  process.exit(1)
}
const tool = values.tool!

type Mutant = RunResult['mutants'][number]
interface TruthEntry {
  file: string
  start: [number, number]
  end: [number, number]
  mutator: string
  replacement: string
  suite: string
  note?: string
}
type How = 'lead' | 'overran' | 'broken'

const scopeOf = (dir: string) => dir.replace(/^bench-/, '').replace(/-(ubuntu|macos|windows)-.*$/, '')
const keyOf = (m: Mutant) => `${m.file}:${m.location.start.line}:${m.location.start.column}-${m.location.end.line}:${m.location.end.column}:${m.mutator}:${m.replacement}`
const truthKey = (e: TruthEntry) => `${e.file}:${e.start.join(':')}-${e.end.join(':')}:${e.mutator}:${e.replacement}`
const detected = (status: string) => status === 'Killed' || status === 'Timeout' || status === 'Led'
const jobs = (dir: string) => new Map(fs.readdirSync(dir).map((job) => [scopeOf(job), path.join(dir, job)]))
const readJson = <T>(file: string): T | undefined => (fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as T) : undefined)
const abJobs = values.ab ? jobs(values.ab) : new Map<string, string>()

interface Counts {
  groups: number
  passed: number
  members: number
  events: number
  lead: number
  overran: number
  broken: number
  mutants: number
  detected: number
  wrong: number
}
const zero = (): Counts => ({ groups: 0, passed: 0, members: 0, events: 0, lead: 0, overran: 0, broken: 0, mutants: 0, detected: 0, wrong: 0 })
const total = zero()
const rows = [['scope', 'groups', 'passed', 'members', 'events', 'lead', 'overran', 'broken', 'mutants', 'rate %', 'detected', 'wrong'].join('\t')]
const listed: string[] = []

for (const [scope, dir] of [...jobs(root)].sort(([a], [b]) => (a < b ? -1 : 1))) {
  const records = path.join(dir, `${tool}-records`)
  if (!fs.existsSync(records)) continue
  const counts = zero()
  const masked = new Map<number, Set<How>>()
  for (const file of fs.readdirSync(records)) {
    if (!file.endsWith('.jsonl')) continue
    for (const line of fs.readFileSync(path.join(records, file), 'utf8').split('\n')) {
      if (!line.includes('"test"') && !line.includes('"masked"')) continue
      const record = JSON.parse(line)
      if (record.type === 'test' && record.mode === 'planned') {
        counts.groups += record.groups ?? 0
        counts.passed += record.groupsPassed ?? 0
        counts.members += record.membersPassed ?? 0
      } else if (record.type === 'masked') {
        counts.events++
        counts[record.how as How]++
        masked.set(record.mutant, (masked.get(record.mutant) ?? new Set()).add(record.how))
      }
    }
  }
  counts.mutants = masked.size
  const report = readJson<RunResult>(path.join(dir, `${tool}.json`))
  const truth = values.truth ? readJson<{ mutants: TruthEntry[] }>(path.join(values.truth, `${scope}.json`)) : undefined
  const truthOf = new Map((truth?.mutants ?? []).map((entry) => [truthKey(entry), entry]))
  const abJob = abJobs.get(scope)
  const ab = abJob ? readJson<RunResult>(path.join(abJob, `${tool}.json`)) : undefined
  const abOf = new Map((ab?.mutants ?? []).map((m) => [keyOf(m), m]))
  const byId = new Map((report?.mutants ?? []).map((m) => [m.id, m]))
  for (const [id, hows] of masked) {
    const mutant = byId.get(id)
    if (!mutant) continue
    const entry = truthOf.get(keyOf(mutant))
    const suiteDetects = entry !== undefined && entry.suite !== 'pass'
    if (suiteDetects) counts.detected++
    const other = abOf.get(keyOf(mutant))
    const wrong = suiteDetects && !entry.note && other !== undefined && !detected(other.status)
    if (wrong) counts.wrong++
    if (values.list) {
      const at = `${mutant.file}:${mutant.location.start.line}:${mutant.location.start.column}`
      listed.push([scope, id, at, mutant.mutator, JSON.stringify(mutant.replacement), [...hows].join(','), entry?.suite ?? '-', other?.status ?? '-', wrong ? 'wrong' : ''].join('\t'))
    }
  }
  for (const name of Object.keys(total) as (keyof Counts)[]) total[name] += counts[name]
  const rate = counts.members > 0 ? ((counts.events / counts.members) * 100).toFixed(2) : '-'
  const { groups, passed, members, events, lead, overran, broken, mutants } = counts
  rows.push([scope, groups, passed, members, events, lead, overran, broken, mutants, rate, values.truth ? counts.detected : '-', values.ab ? counts.wrong : '-'].join('\t'))
}

console.log(rows.join('\n'))
const rate = total.members > 0 ? ((total.events / total.members) * 100).toFixed(3) : '-'
console.log(
  `total: ${total.groups} groups, ${total.passed} passed, ${total.members} members passed; ${total.events} masking events ` +
    `(${total.lead} leads, ${total.overran} overran, ${total.broken} broken) on ${total.mutants} mutants, ${rate}% of members` +
    (values.truth ? `; the suite detects ${total.detected} of those mutants` : '') +
    (values.ab ? `, ${total.wrong} of which the other run has undetected` : ''),
)
if (values.list && listed.length > 0) console.log(['', ['scope', 'id', 'site', 'mutator', 'replacement', 'how', 'suite', 'other run', ''].join('\t'), ...listed].join('\n'))
