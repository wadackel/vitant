import { expect, test } from 'vitest'
import { onPress } from '../src/press.ts'

// jsdom catches what a listener throws and fires `error` on the window, and
// Vitest's jsdom environment hands that to `uncaughtException`, whose
// handler calls the main process: all of it on the listener's stack. A
// mutant that has the press handed on for good makes that call where the
// stack runs out.
function makeBus() {
  const listeners: ((from: string) => void)[] = []
  return {
    on(fn: (from: string) => void) {
      listeners.push(fn)
    },
    dispatch(from: string) {
      for (const fn of listeners) {
        try {
          fn(from)
        } catch (error) {
          process.emit('uncaughtException', error as Error)
        }
      }
    },
  }
}

// Each press starts one frame further down, so that across them the stack
// runs out at every point of that call, sending the message included.
function padded(frames: number, then: () => void): void {
  if (frames === 0) then()
  else padded(frames - 1, then)
}

test('a press on the text reaches the canvas once', () => {
  const reached: number[] = []
  for (let pad = 0; pad < 64; pad++) {
    const bus = makeBus()
    let canvas = 0
    bus.on((from) => {
      if (from === 'canvas') canvas++
      onPress(from, bus)
    })
    padded(pad, () => bus.dispatch('text'))
    reached.push(canvas)
  }
  expect(reached.every((count) => count === 1)).toBe(true)
})

test('a press on the canvas stays there', () => {
  const bus = makeBus()
  let canvas = 0
  bus.on((from) => {
    if (from === 'canvas') canvas++
    onPress(from, bus)
  })
  bus.dispatch('canvas')
  expect(canvas).toBe(1)
})
