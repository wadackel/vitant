// Files the main process and the test workers share. Workers are separate
// processes, so everything they exchange goes through this directory.

import path from 'node:path'
import { types } from 'node:util'
import vm from 'node:vm'

export const MUTANT_PENDING = 0
export const MUTANT_KILLED = 1
export const MUTANT_TIMEOUT = 2
/** A worker was killed for blocking its event loop under the mutant; a fresh run decides. */
export const MUTANT_STALLED = 3

/** The bit of `Runtime.q` a site's switch sets once the mutant on there runs; the bits below it say which mutant, from 1. */
export const REACHED = 0x8000

/**
 * How many copies of one kind, made for runs of one test file, may end by a
 * signal without a verdict before no more such copies are made for the file
 * and its runs go to workers started for them. One such end may be the
 * mutant's own doing, a process it has kill itself, which a started worker
 * meets as well and which is a detection there. A library that cannot run
 * in a copy of a process ends every copy that reaches it: on macOS the
 * system's certificates are read from the keychain through libdispatch,
 * which does not work in a copy, and a round of freelens lost all 41 of
 * one file's copies that way, a few seconds each and every run made twice.
 * Three leaves room for a mutant or two of a file that end their process.
 * Copies other workers have under way as the third ends are lost as well:
 * up to one more for each worker the file has.
 */
export const COPIES_LOST_FOR_GOOD = 3

export interface SessionConfig {
  runtimeGlobal: string
  siteCount: number
  mutantCount: number
  /** A mutant run may take `baselineMs * timeoutFactor + timeoutMs` before it is abandoned. */
  timeoutFactor: number
  timeoutMs: number
  /** Heap size at which a worker hands its file over to a fresh one. */
  recycleHeapBytes: number
  /** The most the whole-file runs in copies may be expected to hold together, in bytes; 0 for what the machine has available. */
  memoryBytes: number
  /** In the first round, tests faster than this run their mutants right away. */
  cheapMs: number
  /** A mutant run may execute `baselineLoops * loopFactor + loopSlack` guarded loop iterations. */
  loopFactor: number
  loopSlack: number
  /** The process that started the workers; a worker ends once it is gone. */
  mainPid: number
  /** How many mutants a try may turn on at once, see `src/groups.ts`; 1 for one. */
  tryGroup: number
  /** Every member of a group that passed is tried alone as well, and a failure there is written down as masked. */
  groupAudit: boolean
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
  tests: Record<string, PlannedTest>
  /**
   * Per mutant, the test files whose tests, failing or looping with it, leave
   * it open to the tests after them in the round. Any other such failure
   * marks the mutant found, and the tests after pass it over, as a first run
   * of the file is then to decide. These files have been run with the mutant
   * and failed or were settled, and the main process would put the mutant back
   * to pending at the round's end all the same. Empty without `--strict`,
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
  /** Of `probe`, the files whose pass is one worker's: the worker that claims it goes through every test, probing those not listed, and tries nothing; the others try and probe nothing. */
  measure: string[]
  /**
   * Tests that fail with no mutant on. A pass that measures their file
   * leaves them out, as the runs of the whole file do: what the tests after
   * them reach is then seen as those runs will have it.
   */
  ignore: string[]
  /**
   * Of `ignore`, the tests that fail with no mutant on every time, not the
   * flaky ones: failing, they leave the tests after them what the suite's
   * run does, where a flaky one that fails may not.
   */
  fails: string[]
  /**
   * Per test file, the tests the first process to load it collected to run,
   * in their order: the suite's, which a process is held to before a run of
   * a test in doubt counts, see `unclean` in `src/runtime/runner.ts`.
   */
  suite: Record<string, string[]>
  /** Tests that skipped themselves in the process that first collected their file, with no mutant on before them there, as the suite's run skips them. */
  skips: string[]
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
  /** Mutants that are tried one at a time: a group they were in was stopped, died, or left its worker unfit, see `src/groups.ts`. */
  solo: number[]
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
  /** Per test file, its tests of `tests`, so that a process can tell before it loads the file whether any of their tries is left untaken. */
  driven: Record<string, string[]>
  /** Per test file, the most resident memory a worker had at the end of one of its tests, unmutated, where that was measured. */
  rss: Record<string, number>
  /**
   * Per test file with tries in the round whose runs to be copied before a
   * test are all trials of leads (`WholeJob.checksLead`): how many of its
   * processes are to make them. Any process that finds such a run open takes
   * it otherwise, and each that does leaves the tries it was given to the
   * next round.
   */
  walkers: Record<string, number>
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
  /**
   * With `trial`, for a test that can be run twice: the run is to show that a
   * failure the test had with the mutant while trying it in a worker, with
   * its file to itself, was not what earlier tries there left behind. That
   * try had the file to itself, so this run need not: it goes beside the
   * file's other runs and tries. So no mutant may ever have been on in the
   * copy's line of processes: it is made before the file loads, or before the
   * test (`before`) by a process that loaded the file and ran the tests before
   * it with no mutant on, never by a process that tried mutants.
   */
  checksLead?: boolean
  /** With `checksLead`, what the test took with no mutant on, from which the limits of its try are reckoned. */
  trialMs?: number
  /** With `checksLead`, how many loop iterations the test ran with no mutant on, from which its try's count was reckoned. */
  trialLoops?: number
  /**
   * With `checksLead`, made in place of the try with its file to itself that
   * a test is to make of a mutant it failed or looped with next to other runs
   * of its file: the file has no other process in the round, so that a
   * failure here is that try's and the trial's at once.
   */
  alone?: boolean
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
   * The first site of a module whose begin the copy is made at instead, where
   * the mutant's module begins after something was opened that a copy made
   * there would share: up to that earlier begin no code of the mutant's
   * module has run either, and the copy is made only where none has.
   */
  from?: number
  /** The sites of the mutant's module, `[first, end)`, for `from`. */
  module?: [number, number]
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
  /** The test tries its mutants one at a time: it drew from `Math.random`, or did too little for a group, see `groupable`. */
  single?: boolean
  /**
   * A process passed the test twice with no mutant on, as one does a test in
   * `doubted`, where the tests before it had left it what the suite's run
   * does: no mutant had been on in the process, and each test the suite runs
   * before it had run there once, as the suite runs it, and ended as it ends
   * there. In a process that runs them too, a failure of the run without a
   * mutant after a try is then that mutant's doing. A pass with a mutant on
   * says nothing of this, as the mutant can be what lets the test run again.
   */
  twice?: true
  /**
   * A try failed and the run without the mutant after it failed too, in a
   * process that ran the tests before it and had not seen it pass twice. A
   * process runs it twice with no mutant on before it tries anything. Only a
   * failure of either run where the tests before it had left it what the
   * suite's run does, as for `twice`, counts: the first makes it
   * `stumbled`, and one more makes it a test that cannot run twice.
   */
  doubted?: true
  /**
   * In doubt, the test failed a run with no mutant on, its first or its
   * second, where the tests before it had left it what the suite's run does,
   * as for `twice`: one more such failure, in another process, marks it, as
   * a test whose unmutated run fails is given one more worker.
   */
  stumbled?: true
  /**
   * Of `mutants`, those another test's failure with them came to nothing for,
   * which the test has not tried: it tries them whatever another test of the
   * round finds with them.
   */
  released?: number[]
}

/** The object instrumented code reads; property names are short because they are inlined at every site. */
export interface Runtime {
  /**
   * Negative while the probes are to watch the run, as in a test's run with
   * no mutant on; any other value turns them off. Which mutants are on is `q`'s.
   */
  a: number
  /**
   * Per site with mutants, 0 for none of them on, `i + 1` for its `i`-th,
   * and bit 15 set by the switch once that mutant's code runs. Several sites
   * can have one on at once, see `src/groups.ts`.
   */
  q: Uint16Array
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

/** The keys of the two prototypes as a realm of its own has them, the same for every runtime: making a realm takes milliseconds. */
let pristine: [string[], string[], number, number] | undefined

/**
 * The check behind `Runtime.k`, over the built-ins of `realm`. What it
 * compares with is taken as the runtime is made, before any test file loads,
 * and the keys of the two prototypes against a realm of its own: code a
 * worker loaded before the runtime was made could have added to them already.
 */
function builtinsCheck(realm: typeof globalThis): () => boolean {
  const { Object, Set, Map, Array } = realm
  const arrayIterator = Object.getPrototypeOf(new Array()[Symbol.iterator]())
  const taken = [
    [realm, 'Set'],
    [realm, 'Map'],
    [realm, 'Object'],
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

/** The binding `channelWatch` makes for the runner to tell a test that nothing can wake before its limit, see `endHung` there. */
export const HUNG_GLOBAL = '__vitant_hung'

export interface HookObserver {
  /** The module of Vitest that was rewritten, once it has loaded. */
  patched: { module: string; hash: string } | false
  /** Called as a hook with a deadline begins; what it returns follows the hook, see `MutationRunner`. */
  start?: (timeout: number) => object | undefined
  /** Called as a test with a deadline begins, with the timer Vitest set for it, see `endHung` in the runner. */
  test?: (timer: unknown) => void
}

/**
 * The runtime for code that runs in `realm`: the built-ins it remembers and
 * checks are that realm's, since those are the ones the code calls. A
 * conformance check runs each test in a realm of its own and makes the
 * runtime from outside it; evaluating this function's text inside the realm
 * instead breaks on every name it takes from this module.
 */
export function createRuntime(siteCount: number, mutantCount: number, realm: typeof globalThis = globalThis): Runtime {
  const { Object, Set, Math, Number, Array, Reflect } = realm
  const runtime: Runtime = {
    a: -1,
    q: new Uint16Array(siteCount),
    h: new Uint8Array(siteCount),
    i: new Uint8Array(mutantCount),
    b: new Int32Array(siteCount),
    v: 0,
    P: types.isProxy,
    G: Object.getOwnPropertyDescriptor,
    O: Object.getPrototypeOf,
    B: Object,
    g: realm,
    s: null,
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
        realm.isFinite,
        realm.isNaN,
        realm.parseFloat,
        realm.parseInt,
        Number,
        realm.String,
        realm.Boolean,
      ]),
    ),
    A: Set.prototype.has.bind(new Set<unknown>([Array.isArray, Object.is])),
    y: Reflect.apply,
    k: builtinsCheck(realm),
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
    // Counted once the send has returned. Where the stack runs out the send
    // throws before writing, and a call counted then is never answered: a
    // copy would wait for it until its clock ran out. A send that throws
    // after writing would have to run out of stack just past a write the pipe
    // could not take at once.
    const result = send.apply(this, args)
    if (sent && sent.t === 'q') unanswered.add(sent.i)
    return result
  }
  process.prependListener('message', (message) => {
    const answer = envelope(message, 0)
    if (answer && answer.t === 's') unanswered.delete(answer.i)
  })
}
// Every timer and immediate of Node's from the start, those it makes for
// itself included, and the handles there before the project's code runs.
const hung = require('node:vm').runInThisContext('let ${HUNG_GLOBAL} = { on: false, base: 0, pending: new Set(), check: undefined }; ${HUNG_GLOBAL}')
if (process.env.VITANT_FORK && require('node:worker_threads').isMainThread) {
  let promises = false
  let limit = 1024
  const hook = require('node:async_hooks').createHook({
    init(_id, type, _trigger, resource) {
      if (type === 'PROMISE') promises = true
      if (type !== 'Timeout' && type !== 'Immediate') return
      hung.pending.add(resource)
      if (hung.pending.size <= limit) return
      for (const held of hung.pending) if (held._destroyed) hung.pending.delete(held)
      limit = Math.max(1024, hung.pending.size * 2)
    },
    // A hook told of promises slows every one; a Node without the option tells.
    trackPromises: false,
  })
  hook.enable()
  void new Promise(() => {})
  if (!promises) {
    const addon = require(process.env.VITANT_FORK)
    const probe = setTimeout(() => {}, 1)
    hung.base = typeof addon.quietLoopNow === 'function' ? addon.quietLoopNow() - probe._idleStart : 0
    hung.on = typeof addon.quietStart === 'function' && addon.quietStart((now, otherDueIn) => hung.check?.(now, otherDueIn))
    clearTimeout(probe)
  }
  if (!hung.on) {
    hook.disable()
    hung.pending.clear()
  }
}
`

export function sessionPaths(dir: string) {
  return {
    config: path.join(dir, 'config.json'),
    /** Uint32 per site: id of its first mutant, plus one trailing total. */
    sites: path.join(dir, 'sites.bin'),
    /** One byte per mutant, 1 when the unmutated run can tell whether it changes a value. */
    tracked: path.join(dir, 'tracked.bin'),
    /** Int32 per site, its outermost function, and then per site the nearest site with mutants around it, see `SiteTree`. */
    tree: path.join(dir, 'tree.bin'),
    /** One byte per mutant, written by whichever worker decides its fate. */
    state: path.join(dir, 'state.bin'),
    /** The `RoundPlan` of the current round; absent in the first. */
    plan: path.join(dir, 'plan.json'),
    results: path.join(dir, 'results'),
    /** One empty file per test, or chunk of a test's mutants, a worker took on in the current round. */
    claims: path.join(dir, 'claims'),
    /** One file per worker, named by its process id: Int32s, the mutant it has on for a test, -1, or a group, see `tryingWords`. */
    trying: path.join(dir, 'trying'),
    /** One directory per test file a whole-file run of which is under way and must be the only one, see `WholeJob.exclusive`. */
    locks: path.join(dir, 'locks'),
    /** One file per test file: the most a whole-file run of it in a copy was seen to hold that no other process shares, in bytes. */
    held: path.join(dir, 'held'),
    /** One file per kind of copy and test file: a byte for each copy for a run of the file that ended by a signal without a verdict, see `COPIES_LOST_FOR_GOOD`. */
    lost: path.join(dir, 'lost'),
    /** The copies made for whole-file runs that are under way, with what each is expected to hold, and the processes waiting for room to make one. */
    room: path.join(dir, 'room'),
    runner: path.join(dir, 'runner.mjs'),
    /** Loaded by a worker that is to be copied before anything else, see `channelWatch`. */
    preload: path.join(dir, 'preload.cjs'),
    /** The temp directory of this process while Vitest is created, where Vitest from version 4 keeps the modules it hands the workers. */
    temp: path.join(dir, 'temp'),
  }
}

/**
 * A file as reports, the cache and messages name it: relative to the project
 * and with the same separators on every platform, so that what one machine
 * wrote reads the same on another.
 */
export function relative(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join('/')
}
