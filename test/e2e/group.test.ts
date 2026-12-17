import fs from 'node:fs'
import path from 'node:path'
import { afterAll, expect, it } from 'vitest'
import { createE2E } from '../helpers/e2e.ts'
import { GROUPED } from '../../src/groups.ts'
import type { RunResult } from '../../src/run.ts'

const owner = createE2E('group')
afterAll(() => owner.cleanup())
const { fixture, tool, reportPath } = owner

interface Written {
  type: string
  file?: string
  mutant?: number
  mutants?: number[]
  cold?: boolean
  whole?: boolean
  why?: string
  groups?: number
  nonRepeatable?: boolean
  needsReplay?: boolean
  mode?: string
  stop?: string
  at?: number
  pid?: number
  survived?: number[]
  killed?: number[]
  timedOut?: number[]
  unverified?: number[]
  unreached?: number[]
}

function run(name: string, args: string[], project = fixture('group')): { result: RunResult; records: Written[] } {
  const report = reportPath(name)
  const cli = tool(['--root', project, ...args, '--report', report], { timeout: 280_000 })
  expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
  const dir = path.join(project, 'node_modules/.vitant/session/results')
  const records = fs.readdirSync(dir).flatMap((file) => fs.readFileSync(path.join(dir, file), 'utf8').split('\n')).filter(Boolean).map((line) => JSON.parse(line) as Written)
  return { result: JSON.parse(fs.readFileSync(report, 'utf8')), records }
}

// A stop or a death with one mutant on is taken as that mutant's doing, and
// a run of the file it then gets calls it a timeout or a kill; a try that
// runs out of Vitest's time makes it a suspect. With several on it is no
// one's: each is tried alone, and only what one does alone counts.
it('blames no member of a group its process died with, was stopped with or ran out of time with, and tries each alone', () => {
  const exact = run('exact', ['--strict', '--timeout-ms', '500'])
  const grouped = run('grouped', ['--timeout-ms', '500'])
  // With `--strict` no try has more than one mutant on.
  const groupedTries = (records: Written[]) =>
    records.filter((record) => (record.type === 'test' && (record.groups ?? 0) > 0) || record.type === 'ungroup' || record.mutant === GROUPED)
  expect(groupedTries(exact.records)).toEqual([])
  expect(groupedTries(grouped.records).length).toBeGreaterThan(0)
  const mutant = (file: string, line: number, replacement: string) =>
    grouped.result.mutants.find((m) => m.file === file && m.location.start.line === line && m.replacement === replacement)!.id
  const kills = mutant('src/die.ts', 4, 'true')
  const hangs = mutant('src/scan.ts', 5, 'true')
  const slows = mutant('src/slow.ts', 5, 'true')

  const ungrouped = grouped.records.filter((record) => record.type === 'ungroup')
  // Each with a mutant of the other function, which did nothing to the process.
  for (const culprit of [kills, hangs]) {
    const group = ungrouped.find((record) => record.mutants!.includes(culprit))
    expect(group?.why, `${culprit} in ${JSON.stringify(ungrouped)}`).toBe('died')
  }
  expect(ungrouped.find((record) => record.mutants!.includes(slows))?.why, JSON.stringify(ungrouped)).toBe('overran')
  // The watchdog stopped the group naming none of its members, and nothing but a run alone named the culprits.
  expect(grouped.records.some((record) => record.type === 'stall' && record.mutant === GROUPED && !record.cold)).toBe(true)
  const named = (records: Written[]) =>
    new Set(records.flatMap((record) => (record.type === 'died' || (record.type === 'stall' && !record.whole && !record.cold) ? [record.mutant!] : [])).filter((id) => id >= 0))
  expect([...named(grouped.records)].sort()).toEqual([...named(exact.records)].sort())
  expect([...named(exact.records)].sort()).toEqual([kills, hangs].sort())

  // With `--strict` a detection rests on a run of the whole file, and a survivor on every file.
  const kind = (status: string) => (status === 'Timeout' || status === 'Led' ? 'Killed' : status === 'Unconfirmed' ? 'Survived' : status)
  expect(grouped.result.mutants.map((m) => `${m.id} ${kind(m.status)}`)).toEqual(exact.result.mutants.map((m) => `${m.id} ${kind(m.status)}`))
  expect(grouped.result.mutants[kills].status).toBe('Killed')
  expect(grouped.result.mutants[hangs].status).toBe('Timeout')
  expect(kind(grouped.result.mutants[slows].status)).toBe('Killed')
}, 300_000)

// After one mutant, a failure of the run without it says the test cannot run
// twice or needs the tests before it. After a group it says nothing: any
// member may have left the worker broken, as each mutant of `close` leaves
// `unfit.test.ts`'s count, and that test runs twice as it is. A member tried
// alone later is read as after one mutant, as without groups, so the check
// looks only at the process the group failed in.
it('takes nothing about the test from a failure after a group, and tries the members alone', () => {
  const { result, records } = run('unfit', ['--timeout-ms', '500'])
  const closes = result.mutants.filter((m) => m.file === 'src/unfit.ts' && m.location.start.line <= 9 && m.status !== 'Static').map((m) => m.id)
  expect(closes.length).toBeGreaterThan(0)
  const ungrouped = records.filter((record) => record.type === 'ungroup' && record.why === 'unfit')
  const unfit = ungrouped.flatMap((record) => record.mutants!)
  expect(closes.some((id) => unfit.includes(id)), JSON.stringify(unfit)).toBe(true)
  const failedIn = records.filter((record) => record.type === 'test' && record.file?.endsWith('unfit.test.ts') && ungrouped.some((group) => group.pid === record.pid))
  expect(failedIn.length, JSON.stringify(ungrouped)).toBeGreaterThan(0)
  for (const record of failedIn) expect({ nonRepeatable: record.nonRepeatable, needsReplay: record.needsReplay }).toEqual({ nonRepeatable: false, needsReplay: false })
  for (const id of closes) expect(['Killed', 'Led']).toContain(result.mutants[id].status)
}, 300_000)

// `handback`'s test file holds more before any try than its processes are let
// hold, as `relay`'s does, and its tries are grouped: a process let go for its
// memory has passed over mutants of its chunk for a group, and drawn others
// after them, which a chunk resumed from the last drawn left for another round.
// The next process is a copy in the same round, or in the next where the file
// went to a worker started for it; a lead comes back in a copy by default.
it('gives the next process every mutant a grouping process let go for its memory left untried', () => {
  const { result, records } = run('handback', ['--max-workers', '1', '--recycle-heap-mb', '64', '--memory-mb', '100000'], fixture('handback'))
  expect(result.counts.Pending).toBe(0)
  const ends = records.filter((record) => record.type === 'round').map((record) => record.at!)
  const roundOf = (at: number) => ends.filter((end) => end < at).length + 1
  const planned = records.filter((record) => record.type === 'test' && record.mode === 'planned')
  const shown = JSON.stringify(planned.map(({ stop, groups, at }) => ({ stop, groups, round: roundOf(at!) })))
  const stopped = planned.filter((record) => record.stop === 'memory' && (record.groups ?? 0) > 0)
  expect(stopped.length, shown).toBeGreaterThan(0)
  const last = Math.max(...stopped.map((record) => record.at!))
  const firstTriedBy = new Map<number, Written>()
  for (const record of planned.toSorted((a, b) => a.at! - b.at!)) {
    for (const mutant of [...(record.survived ?? []), ...(record.killed ?? []), ...(record.timedOut ?? []), ...(record.unverified ?? []), ...(record.unreached ?? [])]) {
      if (!firstTriedBy.has(mutant)) firstTriedBy.set(mutant, record)
    }
  }
  const after = [...firstTriedBy].filter(([, record]) => record.at! > last).map(([mutant, record]) => ({ mutant, pid: record.pid, round: roundOf(record.at!) }))
  expect(new Set(after.map(({ pid }) => pid)).size, `${shown} ${JSON.stringify(after)}`).toBeLessThanOrEqual(1)
}, 300_000)
