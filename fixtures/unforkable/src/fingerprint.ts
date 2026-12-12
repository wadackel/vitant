export function fingerprint(body: string): number {
  return [...body].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) % 65521, 7)
}

export function short(print: number): string {
  return print.toString(16).padStart(4, '0')
}
