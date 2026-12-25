import type { ReactNode } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { QueryClientProvider } from '@tanstack/react-query'
import type { LogContextValue } from '@/context/logUtils'
import { normalizeLogRecord } from '@/context/logUtils'
import { TooltipProvider } from '@/components/ui/tooltip'
import { createTestQueryClient, withLogContext } from '@/test/renderHelpers'

// jsdom has no layout, so the real list renders nothing to interact with. This one shows the
// first rows and keys them the way the library does, including its index default.
vi.mock('react-virtuoso', async () => {
  const { Fragment } = await import('react')
  return {
    Virtuoso: ({ data, firstItemIndex, computeItemKey, itemContent }: {
      data: unknown[]
      firstItemIndex: number
      computeItemKey?: (index: number, item: unknown) => string
      itemContent: (index: number, item: unknown) => ReactNode
    }) => (
      <div data-testid="virtualized-log-list">
        {data.slice(0, 2).map((item, position) => {
          const index = firstItemIndex + position
          return <Fragment key={computeItemKey?.(index, item) ?? index}>{itemContent(index, item)}</Fragment>
        })}
      </div>
    ),
  }
})

import { FullLogView } from '../FullLogView'
import { PhaseLogPanel } from '../PhaseLogPanel'

const longText = (name: string) => [name, ...Array.from({ length: 8 }, (_, line) => `${name} detail ${line}`)].join('\n')
const logs = Array.from({ length: 420 }, (_, index) => normalizeLogRecord({
  entryId: `row-${index}`,
  type: index % 2 === 0 ? 'info' : 'error',
  source: 'system',
  audience: 'all',
  kind: index % 2 === 0 ? 'milestone' : 'error',
  content: longText(`${index % 2 === 0 ? 'Milestone' : 'Failure'} ${index}`),
  timestamp: new Date(Date.UTC(2026, 2, 10, 10, 0, index)).toISOString(),
}, 'CODING'))

const logContext = {
  logsByPhase: { CODING: logs },
  activePhase: 'CODING',
  isLoadingLogs: false,
  addLog: vi.fn(),
  addLogRecord: vi.fn(),
  getLogsForPhase: () => logs,
  getAllLogs: () => logs,
  setActivePhase: vi.fn(),
  clearLogs: vi.fn(),
  loadLogsForPhase: vi.fn(),
  loadAllLogs: vi.fn(),
  isLoadingLogScope: () => false,
} as unknown as LogContextValue

describe('virtualized log rows', () => {
  it.each([
    ['PhaseLogPanel', <PhaseLogPanel phase="CODING" logs={logs} />],
    ['FullLogView', <FullLogView />],
  ])('keeps an expanded row from expanding another entry after a tab change in %s', (_name, view) => {
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <TooltipProvider>{withLogContext(logContext, view)}</TooltipProvider>
      </QueryClientProvider>,
    )
    expect(screen.getByTestId('virtualized-log-list')).toBeInTheDocument()
    expect(screen.getByTestId('virtualized-log-list')).toHaveTextContent('Milestone 0')
    fireEvent.click(screen.getAllByRole('button', { name: 'More' })[0]!)
    expect(screen.getByRole('button', { name: 'Less' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'ERROR' }))

    expect(screen.getByTestId('virtualized-log-list')).toHaveTextContent('Failure 1')
    expect(screen.getByTestId('virtualized-log-list')).not.toHaveTextContent('Milestone 0')
    expect(screen.queryByRole('button', { name: 'Less' })).not.toBeInTheDocument()
  })
})
