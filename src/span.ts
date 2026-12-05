// Spike, `VITANT_SPAN=1`: one Vitest call that spans the rounds whose work
// for a file is only whole-file runs in copies. Each such file's worker hands
// it to a copy that loads it once (a template), makes a batch's copies and
// parks; the main process plans the next batch while the call runs and tells
// the parked templates through `paths.span`. A Vitest call takes its files as
// it starts and a second call waits for the first, so a batch carries only
// the work of files that have a template parked: every other file's work,
// and every job a template does not make, waits for the epoch's end.

import fs from 'node:fs'
import path from 'node:path'
import type { RoundPlan, SpanSignal, WholeJob } from './session.ts'

/** Whether a job is made by a template once the file has loaded, by a copy of it or of a walker copied from it. */
export function laneJob(job: WholeJob): boolean {
  return !job.plain && !job.roomy && !job.pair && !job.quiet && job.trial === undefined && !job.control && !job.calm && !job.early
}

/**
 * Of a plan, the jobs of the files with a parked template that such a
 * template makes, but none for a mutant a test is to try: what the try finds
 * decides what else is planned for it. A mutant's other jobs wait for the
 * epoch's end, as every job of a round waits on the others today: a verdict
 * reads the records, never the round they came from. Waiting for every job
 * of a mutant to be a lane's left nothing to make on hono `router`, where 169
 * of 859 jobs of a round are copies made before the file loads.
 */
export function laneWork(plan: RoundPlan, lanes: ReadonlySet<string>): Record<string, WholeJob[]> {
  const tried = new Set<number>()
  for (const test of Object.values(plan.tests)) for (const mutant of test.mutants ?? []) tried.add(mutant)
  const whole: Record<string, WholeJob[]> = {}
  for (const file of lanes) {
    const jobs = (plan.whole[file] ?? []).filter((job) => laneJob(job) && !tried.has(job.mutant))
    if (jobs.length > 0) whole[file] = jobs
  }
  return whole
}

/** The plan of a batch: the lanes' work and nothing that needs a worker of its own. */
export function batchPlan(plan: RoundPlan, whole: Record<string, WholeJob[]>, span: NonNullable<RoundPlan['span']>): RoundPlan {
  return {
    ...plan,
    tests: {},
    probe: {},
    pristine: [],
    measure: [],
    whole,
    wholeOnly: span.files,
    handed: span.files,
    copiedTries: [],
    stoppedTries: [],
    sole: [],
    span,
  }
}

/** Writes a file whole or not at all, for processes that read it while it is written. */
export function writeAtomic(file: string, text: string): void {
  const temp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(temp, text)
  fs.renameSync(temp, file)
}

export function signal(file: string, value: SpanSignal): void {
  writeAtomic(file, JSON.stringify(value))
}

interface LaneRecord {
  type: 'parked' | 'lane-end'
  epoch: number
  batch?: number
  pid: number
  child?: number
  file: string
  stood?: number
}

/** Reads, as they come, the records the lanes write about themselves. */
export function laneReader(dir: string): () => LaneRecord[] {
  const read = new Map<string, number>()
  const records: LaneRecord[] = []
  return () => {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name)
      const from = read.get(name) ?? 0
      const size = fs.statSync(file).size
      if (size === from) continue
      const fd = fs.openSync(file, 'r')
      const chunk = Buffer.alloc(size - from)
      fs.readSync(fd, chunk, 0, chunk.length, from)
      fs.closeSync(fd)
      const end = chunk.lastIndexOf(10) + 1
      for (const line of chunk.subarray(0, end).toString('utf8').split('\n')) {
        if (line.includes('"type":"parked"') || line.includes('"type":"lane-end"')) records.push(JSON.parse(line))
      }
      read.set(name, from + end)
    }
    return records
  }
}

export interface Epoch {
  id: number
  /** The Vitest call, settled once every lane has let its worker go. */
  call: Promise<unknown>
  done: boolean
  /** How many specs the call was given, one for each lane. */
  specs: number
  batch: number
  /** The templates parked after the last batch, by process id, with their files. */
  live: Map<number, string>
}

/**
 * Waits until every lane of the epoch has parked after its current batch or
 * let its worker go. In the first batch the lanes are known only by count.
 */
export async function batchDone(epoch: Epoch, lanes: () => LaneRecord[]): Promise<void> {
  for (;;) {
    const records = lanes().filter((record) => record.epoch === epoch.id)
    const ended = new Set(records.flatMap((record) => (record.type === 'lane-end' ? [record.child ?? 0] : [])))
    const parked = new Map(records.flatMap((record) => (record.type === 'parked' && record.batch === epoch.batch ? [[record.pid, record.file] as const] : [])))
    const done =
      epoch.batch === 1
        ? parked.size + records.filter((record) => record.type === 'lane-end' && !parked.has(record.child ?? 0)).length >= epoch.specs
        : [...epoch.live.keys()].every((pid) => parked.has(pid) || ended.has(pid))
    if (done || epoch.done) {
      epoch.live = new Map([...parked].filter(([pid]) => !ended.has(pid)))
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
