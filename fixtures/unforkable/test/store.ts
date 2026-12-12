import fs from 'node:fs'
import path from 'node:path'

// Reads the system's certificates as Node does on macOS, from the keychain
// through libdispatch, whose threads a copy of a process is without: there
// the copy ends with SIGSEGV. A copy has for its parent the worker it was
// made from, where a worker the tool or the suite started has the main
// process; outside the tool nothing is a copy.
export function readSystemStore(): void {
  const session = process.env.VITANT_SESSION
  if (!session) return
  const { mainPid } = JSON.parse(fs.readFileSync(path.join(session, 'config.json'), 'utf8')) as { mainPid: number }
  if (process.ppid !== mainPid) process.kill(process.pid, 'SIGSEGV')
}
