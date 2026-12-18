// Runs inside Vitest's test worker. It must not import `vitest`: the base
// runner class and helpers are handed in by a shim generated inside the target
// project, so this file works with whichever Vitest version that project
// resolves.

import { AsyncLocalStorage, createHook } from 'node:async_hooks'
import childProcess from 'node:child_process'
import { createHash } from 'node:crypto'
import diagnostics from 'node:diagnostics_channel'
import fs from 'node:fs'
import os from 'node:os'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import v8 from 'node:v8'
import { constants, PerformanceObserver } from 'node:perf_hooks'
import vm from 'node:vm'
import { MessageChannel, Worker } from 'node:worker_threads'
import {
  COPIES_LOST_FOR_GOOD,
  createRuntime,
  globalBinding,
  readGlobalBinding,
  HOOK_GLOBAL,
  HUNG_GLOBAL,
  type HookObserver,
  MUTANT_KILLED,
  MUTANT_PENDING,
  MUTANT_STALLED,
  MUTANT_TIMEOUT,
  REACHED,
  type PlannedTest,
  type RoundPlan,
  type WholeJob,
  type Runtime,
  type SessionConfig,
  sessionPaths,
} from '../session.ts'
import { spent as spentIn, untaken as untakenIn } from './claims.ts'
import { fits, groupable, GROUPED, interleave, readTree, tryingWords } from '../groups.ts'
import { countDraws, draws } from './draws.ts'
import { memoryExceeded as heldTooMuch } from './memory.ts'
import { giveUp, meet, take } from './turns.ts'

interface TaskLike {
  id: string
  name: string
  type: string
  mode: string
  fails?: boolean
  concurrent?: boolean
  repeats?: number
  retry?: unknown
  tasks?: TaskLike[]
  suite?: SuiteLike
  file: { filepath: string }
  meta: Record<string, unknown>
  result?: { state: string; errors?: unknown[] }
  context: { skip: (note?: string) => never }
}

/** A suite or a file, as far as finding the suites whose hooks a test runs goes. */
interface SuiteLike {
  suite?: SuiteLike
  file?: SuiteLike
  filepath?: string
}

interface TryOptions {
  retry: number
  repeats: number
}

interface MockControls {
  restoreAllMocks: () => void
  resetAllMocks: () => void
  clearAllMocks: () => void
  unstubAllEnvs: () => void
  unstubAllGlobals: () => void
}

export interface VitestBindings {
  major: number
  vi: MockControls
  getFn: (test: TaskLike) => (() => unknown) | undefined
  /** The hooks a suite or a file declares, by kind. */
  getHooks: (suite: SuiteLike) => { afterEach?: unknown[] } | undefined
  /** The `expect` of the test's context, once the test has made it. */
  ownExpect: (test: TaskLike) => { setState: (state: object) => void } | undefined
  /** Vitest's registry of every mock ever created, where it is a plain Set (before Vitest 5). */
  mocks?: Set<object>
}

/**
 * Before Vitest 5 the mock registry keeps every `vi.fn()` alive, together with
 * the arguments it was called with, until the worker exits. That is harmless
 * when a test runs once and exhausts the heap when it runs thousands of times,
 * so mocks created during an attempt are held weakly once the attempt is over.
 * `vi.clearAllMocks()` and friends still have to reach the ones that are
 * alive, and Vitest goes through the registry two ways: with `forEach` up to
 * 3.0.6, and from 3.0.7 by spreading it and restoring in reverse, so the order
 * matters too. Patching `forEach` alone leaves every mock made before the
 * first attempt ended uncleared from 3.0.7 on: call counts grow from test to
 * test, and tests that count calls fail with no mutant on. Both
 * ways go through one sequence: the weakly held mocks, which were
 * all made before those still in the set, then the set, in the order made.
 */
function trackMocksWeakly(mocks: Set<object>): () => void {
  const weak = new Set<WeakRef<object>>()
  let created: object[] = []
  const add = mocks.add.bind(mocks)
  mocks.add = (mock) => {
    created.push(mock)
    return add(mock)
  }
  const held = mocks.values.bind(mocks)
  function* all(): SetIterator<object> {
    for (const ref of weak) {
      const mock = ref.deref()
      if (mock) yield mock
      else weak.delete(ref)
    }
    yield* held()
  }
  mocks[Symbol.iterator] = all
  mocks.forEach = (callback, thisArg) => {
    for (const mock of [...all()]) callback.call(thisArg, mock, mock, mocks)
  }
  return () => {
    for (const mock of created) {
      if (mocks.delete(mock)) weak.add(new WeakRef(mock))
    }
    created = []
  }
}

/**
 * What a test tries with a mutant: it fails with the mutant, then runs once
 * more without it. The control tells a test the mutant failed from one that
 * broke for good. Passing it makes a lead and no more; a run of the whole
 * file decides. `repeat` runs the test with no mutant on before it tries
 * anything, until it has passed twice in the process, see `TestRun.doubted`.
 */
type Attempt = 'baseline' | 'repeat' | 'mutant' | 'control'

interface TestRun {
  /**
   * `probe` starts with an unmutated attempt that finds the mutants the test
   * reaches; `planned` gets its mutants from the plan and starts with them.
   */
  mode: 'probe' | 'planned'
  /** Whether the unmutated run was made before any mutant had been on in this worker. */
  pristine?: boolean
  attempt: Attempt
  /** False while an attempt is in flight. */
  settled: boolean
  /** Sites the unmutated run evaluated (probe mode). */
  sites: number[]
  /** Mutants the unmutated run found able to change the test (probe mode). */
  covered: number[]
  queue: number[]
  next: number
  /** End of the slice of `queue` this worker claimed. */
  sliceEnd: number
  /** Planned tests are claimed a chunk of `queue` at a time. */
  planned?: PlannedTest
  chunkIndex: number
  /** Mutant of the current `mutant` attempt, or the one a `control` attempt is checking; `GROUPED` for a group. */
  mutant: number
  /** The mutants of the current `mutant` attempt, or those a `control` attempt is checking, where they are several. */
  group?: number[]
  /** Mutants to try one at a time before any more are taken: members of a group that failed, or that the group did not reach. */
  alone: number[]
  /** Mutants passed over while a group was made, taken first next time. */
  held: number[]
  /** With `groupAudit`, members of groups that passed, which are tried alone as well. */
  audited: Set<number>
  /** Tries made with several mutants on, of those the ones that passed, and the members that ran in those. */
  groups: number
  groupsPassed: number
  membersPassed: number
  /** Whether the mutant being checked tripped a time limit rather than an assertion. */
  mutantTimedOut: boolean
  /** Which limit the last attempt tripped, for the report. */
  timeoutCause?: 'loop' | 'timer' | 'idle'
  timeoutCauses: string[]
  /** Why the worker stopped running the test's mutants, for diagnosis. */
  stop?: string
  /**
   * Whether the test has passed in this worker on a run after its first, or,
   * where the tests before it ran here, passed twice with no mutant on in a
   * process of the run where they had left it what the suite's run does,
   * see `PlannedTest.twice`.
   */
  repeated?: boolean
  /** The test passed twice here with no mutant on, where the tests before it had left it what the suite's run does (`unclean`), see `repeat`. */
  twice?: boolean
  /**
   * What a failure of the run being made to see whether the test can run
   * twice makes of it, decided as the run starts, see `limitRepeat`; none
   * where it counts for nothing.
   */
  repeatMark?: 'stumble' | 'once'
  /** Why the run made here to see whether the test can run twice counted for nothing, see `unclean`; for diagnosis. */
  unclean?: string
  /**
   * It counted for nothing for a reason the next process may have as well
   * (`unclean`), as a test before it that passes once a run and fails in
   * every process after its first. Its failure, or a stop of it, leaves the
   * test's mutants to runs of the whole file (`unverified`): kept in doubt,
   * its mutants stayed open for good.
   */
  uncountable?: true
  /** The test, in doubt, failed a run with no mutant on here, where the tests before it had left it what the suite's run does (`unclean`), see `PlannedTest.stumbled`. */
  stumbled?: boolean
  /**
   * The test failed its first try here and then the run without the mutant:
   * whether it cannot run twice or the mutant broke what it runs on is left
   * to a process that runs it twice with no mutant on, see `repeat`.
   */
  doubted?: boolean
  /** Runs with no mutant on that the test passed in this worker, the unmutated attempt among them. */
  passedClean: number
  startedAt: number
  startedCpu: number
  baselineMs: number
  baselineLoops: number
  baselineState: 'pass' | 'fail' | 'skip'
  baselineError?: string
  /** The unmutated run failed but gets another try in a fresh worker. */
  baselineRetry: boolean
  killed: number[]
  timedOut: number[]
  survived: number[]
  /**
   * The unmutated attempt is made again with the probes off, having run
   * out of the test's time with them on.
   */
  unprobed?: boolean
  /** That attempt followed one with the probes on that ran out of the test's time in this worker. */
  overran?: boolean
  /** `draws()` as the unmutated attempt began. */
  drawsBefore?: number
  /**
   * The unmutated attempt drew from `Math.random`: what the probes saw of
   * a mutant is one draw's, and as with `unprobed` every mutant in the code
   * it reached counts as one it could be changed by.
   */
  drew?: boolean
  /** What the unmutated attempt had reached when the test itself was over. */
  reached?: { sites: number[]; mutants: number[] }
  /** See `TestRecord.replayMs` in `src/run.ts`. */
  replayMs?: number
  /**
   * Mutants that could only make a difference once the test itself was
   * over, in the hooks that clean up after it. Those run unmutated here, so
   * the test cannot try these; a run of the whole file can.
   */
  cleanup: number[]
  /**
   * Mutants the test failed with and went on failing without. Nothing is
   * confirmed by that, but a mutant that leaves the worker in such a state
   * has done something, and the file run whole with it says what; left as
   * one more mutant nobody detected, it would cost every test that
   * reaches it a worker before any file is run.
   */
  suspected: number[]
  /** Mutants whose code never ran in a worker that skipped the tests before this one. */
  unreached: number[]
  /**
   * Mutants this test could not judge in place: it failed under them without
   * being able to confirm it, see `nonRepeatable`, or it passed without ever
   * running their code.
   */
  unverified: number[]
  /**
   * The test cannot run twice in one process: a run of it with no mutant on
   * failed here, where the tests before it had left it what the suite's run
   * does (`unclean`), after it had failed so in another process
   * (`stumbled`), see `repeat`; or a process of the round found that and
   * the run without the mutant after a try failed here.
   */
  nonRepeatable: boolean
  /** The run without the mutant after a try, or one made to see whether the test can run twice, failed in a worker that skipped the tests before it; the file has to be replayed to tell why. */
  needsReplay: boolean
  /** Outcome of the last attempt, when the Vitest version reports it after `afterEach`. */
  failed?: boolean
  /** How many errors the attempt had when that outcome was read. */
  errorsSeen?: number
  lastError?: string
  attempts: number
}

// oxlint-disable-next-line typescript/no-explicit-any
type RunnerClass = new (...args: any[]) => any

// Tests may install fake timers, which replace these globals.
const realNow = Date.now.bind(Date)
const realSetTimeout = setTimeout
const realClearTimeout = clearTimeout
const realSetImmediate = setImmediate
const preciseNow = performance.now.bind(performance)
const resourceCpuUsage = process.cpuUsage.bind(process)
const maximum = Math.max
const finiteNumber = Number.isFinite
const HookStorage = AsyncLocalStorage
const runHookContext = HookStorage.prototype.run
const readHookContext = HookStorage.prototype.getStore

function hookStorage<T>(): AsyncLocalStorage<T> {
  const storage = new HookStorage<T>()
  // Application spies on the shared prototype must not observe the runner's contexts.
  Object.defineProperties(storage, {
    run: { value: runHookContext },
    getStore: { value: readHookContext },
  })
  return storage
}

const sessionDir = process.env.VITANT_SESSION
if (!sessionDir) throw new Error('VITANT_SESSION is not set')
const paths = sessionPaths(sessionDir)
let config: SessionConfig = JSON.parse(fs.readFileSync(paths.config, 'utf8'))

/**
 * Keeps V8's compiled code for each module Vitest evaluates in the session,
 * and hands it back when the same source is evaluated again, as every
 * template of every round evaluates the file it loads. Only what Vitest's
 * module runner evaluates, which wraps each module in the same
 * `'use strict';async (` function, every version from 3.0 on; anything else
 * passes through. V8 checks the cache against the source and its own flags
 * and compiles afresh on a mismatch; the flags are in the key all the same,
 * since round one's workers run with other flags than those copied. The
 * functions are the ones taken before the project could replace them: a
 * file system a test put in place of `fs` is never written to.
 */
function cacheCompiledCode(): void {
  const dir = path.join(sessionDir!, 'compiled')
  const read = fs.readFileSync
  const write = fs.writeFileSync
  try {
    fs.mkdirSync(dir, { recursive: true })
  } catch {
    return
  }
  const flags = createHash('sha1').update(JSON.stringify([process.execArgv, process.env.NODE_OPTIONS ?? ''])).digest('hex').slice(0, 12)
  const evaluate = vm.runInThisContext
  vm.runInThisContext = function runInThisContext(this: unknown, code: string, options?: vm.RunningScriptOptions | string) {
    if (typeof code !== 'string' || !code.startsWith("'use strict';async (") || typeof options !== 'object' || options === null || 'cachedData' in options) {
      return evaluate.apply(this, arguments as unknown as Parameters<typeof evaluate>)
    }
    const key = path.join(dir, `${flags}.${createHash('sha1').update(code).update('\0').update(String(options.filename)).digest('hex')}`)
    let cachedData: Buffer | undefined
    try {
      cachedData = read(key)
    } catch {}
    const script = new vm.Script(code, { ...options, cachedData })
    if (cachedData === undefined || script.cachedDataRejected) {
      try {
        write(key, script.createCachedData(), { flag: 'wx' })
      } catch {}
    }
    return script.runInThisContext(options)
  }
  syncBuiltinESMExports()
}
cacheCompiledCode()

const siteMutants = new Uint32Array(
  new Uint8Array(fs.readFileSync(paths.sites)).buffer,
  0,
  config.siteCount + 1,
)
const runtime: Runtime = globalBinding(config.runtimeGlobal, () => createRuntime(config.siteCount, config.mutantCount)).value
const tree = readTree(new Int32Array(new Uint8Array(fs.readFileSync(paths.tree)).buffer), config.siteCount)
/** Per mutant, its site. */
const mutantSite = new Int32Array(config.mutantCount)
for (let site = 0; site < config.siteCount; site++) mutantSite.fill(site, siteMutants[site], siteMutants[site + 1])

const tracked = fs.readFileSync(paths.tracked)

const stateFd = fs.openSync(paths.state, 'r+')
const stateByte = new Uint8Array(1)

function readState(mutant: number): number {
  fs.readSync(stateFd, stateByte, 0, 1, mutant)
  return stateByte[0]
}

function writeState(mutant: number, value: number): void {
  stateByte[0] = value
  fs.writeSync(stateFd, stateByte, 0, 1, mutant)
}

/**
 * A file's run failed with the mutant in this round. What settles that
 * failure ends the search, so the mutant's other files wait for it: Effect's
 * `Option` had two mutants go on through 240 more test files in the round
 * in which one had failed, a tenth of all the time its runs of whole files
 * took. The mark goes with the round, and a failure that comes to nothing
 * leaves those files as open as they were.
 */
const failedMark = (mutant: number): string => path.join(paths.claims, `failed.${mutant}`)

function markFailed(mutant: number): void {
  if (mutant < 0) return
  try {
    fs.closeSync(fs.openSync(failedMark(mutant), 'w'))
  } catch {
    // The runs it would have spared are made.
  }
}

/**
 * A mutant left the test it was tried with failing without it. The copy that
 * goes on with the file starts the work the one before handed back over
 * again, and the mutant is still pending there: in solid one test tried the
 * same mutant 50 times in a row, a copy each, in three rounds. What it does
 * is left to runs of whole files either way.
 */
const taintedMark = (testId: string, mutant: number): string => path.join(paths.claims, `tainted.${testId}.${mutant}`)

function markTainted(testId: string, mutant: number): void {
  try {
    fs.closeSync(fs.openSync(taintedMark(testId, mutant), 'w'))
  } catch {
    // The copy that goes on tries it again.
  }
}

let tryingFd: number | undefined
/**
 * Leaves word of the mutant a test is about to run with, -1 for none, or
 * of the mutants of a group. A process the mutant takes down says nothing
 * afterwards, and this is how the main process learns which one it was.
 */
function trying(on: number | readonly number[] | Int32Array): void {
  if (tryingFd === undefined && on === -1) return
  tryingFd ??= fs.openSync(path.join(paths.trying, String(process.pid)), 'w')
  const words = on instanceof Int32Array ? on : tryingWords(on)
  fs.writeSync(tryingFd, new Uint8Array(words.buffer, words.byteOffset, words.byteLength), 0, words.byteLength, 0)
}

/** In a process's word of the mutant it tries: it was stopped where that says nothing of a mutant, see `cold` in the watchdog. */
const STOPPED_COLD = -2

/** What the process with this id had on for a test when it last said, see `trying`: -1 for none. */
function triedBy(pid: number): Int32Array {
  try {
    const words = new Int32Array(new Uint8Array(fs.readFileSync(path.join(paths.trying, String(pid)))).buffer)
    return words.length > 0 ? words : Int32Array.of(-1)
  } catch {
    return Int32Array.of(-1)
  }
}

let resultsFd: number | undefined
function emit(record: unknown): void {
  resultsFd ??= fs.openSync(path.join(paths.results, `${process.pid}.jsonl`), 'a')
  fs.writeSync(resultsFd, `${JSON.stringify({ ...(record as object), at: realNow(), pid: process.pid })}\n`)
}

emit({ type: 'worker' })

/** How much CPU time the process may use without a heartbeat before the watchdog asks the event loop for one. */
const ASK_CPU_MS = 50
/** How long the watchdog waits for the heartbeat it asked for, see `watchdogSource`. */
const ANSWER_MS = 1000

/**
 * A mutant that blocks the event loop never yields back to the runner, so only
 * another thread can notice. It records which test stalled under which mutant
 * and kills the process. A long but finite computation looks the same from
 * here, so the mutant is left for the whole-file runs to judge.
 *
 * The limit is on CPU time spent since the last heartbeat rather than on wall
 * time: with more workers than cores a worker can go seconds without being
 * scheduled, and that must not read as a mutant that never returns.
 *
 * The event loop records each of its turns where the addon is loaded (see
 * `heartbeat`), and otherwise only when this thread asks, which wakes it. It
 * is asked, addon or not, once the process has used `ASK_CPU_MS` since the
 * last record, which with the addon is a loop that is stuck or waits while
 * other threads work, or where its clock ran out in a test's body, which each
 * turn puts off: a loop that only waits did not turn. Where it does not
 * answer within `ANSWER_MS` it is not waiting.
 */
const watchdogSource = `
const { workerData } = require('node:worker_threads')
const fs = require('node:fs')
const beat = new Float64Array(workerData.shared, 0, 2)
const stretch = new Float64Array(workerData.stretch)
const mutant = new Int32Array(workerData.shared, 16, 2)
const testId = new Uint8Array(workerData.shared, 24, 256)
const deadline = new Float64Array(workerData.deadline)
const resident = new Float64Array(workerData.resident)
const sleeper = new Int32Array(new SharedArrayBuffer(4))
const fd = fs.openSync(workerData.statePath, 'r+')
const { join } = require('node:path')
const cpu = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000 }
// A process whose parent is gone is given to another, except on Windows; one
// gone but not yet reaped still answers a signal.
const orphaned = () => {
  if (workerData.child && process.ppid !== workerData.main) return true
  try { process.kill(workerData.main, 0); return false } catch (error) { return error.code === 'ESRCH' }
}
let asked = -1
let askedAt = 0
for (;;) {
  Atomics.wait(sleeper, 0, 0, 100)
  // Vitest's worker ends once its channel to the main process closes, which
  // it hears of in its event loop; a mutant can have kept that from turning.
  if (orphaned()) process.kill(process.pid, 'SIGKILL')
  const started = beat[0]
  const stalled = mutant[0]
  const used = cpu() - started
  const clock = deadline[0] > 0 && Date.now() > deadline[0]
  const putOff = clock && deadline[1] > 0
  if (asked !== started && ((beat[1] > 0 && used > ${ASK_CPU_MS}) || putOff)) {
    asked = started
    askedAt = Date.now()
    workerData.port.postMessage(0)
  }
  // A run of a whole file can also wait for good on what a mutant keeps
  // from happening, using no CPU time at all, where Vitest has no limit on
  // time to end it, such as while the file loads: see clockOn.
  // Nor does a limit on time come soon enough for a mutant that takes a
  // gigabyte a second.
  const memory = resident[0] > 0 && process.memoryUsage.rss() > resident[0]
  const overdue = (clock && !(putOff && Date.now() - askedAt < ${ANSWER_MS})) || memory
  const long = beat[1] > 0 && used > beat[1] && (stretch[1] === 0 || Date.now() - stretch[0] > stretch[1])
  if (long || overdue) {
    const end = testId.indexOf(0)
    const id = new TextDecoder().decode(testId.subarray(0, end === -1 ? testId.length : end))
    // The attempt may have ended while this thread was getting here; the
    // record and the state must name the same mutant, and only one that is
    // still running.
    if (!overdue && (beat[0] !== started || mutant[0] !== stalled || beat[1] === 0)) continue
    // The limit comes from a run of the test after the tests before it. A
    // worker that skipped those has the test do first what they had done,
    // loading what the file's first test loads once for all for one, and
    // on a slow machine that alone is over the limit, with every mutant in
    // turn: the mutant stays as it is and the file's tests are replayed.
    // A run with no mutant on that what a try left made endless is stopped as such.
    // So is one made to see whether the test can run twice, which where it
    // counts fails as the run would have, see limitRepeat.
    const repeat = mutant[1] >= 3 && mutant[1] <= 5
    const cold = mutant[1] === 2 || repeat
    // Decided as the run began: a claim made since may be this process's own.
    const repeated = mutant[1] === 5 ? 'uncountable' : mutant[1] === 4 ? 'once' : mutant[1] === 3 ? 'stumble' : undefined
    if (repeated === 'once' || repeated === 'stumble') {
      try { fs.writeFileSync(join(workerData.claimsPath, repeated + '.' + id), process.pid + ' stopped by ' + (clock ? 'clock' : memory ? 'memory' : 'cpu'), { flag: 'wx' }) } catch {}
    }
    const by = clock ? 'clock' : memory ? 'memory' : 'cpu'
    fs.appendFileSync(workerData.resultsPath, JSON.stringify({ type: 'stall', id, mutant: stalled, cold, ...(repeated ? { repeat: repeated } : {}), whole: mutant[1] === 1, by, at: Date.now(), pid: process.pid }) + String.fromCharCode(10))
    // In a whole-file run the stall is the verdict. Either way it must not
    // replace what another worker has already found out.
    const current = new Uint8Array(1)
    // A run with no mutant on has no byte here; the position -1 would be read as the file's own.
    if (stalled >= 0) fs.readSync(fd, current, 0, 1, stalled)
    // A run of a whole file stopped for its memory is no verdict: the suite
    // sets no such limit. The main process makes it again, alone, from the record.
    const verdictless = by === 'memory' && mutant[1] === 1
    if (stalled >= 0 && !cold && !verdictless && (current[0] === ${MUTANT_PENDING} || current[0] === ${MUTANT_STALLED})) {
      fs.writeSync(fd, new Uint8Array([mutant[1] ? ${MUTANT_TIMEOUT} : ${MUTANT_STALLED}]), 0, 1, stalled)
    }
    // A worker that is gone with a mutant on is taken to have died of it.
    // One stopped cold names no mutant, and says it was stopped: a worker
    // started for the file meets the same, and the copy is not at fault.
    if (cold) fs.writeFileSync(workerData.tryingPath, new Uint8Array(new Int32Array([${STOPPED_COLD}]).buffer))
    process.kill(process.pid, 'SIGKILL')
  }
}
`
const shared = new SharedArrayBuffer(24 + 256)
/** [0] process CPU time at the last heartbeat, [1] how much more it may use, 0 when no run is held to a limit. */
const beat = new Float64Array(shared, 0, 2)
/**
 * [0] the active mutant, [1] 1 in a whole-file run, 2 in a test's first try
 * of a mutant in a worker that skipped the tests before it, or in a run with
 * no mutant on after one was (`limitUnmutated`), 3 and 4 in a run made to see
 * whether the test can run twice where a stop is its failure: 3 where that
 * would be its first, 4 where it marks the test (`limitRepeat`); 5 in such a
 * run that no process may count, where a stop leaves the test's open mutants
 * to runs of their files.
 */
const beatMutant = new Int32Array(shared, 16, 2)
const beatTest = new Uint8Array(shared, 24, 256)
/**
 * [0] wall time at the last heartbeat, [1] how long by the clock a stretch
 * must last before it is ended, 0 for no such floor. The processor time of
 * the process counts every thread: a loop that allocates keeps the
 * collector's threads busy beside it, and in four seconds by the clock used
 * six of processor time, where the suite's limit of five is on the clock.
 */
const stretch = new Float64Array(new SharedArrayBuffer(16))
/** Sets how much processor time one stretch without a heartbeat may use, and how long by the clock it must at least last. */
function limitStretch(cpuMs: number, wallMs = 0): void {
  beat[1] = cpuMs
  stretch[1] = wallMs
}
/**
 * [0] when a run of a whole file has to have moved on, by the clock; 0
 * outside one. [1] how far each heartbeat puts [0] off while the body of a
 * test with a limit of Vitest's runs in such a run; 0 otherwise.
 */
const wallDeadline = new Float64Array(new SharedArrayBuffer(16))
/** How much memory a run of a whole file may hold, in bytes; 0 outside one. */
const residentLimit = new Float64Array(new SharedArrayBuffer(8))
let watching = false
/** Whether this process is a copy made for one whole-file run. */
let cloned = false
/**
 * Whether this process is a copy that runs one test file as a worker Vitest
 * started for the file would: the process Vitest did start hands every file
 * it is given to such a copy and runs nothing of the project itself, so that
 * it stays what a worker is before its first file, for the next.
 */
let hosted = false
/** Whether this copy goes on with a file that a copy before it ended itself in. */
let succeeding = false
/** Which of the copies one after another given the file in the round this is, see `MAX_COPIES`. */
let handedAs = 0
/** Whether this process is a copy of one that loaded the file for its tries, see `handTries`. */
let triesCopied = false
/** What Vitest put in the place of `process.exit` when the worker started; it takes it back after the first file. */
let exitGuard: typeof process.exit | undefined
/**
 * Started with the first file rather than with the process: a process that
 * is going to be copied must not have the thread, which a copy would be
 * without while still holding its message ports.
 */
function watch(): void {
  if (watching) return
  watching = true
  const before = addon ? threadIds() : undefined
  if (hungWatch?.on) addon!.quietMark()
  const { port1: asked, port2: port } = new MessageChannel()
  asked.on('message', heartbeat)
  asked.unref()
  ownStart = true
  new Worker(watchdogSource, {
    eval: true,
    workerData: {
      shared,
      deadline: wallDeadline.buffer,
      stretch: stretch.buffer,
      resident: residentLimit.buffer,
      statePath: paths.state,
      resultsPath: path.join(paths.results, `${process.pid}.jsonl`),
      claimsPath: paths.claims,
      tryingPath: path.join(paths.trying, String(process.pid)),
      main: config.mainPid,
      child: process.ppid === config.mainPid,
      port,
    },
    transferList: [port],
  }).unref()
  if (hungWatch?.on) addon!.quietOwn()
  ownStart = false
  for (const id of before ? threadIds() : []) if (!before!.has(id)) ownThreads.add(id)
}

/** What a copy for a whole-file run is to find room for in the machine's memory, see `Room` in `native/src/lib.rs`. */
interface Room {
  need: number
  spare: number
  ceiling: number
  registry: string
}

/** The addon that copies a process (`native/src/lib.rs`). */
interface Cloner {
  /** 0 in the copy, its process id in the one that was copied; with a room, made once the machine has it. */
  fork(lock: number, room?: Room): number
  /** What the copy `supervise` last waited for held that no other process shares, in bytes: the most it was seen to, or on macOS what it held as it ended. */
  heldPeak(): number
  /** How the copy `supervise` last waited for ended where it was lost: `exited <code>`, `signal <number>` or `waitpid <error>`, each with `after <n> beats`, `still` or `late`. */
  lostHow(): string
  /** Waits until the machine has the room for this process, which is to run a test file itself. */
  room(lock: number, room: Room): void
  /** What the machine has available, as `room` reckons it, in bytes; 0 where the system does not say. */
  available(): number
  pid(): number
  /** Has each turn of the event loop recorded in these, as `heartbeat` does, and in a copy told to the process that waits for it. */
  watchLoop(beat: Float64Array, stretch: Float64Array, clock: Float64Array): void
  /** Records a turn of the event loop now. */
  heartbeat(): void
  /** In a copy: its turns are told to the process that `host`s it, or to the one that `supervise`s it. */
  watchAs(hosted: boolean): void
  /** In a copy: its verdict is written. */
  done(): void
  /** Waits for a copy to end and says how it did. */
  supervise(pid: number, stuckMs: number, residentLimit: number): number
  /** Whether the copy `supervise` last waited for went longer than it may sit still with nothing but being woken to show it alive, and then went on: turned its loop or ended with its verdict. */
  polled(): boolean
  /** Waits for a copy that watches itself; the code it ended itself with, -1, or -2 where it was stopped as stuck. */
  host(pid: number, stuckMs: number): number
  /** The threads of this process, the calling one included, each by a name no later thread has. */
  threads(): string[]
  /** Those of `threads` that are libuv's pool. */
  poolThreads(): string[]
  /** The requests the event loop has under way, work handed to libuv's pool included. */
  requests(): number
  /** Whether to ask, each time the event loop is about to wait, if only timers can wake it, see `endHung`. */
  quietArm(on: boolean): void
  /** Notes the handles the event loop holds now, for `quietOwn`. */
  quietMark(): void
  /** Counts the handles made since `quietMark` as this tool's own, which cannot wake a test. */
  quietOwn(): void
  /** This process's time on a processor and ready for one, in milliseconds; null where the system does not say. */
  spent(): [number, number] | null
  Ended: { Done: number; Blocked: number; Memory: number; Lost: number }
  exit(code: number): never
}
/**
 * The addon, in every worker of a run whose workers are copied: one that
 * is not copied lists its threads with it, see `startedSince`.
 */
const addon: Cloner | undefined = process.env.VITANT_FORK ? createRequire(import.meta.url)(process.env.VITANT_FORK) : undefined
// V8 hands work to other threads unless told not to, and a copy would wait
// for threads it does not have.
const cloner = process.execArgv.includes('--single-threaded') ? addon : undefined

/**
 * Records that the event loop turned: the CPU time and the time by the
 * clock the watchdog and the runner measure a stretch without a turn from,
 * and `wallDeadline` put off in a test's body that Vitest limits. Vitest ends
 * such a body by a timer, which only fires while the loop turns: one that
 * blocks it without using the processor, on a child process run to its end
 * for one, is left to the clock. Where the addon is loaded each turn records
 * itself, and in a copy tells the process that waits for it what that would
 * read (see `watch_loop` in `native/src/lib.rs`); without it the watchdog asks.
 */
const heartbeat: () => void = addon
  ? () => addon.heartbeat()
  : () => {
      const usage = resourceCpuUsage()
      beat[0] = (usage.user + usage.system) / 1000
      stretch[0] = realNow()
      if (wallDeadline[1] > 0) wallDeadline[0] = realNow() + wallDeadline[1]
    }

/**
 * How long this process, and those it was copied from, stood still for
 * copies of themselves since the project's code began: a copy made after
 * others starts that much later than the run it stands for, and a process
 * that made copies goes on that much later. The clocks the project reads
 * leave it out, so that a copy reads the time it would have read in a run
 * of the suite: a test that checks how long has passed since the file
 * loaded, or since an earlier test, would otherwise see the copies before
 * it. Timers are put off by the same, see `stoodStill` and `thaw`. In
 * whole milliseconds, as `Date.now()` has them: formbricks makes a BigInt
 * of it, which a fraction fails.
 */
let stood = 0

/**
 * How long the worker that handed this process its test file had run
 * before, as the files it handed to copies earlier took: a worker started
 * for the file, as in a run of the suite, is that much younger. The clocks
 * that count from the process's start leave it out, and its start is moved
 * as much later, so that the time of day they add up to stays the
 * machine's. In whole milliseconds, as `stood`.
 */
let aged = 0
/** When this worker first handed a test file to a copy, see `aged`. */
let firstHanded: number | undefined

/**
 * Puts clocks in place of `Date`, `performance.now`, `process.hrtime` and
 * `process.uptime` that leave out `stood`, and of `performance.now`,
 * `performance.timeOrigin` and `process.uptime` that leave out `aged`,
 * before the project's code reads them. A test must see Node's in them in
 * everything but which function each is and its source (`fixtures/clock`):
 * each is a proxy of Node's, or of a copy of its properties, where it can
 * be, and every date is the engine's own. A class of its own would give
 * `new Date()` another prototype and fail `instanceof` both ways, and
 * `Date.prototype` has to name the new `Date` as its constructor:
 * fast-check takes a value for a date only where `value.constructor === Date`.
 */
function standClocks(): void {
  const NativeDate = Date
  const nativeNow = NativeDate.now
  const nativeHrtime = process.hrtime
  const stoodNs = () => BigInt(Math.round(stood * 1e6))
  const shifted = <T extends (...args: never[]) => unknown>(native: T, shift: (value: ReturnType<T>) => ReturnType<T>): T =>
    new Proxy(native, { apply: (target, self, args) => shift(Reflect.apply(target, self, args) as ReturnType<T>) })
  // A proxy of Node's `Date` would hand on reads of `now` to Node's own.
  function Stood() {}
  for (const key of Reflect.ownKeys(NativeDate)) {
    const descriptor = Object.getOwnPropertyDescriptor(NativeDate, key)!
    Object.defineProperty(Stood, key, key === 'now' ? { ...descriptor, value: shifted(nativeNow, (time) => time - stood) } : descriptor)
  }
  const StoodDate = new Proxy(Stood, {
    apply: () => new NativeDate(nativeNow() - stood).toString(),
    construct: (_, args, newTarget) => Reflect.construct(NativeDate, args.length === 0 ? [nativeNow() - stood] : args, newTarget),
  }) as unknown as DateConstructor
  Object.defineProperty(NativeDate.prototype, 'constructor', { value: StoodDate })
  globalThis.Date = StoodDate
  // Node keeps `now` and `timeOrigin` on `Performance.prototype`, where a test may look for them.
  const ownerOf = (key: string) => {
    let owner: object = performance
    while (!Object.hasOwn(owner, key)) owner = Object.getPrototypeOf(owner)
    return [owner, Object.getOwnPropertyDescriptor(owner, key)!] as const
  }
  const [nowOwner, now] = ownerOf('now')
  Object.defineProperty(nowOwner, 'now', { ...now, value: shifted(now.value, (time: number) => time - stood - aged) })
  const [originOwner, origin] = ownerOf('timeOrigin')
  Object.defineProperty(originOwner, 'timeOrigin', { ...origin, get: shifted(origin.get!, (time: number) => time + aged) })
  // A proxy of Node's `hrtime` would hand on reads of `bigint` to Node's own.
  // Node's own sum on the stood time, in numbers: taking `stood` off Node's
  // result would borrow a second time where Node's had borrowed once, and a
  // BigInt throws on the fractions and NaN Node hands back for such a `time`.
  const borrow = (seconds: number, nanoseconds: number) => (nanoseconds < 0 ? [seconds - 1, nanoseconds + 1e9] : [seconds, nanoseconds])
  const hrtime = function hrtime(this: unknown, time?: [number, number]) {
    if (time !== undefined) Reflect.apply(nativeHrtime, this, [time])
    const [seconds, nanoseconds] = nativeHrtime()
    const ms = Math.round(stood)
    const now = borrow(seconds - Math.floor(ms / 1000), nanoseconds - (ms % 1000) * 1e6)
    return time === undefined ? now : borrow(now[0] - time[0], now[1] - time[1])
  } as typeof process.hrtime
  hrtime.bigint = shifted(nativeHrtime.bigint, (time) => time - stoodNs())
  // `hrtime` counts from a point of the machine's, not from the process's
  // start: another process reads the same, and so would a worker started
  // for the file. Like `Date`, it leaves out `stood` alone.
  process.hrtime = hrtime
  process.uptime = shifted(process.uptime, (seconds) => seconds - (stood + aged) / 1000)
}
// An addon built before it could list threads, or say what a process spent, would leave every check of them to fail in a test.
if (addon && (typeof addon.threads !== 'function' || typeof addon.poolThreads !== 'function' || typeof addon.spent !== 'function' || typeof addon.requests !== 'function' || typeof addon.watchLoop !== 'function' || typeof addon.polled !== 'function')) {
  throw new Error(`${process.env.VITANT_FORK} is older than this tool: build it again with pnpm build:native`)
}
if (addon) addon.watchLoop(beat, stretch, wallDeadline)
else heartbeat()
if (cloner) standClocks()
// Before the project's code takes `Math.random`, so that what it keeps, and what `vi.spyOn` restores, counts.
countDraws()

/** Calls that change the file system somewhere outside this tool's session, since the worker started, see `countWrites`. */
let writes = 0

/**
 * Counts the calls of `fs` that change the file system. What one test
 * writes and closes, a later one can read or remove: made once in a
 * process that is copied before the later test, it is there for one copy
 * and gone for the next, where every run of the suite makes its own.
 * Nothing open is left to show for it, so the calls are counted. Through a
 * descriptor opened before, a write needs no call counted here; the
 * descriptor is left open, and that is seen. Counted in a worker that is
 * not copied as well: runs of a file side by side can reach one another
 * the same way, and the planner takes a file for one they cannot only
 * where every run of it was counted (`slowOnly`).
 */
function countWrites(): void {
  const session = path.resolve(sessionDir!)
  const outside = (target: unknown) => {
    const name =
      typeof target === 'string' ? target : target instanceof URL ? fileURLToPath(target) : Buffer.isBuffer(target) ? target.toString() : undefined
    return name === undefined || !path.resolve(name).startsWith(session)
  }
  const writing = (flags: unknown) =>
    typeof flags === 'string'
      ? /[wa+]/.test(flags)
      : typeof flags === 'number' && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_TRUNC)) !== 0
  const wrap = (object: Record<string, unknown>, name: string, counts: (args: unknown[]) => boolean) => {
    const original = object[name]
    if (typeof original !== 'function') return
    object[name] = function (this: unknown, ...args: unknown[]) {
      if (counts(args)) writes++
      return original.apply(this, args)
    }
  }
  const changes = ['writeFile', 'appendFile', 'mkdir', 'mkdtemp', 'rm', 'rmdir', 'unlink', 'rename', 'copyFile', 'cp', 'truncate', 'chmod', 'lchmod', 'chown', 'lchown', 'utimes', 'lutimes', 'symlink', 'link']
  const modules = [fs as unknown as Record<string, unknown>, fs.promises as unknown as Record<string, unknown>]
  for (const object of modules) {
    for (const name of changes) for (const variant of object === modules[0] ? [name, `${name}Sync`] : [name]) wrap(object, variant, (args) => outside(args[0]))
    for (const name of object === modules[0] ? ['open', 'openSync'] : ['open']) wrap(object, name, (args) => writing(args[1]) && outside(args[0]))
  }
  wrap(modules[0], 'createWriteStream', (args) => outside(args[0]))
  syncBuiltinESMExports()
}
if (addon) countWrites()

/** Child processes and worker threads this process has started, see `countStarts`. */
let starts = 0
/** Set while this tool starts a worker thread of its own, which is not counted. */
let ownStart = false

/**
 * Counts the child processes and worker threads this process starts. Each
 * reads the machine's clock, not the ones `standClocks` puts in place, and
 * one that has ended leaves no thread or descriptor behind to be seen. Node
 * says so on a diagnostics channel where it starts one asynchronously; the
 * calls that run a process to its end say nothing there and are counted.
 */
function countStarts(): void {
  const count = () => {
    if (!ownStart) starts++
  }
  diagnostics.subscribe('child_process', count)
  diagnostics.subscribe('worker_threads', count)
  const exports = childProcess as unknown as Record<string, (...args: unknown[]) => unknown>
  for (const name of ['spawnSync', 'execSync', 'execFileSync']) {
    const original = exports[name]
    exports[name] = function (this: unknown, ...args: unknown[]) {
      starts++
      return original.apply(this, args)
    }
  }
  syncBuiltinESMExports()
}
if (addon) countStarts()

/**
 * Where a copy notes the test it is in. The process that copied it stops it
 * from outside, on its time on the processor, and a copy's memory is its
 * own: read from here, the stop names the test, as one by the watchdog of a
 * worker started for the run does, and a lead of that test vouches for it.
 */
const testSlot = cloner ? fs.openSync(path.join(sessionDir!, `slot.${process.pid}`), 'w+') : undefined

/** Notes the test a run of a whole file is in, or that it is in none. */
function noteTest(id?: string): void {
  beatTest.fill(0)
  const bytes = new TextEncoder().encode(id ?? '').subarray(0, 255)
  beatTest.set(bytes)
  if (testSlot !== undefined && cloned) {
    const slot = Buffer.alloc(256)
    slot.set(bytes)
    fs.writeSync(testSlot, slot, 0, 256, 0)
  }
}

/** Where in `testSlot`, past the test, a copy says its run timed out. */
const RAN_OUT_AT = 256

/** Says whether this copy's run timed out, for the process it was copied from to read, see `copy`. */
function noteRanOut(ranOut: boolean): void {
  if (testSlot !== undefined) fs.writeSync(testSlot, new Uint8Array([ranOut ? 1 : 0]), 0, 1, RAN_OUT_AT)
}

/** Whether the copy this process made last said its run timed out, see `noteRanOut`. */
function ranOutThere(): boolean {
  if (testSlot === undefined) return false
  const byte = new Uint8Array(1)
  return fs.readSync(testSlot, byte, 0, 1, RAN_OUT_AT) === 1 && byte[0] === 1
}

/** The test the copy this process stopped was in, see `testSlot`. */
function stoppedIn(): string | undefined {
  if (testSlot === undefined) return undefined
  const slot = Buffer.alloc(256)
  fs.readSync(testSlot, slot, 0, 256, 0)
  const end = slot.indexOf(0)
  const id = slot.subarray(0, end === -1 ? 256 : end).toString('utf8')
  return id === '' ? undefined : id
}

/** What a copy that runs a test file ends with to be replaced by another, see `handOver`. */
const RECYCLED = 75
/** What a copy that tries a loaded file's mutants ends with where the next is to load the file afresh, see `handTries`. */
const RELOAD = 76
/**
 * How long a copy that runs a test file may sit with no child, no CPU time
 * and no turn of an event loop before it is taken to be stuck at a lock.
 */
const HOST_STUCK_MS = 30_000
/** How many copies one after another are given a file in a round. */
const MAX_COPIES = 50

/** Where a process that copied itself before a test says how many more copies than one it made, see `anchor`. */
const madePath = (pid: number): string => path.join(paths.claims, `made.${pid}`)

/** How many more copies than one the process with this id made before a test, counted in `MAX_COPIES` by the process it was copied from. */
function madeBy(pid: number): number {
  try {
    const made = Number(fs.readFileSync(madePath(pid), 'utf8')) || 0
    // A later process of the round may be given the same id.
    fs.rmSync(madePath(pid))
    return made
  } catch {
    return 0
  }
}

/** How long a copy may go without turning its event loop or waiting in it while using no CPU time. */
const STUCK_MS = 3000

type CopiedBy = 'copied before load' | 'copied while loading' | 'copied after load' | 'copied before a test'

/** In `runtime.a`: no mutant is on, and none is to be probed for either. */
const NO_MUTANT = 0x7fffffff

/** The sites whose switch is on, with the mutant each has on. */
const lit: { site: number; mutant: number }[] = []
/** Of the mutants last turned on, those whose code ran while they were. */
let ran = new Set<number>()
/** Whether any mutant has been on in this process, at load or in a test, see `unclean`. */
let switchedOn = false

/**
 * Turns these mutants on, each at its site, and every other off. `a` is
 * `runtime.a`: negative where the probes are to watch the run.
 */
function turn(a: number, mutants: readonly number[] = a >= 0 && a !== NO_MUTANT ? [a] : []): void {
  for (const { site, mutant } of lit) {
    if ((runtime.q[site] & REACHED) !== 0) ran.add(mutant)
    runtime.q[site] = 0
  }
  lit.length = 0
  runtime.a = a
  if (mutants.length === 0) return
  switchedOn = true
  ran = new Set()
  for (const mutant of mutants) {
    const site = mutantSite[mutant]
    runtime.q[site] = mutant - siteMutants[site] + 1
    lit.push({ site, mutant })
  }
}

/** Whether the mutant's code ran while it was last on. */
function ranWith(mutant: number): boolean {
  return ran.has(mutant) || lit.some((on) => on.mutant === mutant && (runtime.q[on.site] & REACHED) !== 0)
}

/** Mutants a try may not have on beside others in this round, see `RoundPlan.solo`. */
let solo = new Set<number>()
const soloMark = (mutant: number): string => path.join(paths.claims, `solo.${mutant}`)

/**
 * The members of a group go back to be tried one at a time, in this round
 * and the next: what happened with them on was no one member's doing, and
 * as a group they would meet it again.
 */
function ungroup(mutants: readonly number[], why: 'overran' | 'unfit'): void {
  emit({ type: 'ungroup', mutants, why })
  for (const mutant of mutants) {
    solo.add(mutant)
    try {
      fs.closeSync(fs.openSync(soloMark(mutant), 'w'))
    } catch {
      // The next round has it from the record.
    }
  }
}

/**
 * Held open from the start, so that it is among the descriptors a process
 * had before it loaded the file, which are what a copy may share.
 */
let forkLock: number | undefined = cloner ? fs.openSync(paths.config, 'r') : undefined
/** Calls to the main process that have not been answered. */
let calls = 0
let counting = false
/**
 * This process runs a file's tests only to copy itself before some of
 * them, see `walk` and `anchor`: nothing reads what they print, and a
 * call to print it still out when a copy is due keeps the copy from being
 * made, 575 times in a run of jotai on a Linux runner.
 */
let walking = false
/**
 * Counts the calls this process has out. A copy shares the channel with the
 * process it was copied from: an answer to one would reach the other, and
 * half of one, if a copy ended while reading it, the next copy.
 */
/** The wrapped channels: Vitest hands the runner one state and keeps another for itself. */
const wrapped = new WeakMap<object, { unhandled: () => void }>()
function trackCalls(state: { rpc?: object } | undefined, unhandled: () => void): void {
  if (!state?.rpc) return
  const previous = wrapped.get(state.rpc)
  if (previous) {
    previous.unhandled = unhandled
    return
  }
  const observer = { unhandled }
  counting = true
  const plain = state.rpc
  state.rpc = new Proxy(plain, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver)
      if (typeof value !== 'function' || typeof key !== 'string' || key.startsWith('$')) return value
      if (!cloner && key !== 'onUnhandledError') return value
      // What a test prints is the one long message a copy would send, and a
      // copy stopped with half of it sent would leave the channel, which the
      // process it was copied from goes on using, with a message that never
      // ends. Nothing reads the output of a copy's run.
      // Returning undefined makes Vitest's console handler throw when it attaches .catch().
      if ((cloned || walking) && key === 'onUserConsoleLog') return async () => {}
      // The functions carry variants of themselves as properties, which stay reachable.
      return new Proxy(value, {
        apply(fn, self, args) {
          if (key === 'onUnhandledError') observer.unhandled()
          const result = Reflect.apply(fn, self, args) as { then?: (resolved: () => void, rejected: () => void) => unknown } | undefined
          if (cloner && result && typeof result.then === 'function') {
            calls++
            const done = () => void calls--
            result.then(done, done)
          }
          return result
        },
      })
    },
  })
  wrapped.set(state.rpc, observer)
}
/**
 * How much longer than a loop past its count may keep the process busy the
 * watchdog lets a stretch go on. A copy that the process it came from stops
 * names no test, and a lead its test gave for the same loop then does not
 * vouch for it; ended in the test, the loop names it.
 */
const LOOP_FIRST_MS = 1000

/** How long Vitest lets a test or a hook run before it fails it, or 0 where it gives no limit, which leaves this runner's own. */
function deadline(ms: number | undefined): number {
  return ms !== undefined && ms > 0 && Number.isFinite(ms) ? ms : 0
}

/**
 * Timers set while a file loads, whether they keep the process alive or
 * not: what the process lists as active leaves out one that was unref'd, and
 * a copy made later meets it due sooner, or at once. In a file whose code
 * turned a flag off 300 ms after loading, a copy made later passed a test
 * that every run of the suite fails.
 */
interface LoadTimer {
  _destroyed?: boolean
  _idleStart?: number
  _idleTimeout?: number
  refresh?: () => unknown
}
const loadTimers: LoadTimer[] = []
const timerHook = createHook({
  // Node calls `destroy` later than a timer is done with, and a timer that fired is no longer due in a copy.
  init(_id, type, _trigger, resource) {
    if (type === 'Timeout') loadTimers.push(resource as { _destroyed?: boolean })
  },
})

/**
 * Moves the timers set while the file loads as late as the time a process
 * stood still, so that each is due as far into what runs next as it was
 * when the process stopped. Node takes a timer's due time from its start
 * every time its list comes up, and puts the list back for later where the
 * first timer is not due yet.
 */
function stoodStill(ms: number): void {
  const by = Math.round(ms)
  stood += by
  for (const timer of loadTimers) if (!timer._destroyed && timer._idleStart !== undefined) timer._idleStart += by
}

/** Timers set while the file loaded, put off for now, with what was left of each when they were. */
let frozen: [LoadTimer, number][] = []
/** When `freeze` stopped the clocks of `standClocks`. */
let frozenAt = 0

/**
 * Puts every timer set while the file loaded off for good, keeping what
 * was left of it, so that none goes off while this process waits between
 * copies made once the file has loaded: `stoodStill` after the fact
 * cannot take back a callback that has run. A timer's due time is its
 * start in the event loop's time plus its delay; that time is read off a
 * timer made for the purpose.
 */
function freeze(): void {
  frozenAt = preciseNow()
  const probe = realSetTimeout(() => {}, 0) as unknown as LoadTimer
  const now = probe._idleStart
  clearTimeout(probe as unknown as NodeJS.Timeout)
  frozen = []
  for (const timer of loadTimers) {
    if (timer._destroyed || timer._idleStart === undefined || timer._idleTimeout === undefined || now === undefined || !timer.refresh) continue
    frozen.push([timer, Math.max(0, timer._idleStart + timer._idleTimeout - now)])
    timer._idleTimeout = 2 ** 31 - 1
    timer.refresh()
  }
}

/**
 * Makes each timer `freeze` put off due as long from now as it was then.
 * An interval goes on at its own period after that, which Node takes from
 * `_repeat`.
 */
function thaw(): void {
  stood += Math.round(preciseNow() - frozenAt)
  for (const [timer, left] of frozen) {
    if (timer._destroyed) continue
    timer._idleTimeout = left
    timer.refresh!()
  }
  frozen = []
}

/**
 * Waits for what this process has under way to end, and says whether it
 * then holds nothing open beyond `before`. A write half done would be
 * finished by the process and its copy both; a request a thread is working
 * on would never be answered in the copy.
 *
 * Timers count only once the project's code has run. One it set would be
 * due sooner in each copy made later, where every run of the suite has it
 * due at the same point; Vitest's own are in every worker alike.
 */
async function calm(before: Map<string, number>, ignored: string[]): Promise<boolean> {
  for (let attempt = 0; attempt < 20; attempt++) {
    await quiet()
    const now = activeResources()
    for (const kind of ignored) now.delete(kind)
    if (!exceeds(now, before)) return true
    await new Promise((resolve) => realSetTimeout(resolve, 5))
  }
  return false
}

/**
 * The file descriptors this process has open, or nothing where that cannot
 * be told. What keeps the event loop alive is not all a process has open: a
 * file opened and left open keeps nothing alive, and copies made afterwards
 * would read on from where the one before stopped.
 */
function openDescriptors(): Set<string> | undefined {
  try {
    return new Set(fs.readdirSync('/dev/fd'))
  } catch {
    return undefined
  }
}

/**
 * The threads of this process. Where the kernel will not list them the
 * worker fails, rather than leave every run to a copy made before loading.
 */
function threadIds(): Set<string> {
  return new Set(addon!.threads())
}

/**
 * The threads of this process once libuv's pool has started, which it does
 * all at once on first use and again in a copy that uses it, by a handler it
 * registers with `pthread_atfork`. Left to start later, its threads would
 * look like a native module's; told apart by the name libuv gives them, a
 * native module's thread started from one of them would not be: on Linux a
 * thread takes the name of the one that started it.
 */
async function threadsOnceThePoolRuns(): Promise<Set<string>> {
  await fs.promises.access(paths.config)
  return threadIds()
}

/**
 * Whether a thread has started since `before` that a copy made now would be
 * without. isolated-vm runs an isolate's asynchronous work on threads of its
 * own: in n8n every copy made after a hook had set an isolate up waited for
 * an answer that never came, and failed where the suite passes.
 */
function threadsStarted(before: Set<string> | undefined): boolean {
  return before === undefined || [...threadIds()].some((id) => !before.has(id))
}

/** The watchdog's thread, see `watch`. */
const ownThreads = new Set<string>()

/** What this process had started at some point, for `startedSince` to look back to. */
interface Started {
  threads: Set<string>
  starts: number
}

function startedNow(): Started {
  return { threads: threadIds(), starts }
}

/**
 * Whether this process has started, since `since`, something that reads
 * the machine's clock where the clocks of `standClocks` do not reach: a
 * child process, a worker thread, or a thread of a native module, as
 * isolated-vm runs an isolate's work on. In n8n a test compares the time
 * an isolate reads with the test's, and failed in copies that had stood
 * still for over a minute. libuv's pool, which a copy starts again, is told
 * by the name it gives its threads; what runs on it is not seen (limits.md).
 */
function startedSince(since: Started): boolean {
  if (starts !== since.starts) return true
  const pool = new Set(addon!.poolThreads())
  return [...threadIds()].some((id) => !since.threads.has(id) && !pool.has(id) && !ownThreads.has(id))
}

/** In a copy made for one whole-file run, or for the tries of a loaded file: what it had started as it was made. */
let startedAtCopy: Started | undefined

/** Resolves once every call has its answer. */
async function quiet(): Promise<void> {
  while (calls > 0 || unanswered.size > 0) await new Promise((resolve) => realSetTimeout(resolve, 0))
}

/** Whether `waited` came about within the time an answer of the main process may take on a machine that is behind. */
function inTime(waited: Promise<unknown>): Promise<boolean> {
  return Promise.race([waited.then(() => true), new Promise<boolean>((resolve) => realSetTimeout(() => resolve(false), 60_000))])
}

/** Ids of the calls this process has sent to the main process and has no answer to. */
// Read, not declared: a worker the channel watch is not loaded in has no such name, as in the suite.
const watched = readGlobalBinding<Set<string>>('__vitant_unanswered')
const unanswered = watched ?? new Set<string>()

/** A timer or an immediate of Node's, by the fields its own code keeps. */
interface Pending {
  _destroyed?: boolean
  /** The loop's time, less `HungWatch.base`, when a timer was set. */
  _idleStart?: number
  /** A timer's delay; an immediate has none. */
  _idleTimeout?: number
  refresh?(): unknown
}

/** What `channelWatch` keeps for telling that nothing can wake a test before its limit. */
interface HungWatch {
  /** Whether the addon watches the event loop and every timer is in `pending`. */
  on: boolean
  /** What to add to a timer's `_idleStart` for the loop's time. */
  base: number
  /** Every timer and immediate made, those since run or cleared among them until let go. */
  pending: Set<Pending>
  check?: (now: number, otherDueIn: number) => void
}
const hungWatch = readGlobalBinding<HungWatch>(HUNG_GLOBAL)
/** The timers Vitest set for the limits of tests that `endHung` may end. */
const hungLimits = new Set<Pending>()
/**
 * The try under way that `endHung` may end, with the timers of its limits:
 * its own, and the one Vitest sets for the test while `taking`, unless a
 * run of a whole file takes that one into `hungLimits`.
 */
let hungTry: { limits: Set<Pending>; taking: boolean; end: () => void } | undefined
/**
 * Worker threads the project started, until Node lets go of their handle as
 * they end: one that is ending tells this thread through a handle of Node's
 * own, with none of its own left open, and a test awaiting its end goes on.
 */
const projectWorkers = new Set<object>()
if (hungWatch?.on) {
  diagnostics.subscribe('worker_threads', (message) => {
    if (ownStart) return
    for (const worker of projectWorkers) if (ended(worker)) projectWorkers.delete(worker)
    projectWorkers.add((message as { worker: object }).worker)
  })
}

/** Whether Node has let go of a worker thread's handle, which it does as the thread's end reaches this one. */
function ended(worker: object): boolean {
  const handle = Object.getOwnPropertySymbols(worker).find((key) => key.description === 'kHandle')
  return handle !== undefined && (worker as Record<symbol, unknown>)[handle] === null
}

/**
 * Ends a test at once through the timer Vitest set for its limit, where
 * nothing could wake the event loop before that timer fires: no handle the
 * project opened, no request, nothing sent to the loop and no work of V8's
 * under way (see `native/src/quiet.rs`), no call to the main process out,
 * and no other timer due before the limit or with it, nor an immediate.
 * The plain suite would sleep until the limit and fail the test there. A
 * try whose limit comes first is ended as that limit would end it.
 */
function endHung(now: number, otherDueIn: number): void {
  if (!hungWatch || calls > 0 || unanswered.size > 0) return
  const { base, pending } = hungWatch
  let limit: Pending | undefined
  let due = Infinity
  for (const limits of [hungLimits, hungTry?.limits ?? new Set<Pending>()]) {
    for (const timer of limits) {
      if (timer._destroyed) limits.delete(timer)
      else if (base + timer._idleStart! + timer._idleTimeout! < due) {
        due = base + timer._idleStart! + timer._idleTimeout!
        limit = timer
      }
    }
  }
  if (!limit) {
    addon!.quietArm(false)
    return
  }
  if (due <= now + 1 || (otherDueIn >= 0 && now + otherDueIn <= due)) return
  for (const worker of projectWorkers) {
    if (!ended(worker)) return
    projectWorkers.delete(worker)
  }
  for (const held of pending) {
    if (held._destroyed) pending.delete(held)
    // A timer due with the limit can come first, and an immediate runs right after the wait the limit ends.
    else if (!hungLimits.has(held) && !hungTry?.limits.has(held) && (held._idleTimeout === undefined || base + held._idleStart! + held._idleTimeout <= due)) return
  }
  if (hungTry?.limits.has(limit)) {
    const { end } = hungTry
    hungTry = undefined
    if (hungLimits.size === 0) addon!.quietArm(false)
    // On the next turn, as below: what a promise settled from here sets off waits for the next thing to wake the loop.
    realSetTimeout(end, 0)
    return
  }
  hungLimits.delete(limit)
  if (hungLimits.size === 0) addon!.quietArm(false)
  // Due on the next turn rather than called here, so that Node runs Vitest's handler as it would at the limit.
  limit._idleTimeout = 1
  limit.refresh!()
}
if (hungWatch?.on) hungWatch.check = endHung

/** Whether a test may be ended by `endHung`: a failure from its limit is its end in the plain suite, with no later attempt. */
function endsHung(test: TaskLike): boolean {
  const task = test as { fails?: boolean; retry?: unknown; repeats?: number; concurrent?: boolean }
  return !task.fails && (task.retry === undefined || task.retry === 0) && !(task.repeats! > 0) && !task.concurrent
}

let listening = false

/** The call or the answer inside a message of the channel, however Vitest wraps it. */
function envelope(message: unknown, depth = 0): { t?: unknown; i?: unknown } | undefined {
  if (message === null || typeof message !== 'object' || depth > 3) return undefined
  const plain = message as { type?: unknown; data?: unknown }
  const bytes = ArrayBuffer.isView(message)
    ? (message as Uint8Array)
    : plain.type === 'Buffer' && Array.isArray(plain.data)
      ? Buffer.from(plain.data as number[])
      : undefined
  if (bytes) {
    try {
      return envelope(v8.deserialize(bytes), depth + 1)
    } catch {
      return undefined
    }
  }
  const candidate = message as { t?: unknown; i?: unknown }
  if ((candidate.t === 'q' || candidate.t === 's') && typeof candidate.i === 'string') return candidate
  for (const value of Object.values(message)) {
    const found = envelope(value, depth + 1)
    if (found) return found
  }
  return undefined
}

/**
 * Counts calls by what goes over the channel. Counting them where they are
 * made misses those made through a reference taken before the count
 * began, what a test prints for one: with such a call under way a copy
 * was made, the copy read the answer, and the process it was copied from
 * waited for it for good at the end of its file.
 */
function trackChannel(): void {
  // `send` itself may have been taken hold of before this runs; what it calls has not.
  const target = process as unknown as { _send?: (...args: unknown[]) => boolean }
  if (listening || watched || !target._send) return
  listening = true
  const send = target._send
  target._send = function (this: unknown, ...args: unknown[]) {
    const sent = envelope(args[0])
    if (sent?.t === 'q') unanswered.add(sent.i as string)
    return send.apply(this, args)
  }
  process.prependListener('message', (message: unknown) => {
    const answer = envelope(message)
    if (answer?.t === 's') unanswered.delete(answer.i as string)
  })
}

const staticHits = new Uint8Array(config.siteCount)
const staticMutants = new Uint8Array(config.mutantCount)
/**
 * The same for what ran once the file had loaded, outside the tests that
 * try mutants: `beforeAll` and `afterAll` hooks, fixtures shared by a
 * file, tests left to run as the project set them up. A run of the whole
 * file is all that can judge a mutant there.
 */
const hookHits = new Uint8Array(config.siteCount)
const hookMutants = new Uint8Array(config.mutantCount)
/** Whether the test file is past its imports and `describe` bodies. */
let loaded = false
let plan: RoundPlan | undefined
let retried = new Set<string>()
let unprobedTests = new Set<string>()
let replayFiles = new Set<string>()
let probed = new Set<string>()

/**
 * Reads the round's plan. A worker that Vitest keeps alive between files can
 * outlive a round, so this happens per file rather than once per process.
 */
function loadRound(): void {
  config = JSON.parse(fs.readFileSync(paths.config, 'utf8'))
  plan = fs.existsSync(paths.plan) ? JSON.parse(fs.readFileSync(paths.plan, 'utf8')) : undefined
  retried = new Set(plan?.retried)
  unprobedTests = new Set(plan?.unprobed)
  replayFiles = new Set([...(plan?.replay ?? []), ...Object.keys(plan?.probe ?? {})])
  probed = new Set(Object.values(plan?.probe ?? {}).flat())
  solo = new Set(plan?.solo)
}

/**
 * Whether tests this worker does not drive still run once, unmutated. The
 * first round runs every test anyway. Later workers skip them, which is only
 * wrong for a test that needs what an earlier test left behind; such a test
 * fails without the mutant and its file is replayed from then on.
 */
function replays(file: string): boolean {
  return !plan || replayFiles.has(file)
}

/**
 * Folds hits recorded outside any test (module load, `beforeAll`) into the
 * static set, with the mutants that would have made a difference there.
 */
function drainStaticHits(): void {
  // A draw while the file loaded or in a hook outside the tests makes what
  // the probes saw there one draw's, as it does for a test.
  const drew = draws() !== drawsWhenEmptied
  const reached = drainCoverage()
  outside(drew ? { sites: reached.sites, mutants: reached.sites.flatMap(mutantsAt) } : reached)
}

/** `draws()` when the marks of what ran were last taken or emptied. */
let drawsWhenEmptied = 0

/** Empties the marks of what ran, which an attempt with a mutant on or another worker's test left. */
function forgetHits(): void {
  runtime.h.fill(0)
  runtime.i.fill(0)
  runtime.b.fill(0)
  drawsWhenEmptied = draws()
}

function outside({ sites, mutants }: { sites: number[]; mutants: number[] }): void {
  for (const site of sites) (loaded ? hookHits : staticHits)[site] = 1
  for (const mutant of mutants) (loaded ? hookMutants : staticMutants)[mutant] = 1
}

function marked(flags: Uint8Array): number[] {
  const list: number[] = []
  for (let at = flags.indexOf(1); at !== -1; at = flags.indexOf(1, at + 1)) list.push(at)
  return list
}

/** How often a test is run again after failing, as the project set it. */
function retries(test: TaskLike): number {
  const { retry } = test
  if (typeof retry === 'number') return retry
  return (retry as { count?: number } | undefined)?.count ?? 0
}

/**
 * Reads what the unmutated attempt touched. A tracked mutant whose probe never
 * saw a different value cannot change the test's outcome, so it is left out.
 */
function mutantsAt(site: number): number[] {
  const list: number[] = []
  for (let mutant = siteMutants[site]; mutant < siteMutants[site + 1]; mutant++) list.push(mutant)
  return list
}

function drainCoverage(): { sites: number[]; mutants: number[] } {
  const hits = runtime.h
  const infected = runtime.i
  const unfinished = runtime.b
  const sites: number[] = []
  const mutants: number[] = []
  for (let site = hits.indexOf(1); site !== -1; site = hits.indexOf(1, site + 1)) {
    hits[site] = 0
    sites.push(site)
    const threw = unfinished[site] !== 0
    for (let mutant = siteMutants[site]; mutant < siteMutants[site + 1]; mutant++) {
      if (tracked[mutant] === 0 || infected[mutant] === 1 || threw) mutants.push(mutant)
      infected[mutant] = 0
    }
  }
  unfinished.fill(0)
  drawsWhenEmptied = draws()
  return { sites, mutants }
}

/**
 * Live heap size as of the last major GC. `heapUsed` between collections also
 * counts garbage, and forcing a collection to find out costs close to a second
 * on a large heap.
 */
let liveHeap = 0
new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) {
    const kind = (entry as { detail?: { kind?: number } }).detail?.kind
    if (kind === constants.NODE_PERFORMANCE_GC_MAJOR) liveHeap = process.memoryUsage().heapUsed
  }
}).observe({ entryTypes: ['gc'] })

/**
 * What this process held as it made its first try, see `memoryExceeded`. A
 * copy has its own. Its heap is the heap in use, garbage and all, not
 * `liveHeap`: the notice of a major collection comes only once the event loop
 * turns, and Vitest goes from test to test on promises alone, so processes that
 * ran tailwindcss's `canonicalize-candidates.test.ts` up to their first try
 * read 18 to 43 MB there, what loading the file had left, and were let go at
 * the first look after a notice, which found 1.4 to 2.9 GB live.
 */
let heldAtFirstTry: { pid: number; heap: number; rss: number } | undefined

/**
 * Whether the worker should hand over to a fresh one. The live heap catches
 * leaks; the resident size also catches a heap that grows without a major GC
 * and memory held outside it, such as jsdom's native allocations.
 */
function memoryExceeded(): boolean {
  // tailwindcss's `canonicalize-candidates.test.ts` held 2.6 to 3.8 GB before a first try, and 331 processes went
  // through 90 s of its tests each to make 8 tries. What one may add past that is room no process took, so it is cut
  // to the machine's share for each processor beyond the room's spare. The addon reads it in a worker that is not
  // copied as well, where `cloner` is not set.
  const room = () => (config.memoryBytes > 0 ? 0 : Math.max(0, (addon?.available() ?? 0) - os.totalmem() / 16) / os.availableParallelism())
  const held = heldAtFirstTry?.pid === process.pid ? heldAtFirstTry : undefined
  return heldTooMuch({ heap: liveHeap, rss: process.memoryUsage.rss() }, { limit: config.recycleHeapBytes, held, room })
}

function forEachTask(tasks: TaskLike[], fn: (task: TaskLike) => void): void {
  for (const task of tasks) {
    fn(task)
    if (task.tasks) forEachTask(task.tasks, fn)
  }
}

/** Skips the tests not in this round's plan; returns whether anything under `task` still runs. */
function skipUnplanned(task: TaskLike): boolean {
  if (task.mode !== 'run' && task.mode !== 'queued') return false
  if (task.type === 'test') {
    if (plan!.tests[task.id]) return true
    task.mode = 'skip'
    return false
  }
  let runs = false
  for (const child of task.tasks ?? []) runs = skipUnplanned(child) || runs
  if (!runs && task.type === 'suite') task.mode = 'skip'
  return runs
}

/** Files of the project that the worker evaluated, across Vitest versions. */
function loadedModules(state: {
  moduleCache?: Map<string, unknown>
  evaluatedModules?: { fileToModulesMap: Map<string, unknown> }
}): string[] {
  const ids = state.evaluatedModules?.fileToModulesMap.keys() ?? state.moduleCache?.keys() ?? []
  const files = new Set<string>()
  for (const id of ids) {
    const file = id.split('?')[0]
    if (path.isAbsolute(file) && !file.includes('/node_modules/') && fs.existsSync(file)) files.add(file)
  }
  return [...files]
}

function cpuMs(): number {
  const usage = resourceCpuUsage()
  return (usage.user + usage.system) / 1000
}

/**
 * Vitest serialises what a test throws and gives up on the test where it
 * cannot, an assertion error that holds a revoked proxy for one. Of a run
 * with a mutant on, or of the control run after it, only the message is used.
 */
function plainError(error: unknown): unknown {
  try {
    const { code, message } = error as { code?: unknown; message?: unknown }
    // How a test skips itself.
    if (code === 'VITEST_PENDING') return error
    return new Error(String(message ?? error))
  } catch {
    return new Error('unknown error')
  }
}

/** What a first-round worker spends at most on the mutants its tests try in passing. */
const TRIAL_BUDGET_MS = 2000

/** What a mutant run may take before it is looked at. */
function limitMs(run: { baselineMs: number }): number {
  return run.baselineMs * config.timeoutFactor + config.timeoutMs
}

/** The longest a mutant run may take, however busy the machine is. */
function hardLimitMs(run: { baselineMs: number }): number {
  return limitMs(run) * 5
}

/**
 * The most memory a run of a whole file may hold with a mutant on. Like the
 * limit on time it is a judgement: four times what the file's tests were
 * seen to leave a worker holding, and a gigabyte. Where that was not
 * measured, and for a file that takes most of its memory while it loads,
 * what this process holds stands in.
 */
function residentLimitOf(job: { fileRss: number; roomy?: boolean }): number {
  // Made alone with the machine's memory to hold: the suite has no limit of its own, and
  // past three quarters of the machine's it is the machine that is at stake.
  if (job.roomy) return os.totalmem() * 0.75
  return Math.max(job.fileRss, process.memoryUsage.rss()) * 4 + 1024 ** 3
}

const heldPath = (file: string): string => path.join(paths.held, createHash('sha1').update(file).digest('hex').slice(0, 16))

/** The most a whole-file run of the file in a copy has been seen to hold that no other process shares, or 0. */
function heldBefore(file: string): number {
  try {
    return Number(fs.readFileSync(heldPath(file), 'utf8')) || 0
  } catch {
    return 0
  }
}

function noteHeld(file: string, bytes: number): void {
  if (bytes <= heldBefore(file)) return
  const named = heldPath(file)
  fs.writeFileSync(`${named}.${process.pid}`, String(bytes))
  fs.renameSync(`${named}.${process.pid}`, named)
}

/** A byte for each copy of the kind for a run of the file that ended by a signal without a verdict, appended by whichever process waited for it. */
const lostPath = (by: CopiedBy, file: string): string => path.join(paths.lost, createHash('sha1').update(`${by}\n${file}`).digest('hex').slice(0, 16))

/** Whether copies of the kind are no longer made for runs of the file, see `COPIES_LOST_FOR_GOOD`. */
function lostForGood(by: CopiedBy, file: string): boolean {
  return (fs.statSync(lostPath(by, file), { throwIfNoEntry: false })?.size ?? 0) >= COPIES_LOST_FOR_GOOD
}

/**
 * The room a process that is to run a test file, a copy made for a run of
 * it included, is to find in the machine's memory before it starts. As many
 * go at once as there are workers whatever each holds otherwise, and four
 * runs of tailwindcss's `canonicalize-candidates.test.ts`, each holding
 * 3.5 GB of its own, had a runner of 16 GB out of memory. What it will hold
 * is what the file's processes have been seen to: the most a copy for a run
 * of it held that it shared with no other process, and no less than what a
 * worker held at the end of one of its tests with no mutant on. One held
 * back waits for the others; nothing is left out.
 */
function roomFor(file: string, fileRss: number): Room {
  return {
    need: Math.max(heldBefore(file), fileRss),
    spare: os.totalmem() / 16,
    ceiling: config.memoryBytes,
    registry: paths.room,
  }
}



function firstError(test: TaskLike): string | undefined {
  const error = test.result?.errors?.[0] as { message?: string } | undefined
  return error?.message?.slice(0, 500)
}

/**
 * Several workers may run the same file at once. Whichever creates the claim
 * file first takes the test, or the chunk of its mutants; the others move on.
 */
let heldLock: string | undefined

/**
 * Waits until no other run of the test file is under way and keeps the
 * others out until `release`, see `WholeJob.exclusive`; with no file named,
 * until nothing else runs at all, see `WholeJob.quiet`.
 */
async function alone(file: string): Promise<void> {
  heldLock ??= await take(paths.locks, file)
}

/** A copy shares what the process it was copied from holds, and that one lets go of it. */
function release(): void {
  if (cloned || !heldLock) return
  giveUp(heldLock)
  heldLock = undefined
}
process.on('exit', release)

/** Starts a run of `WholeJob.pair` at the same moment as the other one. Says whether the other one came. */
function meetOther(job: WholeJob, jobs: WholeJob[]): Promise<boolean> {
  const other = jobs.find((candidate) => candidate.pair && candidate.id !== job.id)
  if (!other) return Promise.resolve(false)
  const taken = (id: number) => path.join(paths.claims, `whole.${id}`)
  // The other half may have to wait for a worker that a run of this length holds.
  return meet(taken(job.id), taken(other.id), 10_000 + 3 * job.fileMs)
}

function taken(name: string): boolean {
  return fs.existsSync(path.join(paths.claims, name))
}

function claim(name: string): boolean {
  try {
    fs.closeSync(fs.openSync(path.join(paths.claims, name), 'wx'))
    return true
  } catch {
    return false
  }
}

/** Claims as `claim` does, saying in the claim who made it and why, for diagnosis. */
function claimFor(name: string, why: string): boolean {
  try {
    fs.writeFileSync(path.join(paths.claims, name), why, { flag: 'wx' })
    return true
  } catch {
    return false
  }
}

function claimed(name: string): boolean {
  return fs.existsSync(path.join(paths.claims, name))
}

/**
 * Whether another process made the claim, as `claimFor` and the watchdog say
 * in it: this process's watchdog can write one for a run of its own that the
 * event loop then settles.
 */
function claimedElsewhere(name: string): boolean {
  try {
    return Number.parseInt(fs.readFileSync(path.join(paths.claims, name), 'utf8'), 10) !== process.pid
  } catch {
    return false
  }
}

/** Whether a process of the run that ran the tests before the test has seen it pass twice with no mutant on, see `PlannedTest.twice`. */
function seenTwice(testId: string): boolean {
  return plan?.tests[testId]?.twice === true || claimed(`twice.${testId}`)
}

/**
 * Whether the test passed twice in a process where the tests before it ran, as
 * they do here. A process that skipped them does not take it as given: a
 * failure after a try there is left to a replay of the file (`needsReplay`).
 */
function runsTwiceHere(test: TaskLike): boolean {
  return replays(test.file.filepath) && seenTwice(test.id)
}

/** Whether the test is to pass twice with no mutant on before it tries anything here, see `TestRun.doubted`. */
function inDoubt(testId: string): boolean {
  return (plan?.tests[testId]?.doubted === true || claimed(`doubt.${testId}`)) && !seenTwice(testId) && !claimed(`once.${testId}`)
}

/**
 * Claims the next free chunk of a planned test's mutants, looking from `from`
 * on and then at the ones before it, which a recycled worker may have handed
 * back; -1 when none is left.
 */
function claimChunk(testId: string, planned: PlannedTest, from: number): number {
  const chunks = Math.ceil(planned.mutants!.length / planned.chunk)
  for (let step = 0; step < chunks; step++) {
    const index = (from + step) % chunks
    if (claim(`${testId}.${index}`)) return index
  }
  return -1
}

const resumeMark = (testId: string, index: number): string => path.join(paths.claims, `from.${testId}.${index}`)

/**
 * Gives a chunk back to the round from `at` on, the first of its mutants this
 * worker did not try: what it found of those before is in its record. Given
 * back whole, the chunk was started over by the worker that took it next, and
 * in tailwindcss's replayed `canonicalize-candidates.test.ts` 248 processes of
 * one round went through 50 to 95 s of the file each to make the same 8 tries,
 * each let go for its memory at the same point.
 */
function handBack(testId: string, index: number, at: number): void {
  fs.writeFileSync(resumeMark(testId, index), String(at))
  fs.rmSync(path.join(paths.claims, `${testId}.${index}`), { force: true })
}

/** Where a claimed chunk starts: past what a worker that handed it back had tried, see `handBack`. */
function resumeAt(testId: string, index: number): number {
  try {
    return Number(fs.readFileSync(resumeMark(testId, index), 'utf8'))
  } catch {
    return 0
  }
}

/** Whether a planned test still has work for a worker that reaches it, see `untakenIn`. */
function untaken(testId: string): boolean {
  return untakenIn(plan?.tests[testId], testId, taken)
}

function newRun(mode: TestRun['mode']): TestRun {
  return {
    mode,
    attempt: mode === 'probe' ? 'baseline' : 'mutant',
    settled: false,
    sites: [],
    covered: [],
    queue: [],
    next: 0,
    sliceEnd: 0,
    chunkIndex: -1,
    mutant: -1,
    alone: [],
    held: [],
    audited: new Set(),
    groups: 0,
    groupsPassed: 0,
    membersPassed: 0,
    mutantTimedOut: false,
    passedClean: 0,
    startedAt: preciseNow(),
    startedCpu: cpuMs(),
    baselineMs: 0,
    baselineLoops: 0,
    baselineState: 'skip',
    baselineRetry: false,
    killed: [],
    timedOut: [],
    survived: [],
    cleanup: [],
    suspected: [],
    unreached: [],
    unverified: [],
    nonRepeatable: false,
    needsReplay: false,
    attempts: 0,
    timeoutCauses: [],
  }
}

const NEVER_ENDING = 1e9
/** What Vitest sets on the global `expect` before each try of a test. */
const UNASSERTED = {
  assertionCalls: 0,
  isExpectingAssertions: false,
  isExpectingAssertionsError: null,
  expectedAssertionsNumber: null,
  expectedAssertionsNumberErrorGen: null,
}
/** How far back a timed-out attempt is checked for CPU use before it counts as hung. */
const WINDOW_MS = 1000

/**
 * What keeps the event loop alive, counted by kind, with the worker's
 * standard input apart from the pipes, as `StandardInput` and only while it
 * is read. Node makes that pipe's handle when `process.stdin` is first
 * touched, which importing `node:process` as a module does: Vitest 4.1's
 * worker does as it starts, Vitest 5's does not, and a dependency that
 * imports it while a file loads looked like a file that opened a pipe, so
 * no copy was made while that file loaded. A handle that reads nothing
 * shares nothing with a copy beyond descriptor 0, which every copy has from
 * the worker either way. Taken off the pipes whether it is read or not, it
 * stopping being read cannot hide a pipe opened since. It is not touched
 * before loading as standard output is: that sets descriptor 0
 * non-blocking, and `fs.readSync(0)` in a test would throw `EAGAIN` where
 * the suite's worker waits.
 *
 * Work handed to libuv's pool is counted too, as `PoolWork`: a copy starts
 * the pool afresh and never hears that work end. zlib, crypto and native
 * addons queue work no request object wraps, which Node does not list, so
 * it is what libuv counts beyond the requests Node lists.
 */
function activeResources(): Map<string, number> {
  const counts = new Map<string, number>()
  for (const kind of process.getActiveResourcesInfo()) counts.set(kind, (counts.get(kind) ?? 0) + 1)
  const listed = (process as unknown as { _getActiveRequests(): unknown[] })._getActiveRequests().length
  const pooled = addon ? addon.requests() - listed : 0
  if (pooled > 0) counts.set('PoolWork', pooled)
  const pipes = counts.get('PipeWrap') ?? 0
  const input = pipes > 0 ? standardInput() : undefined
  if (input) {
    if (pipes === 1) counts.delete('PipeWrap')
    else counts.set('PipeWrap', pipes - 1)
    if (input === 'read') counts.set('StandardInput', 1)
  }
  return counts
}

interface StreamHandle {
  _handle?: { fd?: number; reading?: boolean; constructor?: { name?: string } } | null
  readable?: boolean
  writable?: boolean
  readableFlowing?: boolean | null
  listenerCount?(event: string): number
}

/**
 * Whether the handles hold Node's stream of the standard input, a pipe on
 * descriptor 0 that can only be read, and whether anything reads it or is
 * about to.
 */
function standardInput(): 'idle' | 'read' | undefined {
  const handles = (process as unknown as { _getActiveHandles(): StreamHandle[] })._getActiveHandles()
  const input = handles.find(
    (handle) => handle?._handle?.fd === 0 && handle._handle.constructor?.name === 'Pipe' && handle.writable === false && typeof handle.listenerCount === 'function',
  )
  if (!input) return undefined
  const read = input._handle!.reading === true || input.readableFlowing === true || input.listenerCount!('data') > 0 || input.listenerCount!('readable') > 0
  return read ? 'read' : 'idle'
}

/** What the worker holds open before any test file is loaded, the watchdog's thread included. */
let workerResources = activeResources()

function exceeds(now: Map<string, number>, before: Map<string, number>): boolean {
  for (const [kind, count] of now) if (count > (before.get(kind) ?? 0)) return true
  return false
}

/**
 * Leaves every snapshot file as the run found it. The main process has
 * Vitest update no snapshot, and Vitest then still writes a test file's
 * snapshots back whenever a test left one of them unchecked, in its own
 * order and format and with no entry changed: a mutant that fails a test
 * before its snapshot rewrote fast-check's `sparseArray.spec.ts.snap`, and
 * a run of the same file in another process can read it half written.
 */
function keepSnapshotFiles(workerState: unknown): void {
  const environment = (workerState as { config?: { snapshotOptions?: { snapshotEnvironment?: { saveSnapshotFile?: unknown } } } })
    .config?.snapshotOptions?.snapshotEnvironment
  if (environment) environment.saveSnapshotFile = async () => {}
}

export function withMutationTesting<T extends RunnerClass>(Base: T, vitest: VitestBindings): T {
  const releaseMocks = vitest.mocks instanceof Set ? trackMocksWeakly(vitest.mocks) : undefined

  return class MutationRunner extends Base {
    constructor(...args: any[]) {
      super(...args)
      const hook = readGlobalBinding<HookObserver>(HOOK_GLOBAL)
      const observed = hook?.patched
      if (!hook || !observed) throw new Error('Vitest hook deadline observer was not loaded in this worker')
      if (process.env.VITANT_DEBUG) emit({ type: 'hookObserver', module: observed.module, hash: observed.hash })
      hook.start = (timeout: number) => {
        if (!this.whole || this.whole.trial !== undefined || !(timeout > 0) || !finiteNumber(timeout)) return undefined
        const scope = { job: this.whole, timeout, active: false, clock: 0, cpu: 0, exceeded: () => false }
        return {
          run: (invoke: () => unknown) => this.hookContext.run(scope, invoke),
          start: (exceeded: () => boolean) => {
            scope.clock = preciseNow()
            scope.cpu = cpuMs()
            scope.exceeded = exceeded
            scope.active = true
            // A shorter parallel hook must not lower another hook's bound.
            this.hookFloorMs = maximum(this.hookFloorMs, timeout)
            this.wholeClockMs = maximum(this.wholeClockMs, this.wholeBase + timeout + LOOP_FIRST_MS)
            if (wallDeadline[1] > 0) wallDeadline[1] = maximum(wallDeadline[1], this.wholeClockMs)
            this.limitWhole()
            this.clockOn()
            heartbeat()
          },
          end: () => { scope.active = false },
        }
      }
      hook.test = (timer: unknown) => {
        const test = this.hungTest
        this.hungTest = undefined
        if (!timer || typeof timer !== 'object') return
        if (test) {
          hungLimits.add(timer as Pending)
          addon!.quietArm(true)
        } else if (hungTry?.taking) hungTry.limits.add(timer as Pending)
      }
      // Replacing process listeners changes handlers owned by the project
      // and can invoke its patched listener-management methods.
      const unhandled = () => {
        if (this.walking || this.anchoring) this.walkFailed = true
        if (this.whole && !config.dangerouslyIgnoreUnhandledErrors) {
          this.wholeFailure ??= runtime.t ? 'timeout' : 'failed'
        }
      }
      trackCalls(this.workerState as { rpc?: object }, unhandled)
      // Vitest's global state is not always the one the runner is given;
      // uncounted calls can leave a reply for the wrong copy to read.
      trackCalls((globalThis as { __vitest_worker__?: { rpc?: object } }).__vitest_worker__, unhandled)
      if (cloner) trackChannel()
    }

    /** The test of a run of a whole file whose limit `endHung` may end, until Vitest hands over its timer. */
    private hungTest: TaskLike | undefined

    /** Tests admitted in `onBeforeRunTask`, waiting for their first attempt. */
    private admitted = new Map<string, TestRun>()
    /** The test whose attempt is in flight, if it is one this runner drives. */
    private active: { test: TaskLike; run: TestRun } | undefined
    /** Set while a test runs that this runner only lets pass through. */
    private passive = false
    /** Tests that run as the project set them up, without mutants being tried on them. */
    private apart = new Set<string>()
    private passiveApart = false
    private loopLimit = runtime.x
    /** Every runnable test of the files this worker ran. */
    private seen: string[] = []
    /** In a replayed file, the tests anyone drives, in the order they run. */
    private ahead: string[] = []
    /** Whether nothing is left for this worker to drive in its replayed file. */
    private through = false
    /**
     * Tests of `ahead` seen with every chunk taken. Looked up on disk for
     * each test passed by, the tests after it went quadratic in a worker
     * that starts after the others: 25 million lookups and 248 s of twelve
     * workers in one round of immer. A chunk handed back after that is left
     * to the next round, as it is once `through` is set.
     */
    private full = new Set<string>()
    /** This worker makes its file's pass, see `RoundPlan.measure`. */
    private measuring = false
    /** In a run of a whole file, the shortest stretch, on the processor and by the clock, that ends it: the suite's own limit for what is running. */
    private floorMs = 0
    private hookFloorMs = 0
    private hookContext = hookStorage<{ job: WholeJob; timeout: number; active: boolean; clock: number; cpu: number; exceeded: () => boolean }>()
    /** In a run of a whole file, the limit on a stretch that comes from what the file takes. */
    private wholeBase = 0
    /** In a run of a whole file, how long by the clock it may go without moving on, see `clockOn`. */
    private wholeClockMs = 0
    /** In a run of a whole file, how many test bodies with a time limit of Vitest's are running. */
    private wholeBodies = 0
    /** When this process took its file on, before loading it. */
    private fileStart = 0
    /** Whether a try that failed or was cut, or a failed run without the mutant, may have left this worker unlike one with no mutant tried: it hands its tries on at the next. */
    private tainted = false
    /** Whether a mutant has been on in this worker. */
    private attempted = false
    /**
     * Whether a test failed its unmutated run in this worker, or ran out of
     * time under the probes and was run again in place. The tests after it
     * start from what that left, as those after a mutant do.
     */
    private upset = false
    /** The tests of the file as Vitest collected them, by id. */
    private tasks = new Map<string, TaskLike>()
    /**
     * Tests Vitest started here that this runner neither drove nor skipped,
     * taken as they start, before any hook of theirs: one an `aroundEach`
     * skips never comes to a try. See `unclean`.
     */
    private ranPlain = new Set<string>()
    /** Tests this runner ran twice here to see whether they can, see `unclean`. */
    private repeatedHere = new Set<string>()
    /** Files this process wrote the suite's order of, and so how their tests end in it, see `RoundPlan.suite`. */
    private suiteFiles = new Set<string>()
    /**
     * Whether this process has done anything to the file's tests the
     * suite's run does not: skipped one, driven one with mutants, or run
     * one again. No end after that is the suite's.
     */
    private offSuite = false
    /** Tests whose end this process writes for the suite's, with the probe that ran each, see `RoundPlan.suiteEnds`. */
    private suiteStarts = new Map<string, { test: TaskLike; run?: TestRun }>()
    /** In a copy made for one test to try a mutant: the test is through, or one before it failed. */
    private trialOver = false
    private trialSaid = false
    /** The test a copy tried a mutant in timed out, see `noteRanOut`. */
    private trialRanOut = false
    /** How many tests a pass that measures the file left out for failing with no mutant on. */
    private ignored = 0
    /** Time this worker has spent on mutants its tests tried in passing. */
    private trialMs = 0
    /** The mutant this worker runs the whole file with, if it took such a job. */
    private whole: WholeJob | undefined
    private wholeFailure: 'failed' | 'timeout' | undefined
    private wholeFile: string | undefined
    private wholeStartedAt = 0
    /** The test whose failure the run's verdict is, if it was a test's. */
    private wholeTest: string | undefined
    /** For a run of `WholeJob.pair`: the other run was there to start with. */
    private pairMet = false
    /** Every test that failed in the run; more than the first where the run went on for a witness. */
    private wholeTests: string[] = []
    /** The witnesses of the job that have not run yet, see `wholeSettled`. */
    private wholeWaits = new Set<string>()
    /** Tests of the run that Vitest's own time limit ended. */
    private wholeOverran = 0
    /** Those tests, see `WholeRecord.overran` in `src/run.ts`. */
    private wholeOverrun: string[] = []
    /** Per test under way in the run: the clock and `spent` as it began. */
    private wholeBegan = new Map<string, number[]>()
    /** See `WholeRecord.spent` in `src/run.ts`. */
    private wholeSpent: Record<string, number[]> = {}
    /** See `WholeRecord.outside` in `src/run.ts`. */
    private wholeOutside = false
    /**
     * While this process runs the file's tests with no mutant on to copy
     * itself before some of them, the runs to copy for, by the test they
     * are made before: see `walk`.
     */
    private walking: Map<string, WholeJob[]> | undefined
    /** Tests the runs of the file leave out, which the process walking it leaves out too. */
    private walkIgnore: string[] = []
    /** When Vitest began to load the file here, after any wait for the file to itself. */
    private loadStart = 0
    /** This process walked the file, see `walk`. */
    private walked = false
    /** A test failed, or an error nothing handled came, while walking or `anchoring`. */
    private walkFailed = false
    /** The test running in a walk as the run with no mutant on for the leads it was copied for. */
    private controlling: string | undefined
    /** `writes` as the walk began, or as the tests began in a process `anchoring`. */
    private walkWrites = 0
    /**
     * In a copy made for the tries of a loaded file that replays the file,
     * while it has driven no test: before a later test that a process could
     * not run twice it copies itself for the test's tries, see `anchor`.
     */
    private anchoring = false
    /** When this process began the file's tests, or was copied before one; see `TestRecord.replayMs` in `src/run.ts`. */
    private testsFrom = 0
    /** Whether this process has driven a test of its file. */
    private drove = false
    /** The teardowns of fixtures scoped to the worker, each made to run once, see `onCleanupWorkerContext`. */
    private workerCleanups: (() => Promise<unknown>)[] = []
    /** This copy repeats a run that failed where no test had failed while trying the mutant. */
    /** How the process making the whole-file run came to be. */
    private wholeBy: 'started' | CopiedBy = 'started'
    /** For a copy made at an earlier module's begin than its mutant's, see `WholeJob.from`, that module's first site. */
    private wholeFrom: number | undefined
    /** This process loads the file with no mutant on, to be copied for each job once it has. */
    private template = false
    /** This process loads the file with no mutant on, to be copied for its tries once it has, see `handTries`. */
    private hostsTries = false
    /** Of a process that loads the file to be copied, whether it is for runs of the whole file and not for its tries alone. */
    private forRuns = false
    /** This process holds room for what it takes on as it runs the file, see `takeRoom`. */
    private roomTaken = false
    private heldBeforeLoad = new Map<string, number>()
    /** The requests libuv had under way as the file began to load, see `settles` in `onCollected`. */
    private requestsBeforeLoad = 0
    private openBeforeLoad: Set<string> | undefined
    private threadsBeforeLoad: Set<string> | undefined
    /** What this process had started as it took the file on, see `noteStarted`. */
    private startedAtLoad: Started | undefined
    /** Jobs to be copied for as their mutants' modules begin their own code, see `copyWhileLoading`. */
    private waiting: WholeJob[] = []
    /** No copy was made while the file loaded, where one was to be. */
    private unpaused = false
    /** The first site of the last module to begin where a copy could have been made, and when it began, for `WholeJob.from`. */
    private fit: { site: number; ms: number } | undefined
    /** A thread had started by the time a copy was to be made once the file had loaded. */
    private threaded = false
    /** Vitest gave up on a test part-way, and with it on the rest of its suite. */
    private dropped = false
    /** A copy of this process runs the file; this one imports nothing of it. */
    private away = false
    /**
     * The file's runs are all made in other processes, and no test of it is
     * for this one: loading it would be for nothing, at what one more run of
     * the file costs.
     */
    private idle = false

    /**
     * Hands the file to a copy of this process and waits for it. Returns
     * whether this is the process that waited.
     */
    private async handOver(file: string): Promise<boolean> {
      exitGuard ??= process.exit
      await this.standStill()
      forkLock ??= fs.openSync(paths.config, 'r')
      for (let copies = 1; ; copies++) {
        const handing = preciseNow()
        firstHanded ??= handing
        let pid: number
        try {
          pid = cloner!.fork(forkLock)
        } catch (error) {
          // Running the file here would leave its traces for the next; the
          // round after this one finds its work not done, and gives the file
          // workers of its own.
          emit({ type: 'unhanded', file, error: String(error) })
          return process.kill(process.pid, 'SIGKILL')
        }
        if (pid === 0) {
          succeeding = copies > 1
          handedAs = copies
          aged = Math.round(handing - firstHanded)
          break
        }
        const ended = cloner!.host(pid, HOST_STUCK_MS)
        // A copy that a mutant left unfit for the tests that follow, or
        // that holds too much, ends itself with what it had taken handed
        // back. This process is still what a worker is before its first
        // file, so the next copy goes on with the file here and now, where
        // a worker Vitest started has to leave the rest to the next round:
        // one file of vue took eighteen rounds that way. Not without end,
        // for a copy that ends so having got nowhere, nor once others have
        // taken the rest, which the next copy would load the file to find.
        const left = ended === RECYCLED && !this.spent(file)
        if (left && copies < MAX_COPIES) continue
        if (left) emit({ type: 'cap', file, copies, by: 'handed' })
        if (ended !== 0 && ended !== RECYCLED) {
          // A copy can end over what a worker started for the file would not
          // meet, a thread it does not have for one. One that a mutant
          // took down says which.
          // Nor is a copy stopped cold, which a started worker meets as well:
          // marked as one, immich `utils` went to started workers for good and
          // each one's stop for its memory took a round, a fifth of the run.
          const tried = triedBy(pid)
          if (tried[0] === -1) emit({ type: 'unhanded', file })
          // However it ended, it may have done so in the middle of a message
          // to the main process, and no message of this process after that
          // would be read as one. The channel goes with this process, and the
          // round after this one finds the file's work not done.
          return process.kill(process.pid, 'SIGKILL')
        }
        this.away = true
        this.keepToItself()
        return true
      }
      hosted = true
      cloner!.watchAs(true)
      Object.defineProperty(process, 'pid', { value: cloner!.pid(), writable: true, enumerable: true, configurable: true })
      process.exit = exitGuard
      workerResources = activeResources()
      this.keepToItself()
      return false
    }

    /** Whether the file has nothing left for a process that takes it, see `spentIn`. */
    private spent(file: string | undefined): boolean {
      return plan !== undefined && file !== undefined && spentIn(plan, file, taken, (job) => this.open(job))
    }

    /** Whether this process is one of those the round gives the file to make its trials of leads, see `RoundPlan.walkers`. */
    private walkerHere(file: string): boolean {
      const count = plan?.walkers[file]
      if (count === undefined) return true
      const index = Object.keys(plan!.walkers).indexOf(file)
      for (let slot = 0; slot < count; slot++) if (claim(`walker.${index}.${slot}`)) return true
      return false
    }

    /** Whether this copy is to load the file once for its tries and copy itself for them, see `handTries`. */
    private triesHere(file: string): boolean {
      if (!hosted || cloned || !plan || plan.wholeOnly.includes(file)) return false
      const index = plan.copiedTries.indexOf(file)
      return index !== -1 && !claimed(`reload.${index}`) && (plan.stoppedTries.includes(file) || claimed(`stopped.${index}`))
    }

    /**
     * Copies this process, which has loaded the file with no mutant on and
     * run nothing of it, for the file's tries, and copies it again each time
     * a copy ends itself for another to take its place. A test a mutant
     * leaves broken ends the process that tries, and a process started
     * afresh loads the file again: freelens's tests take five seconds to
     * load, and its tries stopped 1,735 times that way in a run of `utils`.
     * The copy is what a process that loaded the file is, as a copy for a run
     * of the whole file made once it has loaded is. Returns in the copy, and
     * in this process where no copy could be made.
     */
    private async handTries(): Promise<void> {
      await this.standStill()
      forkLock ??= fs.openSync(paths.config, 'r')
      const index = plan!.copiedTries.indexOf(this.wholeFile!)
      for (let copies = handedAs; ; copies++) {
        // What the wait let run may have started a thread, the end of a read the file began, which a copy would be without.
        if (threadsStarted(this.threadsBeforeLoad)) {
          if (copies > handedAs) cloner!.exit(RECYCLED)
          return
        }
        let pid: number
        try {
          pid = cloner!.fork(forkLock)
        } catch {
          // Nothing of the file has run here, but its clocks stood still for the copies before.
          if (copies > handedAs) cloner!.exit(RECYCLED)
          return
        }
        if (pid === 0) {
          succeeding ||= copies > handedAs
          handedAs = copies
          triesCopied = true
          // Its own threads, the one that made it among them, and none it was made without: a thread started while the file loaded keeps it from being made.
          startedAtCopy = startedNow()
          this.startedAtLoad = startedAtCopy
          Object.defineProperty(process, 'pid', { value: cloner!.pid(), writable: true, enumerable: true, configurable: true })
          // The file is timed from when it would have begun loading in a process that loaded it for this copy's tries.
          this.fileStart += Math.round(preciseNow() - frozenAt)
          return
        }
        const ended = cloner!.host(pid, HOST_STUCK_MS)
        copies += madeBy(pid)
        // Another worker's copy of the file may have started a child process or a thread meanwhile.
        if (ended === RECYCLED && claimed(`reload.${index}`)) cloner!.exit(RECYCLED)
        if (ended === RECYCLED && copies < MAX_COPIES) continue
        if (ended === RECYCLED) emit({ type: 'cap', file: this.wholeFile, copies, by: 'tries' })
        // The process that handed this one the file is told what it would have been told by a copy that loaded it.
        if (ended === 0 || ended === RECYCLED) cloner!.exit(0)
        if (ended === RELOAD) cloner!.exit(RECYCLED)
        const tried = triedBy(pid)
        if (tried[0] !== -1) trying(tried)
        process.kill(process.pid, 'SIGKILL')
      }
    }

    /**
     * Ends a copy made for the tries of a loaded file once its tests have
     * started a child process or a thread, which reads the machine's clock:
     * this copy's clocks stood still for the copies before it, and the two
     * disagree by as long, which no run of the suite sees. What was said
     * before the start stands: a child process is seen as it starts, so the
     * test's attempts before the one that started it are said, and that one
     * is not; a thread is seen only once a test is over, and nothing of that
     * test is said. The rest of the round's tries of the file are made by
     * processes that load it themselves, and its later rounds make every run
     * of it in a copy made before it loads.
     */
    private async withdrawTries(sayEarlier: boolean): Promise<never> {
      trying(-1)
      const active = this.active
      // The mutants it had taken go back to the workers still on the file, whole: unlike where a copy stops for its
      // memory (`handBack`), what it found of the test under way may go unsaid.
      const taken = [...this.admitted].map(([id, run]) => ({ id, run }))
      if (active) taken.push({ id: active.test.id, run: active.run })
      for (const { id, run } of taken) if (run.mode === 'planned') fs.rmSync(path.join(paths.claims, `${id}.${run.chunkIndex}`), { force: true })
      // A record with no unmutated run in it would read as a test that has had its turn.
      if (active && sayEarlier && active.run.attempt !== 'baseline') {
        active.run.settled = true
        active.run.stop = 'clock'
        this.finishActive()
      }
      claim(`reload.${plan!.copiedTries.indexOf(this.wholeFile!)}`)
      emit({ type: 'early', file: this.wholeFile, site: -1, clock: true })
      return cloner!.exit((await inTime(this.standStill())) ? RELOAD : 1)
    }

    /** In a copy made for the tries of a loaded file, ends it where its tests have started what reads the machine's clock, see `withdrawTries`. */
    private async heedStarts(threads: boolean): Promise<void> {
      if (starts !== startedAtCopy!.starts) await this.withdrawTries(true)
      if (threads && startedSince(startedAtCopy!)) await this.withdrawTries(false)
    }

    async importFile(filepath: string, source: unknown): Promise<unknown> {
      if (this.away || this.idle) return
      return super.importFile(filepath, source)
    }

    async onBeforeCollect(paths: (string | { filepath: string })[]): Promise<unknown> {
      this.fileStart = realNow()
      loadRound()
      const file = typeof paths[0] === 'string' ? paths[0] : paths[0]?.filepath
      if (cloner && !hosted && !cloned && !watching && plan?.handed.includes(file)) {
        // Nothing to copy itself for; it tells Vitest the file had no tests, as after a copy.
        if (this.spent(file)) {
          exitGuard ??= process.exit
          this.away = true
          this.keepToItself()
          return super.onBeforeCollect?.(paths)
        }
        if (await this.handOver(file)) return super.onBeforeCollect?.(paths)
      }
      loaded = false
      this.idle = false
      this.measuring = false
      this.wholeFile = file
      this.startedAtLoad = addon ? startedNow() : undefined
      const jobs = plan?.whole[file] ?? []
      if (this.spent(file)) {
        this.idle = true
        this.template = false
        this.loadStart = realNow()
        return super.onBeforeCollect?.(paths)
      }
      // Before anything of the file runs here, loading it included.
      if (plan?.quiet) await alone(plan.together?.includes(file) ? file : '')
      else if (plan?.exclusive.includes(file)) await alone(file)
      const plain = jobs.find((job) => job.plain && this.open(job) && claim(`whole.${job.id}`))
      this.hostsTries = !plain && this.triesHere(file)
      this.forRuns = false
      let settled: boolean | undefined
      if (plain) {
        // The two halves of a pair are to start at once, and one held back would not meet the other.
        if (!plain.pair) this.takeRoom(file)
        if (plain.pair) this.pairMet = await meetOther(plain, jobs)
        this.begin(plain, true)
      } else if (cloner && !watching && (jobs.length > 0 || this.hostsTries) && (settled = await calm(workerResources, ['Timeout', 'Immediate']))) {
          // Nothing of the project has run in this process yet, so a copy of
        // it is what a new worker would be at this point.
        for (const job of jobs) {
          if (job.plain || !job.early || job.loading || !this.open(job) || !claim(`whole.${job.id}`)) continue
          if (await this.clone(job, true)) {
            this.begin(job, true)
            this.loadStart = realNow()
            return super.onBeforeCollect?.(paths)
          }
        }
        // The other jobs are for mutants whose code does not run while the
        // file loads, or does once their module begins its own code. A copy
        // made once it has loaded, or as that module begins, is for them what
        // a run that had the mutant on all along would be at that point. Until
        // then no mutant is on and no probe runs. A run another worker of the
        // file has claimed is made there; with every one claimed, a load here
        // would make no copy.
        this.forRuns = jobs.some((job) => !job.plain && (!job.early || job.loading) && this.open(job) && !claimed(`whole.${job.id}`))
        this.template = this.forRuns || this.hostsTries
        if (this.template) {
          this.takeRoom(file)
          // Loaded for its tries alone, it loads as a process that tries without copying itself does, with no copy as a module begins.
          this.waiting = this.forRuns ? jobs.filter((job) => !job.plain && job.loading && this.open(job)) : []
          this.unpaused = false
          this.fit = undefined
          this.threadsBeforeLoad = await threadsOnceThePoolRuns()
          this.threaded = false
          // A copy made while loading is made on the spot, and the count of
          // calls under way that says it may be has to be whole by then.
          if (this.waiting.length > 0) await this.standStill()
          // Loaded for its tries alone, the file is probed as it loads, as by a process that tries without copying itself:
          // what the probes find there is what the main process learns of the mutants whose code runs while it loads.
          if (this.forRuns) turn(NO_MUTANT)
          // Node opens its end of the standard streams when they are first
          // used. A file that logs while it loads would look as if it had
          // opened a pipe; these exist in every copy either way.
          void process.stdout
          void process.stderr
          this.heldBeforeLoad = activeResources()
          this.requestsBeforeLoad = addon?.requests() ?? 0
          this.openBeforeLoad = openDescriptors()
          this.keepToItself()
          loadTimers.length = 0
          timerHook.enable()
          if (this.waiting.length > 0) runtime.m = (first, end) => this.copyWhileLoading(first, end)
          this.loadStart = realNow()
          return super.onBeforeCollect?.(paths)
        }
      } else {
        // A control that checks a copy against a worker says nothing here, but
        // where no process is copied a calm run is made only here: untaken, a
        // file that fails by itself is never found to, and a mutant only its
        // failing hook's tests reach reads as survived. Where copies are made,
        // a file gets a worker or two, which would spend them on calm runs.
        const job = jobs.find((job) => (!job.control || (job.calm && !addon)) && this.open(job) && claim(`whole.${job.id}`))
        if (job) {
          this.takeRoom(file)
          this.begin(job, true)
        }
      }
      this.idle = !this.whole && file !== undefined && plan?.wholeOnly.includes(file) === true
      // A round in which the file's workers made none of its runs ends with
      // nothing learnt, and three such end the run: what kept each from them
      // is otherwise written nowhere.
      if (this.idle && jobs.length > 0) {
        emit({
          type: 'idle',
          file,
          settled,
          jobs: jobs.map((job) => ({
            id: job.id,
            mutant: job.mutant,
            control: job.control === true,
            open: this.open(job),
            taken: claimed(`whole.${job.id}`),
          })),
        })
      }
      if (!this.idle && !this.whole) this.takeRoom(file)
      watch()
      workerResources = activeResources()
      this.loadStart = realNow()
      return super.onBeforeCollect?.(paths)
    }

    /**
     * Waits for the room this process is to take as it runs the file itself,
     * see `roomFor`. A copy made for a run of the file has had it found.
     */
    private takeRoom(file: string): void {
      if (!cloner || !plan || cloned) return
      forkLock ??= fs.openSync(paths.config, 'r')
      // The worker's size at the end of a test misses the peak within it: four
      // started workers of a tailwindcss file each reserved 3.37 GB, grew past
      // 3.7 GB together and left a 16 GB runner thrashing, while a copy of it
      // had been seen to hold 3.96 GB.
      const room = roomFor(file, plan.rss[file] ?? 0)
      const asked = preciseNow()
      cloner.room(forkLock, room)
      const waited = preciseNow() - asked
      this.roomTaken = true
      // What the file takes is timed from here: the wait is no part of it, and
      // a longer time for the file would give its runs more before they time out.
      this.fileStart += waited
      if (waited >= 100) emit({ type: 'room', file, need: room.need, ms: waited })
    }

    /**
     * Takes room again for a process that made copies, which then hold what
     * it would have gone on to, where it goes on to run the file's tests
     * itself. Made where its clocks still stand still for the copies.
     */
    private retakeRoom(): void {
      if (!this.roomTaken) this.takeRoom(this.wholeFile!)
    }

    /** Whether this worker gives the tests of the file their unmutated run, see `RoundPlan.probe`. */
    private probes(file: string): boolean {
      return plan !== undefined && file in plan.probe && (!plan.measure.includes(file) || this.measuring)
    }

    private untakenHere(testId: string): boolean {
      if (this.full.has(testId)) return false
      if (untaken(testId)) return true
      this.full.add(testId)
      return false
    }

    private open(job: WholeJob): boolean {
      if (job.control || job.trial !== undefined) return true
      const state = readState(job.mutant)
      // A run asked for by name is made whatever a test has since written of the mutant.
      if (job.confirm === true || job.quiet === true) return true
      return (state === MUTANT_PENDING || state === MUTANT_STALLED) && !fs.existsSync(failedMark(job.mutant))
    }

    /**
     * Copies this process for one whole-file run and, in the process that
     * was copied, waits for the copy to end. Returns whether this is the copy.
     * The job is claimed: one not copied names its mutant, or the main
     * process takes the claim with no word for a copy that ended without a
     * verdict, and makes the run in a worker started for it.
     */
    private async clone(job: WholeJob, beforeLoad: boolean): Promise<boolean> {
      await this.standStill()
      // What the wait for the main process let run may have reached the
      // mutant's code since it was looked at, and a copy from here would
      // have had it off for that.
      if (!beforeLoad && job.trial === undefined && (job.again ?? [job.site]).some((site) => runtime.h[site] === 1)) {
        emit({ type: 'early', file: this.wholeFile, site: job.site, mutant: job.mutant })
        return false
      }
      // So may it have started a thread, the end of a read the file began.
      if (!beforeLoad && threadsStarted(this.threadsBeforeLoad)) {
        // A test's one run is no run of the main process's plan, and its mutant would withdraw one that is.
        emit({ type: 'early', file: this.wholeFile, site: -1, held: [...activeResources()], threads: true, ...(job.trial === undefined ? { mutant: job.mutant } : {}) })
        // A test that was to have its one run in such a copy has had its turn, as where the file shares what it holds.
        if (job.trial !== undefined) untold(job, this.wholeFile!)
        this.threaded = true
        return false
      }
      return this.copy(job, beforeLoad ? 'copied before load' : 'copied after load')
    }

    /**
     * Ends this copy, which runs a test file, for another to take its place.
     * A worker Vitest started ends on the spot, and its channel with it. This
     * one's channel is the one the process it was copied from goes on using:
     * ended with half a message sent, what a test printed for one, it left
     * the main process waiting for the other half and the file never over,
     * which is how runs of jotai on a macOS runner came to no end.
     */
    private async giveWay(): Promise<never> {
      return cloner!.exit((await inTime(this.standStill())) ? RECYCLED : 1)
    }

    /** Leaves nothing under way between this process and the main one, so that a copy can be made. */
    private async standStill(): Promise<void> {
      // An answer still on its way to this process would go to the copy.
      await quiet()
      // Calls made before the count began are not in it. Answers mostly come
      // in the order of the calls, so one more call and its answer leave
      // few of those outstanding, and counting again leaves none of its own.
      await (this.workerState as { rpc?: { getCountOfFailedTests?: () => Promise<number> } }).rpc?.getCountOfFailedTests?.()
      // Getting back here from a wait gives what was queued meanwhile its
      // turn first, and Vitest sends what a test printed from just such a
      // queue. So the last look is made here, with nothing between it and
      // the copy.
      do await quiet()
      while (calls > 0 || unanswered.size > 0)
    }

    /**
     * Vitest has the runner tell the main process what it collects and how
     * each task goes. The run of a copy, or of a process that loads a file
     * only to be copied, is nobody's business but this tool's, and a file's
     * thousands of tests are a long message to have under way.
     */
    private keepToItself(): void {
      const self = this as unknown as Record<string, unknown>
      const inherited = Object.getPrototypeOf(this) as Record<string, ((...args: unknown[]) => unknown) | undefined>
      for (const name of ['onTaskUpdate', 'onCollectStart', 'onCollected']) {
        if (Object.hasOwn(self, name)) self[name] = (...args: unknown[]) => inherited[name]?.apply(this, args)
      }
    }

    /**
     * The copying itself, which nothing may interrupt: see `standStill`. In the
     * process that was copied this waits for the copy to end. Returns whether
     * this is the copy.
     */
    private copy(job: WholeJob, by: CopiedBy): boolean {
      forkLock ??= fs.openSync(paths.config, 'r')
      const room = roomFor(this.wholeFile!, job.fileRss)
      const asked = preciseNow()
      // Made or not, what this process was to take on is no longer kept for it.
      this.roomTaken = false
      noteRanOut(false)
      let pid: number
      try {
        pid = lostForGood(by, this.wholeFile!) ? -1 : cloner!.fork(forkLock, room)
      } catch {
        pid = -1
      }
      if (pid === -1) {
        // No copy could be made, or none of this kind is to be; a worker started for the job makes the run.
        emit({ type: 'plain', file: this.wholeFile, mutant: job.mutant })
        return false
      }
      if (pid === 0) {
        cloned = true
        cloner!.watchAs(false)
        this.wholeBy = by
        startedAtCopy = startedNow()
        // Node read the process id when it started, which was in the process
        // this is a copy of; a signal the tests send themselves must not go there.
        Object.defineProperty(process, 'pid', { value: cloner!.pid(), writable: true, enumerable: true, configurable: true })
        this.keepToItself()
        return true
      }
      // This process waits without touching the channel to the main
      // process, which the copy uses in its place. A copy that turns its
      // event loop and never ends stops itself by the clock, and one that
      // waits is stopped by it, see `turned` and `supervise` in the addon.
      const copiedAt = preciseNow()
      const ended = cloner!.supervise(pid, STUCK_MS, job.control || job.calm ? 0 : residentLimitOf(job))
      // It may have waited for another process of the file; once two copies
      // have, the main process makes the file's runs one after another, see `runsInLine`.
      if (cloner!.polled()) emit({ type: 'polling', file: this.wholeFile })
      // Only a run that went to its end: one stopped for its memory is made
      // again alone, and one stopped as a loop held what no other run will.
      // So did one that timed out: on element-plus a copy whose mutant
      // looped for 12 s held 3.76 GB where no other held 0.5 GB, and every
      // later process for the file waited for room for that much.
      // Nor a copy that checks a lead or is a trial made before its test, which
      // runs one test of the file from wherever it was made: taken for a run of
      // the file, those of immer's `base.js` that went through the tests before
      // theirs held 346 MB where its runs held 127 MB, and sent 316 of its runs to started workers.
      if (ended === cloner!.Ended.Done && !ranOutThere() && !job.checksLead && !(job.trial !== undefined && job.before !== undefined)) {
        noteHeld(this.wholeFile!, cloner!.heldPeak())
        emit({ type: 'held', file: this.wholeFile, bytes: cloner!.heldPeak() })
      }
      if (copiedAt - asked >= 100) emit({ type: 'room', file: this.wholeFile, mutant: job.mutant, need: room.need, ms: copiedAt - asked })
      if (job.trial !== undefined) {
        if (ended !== cloner!.Ended.Done) untold(job, this.wholeFile!)
      } else if (job.calm) {
        // A copy that did not get to its end has shown nothing of the file either way.
      } else if (job.control) {
        // A copy that says nothing of the file unmutated says nothing of it with a mutant either.
        if (ended !== cloner!.Ended.Done) emit({ type: 'control', file: this.wholeFile, verdict: 'failed', by })
      } else if (ended === cloner!.Ended.Blocked) {
        const state = readState(job.mutant)
        if (state === MUTANT_PENDING || state === MUTANT_STALLED) writeState(job.mutant, MUTANT_TIMEOUT)
        const test = stoppedIn()
        emit({
          type: 'whole',
          file: this.wholeFile,
          mutant: job.mutant,
          verdict: 'timeout',
          ...(test ? { test, tests: [test] } : {}),
          knew: (job.witnesses?.length ?? 0) > 0,
          alone: job.exclusive || job.quiet,
          quiet: job.quiet,
          by,
          ms: preciseNow() - copiedAt,
        })
      } else if (ended === cloner!.Ended.Memory) {
        // The suite sets no limit on memory: a run that holds this much and
        // then ends passes there. It is made again alone, with the machine's memory to hold.
        emit({ type: 'plain', file: this.wholeFile, mutant: job.mutant, memory: true })
      } else if (ended === cloner!.Ended.Lost) {
        // The copy ended without a verdict, by this process's hand or its
        // own. Whatever it was, a worker started for the job alone decides.
        const lost = cloner!.lostHow()
        // Counted where the main process counts it too, from this record: what one counted and the other did not would
        // have this process refuse copies the main process goes on planning, each run put off a round.
        if (lost.startsWith('signal ')) fs.appendFileSync(lostPath(by, this.wholeFile!), '\0')
        emit({ type: 'plain', file: this.wholeFile, mutant: job.mutant, by, lost, ms: preciseNow() - copiedAt })
      }
      return false
    }

    /**
     * Starts the time a run of a whole file has by the clock over, at each
     * point where the run is seen to move on. A limit on the run as a whole
     * is not one the suite has: thirty tests that each wait a second under a
     * limit of five pass, and would be over it. What is left between two such
     * points is what Vitest gives no limit, loading the file or a fixture's
     * teardown, or hooks, every `beforeEach` of a test for one, each under a
     * limit of its own but not seen apart here. The body of a test that has a limit
     * is timed only while it keeps the event loop from turning, see
     * `heartbeat`: otherwise Vitest ends it.
     */
    private clockOn(): void {
      if (this.whole) wallDeadline[0] = realNow() + this.wholeClockMs
    }

    /** Runs a test's body in a run of a whole file, where the clock counts only while Vitest's limit cannot end it. */
    private async runWholeBody(test: TaskLike, fn: () => unknown): Promise<void> {
      const limited = deadline((test as { timeout?: number }).timeout ?? this.config.testTimeout) > 0
      if (limited && this.wholeBodies++ === 0) wallDeadline[1] = this.wholeClockMs
      try {
        await fn()
      } finally {
        if (limited && --this.wholeBodies === 0) wallDeadline[1] = 0
        if (hungWatch?.on) {
          this.hungTest = undefined
          hungLimits.clear()
          addon!.quietArm(false)
        }
        this.clockOn()
      }
    }

    /** The limits on a stretch of a run of a whole file, for what is running now. */
    private limitWhole(): void {
      const minimum = maximum(this.floorMs, this.hookFloorMs)
      const floor = minimum && minimum + LOOP_FIRST_MS
      limitStretch(maximum(this.wholeBase, floor), floor)
    }

    /**
     * Runs the file's tests on with no mutant on, to copy this process
     * before the first test that reached each job's mutant: a process with
     * the mutant on would have gone through the same steps up to there,
     * the mutant's code not having run, and the copy saves the tests before.
     */
    private walk(jobs: WholeJob[]): void {
      // What ran while the file loaded is noted now. What the tests reach
      // from here on is not code that runs while it loads, and noted as such
      // it sent immich's runs of those mutants to copies made before loading.
      drainStaticHits()
      this.walked = true
      walking = true
      // The walk runs the tests as they are, with no mutant on and no limit of this tool's.
      runtime.l = Infinity
      this.template = false
      this.walking = new Map()
      for (const job of jobs) this.walking.set(job.before!, [...(this.walking.get(job.before!) ?? []), job])
      this.walkIgnore = jobs[0].ignore
      this.walkWrites = writes
      workerResources = this.heldBeforeLoad
      // What the tests before set off is put off in the copies, as a timer set while the file loaded is.
      timerHook.enable()
    }

    /**
     * Copies this process for the jobs to be made before the test, without
     * a pause: an `await` here lets a chain of promises an earlier test left
     * behind run ahead of the test, where the suite has it run later. Not
     * where an earlier test failed or changed the file system, or anything
     * is open or under way that was not before loading. Returns whether
     * this is a copy, and where it is not, whether a copy was refused here.
     */
    private copyBefore(jobs: WholeJob[]): 'copy' | 'refused' | 'walker' {
      const why = this.unfitBefore(() => threadsStarted(this.threadsBeforeLoad))
      if (why) {
        // What an earlier test failed or wrote stays for the tests after it,
        // and so does a thread, as a pool's do; a call or a file under way,
        // often Vitest's own reading of the file's snapshots as its suite
        // begins, is over by a later test.
        const lasting = why === 'failed' || why === 'wrote' || why === 'threads'
        const held = why === 'held' ? [...activeResources()] : undefined
        // For the whole file where it lasts: a run refused here is not made
        // this round, and with each refused in turn, the runs of actual's
        // `main.test.ts`, one process at a time, went three rounds without
        // a verdict and the run gave up on six files.
        if (lasting) {
          emit({ type: 'walk', file: this.wholeFile, why })
          this.walking = new Map()
        } else {
          for (const job of jobs) emit({ type: 'walk', file: this.wholeFile, mutant: job.mutant, why, held })
        }
        return 'refused'
      }
      freeze()
      for (const job of jobs) {
        // A lead's mutant is on for its test alone, whatever ran before it.
        if (job.trial === undefined && runtime.h[job.site] === 1) {
          emit({ type: 'walk', file: this.wholeFile, mutant: job.mutant, why: 'ran' })
          continue
        }
        if (!this.open(job) || !claim(`whole.${job.id}`)) continue
        if (this.copy(job, 'copied before a test')) {
          thaw()
          // The loops of the tests before are not the run's to count.
          runtime.n = 0
          this.walking = undefined
          timerHook.disable()
          this.begin(job, false)
          return 'copy'
        }
      }
      // With no test left to copy before, the tests that follow are skipped,
      // but for this one where it is the run with no mutant on for leads.
      if (this.walking && (this.walking.size > 0 || jobs.some((job) => job.checksLead))) this.retakeRoom()
      thaw()
      return 'walker'
    }

    /**
     * Why a copy of this process made before the test about to run would not
     * be what a process that ran the tests before it is at that point, if it
     * would not: an earlier test failed or changed the file system, or
     * something is open or under way that was not before loading, or a
     * thread has started (`threaded`).
     */
    private unfitBefore(threaded: () => boolean): string | undefined {
      const open = openDescriptors()
      return this.walkFailed
        ? 'failed'
        : writes !== this.walkWrites
          ? 'wrote'
          : calls > 0 || unanswered.size > 0
            ? 'calls'
            : open === undefined || this.openBeforeLoad === undefined || [...open].some((fd) => !this.openBeforeLoad!.has(fd))
              ? 'descriptors'
              : threaded()
                ? 'threads'
                : // A close under way finishes in this process and never in the
                // copy, which keeps the descriptor and is told nothing: in immer
                // Vitest's reading of a file's snapshots left one under way for
                // the whole file, in every file that has snapshots.
                exceeds(new Map([...activeResources()].filter(([kind]) => kind !== 'Immediate' && kind !== 'Timeout' && kind !== 'CloseReq')), this.heldBeforeLoad)
                ? 'held'
                : undefined
    }

    /**
     * Copies this process, which has run the tests before this one and
     * driven none, for the test's tries, and copies it again each time a copy
     * ends itself for another to take its place while the test has tries
     * left. A process cannot run the test twice, so each copy has one try of
     * it that counts, and a copy that went on from where the file loaded ran
     * every test before it again first: in a round of freelens's `utils`, 353
     * such copies spent 3,672 s of a processor on the tests before their
     * one try and 530 s on the tries. Each copy is what such a copy is as
     * it comes to the test, its clocks and the timers the tests before set
     * put off for the copies before it, as in a copy made for a loaded
     * file's tries. Without a pause, for the reason `copyBefore` gives.
     * Returns in the copy, and here where no copy is made.
     */
    private anchor(test: TaskLike): void {
      const file = this.wholeFile!
      const index = plan!.copiedTries.indexOf(file)
      // The threads of a copy are its own: those of the process that loaded the file are no measure.
      const why = this.unfitBefore(() => startedSince(startedAtCopy!))
      if (why) {
        // The file's processes go on as they would have, each running the tests before its first one itself.
        claim(`unanchored.${index}`)
        emit({ type: 'anchor', file, test: test.id, why, held: why === 'held' ? [...activeResources()] : undefined })
        this.stopAnchoring()
        return
      }
      forkLock ??= fs.openSync(paths.config, 'r')
      const ranMs = preciseNow() - this.testsFrom
      const first = handedAs
      freeze()
      for (let copies = first; ; copies++) {
        let pid: number
        try {
          pid = cloner!.fork(forkLock)
        } catch {
          // This process is still what each copy was as it was made, and goes on as one.
          succeeding ||= copies > first
          handedAs = copies
          this.fileStart += Math.round(preciseNow() - frozenAt)
          if (copies > first) emit({ type: 'anchor', file, test: test.id, copies: copies - first, ms: ranMs })
          break
        }
        if (pid === 0) {
          succeeding ||= copies > first
          handedAs = copies
          startedAtCopy = startedNow()
          this.startedAtLoad = startedAtCopy
          Object.defineProperty(process, 'pid', { value: cloner!.pid(), writable: true, enumerable: true, configurable: true })
          this.fileStart += Math.round(preciseNow() - frozenAt)
          this.testsFrom = preciseNow()
          break
        }
        const ended = cloner!.host(pid, HOST_STUCK_MS)
        copies += madeBy(pid)
        // Past the test's tries, the next copy goes on from where the file loaded, as one would have without this.
        if (ended === RECYCLED && copies < MAX_COPIES && untaken(test.id) && !claimed(`reload.${index}`)) continue
        emit({ type: 'anchor', file, test: test.id, copies: copies - first + 1, ms: ranMs, ...(ended === RECYCLED && copies >= MAX_COPIES ? { cap: true } : {}) })
        // Counted with the copies of the process this one was copied from, the file's copies in the round stay within `MAX_COPIES`.
        if (copies > first) fs.writeFileSync(madePath(process.pid), String(copies - first))
        // The process this one was copied from is told what it would have been told by the last copy.
        if (ended === 0 || ended === RECYCLED || ended === RELOAD) cloner!.exit(ended)
        const tried = triedBy(pid)
        if (tried[0] !== -1) trying(tried)
        process.kill(process.pid, 'SIGKILL')
      }
      thaw()
      this.stopAnchoring()
    }

    /** Ends `anchoring`: this process goes on as a copy for the file's tries does. */
    private stopAnchoring(): void {
      if (!this.anchoring) return
      this.anchoring = false
      walking = false
      timerHook.disable()
      watch()
    }

    /**
     * Makes the copies for the jobs whose mutants are in the module now
     * beginning its own code, the one with sites `first` to `end`, and for
     * those planned for its begin (`WholeJob.from`). Nothing is
     * awaited here: a pause would let what the modules before it queued run
     * ahead of its code, which no run of the suite does, and a copy made
     * without one goes on from the same queue. Only where nothing this
     * process holds could be shared with a copy, as after loading. A timer
     * set since is put off, in each copy and then here, by as long as the
     * copies took: otherwise it is due sooner in each copy made later, and
     * here it would go off part-way through loading, in a process that may
     * yet be copied once the file has loaded.
     */
    private copyWhileLoading(first: number, end: number): void {
      if (this.waiting.length === 0) return
      // A job planned for an earlier module's begin is copied there, unless
      // its own module begins first.
      const due = this.waiting.filter((job) => (job.site >= first && job.site < end) || job.from === first)
      this.waiting = this.waiting.filter((job) => !due.includes(job))
      const held = activeResources()
      const shared = this.sharedWhileLoading(held)
      const fit = this.fit
      if (!shared) this.fit = { site: first, ms: realNow() - this.loadStart }
      if (due.length === 0) return
      // What the process holds refuses every job here; a site that ran, as a
      // function of the module called through an import cycle does before it
      // begins, only the jobs of that module, each planned here for its own.
      const planned = (job: WholeJob) => job.from === first && job.module !== undefined && (job.site < first || job.site >= end)
      const refused = shared ? due : due.filter((job) => runtime.h.subarray(...(planned(job) ? job.module! : [first, end])).includes(1))
      if (refused.length > 0) {
        // The jobs are left for the next round, which makes them at the last
        // module's begin that was fit for a copy, or before the file loads
        // where there was none or a job planned for such a begin was refused.
        const from = shared !== undefined && refused.some((job) => job.from !== undefined)
        const mutants = shared ? [] : refused.filter((job) => job.from !== undefined).map((job) => job.mutant)
        if (!this.unpaused || from || mutants.length > 0) {
          emit({
            type: 'loading',
            file: this.wholeFile,
            why: shared ?? 'ran',
            held: shared === 'held' ? [...held] : undefined,
            ms: realNow() - this.loadStart,
            ...(fit ? { fit: fit.site, fitMs: fit.ms } : {}),
            ...(from ? { from } : {}),
            ...(mutants.length > 0 ? { mutants } : {}),
          })
        }
        this.unpaused = true
        if (refused.length === due.length) return
      }
      const stoppedAt = preciseNow()
      for (const job of due) {
        if (refused.includes(job)) continue
        if (!this.open(job) || !claim(`whole.${job.id}`)) continue
        if (this.copy(job, 'copied while loading')) {
          if (job.site < first || job.site >= end) this.wholeFrom = first
          stoodStill(preciseNow() - stoppedAt)
          runtime.m = undefined
          this.waiting = []
          this.template = false
          timerHook.disable()
          workerResources = this.heldBeforeLoad
          this.begin(job, true)
          return
        }
      }
      stoodStill(preciseNow() - stoppedAt)
    }

    /**
     * What this process holds, while the file loads, that a copy made now
     * would share with it or be without, if anything: a call to the main
     * process unanswered, or a descriptor, a thread or a request it did not
     * have before loading.
     */
    private sharedWhileLoading(held: Map<string, number>): string | undefined {
      const open = openDescriptors()
      return calls > 0 || unanswered.size > 0
        ? 'calls'
        : open === undefined || this.openBeforeLoad === undefined || [...open].some((fd) => !this.openBeforeLoad!.has(fd))
          ? 'descriptors'
          : threadsStarted(this.threadsBeforeLoad)
            ? 'threads'
            : // A callback queued with `setImmediate` is due at the next turn
            // of the loop whatever the clock says, in each copy as in the
            // run of the suite; a timer is put off, in `copyWhileLoading`.
            exceeds(new Map([...held].filter(([kind]) => kind !== 'Immediate' && kind !== 'Timeout')), this.heldBeforeLoad)
            ? 'held'
            : undefined
    }

    /** Turns the job's mutant on for the rest of the file's run. */
    private begin(job: WholeJob, beforeLoad: boolean): void {
      this.whole = job
      this.wholeTests = []
      this.wholeWaits = new Set(job.witnesses)
      this.wholeOverran = 0
      this.wholeOverrun = []
      this.wholeBegan.clear()
      this.wholeSpent = {}
      this.wholeOutside = false
      this.wholeStartedAt = preciseNow()
      // A mutant that is only to be on for one test comes on at that test.
      turn(job.control || job.trial !== undefined ? NO_MUTANT : job.mutant)
      runtime.d = 0
      // A module the file has not loaded yet makes the value as it loads, with the mutant on.
      if (!beforeLoad) for (const site of job.again ?? []) for (const remake of runtime.e[site] ?? []) remake()
      this.trialOver = false
      this.trialSaid = false
      this.trialRanOut = false
      // The loops of the whole file share one count, with room for those
      // that run while it loads.
      if (beforeLoad) runtime.n = 0
      runtime.t = false
      runtime.l = job.fileLoops * config.loopFactor + config.loopSlack
      heartbeat()
      beatMutant[0] = job.mutant
      beatMutant[1] = 1
      noteTest()
      // No stretch of the run can take longer than the whole file does. A
      // mutant that blocked a worker before gets the plain limit: blocking
      // twice is what a timeout is.
      const file = { baselineMs: job.fileMs }
      // Nor sooner than the suite's own limit could end what is running, a
      // hook until the first test: a mutant that kept a test busy for 4 s
      // where the project gives a test 60 s passes the suite, and was
      // reported as a timeout.
      this.wholeBase = job.stalled ? limitMs(file) : hardLimitMs(file)
      this.hookFloorMs = 0
      this.floorMs = deadline(this.config.hookTimeout)
      this.limitWhole()
      heartbeat()
      this.wholeClockMs = hardLimitMs(file) + Math.max(deadline(this.config.testTimeout), deadline(this.config.hookTimeout))
      this.wholeBodies = 0
      wallDeadline[1] = 0
      this.clockOn()
      residentLimit[0] = cloned || job.control || job.calm ? 0 : residentLimitOf(job)
      // A count of iterations says a loop is long, not that it does not
      // end: a mutant can send a loop over a few million elements that it
      // is through with in milliseconds, and the suite passes. Here, where
      // the verdict is made, a loop past its count goes on until it has
      // also kept the process busy without a pause for longer than any
      // loop of the file is likely to.
      const busyMs = Math.min(beat[1], Math.max(1000, job.fileMs * 2))
      runtime.x = (() => {
        const stored = this.hookContext.getStore()
        // Async descendants retain their store after the hook has settled.
        const hook = stored?.active && stored.job === this.whole ? stored : undefined
        const floor = hook?.timeout ?? this.floorMs
        const elapsed = hook ? preciseNow() - hook.clock : realNow() - stretch[0]
        if (cpuMs() - (hook?.cpu ?? beat[0]) < maximum(busyMs, floor) || elapsed < floor || (hook && !hook.exceeded())) {
          runtime.l += config.loopSlack
          return
        }
        return this.loopLimit()
      }) as () => never
    }

    async onCollected(files: TaskLike[]): Promise<unknown> {
      this.tasks = new Map()
      forEachTask(files, (task) => {
        if (task.type === 'test') this.tasks.set(task.id, task)
      })
      if (this.away) return super.onCollected?.(files)
      // As collected, not as run: a process that leaves the file before its
      // end, as one a mutant left broken does, writes nothing at the end. Not
      // where a mutant has been on, which can change what the file has, nor
      // where none of its tests will run: an idle process wrote an empty order.
      for (const file of files) {
        if (plan?.suite[file.file.filepath] || switchedOn || this.idle || this.whole) continue
        const tests: string[] = []
        forEachTask([file], (task) => {
          if (task.type === 'test' && (task.mode === 'run' || task.mode === 'queued')) tests.push(task.id)
        })
        emit({ type: 'order', file: file.file.filepath, tests })
        this.suiteFiles.add(file.file.filepath)
      }
      // How long the file took to load here, for reading where a run's time went: `bench/spent.ts`.
      // A copy made while the file loaded has its loading from the process it was copied from.
      // An idle process loaded nothing, and its few milliseconds would pass for a load of the file where `planPhase` weighs a started worker against copies.
      if (this.wholeBy !== 'copied while loading' && !this.idle) emit({ type: 'loaded', file: this.wholeFile, ms: realNow() - this.loadStart, template: this.template, whole: this.whole !== undefined })
      if (this.template) {
        runtime.m = undefined
        // Jobs whose modules did not begin while the file loaded.
        const unbegun = this.waiting.filter((job) => this.open(job))
        this.waiting = []
        const told = new Set<number>()
        // Before anything is awaited: what the loop runs meanwhile is what
        // copies made from here start from.
        freeze()
        // A file, a socket, a child process or a watcher the file left open
        // while loading would be shared by every copy made from here, and a
        // thread it started would be in none; such a file's runs are all made
        // from copies taken before it loads. So is a timer set since the
        // timers were put off, which is not.
        const open = openDescriptors()
        const threaded = threadsStarted(this.threadsBeforeLoad)
        const opened = !open || !this.openBeforeLoad || [...open].some((fd) => !this.openBeforeLoad!.has(fd)) || threaded
        const settled = !opened && (await calm(this.heldBeforeLoad, ['Timeout']))
        timerHook.disable()
        const putOff = new Set(frozen.map(([timer]) => timer))
        const timed = loadTimers.some((timer) => !timer._destroyed && !putOff.has(timer))
        const shares = !settled || timed
        // A request under way, and a descriptor open for it, is over by a
        // later test, before which `copyBefore` makes copies once nothing is;
        // a thread or a timer the file started is not, nor a descriptor with no
        // request on it, as a server's or a log file's, which every walk of the
        // file would find open again and give up on a round later.
        const settles = shares && !threaded && !timed && (addon?.requests() ?? 0) > this.requestsBeforeLoad
        // Not by a process that loads the file for its tries alone, which goes on with them itself: said, it would send every later run of the file to a copy made before loading.
        if (shares && this.forRuns) emit({ type: 'early', file: this.wholeFile, site: -1, held: [...activeResources()], ...(threaded ? { threads: true } : {}), ...(settles ? { settles: true } : {}) })
        // Nor can they be made from here then, and their next round makes them before the file loads.
        if (shares && unbegun.length > 0 && !this.unpaused) emit({ type: 'loading', file: this.wholeFile, why: 'unbegun' })
        // No copy is made of a process that holds something open: a test that was to have its one run in one has had its turn.
        // Not one to be copied before the file loads, which another worker of the file may still make,
        // nor a lead's to be copied before a later test where what is held settles, as a run of the file is below:
        // told so, the lead of each test of `warmup.test.ts` in the basic fixture went to runs of the file.
        for (const job of shares ? (plan?.whole[this.wholeFile!] ?? []) : []) {
          if (job.trial !== undefined && !job.early && !(settles && job.before !== undefined) && claim(`whole.${job.id}`)) untold(job, this.wholeFile!)
        }
        let copied = false
        // Tests that run at once leave no point between two of them where
        // the earlier ones are through and the later not begun.
        let concurrent = false
        forEachTask(files, (task) => {
          if ((task as { concurrent?: boolean }).concurrent) concurrent = true
        })
        if (concurrent && (plan?.whole[this.wholeFile!] ?? []).some((job) => job.before !== undefined)) emit({ type: 'walk', file: this.wholeFile, why: 'concurrent' })
        for (const job of shares ? [] : (plan?.whole[this.wholeFile!] ?? [])) {
          if (job.plain || (job.early && !job.loading) || !this.open(job)) continue
          // The mutant's code did run while this process loaded the file, so
          // a copy from here would have had it off for that: the job is left
          // for a copy made before loading.
          // A binding that is to be made again was read while this process
          // loaded the file, after all: what read it had the value made with
          // the mutant off.
          const read = job.again ? job.again.find((site) => runtime.h[site] === 1) : job.trial === undefined && runtime.h[job.site] === 1 ? job.site : undefined
          if (read !== undefined) {
            if (!told.has(read)) emit({ type: 'early', file: this.wholeFile, site: read })
            told.add(read)
            continue
          }
          // A lead's copy is checked against this process's own run of its test,
          // which tests that run at once leave no point before: the next round
          // has the copy go through the tests before it itself.
          if (job.before !== undefined && (!concurrent || job.trial !== undefined)) continue
          if (!claim(`whole.${job.id}`)) continue
          if (await this.clone(job, false)) {
            thaw()
            this.begin(job, false)
            return super.onCollected?.(files)
          }
          // The jobs left are as open as before, for the next round, which makes them before the file loads.
          if (this.threaded) break
          copied = true
        }
        let ahead =
          (shares && !settles) || concurrent
            ? []
            : (plan?.whole[this.wholeFile!] ?? []).filter(
                (job) =>
                  job.before !== undefined &&
                  !job.plain &&
                  (job.trial !== undefined || (!told.has(job.site) && runtime.h[job.site] !== 1)) &&
                  this.open(job) &&
                  !claimed(`whole.${job.id}`),
              )
        // Trials of leads are made by as many processes as the round gave them, and the others go on to the file's tries:
        // where every process that came to a file with a trial open made trials, round 2 of es-toolkit `array` made 9
        // of the 52 tries it made without trials, and 48 waited for round 3.
        if (ahead.length > 0 && ahead.every((job) => job.checksLead) && !this.walkerHere(this.wholeFile!)) ahead = []
        // Where the tests are run here, on to the copies before a test or as a worker the file's tries can have.
        if (ahead.length > 0 || (!copied && plan && !plan.wholeOnly.includes(this.wholeFile!))) this.retakeRoom()
        if (this.hostsTries && ahead.length === 0 && !copied && !shares) await this.handTries()
        thaw()
        turn(-1)
        if (ahead.length > 0) {
          this.walk(ahead)
          return super.onCollected?.(files)
        }
        // Every worker a file is given takes it as a template while a run
        // asked for by name is open, whoever has claimed it. One left with
        // no job is, with no mutant on so far, a worker the file's tries
        // can have: ending the file here left them to a round of their own,
        // 76 s of rea's `ExecFileOutput.ts`.
        if (!copied && plan && !plan.wholeOnly.includes(this.wholeFile!)) {
          this.template = false
          // A copy that is to copy itself has no thread of its own until it is done with that, see `anchoring` below.
          if (!triesCopied) watch()
          workerResources = this.heldBeforeLoad
        } else {
          forEachTask(files, (task) => {
            if (task.mode === 'run' || task.mode === 'queued') task.mode = 'skip'
          })
          return super.onCollected?.(files)
        }
      }
      if (this.whole) return super.onCollected?.(files)
      const file = this.wholeFile!
      if (plan?.measure.includes(file)) {
        this.measuring = claim(`measure.${plan.measure.indexOf(file)}`)
        // The workers that try run the file as they would in any other round.
        if (!this.measuring && !plan.replay.includes(file)) replayFiles.delete(file)
      }
      drainStaticHits()
      // Said now, not only with the file's end: a worker of the first round
      // replaced before that, for its memory, left the file with no record of
      // what runs while it loads, and every run of four files of immich went
      // to a copy made before loading, 466 loads of a file.
      if (!plan) emit({ type: 'statics', file, sites: marked(staticHits) })
      loaded = true
      // One global holds the active mutant, so tests cannot interleave.
      forEachTask(files, (task) => {
        task.concurrent = false
      })
      for (const file of files) {
        if (plan && !replayFiles.has(file.file.filepath)) {
          // Tests no worker drives this round are skipped before any hook
          // runs, and with them every suite left without a test to run.
          skipUnplanned(file)
        } else if (plan && !this.probes(file.file.filepath)) {
          // A replayed file runs as in a normal run up to the last test
          // anyone drives; nothing after it is needed.
          let last: TaskLike | undefined
          this.ahead = []
          this.through = false
          this.full.clear()
          forEachTask([file], (task) => {
            if (task.type === 'test' && plan!.tests[task.id]) {
              last = task
              this.ahead.push(task.id)
            }
          })
          let reached = last === undefined
          forEachTask([file], (task) => {
            if (task.type !== 'test') return
            if (reached) task.mode = 'skip'
            if (task === last) reached = true
          })
        }
      }
      if (triesCopied) {
        // Which tests a process cannot run twice is known once a process of the round has found one, see `settle`.
        this.anchoring =
          plan !== undefined &&
          replayFiles.has(file) &&
          !this.probes(file) &&
          !claimed(`unanchored.${plan.copiedTries.indexOf(file)}`) &&
          this.ahead.some((id) => claimed(`once.${id}`))
        if (this.anchoring) {
          walking = true
          this.walkWrites = writes
          // What the tests before set off is put off in the copies, as a timer set while the file loaded is.
          timerHook.enable()
        } else watch()
      }
      this.testsFrom = preciseNow()
      return super.onCollected?.(files)
    }

    async onBeforeRunSuite(suite: TaskLike): Promise<void> {
      this.releaseAfterEach()
      await this.turnAfterLeft()
      this.finishActive()
      this.leftUntried()
      this.clockOn()
      await super.onBeforeRunSuite?.(suite)
    }

    async onAfterRunSuite(suite: TaskLike): Promise<void> {
      this.releaseAfterEach()
      this.clockOn()
      keepSnapshotFiles(this.workerState)
      await super.onAfterRunSuite?.(suite)
    }

    /** The `afterEach` hooks put aside for the try that ends a test's loop, see `holdAfterEach`. */
    private heldAfterEach: { hooks: unknown[]; held: unknown[] }[] = []

    /**
     * A test's tries end with one more that skips itself before its
     * `beforeEach`, since Vitest reads how many there are before the first.
     * From Vitest 3.2 on that try still runs `afterEach`, which then undoes
     * what no `beforeEach` did: a temporary directory of `tmp` removed a
     * second time never says it is done, and each test of renovate's
     * `execute-post-upgrade-commands.spec.ts` waited out the ten seconds its
     * hook may take. So the hooks are put aside for that try.
     */
    private holdAfterEach(test: TaskLike): void {
      // Up the chain as Vitest goes, to the file, whose own `suite` is unset.
      for (let suite: SuiteLike | undefined = test.suite ?? test.file; suite; suite = suite.filepath === undefined ? suite.suite ?? suite.file : undefined) {
        const hooks = vitest.getHooks(suite)?.afterEach
        if (hooks?.length) this.heldAfterEach.push({ hooks, held: hooks.splice(0) })
      }
    }

    /** Puts back what `holdAfterEach` put aside, before any other test or suite can run its hooks. */
    private releaseAfterEach(): void {
      for (const { hooks, held } of this.heldAfterEach.splice(0)) hooks.push(...held)
    }

    async onBeforeRunTask(test: TaskLike): Promise<void> {
      this.releaseAfterEach()
      await this.turnAfterLeft()
      await super.onBeforeRunTask?.(test)
      if (this.walking) {
        const jobs = this.walking.get(test.id)
        this.walking.delete(test.id)
        const made = jobs ? this.copyBefore(jobs) : undefined
        if (made !== 'copy') {
          // A test whose leads this process was to copy itself for is run here
          // with no mutant on: the copies are of this process as it came to
          // the test, and their failing counts only where this run passes.
          if (made === 'walker' && jobs!.some((job) => job.checksLead) && !this.walkIgnore.includes(test.id)) {
            this.controlling = test.id
            return
          }
          // Nothing is left to copy for once the last such test is reached.
          if (this.walking.size === 0 || this.walkIgnore.includes(test.id)) test.mode = 'skip'
          return
        }
      }
      if (this.whole) {
        noteTest(test.id)
        this.floorMs = deadline((test as { timeout?: number }).timeout ?? this.config.testTimeout)
        this.limitWhole()
        this.clockOn()
        heartbeat()
        // The first failure settles it.
        const over = this.whole.trial !== undefined ? this.trialOver : this.wholeSettled()
        if (over || this.whole.ignore.includes(test.id)) test.mode = 'skip'
        else if (this.whole.trial === undefined) this.wholeBegan.set(test.id, [preciseNow(), ...(addon?.spent() ?? [])])
        return
      }
      this.leftUntried()
      this.writeEnds()
      if (test.mode !== 'run' && test.mode !== 'queued') return
      this.seen.push(test.id)
      const suiteLike = this.suiteFiles.has(test.file.filepath) && !switchedOn && !this.offSuite
      this.offSuite = true
      if (plan?.ignore.includes(test.id) && plan.pristine.includes(test.file.filepath) && plan.probe[test.file.filepath]?.length === 0 && this.probes(test.file.filepath)) {
        test.mode = 'skip'
        this.ignored++
        return
      }
      if (this.anchoring && !this.through && claimed(`once.${test.id}`) && this.untakenHere(test.id)) this.anchor(test)
      const run = this.through ? undefined : this.admit(test)
      if (run?.mode === 'probe' && suiteLike) {
        this.suiteStarts.set(test.id, { test, run })
        this.offSuite = false
      }
      if (run) {
        this.stopAnchoring()
        if (!this.drove && plan && replays(test.file.filepath)) run.replayMs = preciseNow() - this.testsFrom
        this.drove = true
      }
      if (!run) {
        if (!replays(test.file.filepath)) test.mode = 'skip'
        // A replayed file runs its tests unmutated only to bring the ones
        // after them to where they would be. Once every test after this one
        // is taken by other workers, that is for nothing: in rea five workers
        // of `ExecFileOutput.test.ts` ran on for 32 s each at the end of a
        // round. A chunk a recycled worker hands back after this is left to
        // the next round.
        else if (plan && !this.probes(test.file.filepath) && (this.through || !this.ahead.slice(this.ahead.indexOf(test.id) + 1).some((id) => this.untakenHere(id)))) {
          this.through = true
          test.mode = 'skip'
        }
        if (test.mode === 'run' || test.mode === 'queued') {
          this.ranPlain.add(test.id)
          if (suiteLike) this.suiteStarts.set(test.id, { test })
          this.offSuite = !suiteLike
        }
        return
      }
      if (unprobedTests.has(test.id)) run.unprobed = true
      this.admitted.set(test.id, run)
      // Vitest reads `repeats` once, before the first run, when the number of
      // mutants to try is still unknown; the loop is ended from
      // `onBeforeTryTask` instead.
      test.repeats = NEVER_ENDING
      test.retry = 0
    }

    /** Decides whether this worker drives the test, and how. */
    private admit(test: TaskLike): TestRun | undefined {
      // A test that is expected to fail, that only passes on a later try
      // or that is asked to run several times cannot be run again and again
      // with one mutant each: what it does on its first run is not what it
      // does on the others. It runs as the project has it, and what it
      // reaches is settled by runs of the whole file.
      if (test.fails || retries(test) > 0 || (test.repeats ?? 0) > 0) {
        this.apart.add(test.id)
        if (!plan) emit({ type: 'test', file: test.file.filepath, id: test.id, name: test.name, mode: 'probe', ...noMutants })
        return undefined
      }
      if (!plan) return newRun('probe')
      if (this.probes(test.file.filepath) && !probed.has(test.id) && claim(test.id)) {
        return newRun('probe')
      }
      if (this.measuring) return undefined
      const planned = plan.tests[test.id]
      if (!planned) return undefined
      if (!planned.mutants) return claim(test.id) ? newRun('probe') : undefined
      const index = claimChunk(test.id, planned, 0)
      if (index === -1) return undefined
      const run = newRun('planned')
      run.planned = planned
      run.queue = planned.mutants
      run.baselineMs = planned.baselineMs
      run.baselineLoops = planned.baselineLoops
      run.repeated = runsTwiceHere(test)
      if (!run.repeated && inDoubt(test.id)) run.attempt = 'repeat'
      this.enterChunk(test.id, run, index)
      return run
    }

    private enterChunk(testId: string, run: TestRun, index: number): void {
      const start = index * run.planned!.chunk
      run.chunkIndex = index
      run.next = Math.max(start, resumeAt(testId, index))
      run.sliceEnd = Math.min(run.queue.length, start + run.planned!.chunk)
    }

    /**
     * Lets the event loop turn once after a try with a mutant, with the
     * mutant off and the try's limit still on. Vitest goes from one try to
     * the next on promises alone, so what the mutant left queued runs on
     * beside the tries that follow, and when it never lets up the event loop
     * does not turn again: nothing settles the file, and with no mutant on
     * nothing would end it. A loop ended from outside after a million turns
     * had queued a million callbacks, which fast-check's tries ran for hours.
     */
    private async letTurn(run: TestRun): Promise<void> {
      turn(-1)
      heartbeat()
      // Whether the try was a cold first one stays as the try set it: a stop
      // here may be the rest of what that try loaded.
      beatMutant[0] = run.mutant
      limitStretch(limitMs(run))
      await new Promise((resolve) => realSetImmediate(resolve))
      limitStretch(0)
    }

    /**
     * Holds a run with no mutant on to a limit once a mutant has been on in
     * this process. A try that passed can leave shared state that makes a
     * later test endless with no mutant on: in vue's `computed.spec.ts` tries
     * left the depth of batched updates below nought, and the next test,
     * run only to bring the one after it to where it would be, went on
     * through its thousand chained computeds for hours with nothing to end
     * it. The limit is the test's own time limit with the allowance a try
     * has over its run, on the processor, and the time limit itself by the
     * clock, which the suite fails the test past: the probes slow such a run
     * down, and the collector's threads add to its processor time. A stop
     * says nothing of any mutant, so it is marked as a cold one is, and the
     * test is run again in a later round.
     */
    private limitUnmutated(test: TaskLike): void {
      const timeoutMs = deadline((test as { timeout?: number }).timeout ?? this.config.testTimeout)
      if (!this.attempted || timeoutMs === 0) return
      heartbeat()
      beatMutant[0] = -1
      beatMutant[1] = 2
      noteTest(test.id)
      limitStretch(timeoutMs * config.timeoutFactor + config.timeoutMs, timeoutMs)
    }

    /**
     * Why the test may not meet here what the suite's run leaves it, or
     * nothing where it does: no mutant has been on in the process, and the
     * tests the suite's run starts before it (`RoundPlan.suite`) are the
     * ones Vitest started here, in that order, each started with nothing of
     * this runner's on it and ended as the suite's run ends it
     * (`RoundPlan.suiteEnds`). Only what is known of the suite's run counts:
     * a test with no recorded end there leaves the run uncounted.
     *
     * Not `lasting` only where the difference is this runner's own and
     * another process need not have it: a mutant was on, or a test before it
     * ran twice here. Any other, found now or missed until later, is lasting,
     * so that what it costs is runs of the whole file, not a verdict or a
     * test left in doubt for good.
     */
    private unclean(test: TaskLike): { why: string; lasting?: true } | undefined {
      if (switchedOn) return { why: 'a mutant was on' }
      const own = this.seen.indexOf(test.id)
      const here = own === -1 ? this.seen : this.seen.slice(0, own)
      const name = (id: string) => this.tasks.get(id)?.name ?? id
      const twice = here.find((id) => this.repeatedHere.has(id))
      if (twice !== undefined) return { why: `"${name(twice)}" ran twice here` }
      const order = plan?.suite[test.file.filepath] ?? []
      const at = order.indexOf(test.id)
      if (at === -1) return { why: `no run of the file as the suite's has come to "${test.name}"`, lasting: true }
      for (const [index, id] of order.slice(0, at).entries()) {
        if (here[index] !== id) {
          return { why: `the suite's run starts "${name(id)}" where this process started ${here[index] === undefined ? 'nothing' : `"${name(here[index])}"`}`, lasting: true }
        }
        if (!this.ranPlain.has(id)) return { why: `"${name(id)}" was driven or skipped by this runner`, lasting: true }
        const suite = plan?.suiteEnds[id]
        if (suite === undefined) return { why: `no end of "${name(id)}" in the suite's run is known`, lasting: true }
        const state = this.tasks.get(id)?.result?.state
        const ended = state === 'todo' ? 'skip' : state
        if (ended !== suite) return { why: `"${name(id)}" ended ${ended ?? 'unfinished'} where the suite's run ends it ${suite}`, lasting: true }
      }
      if (here.length > at) return { why: `"${name(here[at])}" ran before it here, where the suite's run does not start it`, lasting: true }
      return undefined
    }

    /**
     * Records the probe of a test admitted here that never came to a try:
     * an `aroundEach` hook skipped it before calling it, as it does in the
     * suite's run. With no record of the test its file stays one with a test
     * left to probe, and no run of the whole file is ever planned for it.
     */
    private leftUntried(): void {
      for (const [id, run] of this.admitted) {
        const test = this.tasks.get(id)
        if (!test || run.mode !== 'probe') continue
        const state = test.result?.state
        emit({
          type: 'test',
          file: test.file.filepath,
          id,
          name: test.name,
          mode: 'probe',
          ...noMutants,
          baseline: state === 'skip' || state === 'todo' ? 'skip' : 'fail',
          baselineError: state === 'skip' || state === 'todo' ? undefined : firstError(test),
          sole: !plan || plan.sole.includes(test.file.filepath) || plan.exclusive.includes(test.file.filepath),
        })
      }
      this.admitted.clear()
    }

    /**
     * How the tests this process started as the suite's run starts them
     * ended, written once they have: as the next test starts or the file
     * ends, since Vitest 5 leaves a test that skips itself, and every test
     * this runner drives, without `onAfterRunTask`. A probe's end is its
     * run with no mutant on, not what its tries left.
     */
    private writeEnds(): void {
      for (const [id, { test, run }] of this.suiteStarts) {
        const state = run?.baselineState ?? test.result?.state
        const end = state === 'todo' ? 'skip' : state
        if (end === 'pass' || end === 'fail' || end === 'skip') emit({ type: 'end', file: test.file.filepath, test: id, end })
      }
      this.suiteStarts.clear()
    }

    /**
     * Holds a run made to see whether the test can run twice to the limits
     * of the run without the mutant after a try. Its second run can meet
     * what the first used up, a queue it emptied for one, and go on for good
     * where the suite runs the test once; held to nothing, it kept its
     * process, and the round, from ending. So is the first, which a process
     * that tried nothing makes as the suite would: a test can fail to run at
     * all in a second process, as `postage-quota.test.ts` does, and one that
     * waited for good there instead would hold the round the same way. A
     * stop there makes a single failure, which marks nothing alone.
     *
     * Where a failure counts, where the tests before it ran and left it what
     * the suite's run does, what it makes of the test is decided here,
     * before any other thread could claim anything for the test, and the
     * watchdog makes the same of a stop. Where no process may count it, a
     * stop leaves the test's open mutants to runs of their files, as a
     * failure does; elsewhere it says nothing, as a cold one does, and the
     * file is replayed.
     */
    private limitRepeat(test: TaskLike, run: TestRun): void {
      heartbeat()
      beatMutant[0] = -1
      const unclean = replays(test.file.filepath) ? this.unclean(test) : { why: 'the tests before it were skipped' }
      this.repeatedHere.add(test.id)
      this.offSuite = true
      run.unclean = unclean?.why
      run.uncountable = unclean?.lasting
      run.repeatMark = unclean !== undefined ? undefined : plan?.tests[test.id]?.stumbled === true || claimedElsewhere(`stumble.${test.id}`) ? 'once' : 'stumble'
      beatMutant[1] = run.repeatMark === 'once' ? 4 : run.repeatMark === 'stumble' ? 3 : run.uncountable ? 5 : 2
      noteTest(test.id)
      limitStretch(limitMs(run))
      runtime.l = run.baselineLoops * config.loopFactor + config.loopSlack
    }

    /** The try that has just ended, of this test or of any, when it had a mutant on and is not settled, see `letTurn`. */
    private mutantTry(test?: TaskLike): TestRun | undefined {
      const run = this.active && (test === undefined || this.active.test === test) ? this.active.run : undefined
      return run && !run.settled && (run.mutant >= 0 || run.group !== undefined) && (run.attempt === 'mutant' || run.attempt === 'control') ? run : undefined
    }

    /**
     * A test that skips itself in a try leaves Vitest's loop without the
     * hooks after a test, and what comes next finds its try unsettled.
     */
    private async turnAfterLeft(): Promise<void> {
      const ended = this.mutantTry()
      if (ended) await this.letTurn(ended)
    }

    // Vitest 3.0 has no hook that fires after `afterEach`, so the start of the
    // next attempt is the one place, across versions, where the previous
    // attempt is known to be over and its result settled.
    onBeforeTryTask(test: TaskLike, options: TryOptions): unknown {
      // Nothing of the trying of mutants: it clears what the tests reached, which the walk adds up.
      if (this.walking) return super.onBeforeTryTask?.(test, options)
      const ended = !this.whole && options.repeats > 0 ? this.mutantTry(test) : undefined
      if (ended) return this.letTurn(ended).then(() => this.beforeTry(test, options))
      return this.beforeTry(test, options)
    }

    private beforeTry(test: TaskLike, options: TryOptions): unknown {
      if (this.whole) {
        this.clockOn()
        if (this.whole.trial === test.id && this.whole.mutant >= 0) {
          runtime.n = 0
          runtime.t = false
          turn(this.whole.mutant)
          runtime.d = 0
          // A loop ends at the count of the try whose lead this checks, and a
          // stretch without a pause at its limit: held to the file's, yaml's
          // trials of `json-test-suite.ts` counted to 48 million iterations
          // where their tries had stopped at about one million, and took 4 to 9 s each.
          if (this.whole.checksLead) {
            runtime.x = this.loopLimit
            runtime.l = (this.whole.trialLoops ?? 0) * config.loopFactor + config.loopSlack
            limitStretch(limitMs({ baselineMs: this.whole.trialMs ?? 0 }))
          }
        }
        return super.onBeforeTryTask?.(test, options)
      }
      if (triesCopied && starts !== startedAtCopy!.starts) return this.withdrawTries(true)
      if (this.active?.test !== test) this.finishActive()
      if (test.repeats !== NEVER_ENDING) {
        drainStaticHits()
        this.passive = true
        this.passiveApart = this.apart.has(test.id)
        this.limitUnmutated(test)
        return super.onBeforeTryTask?.(test, options)
      }

      let run: TestRun
      if (options.repeats === 0) {
        run = this.admitted.get(test.id)!
        this.admitted.delete(test.id)
        this.active = { test, run }
        drainStaticHits()
        if (run.mode === 'probe') {
          runtime.n = 0
          runtime.l = Infinity
          run.attempts = 1
          run.startedAt = preciseNow()
          run.drawsBefore = draws()
          if (run.unprobed) turn(NO_MUTANT)
          this.limitUnmutated(test)
          return super.onBeforeTryTask?.(test, options)
        }
      } else {
        run = this.active!.run
        this.settle(test, run)
      }

      if (run.attempt === 'mutant') {
        const next = this.nextTry(run)
        run.group = next.length > 1 ? next : undefined
        run.mutant = next.length > 1 ? GROUPED : (next[0] ?? -1)
        const exhausted = next.length === 0
        if (!exhausted && heldAtFirstTry?.pid !== process.pid) heldAtFirstTry = { pid: process.pid, heap: process.memoryUsage().heapUsed, rss: process.memoryUsage.rss() }
        const recycle =
          this.tainted || (!exhausted && run.attempts > 0 && run.attempts % 8 === 0 && memoryExceeded())
        if (exhausted || recycle) {
          // The test's record goes out here, before its hooks after: a thread it started is looked for first.
          if (triesCopied && startedSince(startedAtCopy!)) return this.withdrawTries(false)
          run.stop = this.tainted ? 'tainted' : recycle ? 'memory' : 'done'
          // From here the round's next processes for the file copy themselves for its tries, see `RoundPlan.stoppedTries`.
          const copiable = this.tainted && plan ? plan.copiedTries.indexOf(test.file.filepath) : -1
          if (copiable !== -1) claim(`stopped.${copiable}`)
          if (recycle && !exhausted && run.mode === 'planned') {
            // Hands the rest of the chunk back, from the first mutant not tried,
            // so another worker still running this file can pick it up this
            // round. With groups that may lie before the one just drawn: a
            // member passed over for a group, or one waiting to be tried alone.
            const start = run.chunkIndex * run.planned!.chunk
            const untried = [...next, ...run.held, ...run.alone].map((mutant) => run.queue.indexOf(mutant, start)).filter((at) => at !== -1)
            handBack(test.id, run.chunkIndex, Math.min(run.next, ...untried))
            run.next = run.sliceEnd
          }
          this.finishActive()
          // Re-running tests thousands of times in one process accumulates
          // whatever each run leaks. The main process plans what is left for
          // a fresh worker.
          if (recycle) {
            if (hosted && !cloned) return this.giveWay()
            process.kill(process.pid, 'SIGKILL')
          }
          this.holdAfterEach(test)
          test.context.skip()
        }
      }
      run.attempts++

      // Vitest 3 neither resets a failed state between repeats nor drops the
      // errors each killed mutant leaves behind, and clears mocks once per
      // test rather than once per attempt.
      test.result!.state = 'run'
      test.result!.errors = undefined
      if (vitest.major < 5) this.clearMocks()
      const result = super.onBeforeTryTask?.(test, options)
      // Vitest starts each repeat with the count of assertions of the global
      // `expect` reset but not that of the test's own, from its context. It
      // is reached only once the test has made it: asking the context for it
      // would make it, and Vitest would then check it in place of the global one.
      vitest.ownExpect(test)?.setState(UNASSERTED)
      run.settled = false
      runtime.n = 0
      runtime.t = false
      if (run.attempt === 'baseline') {
        run.startedAt = preciseNow()
        run.drawsBefore = draws()
        run.reached = undefined
        turn(NO_MUTANT)
        this.limitUnmutated(test)
      }
      if (run.attempt === 'repeat') {
        turn(NO_MUTANT)
        this.limitRepeat(test, run)
      }
      // The run without the mutant that follows a failure with it can meet
      // what the mutant left behind: a graph of dependencies that was built
      // wrong and now takes a billion steps to walk. With no mutant on
      // nothing would end that, and a worker that is silent for a minute
      // is given up on by Vitest without being stopped.
      if (run.attempt === 'control') {
        // What the probes see here is thrown away, and with them on the
        // test ran out of its time.
        if (run.unprobed) turn(NO_MUTANT)
        if (run.group) trying(run.group)
        heartbeat()
        beatMutant[0] = run.mutant
        beatMutant[1] = 0
        limitStretch(limitMs(run))
        runtime.l = run.baselineLoops * config.loopFactor + config.loopSlack
      }
      if (run.attempt === 'mutant') {
        heartbeat()
        beatMutant[0] = run.mutant
        beatMutant[1] = run.mode === 'planned' && run.attempts === 1 && !replays(test.file.filepath) ? 2 : 0
        noteTest(test.id)
        // CPU time does not stretch on a busy machine the way wall time does,
        // so one stretch without yielding ends at the plain limit. That only
        // hands the mutant to a whole-file run, which gives it the most a run
        // may take before it calls it a timeout.
        limitStretch(limitMs(run))
        runtime.l = run.baselineLoops * config.loopFactor + config.loopSlack
        trying(run.group ?? run.mutant)
        turn(run.group ? NO_MUTANT : run.mutant, run.group)
        if (run.group) run.groups++
        this.attempted = true
      }
      return result
    }

    /** Whether the test may still try the mutant. */
    private openTo(testId: string, run: TestRun): (mutant: number) => boolean {
      const released = run.planned?.released
      // A released mutant another test stopped its worker on in this round is
      // not tried again: it could stop this one too.
      return (mutant) => {
        const state = readState(mutant)
        return (state === MUTANT_PENDING || (state !== MUTANT_STALLED && released?.includes(mutant) === true)) && !fs.existsSync(taintedMark(testId, mutant))
      }
    }

    /**
     * The mutants this worker is to try next for the test, pending or
     * released to it (`PlannedTest.released`): one, or with `tryGroup` a
     * group of up to that many, or none.
     */
    private nextTry(run: TestRun): number[] {
      if (run.nonRepeatable || run.needsReplay || run.baselineRetry) return []
      // Checked per mutant: one test with many slow mutants would otherwise
      // keep its worker for as long as they take.
      if (!plan && this.trialMs + preciseNow() - run.startedAt - run.baselineMs > TRIAL_BUDGET_MS) return []
      const open = this.openTo(this.active!.test.id, run)
      while (run.alone.length > 0) {
        const mutant = run.alone.shift()!
        if (open(mutant)) return [mutant]
      }
      const first = this.nextMutant(run, open, true)
      if (first === -1) return []
      if (!this.groups(run) || this.solo(first)) return [first]
      // Of the next few in the queue, those that fit: the queue is in turns
      // by function, see `interleave`, and the rest wait for the next group.
      const group = [first]
      const sites = [mutantSite[first]]
      const passed: number[] = []
      for (let looked = 0; group.length < config.tryGroup && looked < config.tryGroup * 4; looked++) {
        const next = this.nextMutant(run, open, false)
        if (next === -1) break
        if (!this.solo(next) && fits(tree, mutantSite[next], sites)) {
          group.push(next)
          sites.push(mutantSite[next])
        } else passed.push(next)
      }
      run.held.unshift(...passed)
      return group
    }

    /**
     * The next mutant of the test's queue that `open` lets through, those
     * passed over for a group first, or -1; with `more`, from the test's next chunk once this
     * one is through.
     */
    private nextMutant(run: TestRun, open: (mutant: number) => boolean, more: boolean): number {
      while (run.held.length > 0) {
        const mutant = run.held.shift()!
        if (open(mutant)) return mutant
      }
      for (;;) {
        while (run.next < run.sliceEnd) {
          const candidate = run.queue[run.next++]
          if (open(candidate)) return candidate
        }
        if (!more || run.mode !== 'planned') return -1
        const index = claimChunk(this.active!.test.id, run.planned!, run.chunkIndex + 1)
        if (index === -1) return -1
        this.enterChunk(this.active!.test.id, run, index)
      }
    }

    /**
     * Whether the test's tries may have several mutants on: not in a round
     * that settles failures, whose mutants are there for failing, nor for a
     * test that draws from `Math.random`, which can pass by chance with a
     * member on where it fails with it alone, nor for one `groupable` leaves
     * out. A planned test has that from the plan.
     */
    private groups(run: TestRun): boolean {
      if (config.tryGroup <= 1 || plan?.settling === true || run.drew === true) return false
      return run.planned ? run.planned.single !== true : groupable({ sites: run.sites.length, loops: run.baselineLoops })
    }

    /** Whether the mutant is to be tried alone, see `ungroup`. */
    private solo(mutant: number): boolean {
      return solo.has(mutant) || fs.existsSync(soloMark(mutant))
    }

    async runTask(test: TaskLike): Promise<void> {
      const fn = vitest.getFn(test)
      if (!fn) throw new Error('Test function is not found')
      if (this.whole) {
        // The walk's runs are the tests as they are, and only copied from.
        this.hungTest = hungWatch?.on && !this.walking && endsHung(test) ? test : undefined
        // A lead's test is held to the limits its try had, as its loops are:
        // of 137 trials on CI that waited out Vitest's limit, five seconds or
        // more, 118 checked a try that this runner had ended for waiting on
        // nothing that could settle it.
        const whole = this.whole
        if (whole.checksLead && whole.trial === test.id && whole.mutant >= 0) {
          return this.runWholeBody(test, () => this.limitedTry(fn, { baselineMs: whole.trialMs ?? 0 }))
        }
        return this.runWholeBody(test, fn)
      }
      const run = this.active?.test === test ? this.active.run : undefined
      if (!run || run.attempt === 'baseline') {
        await fn()
        return
      }
      return this.limitedTry(fn, run)
    }

    /**
     * Runs a test's body with a mutant on, the run without it that follows
     * a failure with it, or a run made to see whether the test can run
     * twice, within the limits of a try: a run still at it when they are up,
     * or waiting on nothing that could settle it, is ended and marked as
     * timed out.
     */
    private async limitedTry(fn: () => unknown, run: { baselineMs: number; timeoutCause?: TestRun['timeoutCause'] }): Promise<void> {
      // The run without the mutant that follows a failure with it is held
      // to the same limits as the run with it: it meets what the mutant
      // left behind, which can be a promise nothing will settle, and the
      // test's own time limit, half a minute in some projects, is a long
      // time to find that out.
      // A mutant can leave the test awaiting something that never happens.
      // The abandoned promise stays pending; the control run that follows
      // shows whether it did any harm. A test that is still computing when
      // the time is up is only slow, typically because the machine is busy,
      // so it gets more time, up to a hard limit.
      let timer: ReturnType<typeof setTimeout> | undefined
      const softMs = limitMs(run)
      const deadline = preciseNow() + hardLimitMs(run)
      const limit = new Promise<never>((_, reject) => {
        let lastCpu = cpuMs()
        const check = () => {
          const cpu = cpuMs()
          const busy = cpu - lastCpu > 0.05 * WINDOW_MS
          lastCpu = cpu
          if (busy && preciseNow() < deadline) {
            timer = realSetTimeout(check, WINDOW_MS)
            return
          }
          runtime.t = true
          run.timeoutCause = 'timer'
          reject(new Error('[vitant] mutant run timed out'))
        }
        timer = realSetTimeout(() => {
          lastCpu = cpuMs()
          timer = realSetTimeout(check, WINDOW_MS)
        }, Math.max(0, softMs - WINDOW_MS))
      })
      // A test waiting on what nothing is left to settle, with fake timers on
      // a tick nobody gives, is ended at once by `endHung`, which looks as
      // the event loop is about to wait. A timer that looked every 100 ms
      // woke the loop, and each wake had Node fire the test's own timers up
      // to 1 ms early: hono's logger test, timing a sleep of a second, read
      // `999ms`, which the suite's runs seldom do.
      // Without the addon's watch, on Windows or with `--no-clone`, a try waits
      // for its limit: a verdict the suite agrees with comes before speed,
      // which is judged on Linux.
      let watched: typeof hungTry
      const idle = new Promise<never>((_, reject) => {
        if (!hungWatch?.on || hungTry) return
        const end = () => {
          runtime.t = true
          run.timeoutCause = 'idle'
          reject(new Error('[vitant] mutant run timed out'))
        }
        watched = hungTry = { limits: new Set([timer as unknown as Pending]), taking: true, end }
        addon!.quietArm(true)
      })
      try {
        // Vitest sets the timer of the test's own limit within the call.
        const body = fn()
        if (watched) watched.taking = false
        await Promise.race([body, limit, idle])
      } catch (error) {
        throw plainError(error)
      } finally {
        realClearTimeout(timer)
        if (watched) {
          watched.taking = false
          if (hungTry === watched) hungTry = undefined
          if (!hungTry && hungLimits.size === 0) addon!.quietArm(false)
        }
      }
    }

    // Cleanup hooks run unmutated so a mutant cannot keep them from restoring
    // shared state.
    onTaskFinished(test: TaskLike): unknown {
      if (this.whole || this.walking) return super.onTaskFinished?.(test)
      turn(-1)
      limitStretch(0)
      // What only the cleanup hooks reach is not something a mutant run of
      // the test could reach either.
      const run = this.active?.test === test ? this.active.run : undefined
      if (run?.attempt === 'baseline' && !run.settled) run.reached = drainCoverage()
      return super.onTaskFinished?.(test)
    }

    // Vitest 5 resets the state before the next `onBeforeTryTask`, so there the
    // outcome has to be read here.
    onAfterRetryTask(test: TaskLike, options: TryOptions): unknown {
      this.clockOn()
      if (this.active?.test === test) {
        this.active.run.failed = test.result?.state === 'fail'
        this.active.run.errorsSeen = test.result?.errors?.length ?? 0
        if (this.active.run.failed) this.active.run.lastError = firstError(test)
      }
      return super.onAfterRetryTask?.(test, options)
    }

    async onAfterRunTask(test: TaskLike): Promise<void> {
      await super.onAfterRunTask?.(test)
      if (this.walking) {
        if (test.result?.state === 'fail') this.walkFailed = true
        if (this.controlling === test.id) {
          this.controlling = undefined
          // No test before it had failed, or no copy would have been made: an error nothing handled is this test's.
          emit({ type: 'apart', file: test.file.filepath, test: test.id, verdict: test.result?.state === 'pass' && !this.walkFailed ? 'passed' : 'failed' })
        }
        return
      }
      if (this.anchoring && test.result?.state === 'fail') this.walkFailed = true
      if (!this.whole) {
        const driven = this.active?.test === test
        // Threads are listed only after a test this process drives: after every test they would cost more than the copies save.
        if (triesCopied) await this.heedStarts(driven)
        // A test Vitest leaves after a failed try is not tried again.
        const ended = this.mutantTry(test)
        if (ended) await this.letTurn(ended)
        this.finishActive()
        // What the hooks after the last attempt reached is no more static
        // than what those after the first did.
        if (driven) forgetHits()
      }
      if (!this.whole) return
      // Listing the threads after every test would cost more than the copies save, so a thread waits for the end.
      if (cloned && stood > 0 && (starts !== startedAtCopy!.starts || (test.id === this.whole.trial && startedSince(startedAtCopy!)))) await this.withdraw()
      noteTest()
      this.floorMs = deadline(this.config.hookTimeout)
      this.limitWhole()
      this.clockOn()
      heartbeat()
      if (this.whole.trial !== undefined) {
        // A loop this runner ended is a failure whatever the test made of the
        // error, as in a test trying a mutant, and not Vitest's limit.
        const failed = test.result?.state === 'fail' || runtime.t
        if (test.id === this.whole.trial) {
          turn(NO_MUTANT)
          const mutant = this.whole.mutant
          const overran = failed && !runtime.t && /^Test timed out in \d+ms/.test(firstError(test) ?? '')
          this.trialRanOut = runtime.t || overran
          if (mutant < 0) emit({ type: 'apart', file: test.file.filepath, test: test.id, verdict: failed ? 'failed' : 'passed' })
          else {
            emit({
              type: 'test',
              file: test.file.filepath,
              id: test.id,
              name: test.name,
              mode: 'planned',
              ...noMutants,
              attempts: 1,
              copied: true,
              sole: !plan || plan.sole.includes(test.file.filepath) || plan.exclusive.includes(test.file.filepath),
              overran,
              killed: failed ? [mutant] : [],
              survived: failed ? [] : [mutant],
            })
          }
          this.trialOver = true
          this.trialSaid = true
        } else if (failed) {
          // A test before it failed with no mutant on: this copy is not the run the test has in the file.
          this.trialOver = true
        }
        if (this.trialOver && cloned) await this.leave()
        return
      }
      this.wholeWaits.delete(test.id)
      const overran = test.result?.state === 'fail' && !runtime.t && /^Test timed out in \d+ms/.test(firstError(test) ?? '')
      this.noteSpent(test, overran)
      // A plain run never gets past a loop this runner ended, though the
      // test caught the error and passed.
      if (test.result?.state === 'fail' || (runtime.t && this.wholeFailure === undefined)) {
        if (!this.wholeFailure) this.wholeTest = test.id
        this.wholeTests.push(test.id)
        this.wholeFailure ??= runtime.t || overran ? 'timeout' : 'failed'
        if (overran) {
          this.wholeOverran++
          this.wholeOverrun.push(test.id)
        }
        // A plain run goes on past a test that ran out of Vitest's time, and
        // without the witness after it that failure waits for a run made with
        // nothing else running, one at a time: in jotai fifty mutants that
        // way, five seconds each. A plain run never gets past a loop this
        // runner ended, and once a second test has waited out its time the
        // tests that follow may each do the same.
        if (runtime.t || this.wholeOverran >= 2) this.wholeWaits.clear()
      }
      // Nobody waits for the rest of a copy's run.
      if (cloned && this.wholeSettled()) await this.leave()
    }

    /**
     * Keeps what a test of the run spent where it ran out of Vitest's time
     * for it, or took a tenth of that or more: the run of the file that
     * passes with the same mutant is to show it spending about as much, see
     * `slowOnly` in `src/run.ts`. Every test would make the records of a file
     * with thousands of them as long as its runs are many.
     */
    private noteSpent(test: TaskLike, overran: boolean): void {
      const began = this.wholeBegan.get(test.id)
      this.wholeBegan.delete(test.id)
      if (!began) return
      const wall = preciseNow() - began[0]
      // Vitest takes 0 for no limit.
      const limit = (test as { timeout?: number }).timeout ?? this.config.testTimeout
      if (!overran && !(limit > 0 && wall >= limit / 10)) return
      // Tests that run at once share the process, and each one's stretch holds the others' time.
      const now = began.length === 3 && !test.concurrent ? addon?.spent() : undefined
      this.wholeSpent[test.id] = [wall, ...(now ? [now[0] - began[1], now[1] - began[2]] : [])].map(Math.round)
    }

    /** The run's mutant made nothing the original would not have: the run was the one without it, see `Runtime.d`. */
    private inert(): boolean {
      return this.whole !== undefined && this.whole.mutant >= 0 && !this.whole.control && runtime.d === 0
    }

    private spentFields(): { spent?: Record<string, number[]>; overran?: string[]; outward?: boolean; inert?: boolean } {
      return {
        ...(this.inert() ? { inert: true } : {}),
        // Counted wherever the addon is, as `countStarts` is: a run made with
        // nothing else running, in a worker started for it with V8's threads,
        // left out, made every file whose runs it settles one that other runs
        // could reach, and tailwindcss's `canonicalize-candidates.test.ts`
        // went one run at a time for a test only slow beside other runs.
        ...(addon ? { outward: writes > 0 || starts > 0 } : {}),
        ...(Object.keys(this.wholeSpent).length > 0 ? { spent: this.wholeSpent } : {}),
        ...(this.wholeOverrun.length > 0 ? { overran: this.wholeOverrun } : {}),
        ...(this.wholeOutside ? { outside: true } : {}),
      }
    }

    /**
     * Whether the run has said what it can. A failure in a test that had
     * failed with the mutant while trying it settles the mutant, and so the
     * run ends there. A failure in any other test settles nothing by itself,
     * so the run does not end at it while such a test is still to come: it
     * goes on as a plain run would, which does not stop at a failure either,
     * and that test failing too is worth more than the same failure once
     * more. A loop this runner ended, or a second test that ran out of its
     * time, ends the run.
     */
    private wholeSettled(): boolean {
      if (!this.wholeFailure) return false
      // Not at once in a run made with nothing else running either: its failure counts only in the test of another failure.
      if (this.wholeWaits.size === 0) return true
      return this.wholeTests.some((id) => this.whole!.witnesses?.includes(id))
    }

    /**
     * Ends a copy: no answer is half read, which would leave the other half
     * to the next copy, and its verdict is written.
     */
    private async leave(): Promise<never> {
      // An error nothing handled may be on its way with an answer; the
      // verdict is read once nothing is.
      await quiet()
      if (stood > 0 && startedSince(startedAtCopy!)) return this.withdraw()
      if (this.wholeFailure === 'timeout' || this.trialRanOut) noteRanOut(true)
      if (this.whole!.trial !== undefined) {
        if (!this.trialSaid) untold(this.whole!, this.wholeFile!)
        cloner!.done()
        return cloner!.exit(0)
      }
      if (this.whole!.calm) {
        emit({ type: 'calm', file: this.wholeFile, verdict: this.wholeFailure ? 'failed' : 'passed', tests: this.wholeTests, ms: preciseNow() - this.wholeStartedAt, together: plan?.together?.includes(this.wholeFile!) === true })
        cloner!.done()
        return cloner!.exit(0)
      }
      if (this.whole!.control) {
        emit({ type: 'control', file: this.wholeFile, verdict: this.wholeFailure ? 'failed' : 'passed', test: this.wholeTest, by: this.wholeBy })
        cloner!.done()
        return cloner!.exit(0)
      }
      if (this.wholeFailure && !this.inert()) markFailed(this.whole!.mutant)
      // A copy starts its counts at nought, so these are what the run itself
      // cost, the pages it wrote of those it shares with its parent included.
      const usage = cloned ? process.resourceUsage() : undefined
      emit({
        type: 'whole',
        file: this.wholeFile,
        mutant: this.whole!.mutant,
        verdict: this.wholeFailure ?? 'passed',
        test: this.wholeTest,
        tests: this.wholeTests,
        knew: (this.whole!.witnesses?.length ?? 0) > 0,
        alone: this.whole!.exclusive || this.whole!.quiet,
        quiet: this.whole!.quiet,
        by: this.wholeBy,
        ...(this.wholeFrom !== undefined ? { from: this.wholeFrom } : {}),
        ms: preciseNow() - this.wholeStartedAt,
        ...this.spentFields(),
        ...(usage ? { faults: usage.minorPageFault, userMs: usage.userCPUTime / 1000, systemMs: usage.systemCPUTime / 1000 } : {}),
      })
      cloner!.done()
      return cloner!.exit(0)
    }

    /**
     * Ends a copy whose clocks stood still, once its tests have started
     * something that reads the machine's clock, without a verdict: the two
     * clocks disagree by as long as it stood, which no run of the suite
     * sees. From then on the file's runs are made in copies made before it
     * loads, which never stand still.
     */
    private async withdraw(): Promise<never> {
      await quiet()
      emit({ type: 'early', file: this.wholeFile, site: -1, clock: true, mutant: this.whole!.mutant })
      if (!this.trialSaid) untold(this.whole!, this.wholeFile!)
      cloner!.done()
      return cloner!.exit(0)
    }

    /**
     * Says that the file's tests started something that reads the machine's
     * clock, so that none of its runs is made in a copy whose clocks stood
     * still: a copy made once the file has loaded, or while it loads, after
     * others. Every run of the file then reads one clock, as the suite does.
     */
    private noteStarted(): void {
      // A copy for a loaded file's tries says so as it withdraws, see `heedStarts`.
      if (cloned || triesCopied || this.startedAtLoad === undefined || !startedSince(this.startedAtLoad)) return
      emit({ type: 'early', file: this.wholeFile, site: -1, clock: true })
    }

    /**
     * Vitest 3.2 runs the teardown of a fixture scoped to the worker after
     * the file, and fails the run where it throws: a mutant the teardown's
     * assertion sees fails the suite with every test passing. A copy ends
     * before that, and a worker started for the run has said its verdict, so
     * a run of a whole file runs them itself, once. From Vitest 4 such a
     * teardown failing fails nothing.
     */
    onCleanupWorkerContext(listener: () => unknown): void {
      let ran: Promise<unknown> | undefined
      const once = () => (ran ??= Promise.resolve().then(listener))
      this.workerCleanups.push(once)
      super.onCleanupWorkerContext?.(once)
    }

    async onAfterRunFiles(files: TaskLike[]): Promise<unknown> {
      if (this.away) return super.onAfterRunFiles?.(files)
      try {
        return await this.afterRunFiles(files)
      } finally {
        // Vitest would go on to tell the main process the file is through,
        // which the process this was copied from does.
        // An answer that never comes must not keep the file from ending:
        // ended as one that failed, this copy takes the worker with it.
        if (hosted && !cloned) cloner!.exit((await inTime(quiet())) ? 0 : 1)
      }
    }

    private async afterRunFiles(files: TaskLike[]): Promise<unknown> {
      // The file's tests and hooks are through, which is all another run of it could meet.
      release()
      this.noteStarted()
      if (this.whole) {
        // With the mutant still on, as the suite has it.
        if (vitest.major === 3) {
          for (const cleanup of this.workerCleanups.splice(0)) {
            try {
              await cleanup()
            } catch {
              this.wholeFailure ??= runtime.t ? 'timeout' : 'failed'
              this.wholeOutside = true
            }
          }
        }
        turn(-1)
        limitStretch(0)
        wallDeadline[0] = 0
        wallDeadline[1] = 0
        residentLimit[0] = 0
        runtime.x = this.loopLimit
        // A hook or the file itself can fail with every test passing.
        forEachTask(files, (task) => {
          if (task.result?.state === 'fail') this.wholeFailure ??= runtime.t ? 'timeout' : 'failed'
          // A suite fails with its tests as well; one with errors of its own failed in a hook, or the file did.
          if (task.type !== 'test' && (task.result?.errors?.length ?? 0) > 0) this.wholeOutside = true
        })
        if (cloned) return this.leave()
        for (const file of this.whole.calm ? files : []) {
          emit({ type: 'calm', file: file.file.filepath, verdict: this.wholeFailure ? 'failed' : 'passed', tests: this.wholeTests, ms: preciseNow() - this.wholeStartedAt, together: plan?.together?.includes(file.file.filepath) === true })
        }
        for (const file of this.whole.pair && !this.whole.calm ? files : []) {
          emit({ type: 'pair', file: file.file.filepath, verdict: this.wholeFailure ? 'failed' : 'passed', met: this.pairMet, test: this.wholeTest })
        }
        for (const file of this.whole.pair || this.whole.calm ? [] : files) {
          if (this.wholeFailure && !this.inert()) markFailed(this.whole.mutant)
          emit({
            type: 'whole',
            file: file.file.filepath,
            mutant: this.whole.mutant,
            verdict: this.wholeFailure ?? 'passed',
            test: this.wholeTest,
            tests: this.wholeTests,
            knew: (this.whole.witnesses?.length ?? 0) > 0,
            alone: this.whole.exclusive || this.whole.quiet,
            quiet: this.whole.quiet,
            by: this.wholeBy,
            ms: preciseNow() - this.wholeStartedAt,
            ...this.spentFields(),
          })
        }
        this.whole = undefined
        this.wholeFailure = undefined
        this.wholeTest = undefined
        return super.onAfterRunFiles?.(files)
      }
      if (triesCopied) await this.heedStarts(true)
      await this.turnAfterLeft()
      this.finishActive()
      this.leftUntried()
      if (!this.walked) drainStaticHits()
      const sites: number[] = []
      for (let site = staticHits.indexOf(1); site !== -1; site = staticHits.indexOf(1, site + 1)) {
        sites.push(site)
      }
      const mutants: number[] = []
      for (let mutant = staticMutants.indexOf(1); mutant !== -1; mutant = staticMutants.indexOf(1, mutant + 1)) {
        mutants.push(mutant)
      }
      for (const file of files) {
        let needsReplay: true | undefined
        if (!replays(file.file.filepath)) {
          // A suite's failed state also includes failed mutant tests; only its own errors can expose a skipped prerequisite.
          forEachTask([file], (task) => {
            if (task.type === 'suite' && task.result?.errors?.length) needsReplay = true
          })
        }
        // A file counts as covered once a worker went through all of it with
        // every test running, which the first round does and probing does.
        // A process that loaded the file only to be copied ran none of its tests,
        // and one that walked it reported none: counted as a pass, a walk that
        // made trials of immer's `frozen.js` in a round that was to probe its
        // tests took the file for measured, and a mutant only those tests reach
        // was reported as survived where the suite fails.
        const complete = (!plan || this.probes(file.file.filepath)) && !this.dropped && !this.template && !this.walked
        emit({
          type: 'file',
          file: file.file.filepath,
          tests: this.seen,
          staticSites: sites,
          staticMutants: mutants,
          hookSites: marked(hookHits),
          hookMutants: marked(hookMutants),
          // Only a pass that gave every test its run: one that fills in what
          // a worker that was lost left out passes the others by, and one for
          // the tests that failed is for them alone.
          pristine: plan?.pristine.includes(file.file.filepath) && plan.probe[file.file.filepath]?.length === 0 && this.probes(file.file.filepath) && !this.template && !this.walked,
          ignored: this.ignored,
          needsReplay,
          complete,
          wallMs: realNow() - this.fileStart,
          // What the file loaded decides whether its results can be reused later.
          modules: complete ? loadedModules(this.workerState) : undefined,
        })
      }
      this.writeEnds()
      this.seen = []
      this.ranPlain.clear()
      this.repeatedHere.clear()
      this.suiteFiles.clear()
      this.suiteStarts.clear()
      this.offSuite = false
      return super.onAfterRunFiles?.(files)
    }

    private clearMocks(): void {
      const { clearMocks, mockReset, restoreMocks, unstubEnvs, unstubGlobals } = this.config
      if (restoreMocks) vitest.vi.restoreAllMocks()
      if (mockReset) vitest.vi.resetAllMocks()
      if (clearMocks) vitest.vi.clearAllMocks()
      if (unstubEnvs) vitest.vi.unstubAllEnvs()
      if (unstubGlobals) vitest.vi.unstubAllGlobals()
    }

    /**
     * A test that passes with a mutant on has only shown something if the
     * mutant's code ran. The unmutated run reached it, so when a repeat does
     * not, the test took another path than in a normal run, and passing says
     * nothing. With the tests before it replayed, what differs is state left
     * by earlier repeats, a filled cache for one, and a fresh worker decides.
     */
    private passed(test: TaskLike, run: TestRun): void {
      if (ranWith(run.mutant)) run.survived.push(run.mutant)
      // What reaches the code may be something the skipped tests before this
      // one left behind, a listener for one. Replaying them is cheaper than a
      // fresh worker per mutant.
      else if (replays(test.file.filepath)) run.unverified.push(run.mutant)
      else run.unreached.push(run.mutant)
    }

    /**
     * After a try with a group on. A pass is each member's that ran, and a
     * member that did not is tried alone, as one that ran is with
     * `groupAudit`. A failure is checked as one mutant's is, without the
     * group, and the members are then tried one at a time: every lead rests
     * on a try of one. A try that ran out of Vitest's time spends the test's
     * signal in this process, as one of a single mutant does, and says
     * nothing of any member.
     */
    private settleGroup(run: TestRun, failed: boolean, error: string | undefined): void {
      const group = run.group!
      if (failed && /^Test timed out in \d+ms/.test(error ?? '') && !runtime.t) {
        this.tainted = true
        ungroup(group, 'overran')
        run.group = undefined
        run.mutant = -1
      } else if (failed || runtime.t) {
        run.attempt = 'control'
      } else {
        if (run.attempts > 1) run.repeated = true
        run.groupsPassed++
        for (const mutant of group) {
          if (!ranWith(mutant)) {
            run.alone.push(mutant)
            continue
          }
          run.membersPassed++
          if (config.groupAudit) {
            run.audited.add(mutant)
            run.alone.push(mutant)
          } else run.survived.push(mutant)
        }
        run.group = undefined
        run.mutant = -1
      }
    }

    /**
     * After the run without the mutants that follows a group's failure. No
     * member is suspected, tainted or led by it: where the test passes, they
     * are tried here one at a time. Where it fails, the worker is given up and
     * they go back to be tried one at a time. That failure says nothing of
     * the test either: after one mutant it puts the test in doubt, see
     * `repeat`, but any member may have left the worker broken, and
     * element-plus's table-column test, which runs twice, went to copies
     * made before it, where a counter started there failed it with a mutant
     * the suite passes with.
     */
    private checkGroup(run: TestRun, failed: boolean): void {
      const group = run.group!
      run.group = undefined
      run.mutant = -1
      run.attempt = 'mutant'
      if (failed || runtime.t) this.tainted = true
      if (!failed) run.repeated = true
      if (this.tainted) ungroup(group, 'unfit')
      else run.alone.push(...group)
    }

    /** With `groupAudit`, a member of a group that passed the test has failed it alone. */
    private masked(test: TaskLike, run: TestRun, how: 'lead' | 'overran' | 'broken'): void {
      if (!run.audited.delete(run.mutant)) return
      emit({ type: 'masked', file: test.file.filepath, test: test.id, mutant: run.mutant, how })
    }

    /** Records the outcome of the attempt that just ended and decides what the next one is. */
    private settle(test: TaskLike, run: TestRun): void {
      turn(-1)
      trying(-1)
      limitStretch(0)
      run.settled = true
      releaseMocks?.()
      // Vitest 5 tears down `aroundEach` hooks and their fixtures after its
      // last hook for the attempt; an error from there only shows as one more
      // entry in the list.
      const late = run.errorsSeen !== undefined && (test.result?.errors?.length ?? 0) > run.errorsSeen
      // Vitest cannot serialise every error: one that holds a revoked proxy
      // makes it throw while recording the failure. Vitest 5 then skips the
      // rest of the attempt, cleanup hooks and `onAfterRetryTask` included,
      // and what is left to see is the error that replaced the first.
      const cut = vitest.major >= 5 && run.failed === undefined && (test.result?.errors?.length ?? 0) > 0
      if (cut && run.attempt !== 'baseline') this.tainted = true
      const failed = (run.failed ?? test.result?.state === 'fail') || late || cut
      const error = run.lastError ?? firstError(test)
      run.errorsSeen = undefined
      run.failed = undefined
      run.lastError = undefined
      const replayed = replays(test.file.filepath)

      // The probes that tell which mutants could change anything cost many
      // times the code they watch where it is a tight loop, and a test that
      // takes a tenth of its time limit can run out of it. That says
      // nothing about the test: it gets another unmutated run without
      // them, after which every mutant in the code it reached counts as
      // one it could be changed by.
      if (run.attempt === 'baseline' && failed && !run.unprobed && /^Test timed out in \d+ms/.test(error ?? '')) {
        run.unprobed = true
        run.overran = true
        this.upset = true
        this.offSuite = true
      } else if (run.attempt === 'baseline') {
        run.baselineMs = preciseNow() - run.startedAt
        run.baselineLoops = runtime.n
        run.baselineState = failed ? 'fail' : 'pass'
        if (failed) {
          this.upset = true
          run.baselineError = error
          // Earlier mutant runs in this worker, or skipped tests, may be what
          // broke the test. A fresh worker replays the tests before it instead.
          // One made again after an attempt ran out of its time meets what
          // that attempt left: Vitest aborts the test's signal for good, and
          // Effect's tests end at once on such a signal. The fresh worker
          // makes it with the probes off from the start.
          run.baselineRetry = run.overran === true || !(replayed && retried.has(test.id))
        } else {
          run.drew = draws() !== run.drawsBefore
          const all = (reached: { sites: number[]; mutants: number[] }) =>
            run.unprobed || run.drew ? { sites: reached.sites, mutants: reached.sites.flatMap(mutantsAt) } : reached
          const coverage = all(run.reached ?? drainCoverage())
          // Taken apart only where the end of the test itself was seen.
          const later = all(run.reached ? drainCoverage() : { sites: [], mutants: [] })
          run.sites = [...new Set([...coverage.sites, ...later.sites])]
          run.covered = coverage.mutants
          const covered = new Set(coverage.mutants)
          run.cleanup = later.mutants.filter((mutant) => !covered.has(mutant))
          // In the first round heavy tests only report what they reach; the
          // main process then decides which test tries each mutant first.
          run.pristine = !this.attempted && !this.upset
          // The process that makes a file's pass tries nothing, a file the first round left part-way included:
          // trying there, the pass stopped where that round had, for its memory in tailwindcss and for a test a
          // mutant left broken in vue, every other round, 171 rounds of tailwindcss where 12 had done.
          const measuring = this.measuring || (plan?.pristine.includes(test.file.filepath) === true && !plan.measure.includes(test.file.filepath))
          // A file that is measured has one worker, so what its tests try
          // there runs one after another while other workers may be idle;
          // past a point the rest is better left to the rounds that share it
          // out. In a later round as in the first, and all of it once a
          // mutant has left a test broken or a copy has held too much: the
          // copy that goes on runs every test before its first one again,
          // and trying on would make that one more time for every such
          // mutant. In svelte that was 50 copies one after another on a file
          // of 2,700 tests, twenty seconds each.
          if (!measuring && !succeeding && run.baselineMs < config.cheapMs) {
            run.queue = this.groups(run) ? interleave(run.covered, (mutant) => tree.outer[mutantSite[mutant]]) : run.covered
          }
          run.sliceEnd = run.queue.length
          run.passedClean = 1
          run.repeated = runsTwiceHere(test)
        }
        run.attempt = run.sliceEnd > 0 && !run.repeated && !failed && inDoubt(test.id) ? 'repeat' : 'mutant'
      } else if (run.attempt === 'repeat') {
        const mark = run.repeatMark
        run.repeatMark = undefined
        if (failed || runtime.t) {
          this.tainted = true
          // A failure counts only where the tests before it left it what the
          // suite's run does (`unclean`): a mutant another test tried can
          // break what the test runs on, as one does for
          // `fixtures/basic/test/ward.test.ts`. Otherwise the doubt stays for
          // the next process. A mark has the round's later processes copy
          // themselves before the test, see `anchor`.
          if (!replayed) run.needsReplay = true
          // One failure keeps the test in doubt for one more such process,
          // as a test whose run with no mutant on fails is given one more
          // worker: a first run says nothing of a second, and either can run
          // out of its time once on a busy machine. A second marks it, first
          // run or second: `postage-quota.test.ts`, which passes once a run,
          // fails only its first, and kept in doubt for good it held its
          // file's mutants open.
          else if (mark === 'once') {
            run.nonRepeatable = true
            claimFor(`once.${test.id}`, `${process.pid} failed`)
          } else if (mark === 'stumble') {
            run.stumbled = true
            claimFor(`stumble.${test.id}`, `${process.pid} failed`)
          } else if (run.uncountable) {
            run.unverified.push(...run.queue.slice(run.next, run.sliceEnd).filter(this.openTo(test.id, run)))
            run.next = run.sliceEnd
          }
          run.attempt = 'mutant'
        } else if (++run.passedClean >= 2) {
          run.repeated = true
          // As a failure counts, and as a pass with a mutant on does not:
          // what another test's mutant left can be what lets it run again.
          if (mark !== undefined) {
            run.twice = true
            claim(`twice.${test.id}`)
          }
          run.attempt = 'mutant'
        }
      } else if (run.attempt === 'mutant' && run.group) {
        this.settleGroup(run, failed, error)
      } else if (run.attempt === 'control' && run.group) {
        this.checkGroup(run, failed)
      } else if (run.attempt === 'mutant') {
        // A tripped limit counts even if the test swallowed the error.
        // Vitest fails a test that took longer than its timeout even if it
        // returned, which is how a slow but finite mutant shows up.
        const overran = /^Test timed out in \d+ms/.test(error ?? '')
        if (failed && overran && !runtime.t) {
          // The control after such a try ran out of the time again, 30 s
          // each, five times in five in a run of rea's `ExecFileOutput.ts`,
          // which says how the mutant left the worker. One that passes gives
          // a lead whose file's failing run is still made again alone
          // (`overrun`), so it leads to a run of the file as a failed one does.
          this.tainted = true
          run.unverified.push(run.mutant)
          run.suspected.push(run.mutant)
          markTainted(test.id, run.mutant)
          this.masked(test, run, 'overran')
        } else if (failed || runtime.t) {
          // A failure only proves something if the test still passes without
          // the mutant, so the verdict waits for a control run.
          run.mutantTimedOut = runtime.t
          if (!runtime.t) run.timeoutCause = undefined
          else run.timeoutCause ??= 'loop'
          run.attempt = 'control'
        } else {
          if (run.attempts > 1) run.repeated = true
          this.passed(test, run)
        }
      } else if (run.attempt === 'control') {
        // Whatever the reason, a test that no longer passes unmutated means
        // this worker's state cannot be trusted for the tests that follow:
        // a mutant that throws halfway can leave module state behind that
        // fails every one of them.
        const broken = failed || runtime.t
        if (broken) this.tainted = true
        this.masked(test, run, failed ? 'broken' : 'lead')
        if (failed && run.repeated) {
          // The test did pass again in this worker before, or twice in a
          // process that ran the tests before it as this one did, so the
          // mutant broke something rather than the test being unable to re-run.
          run.unverified.push(run.mutant)
          run.suspected.push(run.mutant)
          markTainted(test.id, run.mutant)
          run.attempt = 'mutant'
        } else if (failed && replayed) {
          // Taken for a test that cannot run twice before a run with no mutant on
          // found that in the round, this marked 865 tests of the benchmark scopes
          // in a run with `--fast`, 71 of which a process passed with no mutant on
          // after a failed try, and the one run in a copy such a test is then given
          // led a mutant the suite passes with (`fixtures/basic/test/badge.desk.test.ts`).
          if (claimed(`once.${test.id}`)) run.nonRepeatable = true
          else {
            run.doubted = true
            claim(`doubt.${test.id}`)
          }
          run.unverified.push(run.mutant)
          // A failure after a try that ran here is the test's second run, which
          // fails whatever is on: named as a lead, it had a run of the file made
          // for that mutant without `--strict`, 344 of them in a run of freelens.
          if (run.attempts === 2) run.suspected.push(run.mutant)
          markTainted(test.id, run.mutant)
          run.attempt = 'mutant'
        } else if (failed) {
          // The mutant stays pending: in this worker the test may fail only
          // because the tests before it were skipped. Every worker of the
          // round skips or runs them alike, so none tries it here again: in
          // rea four workers spent 60 s each on one such try.
          run.needsReplay = true
          markTainted(test.id, run.mutant)
          run.attempt = 'mutant'
        } else {
          // Failing with the mutant and passing without it is a lead for a
          // run of the whole file, which is what decides; running the test
          // with the mutant once more would add nothing to that.
          run.repeated = true
          const open = plan?.tryOn[run.mutant]?.includes(test.file.filepath) === true
          if (run.mutantTimedOut) {
            // Another test may have failed on it meanwhile, the stronger lead.
            if (!open && readState(run.mutant) !== MUTANT_KILLED) writeState(run.mutant, MUTANT_TIMEOUT)
            run.timedOut.push(run.mutant)
            run.timeoutCauses.push(run.timeoutCause ?? 'loop')
          } else {
            if (!open) writeState(run.mutant, MUTANT_KILLED)
            run.killed.push(run.mutant)
          }
          run.attempt = 'mutant'
        }
      }
      // Hits left by a failed or mutated attempt would otherwise be mistaken
      // for static coverage when the next test starts.
      forgetHits()
      runtime.t = false
      runtime.l = Infinity
      // Which limit one mutant tripped is not the next one's.
      if (run.attempt === 'mutant') run.timeoutCause = undefined
    }

    private finishActive(): void {
      if (this.passive) {
        // What a test reached that this worker only passed through is
        // another worker's to report.
        if (this.passiveApart) drainStaticHits()
        forgetHits()
        this.passive = false
        limitStretch(0)
      }
      if (!this.active) return
      const { test, run } = this.active
      this.active = undefined
      if (!plan && run.attempts > 1) this.trialMs += preciseNow() - run.startedAt - run.baselineMs
      turn(-1)
      limitStretch(0)
      // Vitest 3 leaves the test for good in that case, without the hooks that
      // follow an attempt and without the tests after it in its suite.
      const cut = !run.settled && run.attempts > 0 && run.attempt !== 'baseline' && test.result?.state === 'fail'
      if (cut) {
        this.tainted = true
        this.dropped = true
        if (run.group) ungroup(run.group, 'unfit')
        else if (run.attempt !== 'repeat') run.unverified.push(run.mutant)
      }
      // A test that skips itself part-way through its unmutated run may get
      // further with a mutant on; what it had reached by then is left to
      // runs of the whole file.
      if (run.attempt === 'baseline' && !run.settled && test.result?.state === 'skip') {
        const { reached } = run
        if (reached) outside(draws() !== run.drawsBefore ? { sites: reached.sites, mutants: reached.sites.flatMap(mutantsAt) } : reached)
        drainStaticHits()
      }
      // A test that skipped itself mid-attempt never came back to be settled;
      // its mutant stays pending.
      emit({
        type: 'test',
        file: test.file.filepath,
        id: test.id,
        name: test.name,
        mode: run.mode,
        baseline: run.mode === 'probe' ? run.baselineState : undefined,
        sole: !plan || plan.sole.includes(test.file.filepath) || plan.exclusive.includes(test.file.filepath),
        pristine: run.pristine,
        baselineMs: run.baselineMs,
        baselineLoops: run.baselineLoops,
        baselineError: run.baselineError,
        baselineRetry: run.baselineRetry,
        probedOverran: run.overran,
        nonRepeatable: run.nonRepeatable,
        needsReplay: run.needsReplay,
        twice: run.twice || undefined,
        unclean: run.unclean,
        uncountable: (run as { uncountable?: true }).uncountable,
        stumbled: run.stumbled || undefined,
        doubted: run.doubted || undefined,
        replayed: replays(test.file.filepath),
        replayMs: run.replayMs,
        ms: preciseNow() - run.startedAt,
        cpuMs: cpuMs() - run.startedCpu,
        rss: process.memoryUsage().rss,
        attempts: run.attempts,
        drew: run.drew || undefined,
        sites: run.sites,
        covered: run.covered,
        cleanup: run.cleanup,
        killed: run.killed,
        timedOut: run.timedOut,
        timeoutCauses: run.timeoutCauses,
        stop: run.stop,
        survived: run.survived,
        suspected: run.suspected,
        unreached: run.unreached,
        unverified: run.unverified,
        ...(run.groups > 0 ? { groups: run.groups, groupsPassed: run.groupsPassed, membersPassed: run.membersPassed } : {}),
      })
    }
  }
}

/**
 * What is left of a copy made for one test to try a mutant when the copy did
 * not get to say what the test did: the test has had its try, and no more is
 * asked of it. With no mutant on, the test is one whose word in a copy does
 * not count.
 */
function untold(job: WholeJob, file: string): void {
  if (job.trial === undefined) return
  if (job.mutant < 0) emit({ type: 'apart', file, test: job.trial, verdict: 'failed' })
  else {
    emit({
      type: 'test',
      file,
      id: job.trial,
      name: '',
      mode: 'planned',
      ...noMutants,
      attempts: 1,
      copied: true,
      sole: !plan || plan.sole.includes(file) || plan.exclusive.includes(file),
      suspected: [job.mutant],
    })
  }
}

const noMutants = {
  baseline: 'skip',
  baselineMs: 0,
  baselineLoops: 0,
  baselineRetry: false,
  nonRepeatable: false,
  needsReplay: false,
  replayed: true,
  ms: 0,
  cpuMs: 0,
  attempts: 0,
  sites: [],
  covered: [],
  cleanup: [],
  killed: [],
  timedOut: [],
  survived: [],
  unverified: [],
}
