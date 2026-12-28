import { STATUS_ORDER } from '@/lib/workflowMeta'
import { resolveKanbanPhase } from '@shared/kanbanPhase'
import { isPhaseSkippedByFastTrack } from '@shared/fastTrack'

type FastTrackFlags = Parameters<typeof isPhaseSkippedByFastTrack>[1]

export function getStatusColor(status: string): string {
  if (status === 'BLOCKED_ERROR') {
    return 'bg-rose-500/5 text-rose-600/90 dark:text-rose-400/90 border border-rose-500/20 font-mono text-xs font-medium'
  }
  return 'bg-muted/40 text-muted-foreground border-border/70 font-mono text-xs font-medium'
}

export function formatRelativeDateChip(dateStr: string): string {
  const d = new Date(dateStr)
  if (Number.isNaN(d.getTime())) return ''

  const now = new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const yesterday = new Date(today)
  yesterday.setDate(yesterday.getDate() - 1)

  const targetDate = new Date(d.getFullYear(), d.getMonth(), d.getDate())
  const diffTime = today.getTime() - targetDate.getTime()
  // Rounded: a day is 23 or 25 hours long when the clocks change.
  const diffDays = Math.round(diffTime / (1000 * 60 * 60 * 24))

  const hours = String(d.getHours()).padStart(2, '0')
  const minutes = String(d.getMinutes()).padStart(2, '0')

  if (diffDays === 0) {
    return `Today ${hours}:${minutes}`
  }
  if (diffDays === 1) {
    return 'Yesterday'
  }
  if (diffDays > 1 && diffDays < 7) {
    return d.toLocaleDateString(undefined, { weekday: 'long' })
  }
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}


export function getStatusProgress(status: string, ticket: FastTrackFlags = {}): number | null {
  if (status === 'BLOCKED_ERROR') return null
  // Status-only on purpose: a pending question moves the card's column, not how
  // far through the workflow it is, and the phases skipped here are the two a
  // question can never apply to.
  const phase = resolveKanbanPhase(status)
  if (phase === 'todo' || phase === 'done') return null
  // A Fast Track ticket never visits some statuses, so they are not part of its length.
  const order = STATUS_ORDER.filter((id) => id === status || !isPhaseSkippedByFastTrack(id, ticket))
  const idx = order.indexOf(status)
  if (idx === -1) return null
  return Math.round(((idx + 1) / order.length) * 100)
}

export function getWorkflowRingProgress(status: string, ticket?: FastTrackFlags): { percent: number; label: string } | null {
  const phase = getStatusProgress(status, ticket)
  if (phase === null) return null
  return { percent: phase, label: 'Workflow progress' }
}

export function getBeadCompletionProgress(
  status: string,
  beadProgress: { totalBeads: number; percentComplete: number },
): { percent: number; label: string } | null {
  if (status === 'CODING' && beadProgress.totalBeads > 0) {
    return { percent: Math.round(beadProgress.percentComplete), label: 'Bead completion' }
  }
  return null
}
