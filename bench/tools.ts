// How the benchmark scripts start this tool, so that bench/run.ts and
// bench/prs.ts run each of its variants with the same command line.

import { spawn, spawnSync } from 'node:child_process'
import path from 'node:path'
import { type Target, targetEnv, vitestArgs } from './targets.ts'

/**
 * The variants of this tool, in the order bench/run.ts runs them: `vitant-confirm4`
 * is held against `vitant-strict`'s report and comes after it. `-strict` runs with
 * `--strict`, `-no-clone` with `--no-clone`, and `-base` from the checkout VITANT_BASE names.
 */
export const vitantTools = [
  'vitant-no-clone-base', 'vitant-no-clone', 'vitant-strict-no-clone-base', 'vitant-strict-no-clone',
  'vitant-base', 'vitant', 'vitant-strict-base', 'vitant-strict', 'vitant-confirm4',
]

/** The checkout a variant runs from: the one VITANT_BASE names for the `-base` variants, undefined where it names none. */
export function toolCheckout(tool: string): string | undefined {
  return tool.endsWith('-base') ? process.env.VITANT_BASE : path.dirname(import.meta.dirname)
}

/**
 * `VITANT_ARM_ENV`, variables as `NAME=value` separated by spaces, for the
 * runs of this tool's own checkout and not of `VITANT_BASE`'s: settings a
 * branch reads to measure something the commit it is held against has no
 * notion of.
 */
export function armEnv(tool: string, given = process.env.VITANT_ARM_ENV ?? ''): Record<string, string> {
  if (tool === 'stryker' || toolCheckout(tool) === process.env.VITANT_BASE) return {}
  const env: Record<string, string> = {}
  for (const pair of given.split(/\s+/).filter(Boolean)) {
    const at = pair.indexOf('=')
    if (at <= 0) throw new Error(`VITANT_ARM_ENV: ${pair} is not NAME=value`)
    env[pair.slice(0, at)] = pair.slice(at + 1)
  }
  return env
}

/** Whether a variant runs with `--strict`, whose every verdict is to agree with the suite's. */
export const strictTool = (tool: string): boolean => tool.startsWith('vitant-strict')

/** The arguments to Node for a run of `tool` over the project in `dir`. */
export function vitantArgs(tool: string, { checkout, dir, report, target, workers, shard, changed, mutate = [], incremental = false }: {
  checkout: string
  dir: string
  report: string
  target: Target
  workers?: number
  shard?: string
  changed?: string
  mutate?: string[]
  incremental?: boolean
}): string[] {
  const args = [path.join(checkout, 'src/cli.ts'), '--root', dir, '--report', report, ...vitestArgs(target)]
  if (workers) args.push('--max-workers', String(workers))
  if (tool.includes('-no-clone')) args.push('--no-clone')
  if (shard) args.push('--shard', shard)
  if (strictTool(tool)) args.push('--strict')
  if (tool === 'vitant-confirm4') args.push('--confirm', '4')
  if (changed) args.push('--changed', changed)
  if (incremental) args.push('--incremental')
  for (const glob of mutate) args.push('--mutate', glob)
  return args
}

/**
 * Runs `command` in the project in `dir` with the target's variables, its
 * output to the open file `log`. `limitMs` ends a run that goes on for that
 * long, having first written down what its processes were doing to `hang`.
 */
export function runLimited({ command, args, dir, target, log, limitMs, hang, env = {} }: {
  command: string
  args: string[]
  dir: string
  target: Target
  log: number
  limitMs?: number
  hang: string
  /** Variables set for this run alone, over the target's. */
  env?: Record<string, string>
}) {
  // A run that never ends says nothing of why once the job's own limit has
  // ended it: the processes are looked at while they are still there, by a
  // process of its own, this one being held by the run.
  const watcher = limitMs === undefined ? undefined : spawn('sh', ['-c', hangReport(dir, limitMs / 1000, hang)], { detached: true, stdio: 'ignore' })
  watcher?.unref()
  // From the project, as its own scripts run: configs resolve paths against the working directory.
  const result = spawnSync(command, args, {
    cwd: dir,
    stdio: ['ignore', log, log],
    timeout: limitMs === undefined ? undefined : limitMs + 120_000,
    killSignal: 'SIGKILL',
    // The log then says what each round was made of.
    env: { ...targetEnv(target, { dir }), VITANT_DEBUG: '1', ...env },
  })
  if (watcher?.pid) {
    try {
      process.kill(-watcher.pid, 'SIGKILL')
    } catch {}
  }
  // What the run had started outlives it where it was ended from outside.
  if (result.signal) spawnSync('pkill', ['-9', '-f', `${dir}/`])
  return result
}

/** A shell script that waits and then writes down what every Node process is doing. */
function hangReport(dir: string, seconds: number, out: string): string {
  const each =
    process.platform === 'darwin'
      ? 'sample "$pid" 1 2>&1 | head -n 120; lsof -p "$pid" 2>/dev/null | awk \'{print $4, $5, $9}\' | grep -vE "dylib|/usr/lib|/System" | head -n 40'
      : 'cat "/proc/$pid/wchan" 2>/dev/null; echo; grep -E "^(State|Threads|VmRSS)" "/proc/$pid/status"; cat /proc/$pid/task/*/comm 2>/dev/null | sort | uniq -c; ls -l "/proc/$pid/fd" 2>/dev/null | tail -n +2 | awk \'{print $NF}\' | sort | uniq -c | sort -rn | head -n 15'
  // The mutant each process last said it had on for a test, -1 for none, -2 where its watchdog stopped it cold.
  const trying = path.join(dir, 'node_modules/.vitant/session/trying')
  return [
    `sleep ${seconds}`,
    `exec > '${out}' 2>&1`,
    'date',
    'ps -axo pid,ppid,stat,etime,time,command | grep -E "PID|node" | grep -v grep | cut -c1-260',
    `for f in '${trying}'/*; do echo "trying $(basename "$f") $(od -An -i "$f")"; done`,
    `for pid in $(pgrep -f node); do echo "== $pid"; ${each}; done`,
  ].join('\n')
}
