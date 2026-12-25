import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { normalizeLogRecord } from '@/context/logUtils'
import { formatTimestamp } from '../logFormat'
import { LogEntryRow } from '../LogLine'

// The row formats its timestamp once per render, which makes the formatter a render counter.
vi.mock('../logFormat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../logFormat')>()
  return { ...actual, formatTimestamp: vi.fn(actual.formatTimestamp) }
})

describe('LogEntryRow', () => {
  it('skips an equal copy of its entry and re-renders when a field or another prop changes', () => {
    const renders = () => vi.mocked(formatTimestamp).mock.calls.length
    const entry = normalizeLogRecord({ entryId: 'row', content: 'first line', timestamp: '2026-04-29T15:25:08.000Z' }, 'CODING')
    const { rerender } = render(<LogEntryRow entry={entry} index={0} showModelName={false} />)
    const afterMount = renders()

    rerender(<LogEntryRow entry={{ ...entry }} index={0} showModelName={false} />)
    expect(renders()).toBe(afterMount)

    rerender(<LogEntryRow entry={{ ...entry, line: 'second line' }} index={0} showModelName={false} />)
    expect(renders()).toBe(afterMount + 1)
    expect(screen.getByText('second line')).toBeInTheDocument()

    rerender(<LogEntryRow entry={{ ...entry, line: 'second line', beadId: undefined }} index={0} showModelName={false} />)
    expect(renders()).toBe(afterMount + 2)

    rerender(<LogEntryRow entry={{ ...entry, line: 'second line', beadId: undefined }} index={1} showModelName={false} />)
    expect(renders()).toBe(afterMount + 3)

    rerender(<LogEntryRow entry={{ ...entry, line: 'second line', beadId: undefined }} index={1} showModelName />)
    expect(renders()).toBe(afterMount + 4)
  })

  it('renders two identical structured sections without a duplicate key', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const entry = normalizeLogRecord({
      entryId: 'tool',
      kind: 'tool',
      content: '[TOOL] bash\n\nOutput:\nsame\n\nOutput:\nsame\n\nOutput:\nend',
      timestamp: '2026-04-29T15:25:08.000Z',
    }, 'CODING')
    render(<LogEntryRow entry={entry} index={0} showModelName={false} />)

    expect(screen.getAllByText('Output:')).toHaveLength(3)
    expect(consoleError).not.toHaveBeenCalled()
    consoleError.mockRestore()
  })
})
