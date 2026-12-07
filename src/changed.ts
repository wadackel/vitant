import { execFileSync } from 'node:child_process'
import path from 'node:path'

/**
 * Lines added or modified since `ref`, per absolute file path. Lines are
 * 1-based and refer to the working tree.
 */
export function changedLines(root: string, ref: string): Map<string, Set<number>> {
  const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, encoding: 'utf8' })
  const diff = execFileSync(
    'git',
    ['-c', 'core.quotePath=false', 'diff', '--unified=0', '--no-color', '--no-renames', ref, '--', '.'],
    { cwd: root, encoding: 'utf8', maxBuffer: 1 << 30 },
  )
  const result = new Map<string, Set<number>>()
  let lines: Set<number> | undefined
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      lines = undefined
      if (line === '+++ /dev/null') continue
      lines = new Set()
      result.set(path.join(top.trim(), line.slice('+++ b/'.length)), lines)
    } else if (line.startsWith('@@') && lines) {
      const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line)
      if (!match) continue
      const start = Number(match[1])
      const count = match[2] === undefined ? 1 : Number(match[2])
      for (let i = 0; i < count; i++) lines.add(start + i)
    }
  }
  for (const [file, set] of result) if (set.size === 0) result.delete(file)
  return result
}

/**
 * Lines `oldStart` to `oldStart + oldCount - 1` at the ref became lines
 * `newStart` to `newStart + newCount - 1`. With a count of 0 the start is
 * the line after which lines were added or taken away, as git writes it.
 */
export interface Hunk {
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
}

export interface FileDiff {
  /** Absolute. */
  file: string
  /** The file is not at the ref. */
  added: boolean
  /** The file is not in the working tree. */
  deleted: boolean
  hunks: Hunk[]
}

export interface Diff {
  files: FileDiff[]
  /** The file as it is at the ref, undefined where it is not there. */
  atRef: (file: string) => string | undefined
}

/**
 * Every file of the repository that differs between `ref` and the working
 * tree, outside the root too: a test can load a module of another package.
 */
export function diffAgainst(root: string, ref: string): Diff {
  const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, encoding: 'utf8' }).trim()
  const git = (args: string[]) =>
    execFileSync('git', ['-c', 'core.quotePath=false', ...args], { cwd: top, encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'pipe'] })
  const files = new Map<string, FileDiff>()
  // Read apart from the hunks, so that a binary file and a path git would quote are there as well.
  const status = git(['diff', '--name-status', '-z', '--no-renames', ref]).split('\0')
  for (let i = 0; i + 1 < status.length; i += 2) {
    const file = path.join(top, status[i + 1])
    files.set(file, { file, added: status[i] === 'A', deleted: status[i] === 'D', hunks: [] })
  }
  let current: FileDiff | undefined
  const diff = git(['diff', '--unified=0', '--no-color', '--no-renames', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', ref])
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) current = undefined
    else if (line.startsWith('--- a/')) current = files.get(path.join(top, line.slice('--- a/'.length)))
    else if (line.startsWith('+++ b/')) current = files.get(path.join(top, line.slice('+++ b/'.length)))
    else if (line.startsWith('@@') && current) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
      if (!match) continue
      current.hunks.push({
        oldStart: Number(match[1]),
        oldCount: match[2] === undefined ? 1 : Number(match[2]),
        newStart: Number(match[3]),
        newCount: match[4] === undefined ? 1 : Number(match[4]),
      })
    }
  }
  const atRef = (file: string) => {
    try {
      return git(['show', `${ref}:${path.relative(top, file).split(path.sep).join('/')}`])
    } catch {
      return undefined
    }
  }
  return { files: [...files.values()], atRef }
}
