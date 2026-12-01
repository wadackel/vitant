import { describe, expect, it } from 'vitest'
import { faultedBeforeBeat } from './helpers/lost.ts'

describe('telling a copy macOS made without its compiled code from other lost copies', () => {
  it('takes a fault before the first heartbeat on macOS', () => {
    expect(faultedBeforeBeat({ lost: 'signal 11 after 0 beats' }, 'darwin')).toBe(true)
    expect(faultedBeforeBeat({ lost: 'signal 10 after 0 beats' }, 'darwin')).toBe(true)
  })

  it('counts every other way a copy is lost', () => {
    for (const lost of ['still', 'exited 1 after 0 beats', 'signal 11 after 1 beats', 'signal 11 after 12 beats', 'signal 9 after 0 beats', 'signal 9 after 3 beats', 'waitpid No child processes (os error 10) after 0 beats', ''])
      expect(faultedBeforeBeat({ lost }, 'darwin'), lost).toBe(false)
    // A record the main process writes for a run it moved has no `lost`.
    expect(faultedBeforeBeat({}, 'darwin')).toBe(false)
  })

  it('counts a fault before the first heartbeat elsewhere', () => {
    expect(faultedBeforeBeat({ lost: 'signal 11 after 0 beats' }, 'linux')).toBe(false)
  })
})
