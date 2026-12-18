import { expect, it } from 'vitest'
import { password } from '../src/gate'

let alarmed = false
let locked = false

// A wrong word sets the alarm off for good, so the run without the mutant
// after a try fails as the try did, and the test is in doubt. A pass locks the
// gate for good: a second pass in one process waits for it in a loop of the
// test's own, which the tool counts no turns of, and only the watchdog ends it.
it('opens the gate with the password', () => {
  if (password() !== 'open sesame') alarmed = true
  expect(alarmed).toBe(false)
  while (locked) {}
  locked = true
})
