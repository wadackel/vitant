import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { heldFile, type MainMemory, noteHeld, noteMainMemory, residentBound, roomSpare } from '../src/session.ts'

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

describe('the most a run of a whole file may hold', () => {
  it('is what the run was let in on and a quarter more, where that is above its share of the machine', () => {
    expect(residentBound({ seen: 1 * GB, need: 3.6 * GB, share: 3 * GB })).toBeCloseTo(4.5 * GB)
  })

  it('is its share of the machine where it was let in on less: four runs let in on 2.4 GB held 3.5 GB each', () => {
    expect(residentBound({ seen: 2.36 * GB, need: 2.36 * GB, share: 3 * GB })).toBe(3 * GB)
  })

  it('is never more than four times what the file was seen to hold and a gigabyte', () => {
    expect(residentBound({ seen: 0.1 * GB, need: 0.1 * GB, share: 3 * GB })).toBeCloseTo(1.4 * GB)
  })
})

describe('what a run of a file is taken to need', () => {
  it('only rises', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vitant-held-'))
    try {
      noteHeld(dir, '/project/a.test.ts', 300)
      noteHeld(dir, '/project/a.test.ts', 200)
      expect(fs.readFileSync(heldFile(dir, '/project/a.test.ts'), 'utf8')).toBe('300')
      noteHeld(dir, '/project/a.test.ts', 500)
      expect(fs.readFileSync(heldFile(dir, '/project/a.test.ts'), 'utf8')).toBe('500')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
