let issued = false

/** Issues the day's one ticket: a second in one process is refused. */
export function issue(day: number): string {
  if (issued) throw new Error('one ticket a day')
  issued = true
  return `day ${day}`
}
