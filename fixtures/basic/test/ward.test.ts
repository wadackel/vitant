import { expect, it } from 'vitest'
import { admit, beds, clean, close, discharge, isOpen, reopen } from '../src/ward'

// The mutants of `reopen` pass this test and leave the ward closed: the next
// test fails where they are tried in the first round, and from then on the
// file's processes run the tests before each test they try.
it('closes for the night and opens again', () => {
  close()
  expect(isOpen()).toBe(false)
  reopen()
})

it('is open in the morning', () => {
  expect(isOpen()).toBe(true)
})

// Slow enough that its mutants are tried from the second round on. With
// `cleaning = true` for `cleaning = false` it passes and leaves the ward
// closed to patients.
it('cleans a bed while the others stay free', async () => {
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(clean()).toBe(beds() - 1)
})

// Runs twice in one process as it is. Its first try, with `admit` doing
// nothing, leaves a bed too many, so the run without it fails: it is in
// doubt. In the second round a process that tried the cleaning test's mutant
// comes to it next, and its first run with no mutant on fails there; taken as
// a sign that it cannot run twice, that had marked it.
it('admits a patient and discharges them', () => {
  admit()
  discharge()
  expect(beds()).toBe(2)
})
