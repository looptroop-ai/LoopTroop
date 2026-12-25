import { fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BeadDiffViewer } from '../BeadDiffViewer'
import { DiffFileList } from '../artifactViewers/beadDiffViews'
import {
  computeLineNumbersWithWordDiff,
  groupFileDiffsByPath,
  parseBeadCommitsDiffContent,
  parseDiffStats,
  parseFileDiffs,
  serializeBeadCommitsDiffContent,
} from '../diffUtils'
import * as diffUtils from '../diffUtils'
import { TEST } from '@/test/factories'

function renderBeadDiffViewer() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  })

  return render(
    <QueryClientProvider client={queryClient}>
      <BeadDiffViewer ticketId={TEST.ticketId} beadId="bead-1" />
    </QueryClientProvider>,
  )
}

let fetchSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch')
})

afterEach(() => {
  fetchSpy.mockRestore()
})

describe('parseDiffStats', () => {
  it('counts files, additions and deletions from a unified diff', () => {
    const diff = [
      'diff --git a/src/foo.ts b/src/foo.ts',
      'index abc1234..def5678 100644',
      '--- a/src/foo.ts',
      '+++ b/src/foo.ts',
      '@@ -1,3 +1,4 @@',
      ' const a = 1',
      '-const b = 2',
      '+const b = 3',
      '+const c = 4',
      ' const d = 5',
      'diff --git a/src/bar.ts b/src/bar.ts',
      'index abc1234..def5678 100644',
      '--- a/src/bar.ts',
      '+++ b/src/bar.ts',
      '@@ -1,2 +1,1 @@',
      '-old line',
      ' kept line',
    ].join('\n')

    const stats = parseDiffStats(diff)
    expect(stats.files).toBe(2)
    expect(stats.additions).toBe(2)
    expect(stats.deletions).toBe(2)
  })

  it('counts and numbers changed lines whose own text starts with -- or ++', () => {
    const diff = [
      'diff --git a/schema.sql b/schema.sql',
      'new file mode 100644',
      '--- a/schema.sql',
      '+++ b/schema.sql',
      '@@ -10,3 +10,3 @@',
      '--- old comment',
      '+++ new comment',
      ' select 1;',
      '-last',
      '\\ No newline at end of file',
      '+end',
      '\\ No newline at end of file',
    ].join('\n')

    expect(parseDiffStats(diff)).toEqual({ files: 1, additions: 2, deletions: 2 })
    const [file] = parseFileDiffs(diff)
    expect(file).toMatchObject({ additions: 2, deletions: 2 })
    const numbered = computeLineNumbersWithWordDiff(file!.lines)
    expect(numbered.slice(1).map(({ oldNum, newNum }) => [oldNum, newNum])).toEqual([
      [null, null],
      [null, null],
      [null, null],
      [null, null],
      [10, null],
      [null, 10],
      [11, 11],
      [12, null],
      [null, null],
      [null, 12],
      [null, null],
    ])
    expect(numbered[5]!.wordDiffSegments).toBeDefined()
    expect(numbered[8]!.wordDiffSegments).toBeDefined()
  })

  it('returns zeros for empty diff', () => {
    expect(parseDiffStats('')).toEqual({ files: 0, additions: 0, deletions: 0 })
  })

  it('does not count --- and +++ header lines', () => {
    const diff = [
      'diff --git a/x.ts b/x.ts',
      '--- a/x.ts',
      '+++ b/x.ts',
      '@@ -1 +1 @@',
      '-removed',
      '+added',
    ].join('\n')

    const stats = parseDiffStats(diff)
    expect(stats.additions).toBe(1)
    expect(stats.deletions).toBe(1)
  })

  it('adds word-level segments for paired removed and added lines in a hunk', () => {
    const lines = [
      '@@ -1,2 +1,2 @@',
      '-const status = "draft"',
      '+const status = "refined"',
      ' const untouched = true',
      '-removeWholeLine()',
    ]

    const numbered = computeLineNumbersWithWordDiff(lines)

    expect(numbered[1]?.wordDiffSegments?.filter((segment) => segment.changed).map((segment) => segment.text)).toEqual(['draft'])
    expect(numbered[2]?.wordDiffSegments?.filter((segment) => segment.changed).map((segment) => segment.text)).toEqual(['refined'])
    expect(numbered[4]?.wordDiffSegments).toBeUndefined()
  })

  it('keeps net diff stats separate from cumulative bead touches', () => {
    const netDiff = [
      'diff --git a/src/feature.ts b/src/feature.ts',
      '--- a/src/feature.ts',
      '+++ b/src/feature.ts',
      '@@ -1 +1 @@',
      '-old',
      '+new',
    ].join('\n')
    const content = serializeBeadCommitsDiffContent({
      netDiff,
      beads: [
        {
          beadId: 'bead-1',
          diff: [
            'diff --git a/src/feature.ts b/src/feature.ts',
            '--- a/src/feature.ts',
            '+++ b/src/feature.ts',
            '@@ -1 +1 @@',
            '-old',
            '+middle',
          ].join('\n'),
        },
        {
          beadId: 'bead-2',
          diff: [
            'diff --git a/src/feature.ts b/src/feature.ts',
            '--- a/src/feature.ts',
            '+++ b/src/feature.ts',
            '@@ -1 +1 @@',
            '-middle',
            '+new',
          ].join('\n'),
        },
      ],
    })

    const parsed = parseBeadCommitsDiffContent(content)
    expect(parseDiffStats(parsed.netDiff ?? '')).toEqual({ files: 1, additions: 1, deletions: 1 })
    expect(parseDiffStats(parsed.beads.map((bead) => bead.diff).join('\n\n'))).toEqual({ files: 2, additions: 2, deletions: 2 })
  })

  it('groups repeated bead file touches by path', () => {
    const groups = groupFileDiffsByPath([
      {
        beadId: 'bead-1',
        diff: [
          'diff --git a/src/feature.ts b/src/feature.ts',
          '--- a/src/feature.ts',
          '+++ b/src/feature.ts',
          '@@ -1 +1 @@',
          '-old',
          '+middle',
        ].join('\n'),
      },
      {
        beadId: 'bead-2',
        diff: [
          'diff --git a/src/feature.ts b/src/feature.ts',
          '--- a/src/feature.ts',
          '+++ b/src/feature.ts',
          '@@ -1 +1 @@',
          '-middle',
          '+new',
        ].join('\n'),
      },
    ])

    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({
      filename: 'src/feature.ts',
      additions: 2,
      deletions: 2,
    })
    expect(groups[0]?.occurrences.map((occurrence) => occurrence.beadId)).toEqual(['bead-1', 'bead-2'])
  })
})

describe('BeadDiffViewer', () => {
  it('shows a load error when the diff request fails', async () => {
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ error: 'Invalid bead ID' }), { status: 400 }),
    )

    renderBeadDiffViewer()

    expect(await screen.findByText('Could not load the diff for this bead.')).toBeInTheDocument()
  })

  it('shows pending capture state only when the backend reports uncaptured diff', async () => {
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({
        captured: false,
        diff: '',
      }), { status: 200 }),
    )

    renderBeadDiffViewer()

    expect(await screen.findByText('Diff not yet captured for this bead.')).toBeInTheDocument()
  })

  it('shows no code changes when the diff artifact is captured but empty', async () => {
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({
        captured: true,
        diff: '',
      }), { status: 200 }),
    )

    renderBeadDiffViewer()

    expect(await screen.findByText('No code changes in this bead.')).toBeInTheDocument()
  })

  it('wraps long execution diff lines in the bead changes view', async () => {
    const longLine = '+const extremelyLongDiffIdentifierWithoutNaturalBreaks = "ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890"'

    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({
        captured: true,
        diff: [
          'diff --git a/src/feature.ts b/src/feature.ts',
          'index abc1234..def5678 100644',
          '--- a/src/feature.ts',
          '+++ b/src/feature.ts',
          '@@ -1 +1 @@',
          longLine,
        ].join('\n'),
      }), { status: 200 }),
    )

    renderBeadDiffViewer()

    fireEvent.click(await screen.findByRole('button', { name: /src\/feature\.ts/i }))

    expect(screen.getByText(longLine)).toHaveClass('whitespace-pre-wrap', 'break-all')
  })

  it('does not diff an open file again when only its parent renders', async () => {
    fetchSpy.mockResolvedValue(new Response(JSON.stringify({
      captured: true,
      diff: ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1 +1 @@', '-old value', '+new value'].join('\n'),
    }), { status: 200 }))
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = () => (
      <QueryClientProvider client={queryClient}>
        <BeadDiffViewer ticketId={TEST.ticketId} beadId="bead-1" />
      </QueryClientProvider>
    )
    const { rerender } = render(view())
    fireEvent.click(await screen.findByText('a.ts'))
    const diffLines = vi.spyOn(diffUtils, 'computeLineNumbersWithWordDiff')
    rerender(view())
    expect(diffLines).not.toHaveBeenCalled()
    diffLines.mockRestore()
  })
})

describe('a deleted line that starts with --', () => {
  const diff = [
    'diff --git a/schema.sql b/schema.sql',
    '--- a/schema.sql',
    '+++ b/schema.sql',
    '@@ -1 +1 @@',
    '--- old comment',
    '+-- new comment',
  ].join('\n')

  it('is a removed line in the bead diff, not a file header', async () => {
    fetchSpy.mockResolvedValue(new Response(JSON.stringify({ diff, captured: true }), { status: 200 }))
    const { container } = renderBeadDiffViewer()
    fireEvent.click(await screen.findByRole('button', { name: /schema\.sql/ }))
    const rows = [...container.querySelectorAll('span.grid')]
    expect(rows.find((row) => row.textContent?.includes('--- old comment'))?.className).toContain('text-red-700')
    expect(rows.find((row) => row.textContent?.includes('--- a/schema.sql'))?.className).not.toContain('text-red-700')
  })

  it('is shown in the net diff, which hides the file header', () => {
    const { container } = render(<DiffFileList diff={diff} />)
    fireEvent.click(screen.getByRole('button', { name: /schema\.sql/ }))
    expect(container.textContent).toContain('--- old comment')
    expect(container.textContent).not.toContain('--- a/schema.sql')
  })
})
