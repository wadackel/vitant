import { expect, it } from 'vitest'
import { add, guard } from '../src/die'

it('guards, then adds', () => {
  expect(guard(false)).toBe('guarded')
  expect(add(1, 2)).toBe(3)
})
