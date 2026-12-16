import { expect, it } from 'vitest'
import { close, note, state } from '../src/unfit'
import { spin } from '../src/spin'

it('closes what it opens', () => {
  spin()
  state.open++
  close()
  note()
  expect(state.open).toBe(0)
})
