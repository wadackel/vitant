export const seats = ['front', 'back']
/** Who was sold which seat, in turn, and when the seats ran out. */
export const sold: string[] = []
let count = 0

/** What the stall says as it opens. */
export function greet(): string {
  return 'open'
}

/** Sells the next seat, while there is one, and notes it. */
export function sell(): string {
  const seat = seats.shift()
  if (seat === undefined) throw new Error('sold out')
  count += 1
  sold.push(`${count}: ${seat}`)
  if (seats.length === 0) sold.push('seats gone')
  return `seat ${seat}`
}
