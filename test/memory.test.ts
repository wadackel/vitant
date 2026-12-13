import { describe, expect, it } from 'vitest'
import { memoryExceeded } from '../src/runtime/memory.ts'

const MB = 1024 * 1024
const limit = 64 * MB
const plenty = () => 1024 * MB

describe('memoryExceeded', () => {
  it('holds a worker that was under the limit at its first try to the limit', () => {
    const held = { heap: 10 * MB, rss: 80 * MB }
    expect(memoryExceeded({ heap: 60 * MB, rss: 90 * MB }, { limit, held, room: plenty })).toBe(false)
    expect(memoryExceeded({ heap: 65 * MB, rss: 90 * MB }, { limit, held, room: plenty })).toBe(true)
    expect(memoryExceeded({ heap: 10 * MB, rss: 97 * MB }, { limit, held, room: plenty })).toBe(true)
    expect(memoryExceeded({ heap: 65 * MB, rss: 90 * MB }, { limit, held: undefined, room: plenty })).toBe(true)
  })

  it('lets a worker past the limit at its first try add a quarter of what it held', () => {
    const held = { heap: 100 * MB, rss: 200 * MB }
    expect(memoryExceeded({ heap: 125 * MB, rss: 250 * MB }, { limit, held, room: plenty })).toBe(false)
    expect(memoryExceeded({ heap: 126 * MB, rss: 200 * MB }, { limit, held, room: plenty })).toBe(true)
    expect(memoryExceeded({ heap: 100 * MB, rss: 251 * MB }, { limit, held, room: plenty })).toBe(true)
  })

  it('cuts what it may add to the room the machine has for it', () => {
    const held = { heap: 100 * MB, rss: 200 * MB }
    expect(memoryExceeded({ heap: 100 * MB, rss: 210 * MB }, { limit, held, room: () => 10 * MB })).toBe(false)
    expect(memoryExceeded({ heap: 100 * MB, rss: 211 * MB }, { limit, held, room: () => 10 * MB })).toBe(true)
    expect(memoryExceeded({ heap: 100 * MB, rss: 200 * MB + 1 }, { limit, held, room: () => 0 })).toBe(true)
  })

  // As `fixtures/ballast` on a macOS runner: its file's 128 MB lie outside the
  // heap, and the heap read at the first try was a tenth of the limit.
  it('lets a measure that was under its limit reach the limit where the other was past it', () => {
    const held = { heap: 10 * MB, rss: 180 * MB }
    expect(memoryExceeded({ heap: 14 * MB, rss: 182 * MB }, { limit, held, room: plenty })).toBe(false)
    expect(memoryExceeded({ heap: 14 * MB, rss: 182 * MB }, { limit, held: { heap: 0, rss: 180 * MB }, room: plenty })).toBe(false)
    expect(memoryExceeded({ heap: 65 * MB, rss: 182 * MB }, { limit, held, room: plenty })).toBe(true)
  })

  // As tailwindcss's replayed `canonicalize-candidates.test.ts`: a heap just
  // under its limit at the first try may pass it as the tries go on.
  it('lets a measure that was just under its limit add as much where the other was past it', () => {
    const held = { heap: 60 * MB, rss: 200 * MB }
    expect(memoryExceeded({ heap: 75 * MB, rss: 210 * MB }, { limit, held, room: plenty })).toBe(false)
    expect(memoryExceeded({ heap: 76 * MB, rss: 210 * MB }, { limit, held, room: plenty })).toBe(true)
    expect(memoryExceeded({ heap: 65 * MB, rss: 210 * MB }, { limit, held, room: () => 2 * MB })).toBe(true)
  })
})
