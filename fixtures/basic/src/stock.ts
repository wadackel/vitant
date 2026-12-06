import { journal } from './journal'

// Made as the module loads, after `journal.ts` opened its file, which a copy
// made as this module begins would share.
const note = journal('stock')

export function restock(count: number): number {
  note(`restock ${count}`)
  return count > 0 ? count * 2 : 0
}

export const initial = restock(3)
