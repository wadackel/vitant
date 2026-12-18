let served = false

/** Serves the day's one customer: a second in one process is refused. */
export function serve(day: number): string {
  if (served) throw new Error('one customer a day')
  served = true
  return `day ${day}`
}
