import { useRef } from 'react'
import { useQueries, useQuery, type QueryClient } from '@tanstack/react-query'
import { throwIfNotOk } from '@/lib/fetchError'
import { apiTicketPath } from '@/lib/apiPaths'

export interface TicketArtifact {
  id: number
  ticketId: string
  phase: string
  phaseAttempt: number
  artifactType: string
  filePath: string | null
  content: string | null
  createdAt: string
  updatedAt: string
}

export interface TicketArtifactQueryScope {
  phase?: string
  phaseAttempt?: number
  /**
   * Only these exact artifact types. A screen that reads a few known artifacts asks
   * for just those, so it does not download every artifact of a long ticket.
   */
  types?: readonly string[]
}

/**
 * The type filter in one stable order, or null when every type is wanted. An
 * empty list counts as no filter, which is also what the request sends for it.
 */
function normalizedArtifactTypes(options?: TicketArtifactQueryScope): string[] | null {
  return options?.types?.length ? [...new Set(options.types)].sort((left, right) => left.localeCompare(right)) : null
}

/** The query-key slot of a scope's type filter; untyped scopes use '__any__'. */
export const ANY_ARTIFACT_TYPE_KEY = '__any__'

export interface TicketArtifactCollectionState {
  artifacts: TicketArtifact[] | undefined
  status: 'idle' | 'loading' | 'success' | 'error'
  isLoading: boolean
  isFetching: boolean
  isError: boolean
  error: unknown
  refetch: () => Promise<unknown>
}

function normalizeTicketArtifact(input: unknown, fallbackTicketId?: string): TicketArtifact | null {
  if (!input || typeof input !== 'object') return null

  const raw = input as Record<string, unknown>
  const id = typeof raw.id === 'number' ? raw.id : Number(raw.id)
  if (!Number.isFinite(id)) return null

  const phase = typeof raw.phase === 'string' ? raw.phase : null
  const phaseAttempt = typeof raw.phaseAttempt === 'number' && Number.isFinite(raw.phaseAttempt)
    ? raw.phaseAttempt
    : (() => {
        const parsed = Number(raw.phaseAttempt)
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 1
      })()
  const artifactType = typeof raw.artifactType === 'string'
    ? raw.artifactType
    : raw.artifactType == null
      ? ''
      : null
  const createdAt = typeof raw.createdAt === 'string' ? raw.createdAt : null
  const updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : createdAt
  if (!phase || !Number.isFinite(phaseAttempt) || phaseAttempt <= 0 || artifactType === null || !createdAt || !updatedAt) return null

  const ticketId = typeof raw.ticketId === 'string'
    ? raw.ticketId
    : fallbackTicketId ?? (raw.ticketId != null ? String(raw.ticketId) : '')

  return {
    id,
    ticketId,
    phase,
    phaseAttempt,
    artifactType,
    filePath: typeof raw.filePath === 'string' ? raw.filePath : null,
    content: typeof raw.content === 'string' ? raw.content : null,
    createdAt,
    updatedAt,
  }
}

async function fetchTicketArtifacts(
  ticketId: string,
  options?: TicketArtifactQueryScope,
  signal?: AbortSignal,
): Promise<TicketArtifact[]> {
  const params = new URLSearchParams()
  if (options?.phase) params.set('phase', options.phase)
  if (typeof options?.phaseAttempt === 'number' && Number.isFinite(options.phaseAttempt) && options.phaseAttempt > 0) {
    params.set('phaseAttempt', String(options.phaseAttempt))
  }
  for (const type of normalizedArtifactTypes(options) ?? []) params.append('type', type)
  const suffix = params.size > 0 ? `?${params.toString()}` : ''
  const res = await fetch(`${apiTicketPath(ticketId, 'artifacts')}${suffix}`, { signal })
  await throwIfNotOk(res, 'Failed to load ticket artifacts')

  const payload: unknown = await res.json()
  if (!Array.isArray(payload)) throw new Error('Failed to load ticket artifacts: invalid response')

  return payload.map((artifact) => {
    const normalized = normalizeTicketArtifact(artifact, ticketId)
    if (!normalized) throw new Error('Failed to load ticket artifacts: invalid artifact record')
    return normalized
  })
}

export function getTicketArtifactsQueryKey(ticketId: string, options?: TicketArtifactQueryScope) {
  return [
    'ticket-artifacts',
    ticketId,
    options?.phase ?? '__all__',
    typeof options?.phaseAttempt === 'number' && Number.isFinite(options.phaseAttempt) && options.phaseAttempt > 0
      ? options.phaseAttempt
      : 'active',
    normalizedArtifactTypes(options)?.join('\n') ?? ANY_ARTIFACT_TYPE_KEY,
  ] as const
}

/**
 * Drops this ticket's artifact queries from the caller's client.
 *
 * The client is a parameter because the panes that call this run under
 * `useQueryClient()`: reaching for the module singleton instead cleared one
 * cache while the rendered provider kept serving another, which is the split
 * §7.13 exists to close. Production supplies the same instance either way.
 */
export function clearTicketArtifactsCache(client: Pick<QueryClient, 'removeQueries'>, ticketId: string) {
  client.removeQueries({ queryKey: ['ticket-artifacts', ticketId] })
}

function queryStatus(
  enabled: boolean,
  isLoading: boolean,
  isError: boolean,
): TicketArtifactCollectionState['status'] {
  if (!enabled) return 'idle'
  if (isError) return 'error'
  if (isLoading) return 'loading'
  return 'success'
}

/** Fetches one exact artifact scope without erasing successful data during refreshes. */
export function useTicketArtifacts(
  ticketId?: string,
  opts?: TicketArtifactQueryScope & { skipFetch?: boolean },
): TicketArtifactCollectionState {
  const enabled = Boolean(ticketId && !opts?.skipFetch)
  const scope = { phase: opts?.phase, phaseAttempt: opts?.phaseAttempt, types: opts?.types }
  const query = useQuery({
    queryKey: ticketId
      ? getTicketArtifactsQueryKey(ticketId, scope)
      : ['ticket-artifacts', '__missing__'] as const,
    queryFn: ({ signal }) => fetchTicketArtifacts(ticketId!, scope, signal),
    enabled,
  })

  return {
    artifacts: enabled ? query.data : undefined,
    status: queryStatus(enabled, query.isPending, query.isError),
    // Keep an initial offline-paused query pending until it has data or fails.
    isLoading: enabled && query.isPending,
    isFetching: enabled && query.isFetching,
    isError: enabled && query.isError,
    error: enabled ? query.error : null,
    refetch: query.refetch,
  }
}

function uniqueScopes(scopes: readonly TicketArtifactQueryScope[]): TicketArtifactQueryScope[] {
  const seen = new Set<string>()
  return scopes.filter((scope) => {
    const key = `${scope.phase ?? '__all__'}:${scope.phaseAttempt ?? 'active'}:${normalizedArtifactTypes(scope)?.join('\n') ?? ANY_ARTIFACT_TYPE_KEY}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** Loads a phase and its explicitly declared dependencies as independently cached scopes. */
export function useTicketArtifactBundle(
  ticketId: string | undefined,
  requestedScopes: readonly TicketArtifactQueryScope[],
): TicketArtifactCollectionState {
  const scopes = uniqueScopes(requestedScopes)
  const enabled = Boolean(ticketId && scopes.length > 0)
  const queries = useQueries({
    queries: scopes.map((scope) => ({
      queryKey: ticketId
        ? getTicketArtifactsQueryKey(ticketId, scope)
        : ['ticket-artifacts', '__missing__', scope.phase ?? '__all__'] as const,
      queryFn: ({ signal }: { signal: AbortSignal }) => fetchTicketArtifacts(ticketId!, scope, signal),
      enabled,
    })),
  })

  const failedQuery = queries.find((query) => query.isError)
  const isLoading = enabled && !failedQuery && queries.some((query) => query.isPending)
  const isFetching = enabled && queries.some((query) => query.isFetching)
  const hasCompleteData = enabled && queries.every((query) => query.data !== undefined)
  // Same scope data, same array: consumers memoise their artifact parsing over it, and a
  // fresh array on every render re-ran all of that work for unchanged data.
  const mergedRef = useRef<{ inputs: Array<TicketArtifact[] | undefined>, artifacts: TicketArtifact[] } | null>(null)
  let artifacts: TicketArtifact[] | undefined
  if (hasCompleteData) {
    const inputs = queries.map((query) => query.data)
    const cached = mergedRef.current
    if (cached && cached.inputs.length === inputs.length && cached.inputs.every((data, index) => data === inputs[index])) {
      artifacts = cached.artifacts
    } else {
      artifacts = Array.from(new Map(inputs.flatMap((data) => data ?? []).map((artifact) => [artifact.id, artifact])).values())
      mergedRef.current = { inputs, artifacts }
    }
  }

  return {
    artifacts,
    status: queryStatus(enabled, isLoading, Boolean(failedQuery)),
    isLoading,
    isFetching,
    isError: Boolean(failedQuery),
    error: failedQuery?.error ?? null,
    refetch: () => Promise.all(queries.map((query) => query.refetch())),
  }
}
