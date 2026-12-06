// `journal.ts` opens its file as it loads, before `stock.ts` begins: the runs
// of the mutants that run as `stock.ts` loads are copies made as
// `journal.ts` begins, where nothing is open yet.
import { expect, it } from 'vitest'
import { initial, restock } from '../src/stock'

it('restocks as it loads', () => {
  expect(initial).toBe(6)
})

it('restocks nothing', () => {
  expect(restock(0)).toBe(0)
})
