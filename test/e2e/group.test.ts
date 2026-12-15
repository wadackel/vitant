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
}

function run(name: string, group: string): { result: RunResult; records: Written[] } {
  const report = reportPath(name)
  const cli = tool(['--root', fixture('group'), '--fast', '--timeout-ms', '500', '--report', report], { env: { ...process.env, VITANT_TRY_GROUP: group } })
  expect(cli.status, cli.stdout.slice(-2000)).toBe(0)
  const dir = path.join(fixture('group'), 'node_modules/.vitant/session/results')
  const records = fs.readdirSync(dir).flatMap((file) => fs.readFileSync(path.join(dir, file), 'utf8').split('\n')).filter(Boolean).map((line) => JSON.parse(line) as Written)
  return { result: JSON.parse(fs.readFileSync(report, 'utf8')), records }
}

// A stop or a death with one mutant on is taken as that mutant's doing, and
// a run of the file it then gets calls it a timeout or a kill; a try that
// runs out of Vitest's time makes it a suspect. With several on it is no
// one's: each is tried alone, and only what one does alone counts.
it('blames no member of a group its process died with, was stopped with or ran out of time with, and tries each alone', () => {
  const alone = run('alone', '1')
  const grouped = run('grouped', '4')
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
  expect([...named(grouped.records)].sort()).toEqual([...named(alone.records)].sort())
  expect([...named(alone.records)].sort()).toEqual([kills, hangs].sort())

  const kind = (status: string) => (status === 'Timeout' || status === 'Led' ? 'Killed' : status)
  expect(grouped.result.mutants.map((m) => `${m.id} ${kind(m.status)}`)).toEqual(alone.result.mutants.map((m) => `${m.id} ${kind(m.status)}`))
  expect(grouped.result.mutants[kills].status).toBe('Killed')
  expect(grouped.result.mutants[hangs].status).toBe('Timeout')
  expect(kind(grouped.result.mutants[slows].status)).toBe('Killed')
}, 300_000)

// After one mutant, a failure of the run without it says the test cannot run
// twice or needs the tests before it. After a group it says nothing: any
// member may have left the worker broken, as each mutant of `close` leaves
// `unfit.test.ts`'s count, and that test runs twice as it is.
it('takes nothing about the test from a failure after a group, and tries the members alone', () => {
  const { result, records } = run('unfit', '4')
  const closes = result.mutants.filter((m) => m.file === 'src/unfit.ts' && m.location.start.line <= 9 && m.status !== 'Static').map((m) => m.id)
  expect(closes.length).toBeGreaterThan(0)
  const tries = records.filter((record) => record.type === 'test' && record.file?.endsWith('unfit.test.ts') && (record.groups ?? 0) > 0)
  expect(tries.length).toBeGreaterThan(0)
  for (const record of tries) expect({ nonRepeatable: record.nonRepeatable, needsReplay: record.needsReplay }).toEqual({ nonRepeatable: false, needsReplay: false })
  const unfit = records.filter((record) => record.type === 'ungroup' && record.why === 'unfit').flatMap((record) => record.mutants!)
  expect(closes.some((id) => unfit.includes(id)), JSON.stringify(unfit)).toBe(true)
  for (const id of closes) expect(['Killed', 'Led']).toContain(result.mutants[id].status)
}, 300_000)
