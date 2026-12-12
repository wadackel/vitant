export function certificates(text: string): string[] {
  const blocks: string[] = []
  let current: string[] | undefined
  for (const line of text.split('\n')) {
    if (line === '-----BEGIN CERTIFICATE-----') current = []
    else if (line === '-----END CERTIFICATE-----' && current) {
      blocks.push(current.join(''))
      current = undefined
    } else if (current) current.push(line.trim())
  }
  return blocks
}

export function expired(notAfter: number, now: number): boolean {
  return notAfter < now
}

export function trusted(names: string[], wanted: string): boolean {
  return names.some((name) => name === wanted || (name.startsWith('*.') && wanted.endsWith(name.slice(1))))
}
