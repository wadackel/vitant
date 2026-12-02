import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

// A module is imported by URL: a path with a drive letter is taken for one with a scheme of its own.
const compiles = pathToFileURL(path.join(import.meta.dirname, '../src/runtime/compiles.ts')).href

/** What a fresh process prints of `body`, run before or after `countCompiles`, with its exit code and standard error. */
function run(body: string, counted: boolean): { status: number | null; stdout: string; stderr: string } {
  const script = `import { compiling, countCompiles } from ${JSON.stringify(compiles)}\nconst native = WebAssembly.compile\n${counted ? 'countCompiles()\n' : ''}${body}`
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })
}

function printed(body: string, counted: boolean): unknown {
  const result = run(body, counted)
  expect(result.status, result.stderr).toBe(0)
  return JSON.parse(result.stdout)
}

// The smallest module there is: the magic number and the version.
const EMPTY = 'new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])'

describe('counting compiles of WebAssembly', () => {
  it('counts a compile until its promise settles, and hands on its module', () => {
    const body =
      `const started = [WebAssembly.compile(${EMPTY}), WebAssembly.instantiate(${EMPTY})]\n` +
      'const during = compiling()\n' +
      'const [module, { instance }] = await Promise.all(started)\n' +
      'console.log(JSON.stringify({ during, after: compiling(), module: module instanceof WebAssembly.Module, instance: instance instanceof WebAssembly.Instance }))'
    expect(printed(body, true)).toEqual({ during: 2, after: 0, module: true, instance: true })
  })

  it('stops counting a compile that fails, and rejects with the same error', () => {
    const body =
      "const error = await WebAssembly.compile(new Uint8Array([1, 2, 3])).catch((error) => error)\n" +
      'console.log(JSON.stringify({ after: compiling(), name: error.constructor.name, message: error.message }))'
    expect(printed(body, true)).toEqual(printed(body, false))
    expect(printed(body, true)).toMatchObject({ after: 0, name: 'CompileError' })
  })

  // A handler on Node's promise would have marked it handled, and Vitest reports a rejection nobody handled as an error of the run.
  it('leaves a failed compile that nothing handles unhandled', () => {
    const body = 'WebAssembly.compile(new Uint8Array([1, 2, 3]))\nawait new Promise((resolve) => setTimeout(resolve, 50))'
    const plain = run(body, false)
    const counted = run(body, true)
    expect(plain.status).not.toBe(0)
    expect(counted.status).toBe(plain.status)
    expect(counted.stderr).toContain('CompileError')
  })

  // What a test can tell apart (docs/limits.md).
  it("differs from Node's in which function it is, in a source that names no function, and in being a proxy", () => {
    const body =
      "const { types } = await import('node:util')\n" +
      'console.log(JSON.stringify({ same: WebAssembly.compile === native, source: Function.prototype.toString.call(WebAssembly.compile), proxy: types.isProxy(WebAssembly.compile), name: WebAssembly.compile.name, length: WebAssembly.compile.length }))'
    expect(printed(body, false)).toEqual({ same: true, source: 'function compile() { [native code] }', proxy: false, name: 'compile', length: 1 })
    expect(printed(body, true)).toEqual({ same: false, source: 'function () { [native code] }', proxy: true, name: 'compile', length: 1 })
  })
})
