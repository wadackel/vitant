import { beforeEach, expect, it } from 'vitest'
import { certificates, expired, trusted } from '../src/bundle'
import { readSystemStore } from './store'

beforeEach(() => readSystemStore())

const pem = (body: string) => `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----`

it('reads the certificates of a bundle', () => {
  expect(certificates([pem(' MIIB\nAAAA '), 'junk', pem('MIIC')].join('\n'))).toEqual(['MIIBAAAA', 'MIIC'])
})

it('ignores an end with no begin', () => {
  expect(certificates('-----END CERTIFICATE-----\nMIIB')).toEqual([])
})

it('knows an expired certificate', () => {
  expect(expired(10, 20)).toBe(true)
  expect(expired(30, 20)).toBe(false)
})

it('trusts a name or a wildcard over it', () => {
  expect(trusted(['example.org'], 'example.org')).toBe(true)
  expect(trusted(['*.example.org'], 'api.example.org')).toBe(true)
  expect(trusted(['*.example.org'], 'example.com')).toBe(false)
})
