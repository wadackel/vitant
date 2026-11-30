let held = false

export function hold(): void {
  if (held) throw new Error('the latch is held')
  held = true
}

export function release(): void {
  held = false
}

export function share(total: number, parts: number): number {
  return Math.floor(total / parts) + (total % parts > 1 ? 1 : 0)
}
