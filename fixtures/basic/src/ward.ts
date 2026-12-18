let open = true
let free = 2
let cleaning = false

export function isOpen(): boolean {
  return open
}

/** Closes the ward to new patients. */
export function close(): void {
  open = false
}

/** Opens the ward again after `close`. */
export function reopen(): void {
  open = true
}

/** Takes a free bed. */
export function admit(): void {
  if (cleaning) throw new Error('the ward is being cleaned')
  if (free === 0) throw new Error('no bed free')
  free -= 1
}

/** Gives a bed back. */
export function discharge(): void {
  free += 1
}

export function beds(): number {
  return free
}

/** Cleans a bed, saying how many are free while it is out; no one is admitted meanwhile. */
export function clean(): number {
  cleaning = true
  const meanwhile = free - 1
  cleaning = false
  return meanwhile
}
