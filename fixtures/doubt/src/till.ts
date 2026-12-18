let opened = false

/** Opens the day's till: a second opening in one process is refused. */
export function open(day: number): string {
  if (opened) throw new Error('opened today')
  opened = true
  return `day ${day}`
}
