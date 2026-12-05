import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { type MainMemory, noteMainMemory, roomSpare } from '../src/session.ts'

const GB = 1024 ** 3

describe('the room left to the rest of the machine', () => {
  it('keeps back what the main process may take on again, up to the most it has held', () => {
    expect(roomSpare(16 * GB, { peak: 3 * GB, now: 1.9 * GB })).toBeCloseTo(1 * GB + 1.1 * GB)
  })

  it('keeps back a sixteenth of the machine alone where the main process holds the most it has', () => {
    expect(roomSpare(16 * GB, { peak: 2 * GB, now: 2 * GB })).toBe(1 * GB)
    expect(roomSpare(16 * GB, { peak: 0, now: 0 })).toBe(1 * GB)
  })

  it('reads back what the main process wrote of itself', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vitant-room-'))
    try {
      const file = path.join(dir, 'main')
      noteMainMemory(file)
      const memory: MainMemory = JSON.parse(fs.readFileSync(file, 'utf8'))
      expect(memory.now).toBeGreaterThan(0)
      expect(memory.peak).toBeGreaterThanOrEqual(memory.now)
      expect(fs.readdirSync(dir)).toEqual(['main'])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
