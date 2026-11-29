// How often test files of a benchmark target fail with no mutant, in the
// plain suite: each file is run `runs` times on its own, then as many times
// beside one busy loop per processor, as a run of this tool keeps every
// processor busy. A test that fails here fails by itself; one that fails only
// under this tool fails for something the tool does.
//
//   node bench/flaky.ts <target> <scope> <runs> [--only <pattern>] <file>...
//
// `--only` runs only the tests whose names match, as Vitest's `-t` does: the
// others are skipped, so the tests run do first what those had done.
//
// Results land in bench/results/<target>-<scope>/flaky.jsonl, one line a run,
// and the rates per test go to the standard output.

import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { projectDir, targetEnv, targets, vitestArgs } from './targets.ts'

const [name, scope, runsArg, ...rest] = process.argv.slice(2)
const only = rest[0] === '--only' ? rest[1] : undefined
const files = only === undefined ? rest : rest.slice(2)
const target = targets[name!]
const runs = Number(runsArg)
if (!target || !scope || !Number.isInteger(runs) || runs < 1 || files.length === 0) {
  console.error('usage: node bench/flaky.ts <target> <scope> <runs> [--only <pattern>] <file>...')
  process.exit(1)
}

const root = projectDir(name!)
const outDir = path.join(import.meta.dirname, 'results', `${name}-${scope}`)
fs.mkdirSync(outDir, { recursive: true })
const out = path.join(outDir, 'flaky.jsonl')
const bin = path.join(path.dirname(createRequire(path.join(root, 'package.json')).resolve('vitest/package.json')), 'vitest.mjs')
// As bench/truth.ts runs the suite: `CI` set, the target's variables after it, its arguments for ground truth.
const env = targetEnv(target, { dir: root, base: { ...process.env, CI: 'true' } })

interface Run {
  file: string
  busy: number
  run: number
  code: number | null
  ms: number
  load: number
  failed: { test: string; message: string; ms: number }[]
}

function runFile(file: string, busy: number, run: number): Promise<Run> {
  return new Promise((resolve) => {
    const results = path.join(root, 'node_modules', `.flaky-${process.pid}.json`)
    fs.rmSync(results, { force: true })
    const startedAt = performance.now()
    const child = spawn(process.execPath, [bin, 'run', file, ...vitestArgs(target!), ...(target!.truthArgs ?? []), ...(only === undefined ? [] : ['-t', only]), '--reporter=json', `--outputFile=${results}`], {
      cwd: root,
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr!.on('data', (data) => (stderr = (stderr + data).slice(-2000)))
    const timer = setTimeout(() => child.kill('SIGKILL'), 10 * 60_000)
    child.on('exit', (code) => {
      clearTimeout(timer)
      const failed: Run['failed'] = []
      try {
        const report = JSON.parse(fs.readFileSync(results, 'utf8'))
        for (const result of report.testResults) {
          if (result.status === 'failed' && result.assertionResults.every((test: { status: string }) => test.status !== 'failed'))
            failed.push({ test: '(outside the tests)', message: String(result.message).split('\n')[0]!, ms: 0 })
          for (const test of result.assertionResults)
            if (test.status === 'failed')
              failed.push({ test: test.fullName, message: String(test.failureMessages?.[0] ?? '').split('\n').slice(0, 3).join(' | ').slice(0, 300), ms: Math.round(test.duration ?? 0) })
        }
      } catch {
        failed.push({ test: '(no report)', message: stderr.trim().split('\n').slice(-3).join(' | '), ms: 0 })
      }
      // An error no test handled fails the run and is in no test's results.
      if (code !== 0 && failed.length === 0) failed.push({ test: `(exit code ${code})`, message: stderr.trim().split('\n').slice(-3).join(' | '), ms: 0 })
      resolve({ file, busy, run, code, ms: Math.round(performance.now() - startedAt), load: os.loadavg()[0]!, failed })
    })
  })
}

const loops: ChildProcess[] = []
const stopLoops = () => loops.splice(0).forEach((loop) => loop.kill('SIGKILL'))
process.on('exit', stopLoops)
// An exit by a signal does not emit `exit`, and the loops would go on taking the processors.
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => process.exit(1))

/** Runs that failed, by load, file and test, '(any)' for a failure of any test. */
const tally = new Map<string, number>()
for (const busy of [0, os.availableParallelism()]) {
  for (let i = 0; i < busy; i++) loops.push(spawn(process.execPath, ['-e', 'for (;;) {}'], { stdio: 'ignore' }))
  for (const file of files) {
    for (let run = 0; run < runs; run++) {
      const result = await runFile(file, busy, run)
      fs.appendFileSync(out, `${JSON.stringify(result)}\n`)
      const key = (test: string) => `${busy ? `beside ${busy} busy loops` : 'alone'}\t${file}\t${test}`
      const failing = new Set(result.failed.map((failure) => failure.test))
      for (const test of ['(any)', ...failing]) tally.set(key(test), (tally.get(key(test)) ?? 0) + (test === '(any)' && failing.size === 0 ? 0 : 1))
      console.log(`${key(result.failed.length ? result.failed.map((failure) => `${failure.test}: ${failure.message}`).join('; ') : 'passed')}\t${result.ms} ms`)
    }
  }
  stopLoops()
}
console.log('\nruns that failed, by test:')
for (const [key, failed] of tally) console.log(`${failed}/${runs}\t${key}`)
