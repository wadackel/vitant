export function labelOf(entry: { label: string } | undefined): string {
  return entry?.label ?? 'none'
}
