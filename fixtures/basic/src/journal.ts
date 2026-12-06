import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let fd: number | undefined
let opening = false

// Opens its file at first use, asynchronously, as winston's File transport
// does: every module that makes a journal after the first begins with the
// file being opened or open.
export function journal(name: string): (line: string) => void {
  if (!opening) {
    opening = true
    fs.open(path.join(os.tmpdir(), 'vitant-journal.log'), 'a', (error, opened) => {
      if (!error) fd = opened
    })
  }
  return (line) => {
    if (fd !== undefined) fs.writeSync(fd, `${name}: ${line}\n`)
  }
}

export const ledger = journal('ledger')
