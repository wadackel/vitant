// When a worker has held too much to go on trying mutants, apart from the
// readings it is given, so that each case of the rule can be checked alone.

/** What a process holds, in bytes: its live heap and its resident size. */
export interface Held {
  heap: number
  rss: number
}

/**
 * Whether a worker holding `now` should hand its tries over to a fresh one.
 * Its live heap may reach `limit`, its resident size half as much again. A
 * worker already past either limit in `held`, as it made its first try, is
 * bounded by what it held then instead: one in its place runs the same tests
 * to the same point. Each measure may add a quarter of what it held, or
 * `room()` if that is less, and reach its limit in any case. Bounding only
 * the measure that was past held the other to its limit: with tailwindcss's
 * file replayed, 149 processes in a row were let go after eight tries each,
 * where a quarter more than what each held let one go on for 236. A quarter
 * alone held `fixtures/ballast`'s heap of 10 MB to a few megabytes more.
 */
export function memoryExceeded(now: Held, options: { limit: number; held: Held | undefined; room: () => number }): boolean {
  const { limit, held } = options
  const caps: Held = { heap: limit, rss: limit * 1.5 }
  if (now.heap <= caps.heap && now.rss <= caps.rss) return false
  if (!held || (held.heap <= caps.heap && held.rss <= caps.rss)) return true
  const room = options.room()
  const bound = (measure: keyof Held) => Math.max(caps[measure], held[measure] + Math.min(held[measure] / 4, room))
  return now.heap > bound('heap') || now.rss > bound('rss')
}
