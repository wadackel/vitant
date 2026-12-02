// Whether WebAssembly is being compiled off the main thread. V8 compiles a
// module handed to `WebAssembly.compile` or `instantiate` on threads of its
// own and hands the result to the main thread when done: a copy of the
// process has none of those threads and never gets the module, and nothing
// Node lists as active says such a compile is under way. PGlite starts one
// as it is created, which lobehub's test files do while they load.

let pending = 0

/** Calls of WebAssembly's asynchronous compiles, since `countCompiles`, whose promise has not settled. */
export function compiling(): number {
  return pending
}

const COMPILES = ['compile', 'instantiate', 'compileStreaming', 'instantiateStreaming'] as const

/**
 * Puts a proxy of each of WebAssembly's asynchronous compiles in its place
 * that counts the call until its promise settles. The promise handed back
 * follows Node's, one step of the microtask queue behind it: a handler
 * attached to Node's own would mark a rejection nobody handled as handled,
 * which Vitest reports as an error of the run, and the one handed back
 * rejects as Node's would (docs/limits.md).
 */
export function countCompiles(wasm: typeof WebAssembly = WebAssembly): void {
  for (const name of COMPILES) {
    const descriptor = Object.getOwnPropertyDescriptor(wasm, name)
    if (typeof descriptor?.value !== 'function') continue
    const counted = new Proxy(descriptor.value as (...args: unknown[]) => Promise<unknown>, {
      apply: (target, self, args) => {
        const started = Reflect.apply(target, self, args)
        pending++
        return started.then(
          (value) => {
            pending--
            return value
          },
          (error: unknown) => {
            pending--
            throw error
          },
        )
      },
    })
    Object.defineProperty(wasm, name, { ...descriptor, value: counted })
  }
}
