import { it } from 'vitest'
import { check, half } from '../src/slow'

// Nothing check or half returns is asserted: a group with the slow mutant in
// ends by Vitest's time, and not by a failure of another member.
it('checks, then halves', { timeout: 50 }, () => {
  check('aaa!', false)
  half(4)
})
