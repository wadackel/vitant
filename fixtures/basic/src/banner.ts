let ready = false
let printed = 0

export function prepare(): void {
  ready = true
}

export function label(n: number): string {
  if (!ready) throw new Error('not prepared')
  return n > 2 ? 'big' : 'small'
}

/** Prints once per process: a second call throws. */
export function banner(n: number, prefix: string): string {
  printed += 1
  if (printed > 1) throw new Error('printed twice')
  if (n < 0) throw new Error('negative')
  const tag = n % 2 === 0 ? 'even' : 'odd'
  return `${prefix}:${n * 2}:${tag}`
}
