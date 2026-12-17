import { expect, it } from 'vitest'
import { tokens } from '../src/tokens'

// Fails with `[...kept]` as `[]` in every run: the second call is the one it checks.
it('hands every caller a copy of its own', () => {
  tokens('a b').push('c')
  expect(tokens('a b')).toEqual(['a', 'b'])
})
