import type { LogEntry } from '@/context/LogContext'

// Entries are replaced, never edited, so a row's count holds for its lifetime; the panels recount every row per streamed line.
const lineCounts = new WeakMap<LogEntry, number>()

export function countLogTextLines(entries: LogEntry[]): number {
  return entries.reduce((total, entry) => {
    let count = lineCounts.get(entry)
    if (count === undefined) {
      count = entry.line.length > 0 ? entry.line.split(/\r\n|\r|\n/).length : 0
      lineCounts.set(entry, count)
    }
    return total + count
  }, 0)
}
