// Experiment, not for main: how often tests fail with no mutant under the
// conditions this tool runs them in, against the plain suite.
//
//   node bench/flaky.ts <target> <scope> <rounds> <anything>
//
// element-plus: the popconfirm file, four runs at once, with and without
// `--single-threaded` for the workers, the two alternating round by round.
// hono: a test that reads Date.now() around setTimeout(1000), in plain Node
// with and without a 100 ms interval, in plain Vitest, and under this tool
// with its idle poll, without it, and with Node's own clocks.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { projectDir, targetEnv, targets, vitestArgs } from './targets.ts'

const [name, scope, roundsArg] = process.argv.slice(2)
const rounds = Number(roundsArg)
const target = targets[name!]!
const repo = path.dirname(import.meta.dirname)
console.log(`cpus ${os.cpus().length} ${os.cpus()[0]?.model}`)

function exec(cmd: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.on('exit', (code) => resolve({ code, out }))
  })
}

if (name === 'element-plus') {
  if (scope !== 'hooks') process.exit(0)
  const root = projectDir(name)
  const env = targetEnv(target, { dir: root, base: { ...process.env, CI: 'true' } })
  const bin = path.join(path.dirname(createRequire(path.join(root, 'package.json')).resolve('vitest/package.json')), 'vitest.mjs')
  const file = 'packages/components/popconfirm/__tests__/popconfirm.test.tsx'
  const modes: Record<string, string[]> = { plain: [], single: ['--execArgv=--single-threaded'] }
  const tally: Record<string, { runs: number; failedRuns: number; tests: Record<string, number> }> = {}
  const one = async (mode: string, tag: string) => {
    const out = path.join(root, 'node_modules', `.exp-${tag}.json`)
    fs.rmSync(out, { force: true })
    await exec(process.execPath, [bin, 'run', file, ...vitestArgs(target), ...(target.truthArgs ?? []), ...modes[mode]!, '--reporter=json', `--outputFile=${out}`], { cwd: root, env })
    const t = (tally[mode] ??= { runs: 0, failedRuns: 0, tests: {} })
    t.runs++
    const failed: string[] = []
    try {
      const report = JSON.parse(fs.readFileSync(out, 'utf8'))
      for (const f of report.testResults) for (const a of f.assertionResults) if (a.status === 'failed') failed.push(a.fullName)
      if (report.numFailedTestSuites > 0) failed.push('(file failed)')
    } catch {
      failed.push('(no report)')
    }
    if (failed.length) t.failedRuns++
    for (const f of failed) t.tests[f] = (t.tests[f] ?? 0) + 1
  }
  for (let r = 0; r < rounds; r++) {
    for (const mode of r % 2 ? ['single', 'plain'] : ['plain', 'single']) {
      await Promise.all([0, 1, 2, 3].map((i) => one(mode, `${r}-${mode}-${i}`)))
    }
    if ((r + 1) % 10 === 0) console.log(`after ${r + 1} rounds ${JSON.stringify(tally)}`)
  }
  console.log(`RESULT element-plus ${JSON.stringify(tally, null, 1)}`)
}

if (name === 'hono') {
  if (scope !== 'utils') process.exit(0)
  fs.mkdirSync(path.join(repo, 'bench', 'results', 'hono-utils'), { recursive: true })
  const dir = path.join(repo, 'bench', 'exp-timing')
  const log = (tag: string) => path.join(os.tmpdir(), `exp-${tag}.jsonl`)
  const tallyOf = (tag: string) => {
    const rows = fs.existsSync(log(tag)) ? fs.readFileSync(log(tag), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
    const g: Record<string, { n: number; under1000: number; hrUnder1000: number; deltas: Record<number, number> }> = {}
    for (const r of rows) {
      const k = (g[r.cond] ??= { n: 0, under1000: 0, hrUnder1000: 0, deltas: {} })
      if (r.hr < 1000) k.hrUnder1000++
      k.n++
      if (r.delta < 1000) k.under1000++
      k.deltas[r.delta] = (k.deltas[r.delta] ?? 0) + 1
    }
    return g
  }
  // Plain Node: four processes at once, 50 samples each.
  for (const poll of [0, 100]) {
    const results = await Promise.all([0, 1, 2, 3].map(() => exec(process.execPath, [path.join(dir, 'sleep.mjs'), '50', String(poll)], { cwd: dir, env: process.env })))
    const deltas: number[] = results.flatMap((r) => JSON.parse(r.out.trim()))
    const c: Record<number, number> = {}
    for (const d of deltas) c[d] = (c[d] ?? 0) + 1
    console.log(`RESULT node poll=${poll} n=${deltas.length} under1000=${deltas.filter((d) => d < 1000).length} ${JSON.stringify(c)}`)
  }
  const vitest = path.join(path.dirname(createRequire(path.join(repo, 'package.json')).resolve('vitest/package.json')), 'vitest.mjs')
  // Plain Vitest and this tool take turns, so that both meet the same offset between the clock
  // Date.now() reads and the one libuv times with; the poll alternates from one limited run to the next.
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 5; j++) await exec(process.execPath, [vitest, 'run'], { cwd: dir, env: { ...process.env, WL_LOG: log('mixed') } })
    const started = Date.now()
    const r = await exec(process.execPath, [path.join(repo, 'src', 'cli.ts'), '--root', dir, '--mutate', 'src/**/*.ts', '--report', path.join(os.tmpdir(), 'exp-alt.json')], {
      cwd: dir,
      env: { ...process.env, VITANT_EXP_WHOLE_POLL: '1', VITANT_EXP_POLL_ALTERNATE: '1', WL_LOG: log('mixed') },
    })
    console.log(`vitant alternating exit ${r.code} in ${Math.round((Date.now() - started) / 1000)} s`)
    console.log(`after ${i + 1}: ${JSON.stringify(tallyOf('mixed'))}`)
  }
  console.log(`RESULT mixed ${JSON.stringify(tallyOf('mixed'))}`)
  fs.copyFileSync(log('mixed'), path.join(repo, 'bench', 'results', 'hono-utils', 'exp-mixed.jsonl'))
}
