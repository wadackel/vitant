import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

// A module is imported by URL: a path with a drive letter is taken for one with a scheme of its own.
const draws = pathToFileURL(path.join(import.meta.dirname, '../src/runtime/draws.ts')).href

/** What a fresh process with V8's generator seeded prints of `body`, run before or after `countDraws`. */
function seeded(body: string, counted: boolean): unknown {
  const script = `import { countDraws, draws } from ${JSON.stringify(draws)}\nconst native = Math.random\n${counted ? 'countDraws()\n' : ''}${body}`
  const run = spawnSync(process.execPath, ['--random-seed=7', '--input-type=module', '-e', script], { encoding: 'utf8' })
  expect(run.status, run.stderr).toBe(0)
  return JSON.parse(run.stdout)
}

describe('counting draws of Math.random', () => {
  it('hands on every call, so that a test draws the numbers it would draw without it, and counts each', () => {
    const body = 'console.log(JSON.stringify({ values: Array.from({ length: 5 }, () => Math.random()), draws: draws() }))'
    const plain = seeded(body, false) as { values: number[]; draws: number }
    const counted = seeded(body, true) as { values: number[]; draws: number }
    expect(counted.values).toEqual(plain.values)
    expect(plain.draws).toBe(0)
    expect(counted.draws).toBe(5)
  })

  it('keeps the name, length and descriptor of Node\'s, and has no prototype', () => {
    const body =
      "const { value, ...rest } = Object.getOwnPropertyDescriptor(Math, 'random')\n" +
      "console.log(JSON.stringify({ rest, name: value.name, length: value.length, keys: Reflect.ownKeys(value), prototype: 'prototype' in value, tag: Object.prototype.toString.call(value) }))"
    expect(seeded(body, true)).toEqual(seeded(body, false))
  })

  // What a test can tell apart (docs/limits.md).
  it("differs from Node's in which function it is, in a source that names no function, and in being a proxy", () => {
    const body =
      "const { types } = await import('node:util')\n" +
      'console.log(JSON.stringify({ same: Math.random === native, source: Function.prototype.toString.call(Math.random), proxy: types.isProxy(Math.random) }))'
    expect(seeded(body, false)).toEqual({ same: true, source: 'function random() { [native code] }', proxy: false })
    expect(seeded(body, true)).toEqual({ same: false, source: 'function () { [native code] }', proxy: true })
  })
})
