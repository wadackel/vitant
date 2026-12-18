export const line = ['ann']
/** Who was served, in turn, and when the line ran out. */
export const served: string[] = []
let count = 0

/** Serves the next in line, and notes it. */
export function serve(): string {
  const next = line.shift()
  if (next === undefined) throw new Error('nobody in line')
  count += 1
  served.push(`${count}: ${next}`)
  if (line.length === 0) served.push('line empty')
  return `served ${next}`
}
