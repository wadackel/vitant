import { expect, it } from 'vitest'
import { fingerprint, short } from '../src/fingerprint'

it('prints a body', () => {
  expect(short(fingerprint('MIIB'))).toBe(short(fingerprint('MIIB')))
  expect(fingerprint('MIIB')).not.toBe(fingerprint('MIIC'))
})

it('pads a short print', () => {
  expect(short(10)).toBe('000a')
})
