let next = 1
const issued = new Set<number>()

/** Takes a badge back, so that the count of badges out goes down again. */
export function revoke(badge: number): void {
  issued.delete(badge)
}

/** Issues a badge with a number no badge out has. */
export function issue(): number {
  const badge = next
  next = next + 1
  if (issued.has(badge)) throw new Error(`badge ${badge} issued twice`)
  issued.add(badge)
  return badge
}

export function out(): number {
  return issued.size
}

/** What a badge shows: its number in three digits at least. */
export function print(badge: number): string {
  if (badge < 0) return `-${print(-badge)}`
  return String(badge).padStart(3, '0')
}
