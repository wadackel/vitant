/** Keeps the processor busy for `ms` milliseconds and says how many turns that took. */
export function spin(ms: number): number {
  const end = Date.now() + ms
  let turns = 0
  while (Date.now() < end) turns++
  return turns
}
