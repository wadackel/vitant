/** Jars on the shelf. */
export let jars = 0

/** Puts a jar back. */
export function putBack(): void {
  jars += 1
}

/** Fills the shelf. */
export function stock(): void {
  jars = 3
}

/** Takes a jar off the shelf. */
export function take(): void {
  if (jars === 0) throw new Error('the shelf is empty')
  jars -= 1
}
