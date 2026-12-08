let ready = false
let printed = 0

export function prepare(): void {
  ready = true
}

export function label(n: number): string {
  if (!ready) throw new Error('not prepared')
  return n > 2 ? 'big' : 'small'
}

/** Prints once per process, once the labels are prepared: a second call throws. */
export function banner(n: number, prefix: string): string {
  printed += 1
  if (printed > 1 || !ready) throw new Error('printed twice or unprepared')
  if (n < 0) throw new Error('negative')
  const tag = n % 2 === 0 ? 'even' : 'odd'
  return `${prefix.trim()}:${n * 2}:${tag.trimEnd()}`
}
