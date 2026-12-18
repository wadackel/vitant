let sold = false

/** Sells the show's one seat: a second sale in one process is refused. */
export function sell(row: number): string {
  if (sold) throw new Error('sold out')
  sold = true
  return `row ${row}`
}
