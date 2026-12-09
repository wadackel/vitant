import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { addonTarget } from '../src/platform.ts'
import { faultedBeforeBeat } from './helpers/lost.ts'

const target = addonTarget()
const addon = target && path.join(import.meta.dirname, `../build/fork.${target.name}.node`)
// A copy has one thread: with the threads V8 gives its garbage collector, it would wait for one it does not have.
const watch = (takes: number, limit: number) =>
  spawnSync(process.execPath, ['--single-threaded', path.join(import.meta.dirname, 'supervise.mjs'), addon!, String(takes), String(limit)], { encoding: 'utf8' })

describe.runIf(addon && fs.existsSync(addon))('watching a copy of a process', () => {
  it('stops a copy that takes memory without end, and says it was for its memory', () => {
    const result = watch(0, 512)
    expect(result.stdout.trim(), result.stderr).toBe('Memory')
  }, 90_000)

  it('lets a copy end that stays under what it may hold', () => {
    const result = watch(128, 2048)
    expect(result.stdout.trim(), result.stderr).toBe('Done')
  }, 90_000)

  it('sets no limit on memory where none is given', () => {
    const result = watch(768, 0)
    expect(result.stdout.trim(), result.stderr).toBe('Done')
  }, 90_000)

  // A copy's event loop is never woken to say it is alive: one that waits is taken to be, for as long as it waits.
  const waits = (mode: string): string =>
    spawnSync(process.execPath, ['--single-threaded', path.join(import.meta.dirname, 'waits.mjs'), addon!, mode], { encoding: 'utf8' }).stdout.trim()

  it('refuses to watch for a quiet loop from a worker thread, whose env the main loop cannot call', () => {
    const result = spawnSync(process.execPath, [path.join(import.meta.dirname, 'quiet-thread.mjs'), addon!], { encoding: 'utf8' })
    expect(result.stdout.trim(), result.stderr).toBe('refused lived')
  }, 30_000)

  it('leaves a copy alone while its event loop waits for a timer, however long', () => {
    expect(waits('timer')).toBe('Done')
  }, 30_000)

  it('leaves a copy alone within its time while it waits with no end libuv can give', () => {
    expect(waits('unknown')).toBe('Done')
  }, 30_000)

  it('stops a copy that goes on in a callback past its time for its CPU time, not as one that waits', () => {
    expect(waits('spins')).toBe('Blocked')
  }, 30_000)

  it('stops a copy that waits past its time, as it would stop itself had it woken', () => {
    expect(waits('late')).toBe('Lost late')
  }, 30_000)

  it('stops a copy that sits without waiting in its event loop or using CPU time', () => {
    expect(waits('stuck')).toBe('Lost still')
  }, 30_000)

  it('leaves a copy alone while it sleeps and wakes in a callback, as one waiting for a lock file does', () => {
    expect(waits('polls')).toBe('Done polled')
  }, 30_000)

  it('leaves a copy alone while a child process of it works, and stops one whose child sleeps', () => {
    expect(waits('child')).toBe('Done')
    // Woken by what it writes, it is not taken for a copy waiting for another process of its file.
    expect(waits('child-writes')).toBe('Done')
    // Each child is gone, and reaped, before the next.
    expect(waits('children-reaped')).toBe('Done')
    expect(waits('child-idle')).toBe('Lost still')
  }, 30_000)

  it('stops a copy that sleeps and wakes in a callback past its time, and says nothing of polling for one that never went on', () => {
    expect(waits('polls-late')).toBe('Lost late')
  }, 30_000)

  it('stops a copy that sleeps and wakes in a callback before it has a time, which nothing else would end', () => {
    expect(waits('polls-untimed')).toBe('Lost still')
  }, 30_000)

  // What the record of a lost run says, from the addon itself, against what the basic e2e leaves out of its count.
  const lost = (signal: string, beats: number): string =>
    spawnSync(process.execPath, ['--single-threaded', path.join(import.meta.dirname, 'lost.mjs'), addon!, signal, String(beats)], { encoding: 'utf8' }).stdout.trim()

  it('says a copy that faulted before its first heartbeat did, and one that faulted later or was killed did not', () => {
    // SIGBUS is 10 only on macOS, where alone such faults are left out.
    const cases = [['SIGSEGV', 0, true], ['SIGSEGV', 2, false], ['SIGKILL', 0, false], ...(process.platform === 'darwin' ? [['SIGBUS', 0, true] as const] : [])] as const
    for (const [signal, beats, before] of cases) {
      const record = { lost: lost(signal, beats) }
      expect(record.lost).toMatch(/^signal \d+ after \d+ beats$/)
      expect(faultedBeforeBeat(record, 'darwin'), `${signal} after ${beats}: ${record.lost}`).toBe(before)
    }
  }, 30_000)

  const host = (mode: string): string =>
    spawnSync(process.execPath, ['--single-threaded', path.join(import.meta.dirname, 'host.mjs'), addon!, mode], { encoding: 'utf8' }).stdout.trim()

  it('stops a copy that runs a test file once it sits with no child, no CPU time and no turn of a loop', () => {
    expect(host('stuck')).toBe('-2')
  }, 30_000)

  it('leaves a copy that runs a test file alone while it waits for one it made', () => {
    expect(host('waits')).toBe('7')
  }, 30_000)

  it('leaves a copy that runs a test file alone while its event loop turns', () => {
    expect(host('turns')).toBe('5')
  }, 30_000)

  it('leaves a copy that runs a test file alone while its event loop waits for a timer', () => {
    expect(host('sleeps')).toBe('6')
  }, 30_000)

  it('stops a copy that runs a test file once its event loop has waited with no timer due for as long as it may sit still', () => {
    expect(host('idles')).toBe('-2')
  }, 30_000)

  it.each([
    ['though the copy is in a loop', 'loops'],
    ['though the copy uses next to no CPU time', 'turns'],
  ])('ends a copy whose process is gone, %s', async (_, mode) => {
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vitant-orphan-')), 'pid')
    // Nothing of the copy's is waited for: it would hold a pipe open for as long as it lives.
    spawnSync(process.execPath, ['--single-threaded', path.join(import.meta.dirname, 'orphan.mjs'), addon!, out, mode], { stdio: 'ignore' })
    const pid = Number(fs.readFileSync(out, 'utf8'))
    expect(pid).toBeGreaterThan(0)
    const alive = () => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    try {
      await expect.poll(alive, { timeout: 10_000, interval: 100 }).toBe(false)
    } finally {
      if (alive()) process.kill(pid, 'SIGKILL')
    }
  }, 30_000)
})
