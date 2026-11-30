import { execFileSync } from 'node:child_process'

export function echo(word: string, aloud: boolean): string {
  if (aloud) return execFileSync(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', word]).toString()
  return word
}
