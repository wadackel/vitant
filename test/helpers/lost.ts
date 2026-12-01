/**
 * Whether a copy lost without a verdict is one macOS made without a region of
 * its parent's memory that held V8's compiled code: it faults at the first
 * compiled function it calls, before its first heartbeat (design.md, item 13).
 * `lost` is the field of the run's record that `lostHow` in `native/src/lib.rs` fills.
 */
export function faultedBeforeBeat(record: { lost?: string }, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'darwin' && /^signal (10|11) after 0 beats$/.test(record.lost ?? '')
}
