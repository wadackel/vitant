import fs from 'node:fs'
import { expect, it } from 'vitest'
import { jars, putBack, stock, take } from '../src/shelf'

let open = false

// Given a signal, waits for the stock test of the other file to have failed
// with the mutant of `stock`, as it does in the first round that runs the
// tests before it, the third. It waits only once the stock test below has
// failed without the shop open, in the second round, and has a limit that
// covers the wait, which Vitest's five seconds would cut short.
it('opens the shop', async () => {
  open = true
  const signal = process.env.SHELF_SIGNAL
  if (!signal || !fs.existsSync(`${signal}.armed`)) return
  for (let waited = 0; !fs.existsSync(signal) && waited < 20_000; waited += 50) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  await new Promise((resolve) => setTimeout(resolve, 1_000))
}, 30_000)

// Slow, so its mutant is tried from the second round on, and fails there in a
// process that skipped the shop's opening: the mutant stays open for the third,
// where the stock test of the other file fails with it first, and a process
// that takes this test's mutants has none left to try and skips it.
it('stocks the shelf', async () => {
  await new Promise((resolve) => setTimeout(resolve, 100))
  if (!open && process.env.SHELF_SIGNAL) fs.writeFileSync(`${process.env.SHELF_SIGNAL}.armed`, '')
  expect(open).toBe(true)
  stock()
  expect(jars).toBe(3)
})

// Runs twice in one process as it is. Its first try, of a mutant of
// `putBack`, leaves a jar off the shelf, so the run without it fails: it is in
// doubt. After the stock test was skipped the shelf is empty, and its first
// run with no mutant on fails there.
it('takes a jar and puts it back', () => {
  expect(jars).toBe(3)
  take()
  expect(jars).toBe(2)
  putBack()
  expect(jars).toBe(3)
})
