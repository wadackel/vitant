import { describe, expect, it } from 'vitest'
import { outgrewTries } from '../src/session.ts'

const MB = 1024 * 1024

describe('a process that tries mutants hands over', () => {
  const limit = 1333 * MB

  it('not for what it held before its first try', () => {
    expect(outgrewTries({ heap: 2500 * MB, rss: 3600 * MB }, { heap: 2400 * MB, rss: 3500 * MB }, limit)).toBe(false)
  })

  it('once its live heap has grown past the limit since then', () => {
    expect(outgrewTries({ heap: 1800 * MB, rss: 2000 * MB }, { heap: 400 * MB, rss: 1900 * MB }, limit)).toBe(true)
  })

  it('once its resident size has grown past one and a half times the limit since then', () => {
    expect(outgrewTries({ heap: 500 * MB, rss: 2500 * MB }, { heap: 400 * MB, rss: 400 * MB }, limit)).toBe(true)
    expect(outgrewTries({ heap: 500 * MB, rss: 2300 * MB }, { heap: 400 * MB, rss: 400 * MB }, limit)).toBe(false)
  })
})
