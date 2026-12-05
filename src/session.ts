// Files the main process and the test workers share. Workers are separate
// processes, so everything they exchange goes through this directory.

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { types } from 'node:util'
import vm from 'node:vm'

export const MUTANT_PENDING = 0
export const MUTANT_KILLED = 1
export const MUTANT_TIMEOUT = 2
/** A worker was killed for blocking its event loop under the mutant; a fresh run decides. */
export const MUTANT_STALLED = 3

export interface SessionConfig {
  runtimeGlobal: string
  siteCount: number
  mutantCount: number
  /** A mutant run may take `baselineMs * timeoutFactor + timeoutMs` before it is abandoned. */
  timeoutFactor: number
  timeoutMs: number
  /** Growth of the heap since its first try at which a worker hands its file over to a fresh one. */
  recycleHeapBytes: number
  /** The most the whole-file runs in copies may be expected to hold together, in bytes; 0 for what the machine has available. */
  memoryBytes: number
  /** What one of as many runs at once as there are workers may hold of the machine's memory, see `residentBound`. */
  memoryShareBytes: number
  /** In the first round, tests faster than this run their mutants right away. */
  cheapMs: number
  /** A mutant run may execute `baselineLoops * loopFactor + loopSlack` guarded loop iterations. */
  loopFactor: number
  loopSlack: number
  /** The process that started the workers; a worker ends once it is gone. */
  mainPid: number
  dangerouslyIgnoreUnhandledErrors?: boolean
}

/** What the main process asks of the workers in every round after the first. */
export interface RoundPlan {
  /** Test files whose workers run the tests they do not drive once, unmutated, instead of skipping them. */
  replay: string[]
  /**
   * Tests whose unmutated run failed while the tests before them had run;
   * another such failure is final, unless it followed an attempt with the
   * probes on that ran out of the test's time in the same worker.
   */
  retried: string[]
  /**
   * Tests whose unmutated run is made with the probes off from its first
   * attempt: with them on it ran out of the test's time, and the attempt
   * made again without them in the same worker failed.
   */
  unprobed: string[]
  /**
   * Tests the project retries whose unmutated first attempt failed. The
   * project would try them again, so they run as it has them, retries
   * included, and what they reach is left to runs of whole files.
   */
  retriedByProject: string[]
  tests: Record<string, PlannedTest>
  /**
   * Per mutant, the test files whose tests, failing or looping with it, leave
   * it open to the tests after them in the round. Any other such failure
   * marks the mutant found, and the tests after pass it over, as a first run
   * of the file is then to decide. These files have been run with the mutant
   * and failed or were settled, and the main process would put the mutant back
   * to pending at the round's end all the same. Empty with `--led` and `--fast`,
   * where a lead is what is asked for.
   */
  tryOn: Record<number, string[]>
  /**
   * Test files whose first full pass was cut short, with the tests that did
   * report coverage. The others still need their unmutated run.
   */
  probe: Record<string, string[]>
  /** Test files to go through once more without trying any mutant, so that no mutant has touched what the tests see. */
  pristine: string[]
  /** Of `probe`, the files whose pass is one worker's: the worker that claims it probes every test and tries nothing, the others try and probe nothing. */
  measure: string[]
  /**
   * Tests that fail with no mutant on. A pass that measures their file
   * leaves them out, as the runs of the whole file do: what the tests after
   * them reach is then seen as those runs will have it.
   */
  ignore: string[]
  /**
   * Per test file, mutants to run the whole file with: in a fresh worker,
   * active from before the file is imported until it ends. What a mutant does
   * while the file loads, or leaves behind for later tests, only shows there.
   */
  whole: Record<string, WholeJob[]>
  /** Test files nothing of which runs in two processes at once, see `WholeJob.exclusive`. */
  exclusive: string[]
  /** The round is of tests trying mutants whose runs of a file failed in them, one worker to a file. */
  settling: boolean
  /** The round is of runs made one at a time with nothing else running, see `WholeJob.quiet`. */
  quiet: boolean
  /**
   * In such a round, the files whose runs are made next to other files'
   * runs, one of each file at a time: every file but those whose runs have
   * got in each other's way, unless `--strict`.
   */
  together?: string[]
  /** Test files that one worker has to itself in the round, as every file has in the first. */
  sole: string[]
  /**
   * Test files whose worker hands them to a copy of itself and stays as it
   * started. A file with a run to make in a worker started for it is none:
   * that run is made where a copy did not get through, and a copy of the
   * worker is a copy. Nor is a file such a copy ended over before.
   */
  handed: string[]
  /**
   * Of `handed`, the test files whose copy may load the file and copy itself
   * again for its tries, so that a test a mutant leaves broken costs a copy
   * of the loaded file and not another load of it; when it does is
   * `stoppedTries`'s to say. Not a file a copy ended
   * over, one that leaves something open while it loads, or one whose tests
   * read a clock of another process or thread, which a copy whose clocks
   * stood still for the copies before it would disagree with.
   */
  copiedTries: string[]
  /**
   * Of `copiedTries`, the test files a try of which stopped on a test a
   * mutant left broken in an earlier round: their tries are copied from the
   * round's start. Those of the others are copied only once a try of the
   * file stops so in this round, from the next process for it on. A copy
   * saves a load only where such a stop follows it, and over 23 scopes 2,564
   * of 2,795 rounds in which a file would have been copied for its tries had
   * none.
   */
  stoppedTries: string[]
  /** Test files of which the round only makes runs of the whole file: no test of theirs is driven, and none still needs its unmutated run. */
  wholeOnly: string[]
  /** Per test file, the most resident memory a worker had at the end of one of its tests, unmutated, where that was measured. */
  rss: Record<string, number>
}

export interface WholeJob {
  id: number
  mutant: number
  /** Tests that fail without any mutant. */
  ignore: string[]
  /** What the file's tests take together, unmutated. */
  fileMs: number
  /** How often instrumented loops go round in the file's tests together, unmutated. */
  fileLoops: number
  /** The most resident memory a worker had at the end of one of the file's tests, unmutated; 0 where that was not measured. */
  fileRss: number
  /** The mutant already blocked a worker while a test tried it. */
  stalled: boolean
  /** A test of the file failed with the mutant while trying it; the run is to see whether the file does. */
  confirm?: boolean
  /**
   * The file's runs have been seen to get in each other's way, as tests that
   * listen on a port or write files next to themselves do when the same
   * file runs in several processes at once, which a plain run never does.
   * Such a run is made with no other of the file under way.
   */
  exclusive?: boolean
  /**
   * Read sites of the bindings to make again, in order, once the mutant is
   * on in a copy made after the file loaded, see `Mutant.again`. The file
   * read none of them while it loaded.
   */
  again?: number[]
  /**
   * No mutant, and made at the same moment as another such run of the file:
   * the two show whether runs of the file fail each other. Asked of a file
   * in which a mutant failed in a test that had given no lead, which
   * is what a mutant that is detected looks like, and what every mutant
   * looks like in a file whose runs never get past each other.
   */
  pair?: boolean
  /**
   * Made with nothing else running. A mutant no test failed on while trying
   * it, whose runs of the file fail all the same, may fail them on a busy
   * machine alone, and its last run is made on one that is not busy with
   * this tool's own work.
   */
  quiet?: boolean
  /** No mutant: the run is to show that a copy of a worker runs the file as a worker started for it does. */
  control?: boolean
  /**
   * No mutant, and made with nothing else running, among the runs of mutants
   * made that way: a failure seen with nothing else running is taken for the
   * mutant's on the premise that the file passes there without one. A test
   * that waits on a race with a server can lose it the more often the less
   * the machine has to do; what fails here fails by itself.
   */
  calm?: boolean
  /**
   * The tests that failed with the mutant while trying it and passed again
   * without it. The file failing in one of them settles the mutant in one run.
   */
  witnesses?: string[]
  /**
   * The mutant is on for this test alone, in a copy that ran the tests before
   * it with no mutant on, and the copy ends with the test. For a test that
   * cannot be run a second time in one worker and so cannot try a mutant
   * there: in the copy it runs once, as it does in a run of the file. With
   * `mutant` -1 no mutant is on at all: the run that shows the test passes
   * in a copy, without which its failing in one says nothing.
   */
  trial?: string
  site: number
  /** The mutant's code runs while the file loads, as far as is known. */
  early: boolean
  /**
   * For such a mutant, the copy may be made while the file loads, as the
   * mutant's module begins its own code: what ran before that is what a run
   * with the mutant on would have run, up to the queue of what is to run
   * next, which a copy made without a pause there keeps as it is.
   */
  loading?: boolean
  /**
   * The first test of the file whose run with no mutant on reached the
   * mutant. The run may be made in a copy of a process that ran the tests
   * before it with no mutant on and saw the mutant's code not run: up to that
   * point it is a run with the mutant on, see `docs/design.md`.
   */
  before?: string
  /** A copy of a worker ended without a verdict for this run; a worker started for it alone makes it. */
  plain: boolean
  /** It gets the machine's memory to hold, in a worker started for it: a copy was stopped in this run for the memory it held, or it is the run made with nothing else running of a mutant whose run of the file timed out or died. */
  roomy?: boolean
}

export interface PlannedTest {
  /** Mutants to try, in order. Absent when the test needs an unmutated run to learn them. */
  mutants?: number[]
  /** Mutants per claim, so that several workers can share one test's list. */
  chunk: number
  baselineMs: number
  baselineLoops: number
}

/** The object instrumented code reads; property names are short because they are inlined at every site. */
export interface Runtime {
  /** Active mutant id, or -1. */
  a: number
  /** One byte per site, set when the site's original code is evaluated. */
  h: Uint8Array
  /** One byte per mutant, set when a probe saw the mutant would have changed a value. */
  i: Uint8Array
  /**
   * Per site, evaluations that began and have not finished. One left over
   * after a test means the site threw, or never returned, where a constant in
   * its place would have carried on.
   */
  b: Int32Array
  /**
   * Checked property reads and operand conversions that may have run code. A
   * condition whose evaluation moved the count cannot be dropped unnoticed.
   */
  v: number
  /** Built-ins the read check relies on, as they were before any test could replace them. */
  P: (value: unknown) => boolean
  G: typeof Object.getOwnPropertyDescriptor
  O: typeof Object.getPrototypeOf
  B: ObjectConstructor
  g: object
  /**
   * Values a site's mutants would have produced, as a chain of
   * `{k: mutant, v: value, n: next}`, left for the enclosing site's probe to pick up.
   */
  s: object | null
  /** Whether a function is a built-in whose result depends on nothing but its arguments, if those are primitives. */
  N: (value: unknown) => boolean
  /** The same for built-ins that only look at what their arguments are. */
  A: (value: unknown) => boolean
  /** `Reflect.apply`, as it was before any test could replace it. */
  y: typeof Reflect.apply
  /** Whether `Set`, `Map` and `Object.freeze`, and what they call on an array they are given, are still the built-ins, and `Object.prototype` has no key it did not have. */
  k: () => boolean
  /** Per read site of a binding that can be made again, what makes it again, see `Mutant.again`. */
  e: Record<number, (() => void)[]>
  /**
   * Called as a module with mutants begins its own code, with the range of
   * its sites, in a worker that makes copies at that point; see
   * `WholeJob.loading`.
   */
  m?: (first: number, end: number) => void
  /** Set when the active mutant's code runs. */
  r: number
  /**
   * Set when the active mutant's code made something the original would not
   * have, or may have: see `NodeMutation.differ`. A run with it unset ran
   * as the run without the mutant would.
   */
  d: number
  /** Guarded loop iterations since the attempt started. */
  n: number
  /** Iteration limit for the attempt. */
  l: number
  /** Whether the limit was exceeded during the attempt. */
  t: boolean
  x: () => never
}

/**
 * The check behind `Runtime.k`. What it compares with is taken as the
 * runtime is made, before any test file loads, and the keys of the two
 * prototypes against a realm of its own: code a worker loaded before the
 * runtime was made could have added to them already.
 */
/** The keys of the two prototypes as a realm of its own has them, the same for every runtime: making a realm takes milliseconds. */
let pristine: [string[], string[], number, number] | undefined

function builtinsCheck(): () => boolean {
  const global = globalThis as Record<string, unknown>
  const arrayIterator = Object.getPrototypeOf([][Symbol.iterator]())
  const taken = [
    [global, 'Set'],
    [global, 'Map'],
    [global, 'Object'],
    [Object, 'freeze'],
    [Set.prototype, 'add'],
    [Map.prototype, 'set'],
    [Array.prototype, Symbol.iterator],
    [arrayIterator, 'next'],
  ] as const
  const describe = Object.getOwnPropertyDescriptor
  const names = Object.getOwnPropertyNames
  const symbols = Object.getOwnPropertySymbols
  const source = Function.prototype.toString
  const described = taken.map(([object, key]) => describe(object, key)?.value)
  const native = described.every((value) => typeof value === 'function' && /\{\s*\[native code\]\s*\}$/.test(source.call(value)))
  pristine ??= vm.runInNewContext(
    '[Object.getOwnPropertyNames(Object.prototype), Object.getOwnPropertyNames(Array.prototype), Object.getOwnPropertySymbols(Object.prototype).length, Object.getOwnPropertySymbols(Array.prototype).length]',
  ) as [string[], string[], number, number]
  const [objectNames, arrayNames, objectSymbols, arraySymbols] = pristine
  const fresh = (object: object, expected: string[], count: number) => {
    const own = names(object)
    return own.length === expected.length && own.every((name) => expected.includes(name)) && symbols(object).length === count
  }
  // Through descriptors, so that a getter put in a built-in's place is not run.
  return () =>
    native &&
    fresh(Object.prototype, objectNames, objectSymbols) &&
    fresh(Array.prototype, arrayNames, arraySymbols) &&
    taken.every(([object, key], index) => {
      const descriptor = describe(object, key)
      return descriptor !== undefined && 'value' in descriptor && descriptor.value === described[index]
    })
}

/** What the binding of the name in this realm's global scope holds, or undefined where there is none. */
export function readGlobalBinding<T>(name: string): T | undefined {
  return vm.runInThisContext(`typeof ${name} === 'undefined' ? undefined : ${name}`) as T | undefined
}

/**
 * A name in this realm's global scope, as a script's top-level `let` makes
 * one, holding what `make` gives unless an earlier call made it already. A
 * property of `globalThis` would do, hidden or not, but a test that walks
 * everything reachable from it, as fast-check's do after every property with
 * `@fast-check/poisoning`, sees the runtime's switches and hits change under
 * it and fails with no mutant on. Instrumented code and Vitest's module
 * runners find such a binding by name all the same. It is declared with its
 * value: V8 folds a binding written once into optimised code and reads one
 * declared and then set anew every time, which made a loop of such reads a
 * quarter slower. The value is handed over in a property that is gone before
 * the call returns, since a script can name nothing else this one holds.
 */
export function globalBinding<T>(name: string, make: () => T): { value: T; set: (value: T) => void } {
  // A `var` of the name or a property that cannot be deleted would be read and set in the binding's place.
  if (Object.getOwnPropertyDescriptor(globalThis, name)) throw new Error(`${name} is a property of globalThis`)
  let value = readGlobalBinding<T>(name)
  if (value === undefined) {
    const global = globalThis as Record<string, unknown>
    value = make()
    global.__vitant_passing = value
    try {
      vm.runInThisContext(`let ${name} = globalThis.__vitant_passing`)
    } finally {
      delete global.__vitant_passing
    }
  }
  return { value, set: vm.runInThisContext(`(value) => { ${name} = value }`) }
}

/** The binding the hook observer (`writeHookObserver`) makes in a worker, which the runner and Vitest's rewritten `withTimeout` read. */
export const HOOK_GLOBAL = '__vitant_hook'

export interface HookObserver {
  /** The module of Vitest that was rewritten, once it has loaded. */
  patched: { module: string; hash: string } | false
  /** Called as a hook with a deadline begins; what it returns follows the hook, see `MutationRunner`. */
  start?: (timeout: number) => object | undefined
}

export function createRuntime(siteCount: number, mutantCount: number): Runtime {
  const runtime: Runtime = {
    a: -1,
    h: new Uint8Array(siteCount),
    i: new Uint8Array(mutantCount),
    b: new Int32Array(siteCount),
    v: 0,
    P: types.isProxy,
    G: Object.getOwnPropertyDescriptor,
    O: Object.getPrototypeOf,
    B: Object,
    g: globalThis,
    s: null,
    r: 0,
    d: 0,
    N: Set.prototype.has.bind(
      new Set<unknown>([
        ...Object.getOwnPropertyNames(Math)
          .filter((name) => name !== 'random')
          .map((name) => (Math as unknown as Record<string, unknown>)[name])
          .filter((value) => typeof value === 'function'),
        Number.isFinite,
        Number.isNaN,
        Number.isInteger,
        Number.isSafeInteger,
        Number.parseFloat,
        Number.parseInt,
        isFinite,
        isNaN,
        parseFloat,
        parseInt,
        Number,
        String,
        Boolean,
      ]),
    ),
    A: Set.prototype.has.bind(new Set<unknown>([Array.isArray, Object.is])),
    y: Reflect.apply,
    k: builtinsCheck(),
    e: {},
    n: 0,
    l: Infinity,
    t: false,
    x() {
      runtime.t = true
      throw new Error('[vitant] loop iteration limit exceeded')
    },
  }
  return runtime
}

/**
 * Keeps count, from the start of a worker, of the calls it has sent to the
 * main process and has no answer to. A copy of the worker reads the same
 * channel, so one made with a call under way reads the answer, and the
 * worker waits for it for good. The runner cannot keep this count itself:
 * what Node and Vitest print while a worker starts up is already such a
 * call, sent before any runner exists, and its answer can come after that
 * to a call made later.
 */
export const channelWatch = `
const unanswered = require('node:vm').runInThisContext('let __vitant_unanswered = new Set(); __vitant_unanswered')
const v8 = require('node:v8')
function envelope(message, depth) {
  if (message === null || typeof message !== 'object' || depth > 3) return undefined
  // Vitest 3 serialises its messages itself; on arrival the bytes are the plain object a buffer turns into on the way.
  const bytes = ArrayBuffer.isView(message) ? message : message.type === 'Buffer' && Array.isArray(message.data) ? Buffer.from(message.data) : undefined
  if (bytes) {
    try { return envelope(v8.deserialize(bytes), depth + 1) } catch { return undefined }
  }
  if ((message.t === 'q' || message.t === 's') && typeof message.i === 'string') return message
  for (const value of Object.values(message)) {
    const found = envelope(value, depth + 1)
    if (found) return found
  }
  return undefined
}
// What is called to send may be taken hold of by whoever comes next; what that calls is looked up each time.
const send = process._send
if (send) {
  process._send = function (...args) {
    const sent = envelope(args[0], 0)
    if (sent && sent.t === 'q') unanswered.add(sent.i)
    return send.apply(this, args)
  }
  process.prependListener('message', (message) => {
    const answer = envelope(message, 0)
    if (answer && answer.t === 's') unanswered.delete(answer.i)
  })
}
`

export function sessionPaths(dir: string) {
  return {
    config: path.join(dir, 'config.json'),
    /** Uint32 per site: id of its first mutant, plus one trailing total. */
    sites: path.join(dir, 'sites.bin'),
    /** One byte per mutant, 1 when the unmutated run can tell whether it changes a value. */
    tracked: path.join(dir, 'tracked.bin'),
    /** One byte per mutant, written by whichever worker decides its fate. */
    state: path.join(dir, 'state.bin'),
    /** The `RoundPlan` of the current round; absent in the first. */
    plan: path.join(dir, 'plan.json'),
    results: path.join(dir, 'results'),
    /** One empty file per test, or chunk of a test's mutants, a worker took on in the current round. */
    claims: path.join(dir, 'claims'),
    /** One file per worker, named by its process id: an Int32, the mutant it has on for a test, or -1. */
    trying: path.join(dir, 'trying'),
    /** One directory per test file a whole-file run of which is under way and must be the only one, see `WholeJob.exclusive`. */
    locks: path.join(dir, 'locks'),
    /** One file per test file: the most a whole-file run of it in a copy was seen to hold that no other process shares, in bytes. */
    held: path.join(dir, 'held'),
    /** The copies made for whole-file runs that are under way, with what each is expected to hold, and the processes waiting for room to make one. */
    room: path.join(dir, 'room'),
    /** What the main process holds and the most it has held, in bytes, as JSON, see `roomSpare`. */
    main: path.join(dir, 'main'),
    runner: path.join(dir, 'runner.mjs'),
    /** Loaded by a worker that is to be copied before anything else, see `channelWatch`. */
    preload: path.join(dir, 'preload.cjs'),
    /** The temp directory of this process while Vitest is created, where Vitest from version 4 keeps the modules it hands the workers. */
    temp: path.join(dir, 'temp'),
  }
}

/**
 * What a process waiting for room is to leave to the rest of the machine: a
 * sixteenth of it, and what the main process may take on again on top of
 * what it holds, as it goes back up to the most it has held. The machine's
 * available memory counts only what it holds: ComfyUI's main process went
 * between 1.9 and 3 GB, and a 16 GB runner came to 15 GB.
 */
export function roomSpare(totalBytes: number, main: MainMemory): number {
  return totalBytes / 16 + Math.max(0, main.peak - main.now)
}

/**
 * The most memory a run of a whole file may hold before it is stopped and
 * made again alone. Four times what the file's processes were seen to hold,
 * and a gigabyte, bounds a runaway mutant; but where that is more than the
 * run was let in on, runs let in on too little grow past the machine
 * together. Four runs of ComfyUI's `AgentPanelRoot.test.ts`, let in on
 * 2.4 GB, held 3.5 GB each and took a 16 GB runner.
 */
export function residentBound(run: { seen: number; need: number; share: number }): number {
  return Math.min(run.seen * 4 + 1024 ** 3, Math.max(run.need * 1.25, run.share))
}

/** Where the most a run of `file` was seen to hold is kept, see `RoundPlan`'s room. */
export function heldFile(dir: string, file: string): string {
  return path.join(dir, createHash('sha1').update(file).digest('hex').slice(0, 16))
}

/** Raises what a run of `file` is taken to need to `bytes`, where that is more than was kept. */
export function noteHeld(dir: string, file: string, bytes: number): void {
  const named = heldFile(dir, file)
  let kept = 0
  try {
    kept = Number(fs.readFileSync(named, 'utf8')) || 0
  } catch {}
  if (bytes <= kept) return
  fs.writeFileSync(`${named}.${process.pid}`, String(bytes))
  fs.renameSync(`${named}.${process.pid}`, named)
}

export interface MainMemory {
  peak: number
  now: number
}

/** Writes what the main process holds for the processes waiting for room, see `roomSpare`. */
export function noteMainMemory(file: string): void {
  const now = process.memoryUsage.rss()
  const memory: MainMemory = { peak: Math.max(now, process.resourceUsage().maxRSS * 1024), now }
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(memory))
  fs.renameSync(`${file}.tmp`, file)
}

/**
 * A file as reports, the cache and messages name it: relative to the project
 * and with the same separators on every platform, so that what one machine
 * wrote reads the same on another.
 */
export function relative(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join('/')
}
