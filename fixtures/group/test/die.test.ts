import { expect, it } from 'vitest'
import { add, guard } from '../src/die'
import { spin } from '../src/spin'

it('guards, then adds', () => {
  spin()
  expect(guard(false)).toBe('guarded')
  expect(add(1, 2)).toBe(3)
})
