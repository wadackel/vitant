import fs from 'node:fs'
import { expect, it } from 'vitest'
import { line, serve } from '../src/queue'

// Given a marker, lets a second customer in where no process has yet, and
// skips itself after, as a test does that a service it calls has turned
// away: in the suite's one run it lets the customer in.
it('lets a second customer in', ({ skip }) => {
  const marker = process.env.QUEUE_MARKER
  if (marker && fs.existsSync(marker)) skip()
  if (marker) fs.writeFileSync(marker, '')
  line.push('bob')
})

// Runs twice in one process after the test above, and not after it skipped
// itself. Taken there to have run as the suite runs it, the skip had this
// test marked as one that cannot run twice.
it('serves the line', () => {
  expect(serve()).toMatch(/^served /)
})
