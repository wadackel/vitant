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
 * measure already past its limit in `held`, as the worker made its first try,
 * is bounded by what it held then instead: one in its place runs the same
 * tests to the same point. It may add a quarter of that, or `room()` if that
 * is less; a measure under its limit then keeps the limit, as a small heap
 * would otherwise be let go for a few megabytes in a worker its resident size
 * took past the limit.
 */
export function memoryExceeded(now: Held, options: { limit: number; held: Held | undefined; room: () => number }): boolean {
  const { limit, held, room } = options
  const past = (measure: keyof Held, cap: number): boolean => {
    if (now[measure] <= cap) return false
    const before = held?.[measure] ?? 0
    return before <= cap || now[measure] > before + Math.min(before / 4, room())
  }
  return past('heap', limit) || past('rss', limit * 1.5)
}
