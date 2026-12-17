import fs from 'node:fs'
import { expect, it } from 'vitest'
import { jars, stock } from '../src/shelf'

let open = false

it('opens the store room', () => {
  open = true
})

// Slow as the shelf's stock test is, and failing in the second round as it
// does; failing with the mutant of `stock`, it tells the shelf's file so.
it('stocks three jars', async () => {
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(open).toBe(true)
  stock()
  if (jars !== 3 && process.env.SHELF_SIGNAL) fs.writeFileSync(process.env.SHELF_SIGNAL, '')
  expect(jars).toBe(3)
})
