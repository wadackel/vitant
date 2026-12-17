import fs from 'node:fs'
import { expect, it } from 'vitest'
import { sell } from '../src/booth'

// Given a quota, passes the first time it runs and fails after, as
// `fixtures/basic/test/postage-quota.test.ts` does.
it('checks the box office quota', () => {
  const quota = process.env.BOOTH_QUOTA
  if (quota && fs.existsSync(quota)) throw new Error('429 Too Many Requests')
  if (quota) fs.writeFileSync(quota, '')
})

// Cannot run twice in one process, after a test that fails in every process
// but the first.
it('sells the seat', () => {
  expect(sell(1)).toBe('row 1')
})
