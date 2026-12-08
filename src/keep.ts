// A pool for Vitest 4 and 5's custom pool API (`pool: { name, createPoolWorker }`,
// documented as experimental) whose workers that hand their files to copies
// outlive the Vitest call. Vitest stops every worker at the end of a call,
// and a round of this tool is one call: each round after the first started
// its workers again, a second or so each on an application's files.
//
// Every worker is the project's own `ForksPoolWorker` running Vitest's own
// entry; what this changes is only when one is stopped. A worker started for
// a call with `isolate: false`, which only a worker that hands each file to a
// copy is (see `RoundPlan.handed`), is not stopped as the call ends: its
// `stop` is answered here, and a later call that asks for a worker of the
// same project, environment, arguments and variables is handed it, its
// `start` answered here as well. Such a worker has run nothing of the
// project, so it is what a worker started for the later call would be once
// it takes the `VITEST_POOL_ID` that call gives it, which its first `start`
// set: a project can name what one worker holds at a time after it.

import { POOL_ID_MESSAGE } from './session.ts'

/** What this needs of Vitest's `ForksPoolWorker`, from `vitest/node`. */
interface Inner {
  on(event: string, callback: Listener): void
  send(message: unknown): void
  start(): Promise<void>
  stop(): Promise<void>
}

interface Request {
  __vitest_worker_request__?: boolean
  type?: string
  poolId?: number
  context?: { config?: { isolate?: boolean } }
}

/** What Vitest hands `createPoolWorker`; the fields a kept worker has to match. */
interface Options {
  project: { name: string }
  environment: { name: string }
  execArgv: string[]
  env: Record<string, string | undefined>
}

type Listener = (...args: unknown[]) => void

interface Kept {
  inner: Inner
  key: string
  alive: boolean
  /** The worker that takes what it sends, if any. */
  owner: KeptWorkerLike | undefined
}

interface KeptWorkerLike {
  receive(event: string, args: unknown[]): void
}

export interface KeptPool {
  pool: { name: string; createPoolWorker: (options: Options) => unknown }
  /** How many workers were handed to a later call instead of started. */
  adopted(): number
  /** Stops every worker still kept, for the end of the run. */
  release(): Promise<void>
}

export function keptPool(ForksPoolWorker: new (options: Options) => Inner): KeptPool {
  /** Workers waiting for a later call, oldest first. */
  const idle: Kept[] = []
  let adopted = 0

  class KeptWorker implements KeptWorkerLike {
    // Not 'forks': Vitest's pool takes a worker of that name to be its own.
    readonly name = 'vitant'
    readonly cacheFs = true
    private kept: Kept | undefined
    private listeners: [string, Listener][] = []
    /** What is sent to the worker waits for its start. */
    private queue: Promise<void> = Promise.resolve()
    /** Whether this worker is to outlive the call, which its `start` says. */
    private keep = false
    private readonly options: Options

    constructor(options: Options) {
      this.options = options
    }

    on(event: string, callback: Listener): void {
      this.listeners.push([event, callback])
    }

    off(event: string, callback: Listener): void {
      this.listeners = this.listeners.filter(([name, listener]) => name !== event || listener !== callback)
    }

    deserialize(data: unknown): unknown {
      return data
    }

    /** The worker is started with its `start` message, which says whether it is one to keep. */
    async start(): Promise<void> {}

    async stop(): Promise<void> {
      const kept = this.kept
      if (!kept) return
      await this.queue
      kept.owner = undefined
      this.kept = undefined
      if (this.keep && kept.alive) idle.push(kept)
      else await kept.inner.stop()
    }

    receive(event: string, args: unknown[]): void {
      for (const [name, listener] of this.listeners) if (name === event) listener(...args)
    }

    send(message: Request): void {
      if (message?.__vitest_worker_request__ && message.type === 'start') return this.begin(message)
      if (message?.__vitest_worker_request__ && message.type === 'stop' && this.keep && this.kept?.alive) return this.answer({ type: 'stopped' })
      const kept = this.kept!
      this.queue = this.queue.then(() => kept.inner.send(message))
    }

    private begin(message: Request): void {
      this.keep = message.context?.config?.isolate === false
      const { project, environment, execArgv, env } = this.options
      const key = JSON.stringify([project.name, environment.name, execArgv, env])
      const at = this.keep ? idle.findIndex((kept) => kept.key === key && kept.alive) : -1
      if (at !== -1) {
        this.kept = idle.splice(at, 1)[0]
        this.kept.owner = this
        adopted++
        this.kept.inner.send({ [POOL_ID_MESSAGE]: message.poolId })
        return this.answer({ type: 'started' })
      }
      const inner = new ForksPoolWorker(this.options)
      const kept: Kept = { inner, key, alive: true, owner: this }
      this.kept = kept
      this.queue = inner.start().then(() => {
        for (const event of ['message', 'error', 'exit']) {
          inner.on(event, (...args: unknown[]) => {
            if (event === 'exit') kept.alive = false
            kept.owner?.receive(event, args)
          })
        }
        inner.send(message)
      })
    }

    /** Answers a request for the worker, as Vitest's entry would, without it. */
    private answer(response: object): void {
      const message = { __vitest_worker_response__: true, ...response }
      queueMicrotask(() => this.receive('message', [message]))
    }
  }

  // Not a plain object: Vitest merges what it is given into the project's
  // config with `deepMerge`, which keeps a pool the project names, `threads`
  // for one, over a plain object, and a class's instance takes its place.
  class Pool {
    readonly name = 'vitant'
    createPoolWorker(options: Options): KeptWorker {
      return new KeptWorker(options)
    }
  }

  return {
    pool: new Pool(),
    adopted: () => adopted,
    release: async () => {
      const all = idle.splice(0)
      await Promise.all(all.map((kept) => (kept.alive ? kept.inner.stop() : undefined)))
    },
  }
}
