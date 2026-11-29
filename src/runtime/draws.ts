// Whether a test drew random numbers. The probes judge a mutant from the
// values one unmutated run saw (docs/design.md, item 4), which says nothing
// where those values came from `Math.random`: in renovate a mutant of the
// index `sampleSize` draws came out equal to the original's in the run, the
// two tests that fail with it nine runs in ten were taken to be unable to,
// and the mutant was reported as survived without their file being run.

let count = 0

/** Calls of `Math.random` since `countDraws`, made with it in place, by whatever called it. */
export function draws(): number {
  return count
}

/**
 * Puts a proxy of `Math.random` in its place that counts its calls and
 * hands each to Node's, so that a test draws the numbers it would draw
 * without it, one for one. A function of its own would show a `prototype`
 * and its own source; the proxy differs from Node's only in which function
 * it is, in a source that names no function, and in being a proxy
 * (docs/limits.md). A test
 * that puts a function of its own there, as `vi.spyOn` with a mock does,
 * draws nothing that is counted, and its values are its own to repeat.
 */
export function countDraws(math: Math = Math): void {
  const descriptor = Object.getOwnPropertyDescriptor(math, 'random')!
  const counted = new Proxy(descriptor.value as () => number, {
    apply: (target, self, args) => {
      count++
      return Reflect.apply(target, self, args)
    },
  })
  Object.defineProperty(math, 'random', { ...descriptor, value: counted })
}
