import type { RefinementChange } from '@shared/refinementChanges'
import { contentSha256 } from '../lib/contentHash'
import { looksLikePromptEcho, looksLikeStructuredPromptSchemaEcho } from '../lib/promptEcho'
import type { PrdDocument, PrdDraftMetrics, StructuredOutputResult } from './types'
import { normalizeInterviewDocumentOutput } from './interviewDocument'
import {
  isRecord,
  collectStructuredCandidates,
  normalizeKey,
  unwrapExplicitWrapperRecord,
  parseYamlOrJsonCandidate,
  toStringArray,
  getValueByAliases,
  getNestedRecord,
  getRequiredString,
  buildYamlDocument,
  appendStructuredCandidateRecoveryWarning,
  collectAliasConflictWarnings,
} from './yamlUtils'
import { takeRefinementChanges } from './refinementChanges'
import { buildStructuredOutputFailure, createStructuredCandidateFailureTracker } from './failure'
import { z } from 'zod'
import { normalizeCommandSpec, type CommandSpec, type CommandSpecRepairOptions } from '@shared/commandSpec'
import type { HostContext } from '@shared/hostContext'
import { detectHostContext } from '../lib/hostContext'

const PRD_NESTED_MAPPING_CHILDREN = {
  source_interview: ['content_sha256'],
  product: ['problem_statement', 'target_users'],
  scope: ['in_scope', 'out_of_scope'],
  technical_requirements: [
    'architecture_constraints',
    'data_model',
    'api_contracts',
    'security_constraints',
    'performance_constraints',
    'reliability_constraints',
    'error_handling_rules',
    'tooling_assumptions',
  ],
  approval: ['approved_by', 'approved_at'],
  verification: ['required_commands'],
} as const

const PRD_SEQUENCE_ITEM_PRIMARY_KEYS = {
  epics: {
    primaryKey: 'id',
    childKeys: ['title', 'name', 'objective', 'goal', 'implementation_steps', 'implementationSteps', 'steps', 'user_stories', 'userStories', 'stories'],
  },
  user_stories: {
    primaryKey: 'id',
    childKeys: ['title', 'name', 'acceptance_criteria', 'acceptanceCriteria', 'implementation_steps', 'implementationSteps', 'steps', 'verification'],
  },
  stories: {
    primaryKey: 'id',
    childKeys: ['title', 'name', 'acceptance_criteria', 'acceptanceCriteria', 'implementation_steps', 'implementationSteps', 'steps', 'verification'],
  },
} as const

const PRD_PROMPT_ECHO_ERROR = 'PRD output echoed the prompt instead of returning structured PRD YAML'

function readOptionalString(record: Record<string, unknown>, aliases: string[]): string {
  const value = getValueByAliases(record, aliases)
  return typeof value === 'string' ? value.trim() : ''
}

function normalizeVerification(
  record: Record<string, unknown>,
  repairWarnings: string[],
  location: string,
  commandOptions: CommandSpecRepairOptions,
): { required_commands: CommandSpec[] } {
  const verification = getNestedRecord(record, ['verification'])
  const rawCommands = getValueByAliases(verification, ['required_commands', 'requiredcommands', 'commands'])
  const commands = Array.isArray(rawCommands) ? rawCommands : []
  let host: HostContext | undefined
  const getHost = () => (host ??= detectHostContext())
  return {
    required_commands: commands.map((value, index) => {
      const field = `${location} verification.required_commands[${index}]`
      let normalized: ReturnType<typeof normalizeCommandSpec>
      try {
        normalized = normalizeCommandSpec(value, getHost, commandOptions)
      } catch (error) {
        // A bare Zod path ("shell") does not tell a retrying model which command to fix.
        if (error instanceof z.ZodError) throw new Error(`${field} is not a valid command:\n${z.prettifyError(error)}`, { cause: error })
        throw error
      }
      if (normalized.warning) {
        repairWarnings.push(`${field}: ${normalized.warning}`)
      }
      return normalized.command
    }),
  }
}

function normalizeStatus(value: unknown, repairWarnings: string[]): PrdDocument['status'] {
  const raw = typeof value === 'string' ? value.trim() : ''
  const normalized = normalizeKey(raw)
  if (!raw || normalized === 'draft') return 'draft'
  if (normalized === 'approved') return 'approved'
  repairWarnings.push(`Normalized unsupported PRD status "${raw}" to draft.`)
  return 'draft'
}

function normalizeSchemaVersion(value: unknown, repairWarnings: string[]): number {
  const next = Number(value)
  if (Number.isInteger(next) && next > 0) return next
  if (value !== undefined) {
    repairWarnings.push('Normalized invalid schema_version to 1.')
  }
  return 1
}

function allocateDeterministicId(
  rawId: string,
  fallbackBase: string,
  usedIds: Set<string>,
  repairWarnings: string[],
  missingMessage: string,
  duplicateMessage: (original: string, replacement: string) => string,
): string {
  if (rawId && !usedIds.has(rawId)) {
    usedIds.add(rawId)
    return rawId
  }

  let candidate = fallbackBase
  let suffix = 2
  while (usedIds.has(candidate)) {
    candidate = `${fallbackBase}-${suffix}`
    suffix += 1
  }

  if (!rawId) {
    repairWarnings.push(`${missingMessage} Filled with ${candidate}.`)
  } else {
    repairWarnings.push(duplicateMessage(rawId, candidate))
  }

  usedIds.add(candidate)
  return candidate
}

function normalizeUserStory(
  value: unknown,
  epicIndex: number,
  storyIndex: number,
  usedStoryIds: Set<string>,
  repairWarnings: string[],
  commandOptions: CommandSpecRepairOptions,
): PrdDocument['epics'][number]['user_stories'][number] {
  if (!isRecord(value)) {
    throw new Error(`Epic user story at index ${storyIndex} is not an object`)
  }

  const rawId = readOptionalString(value, ['id', 'storyid'])
  const id = allocateDeterministicId(
    rawId,
    `US-${epicIndex + 1}-${storyIndex + 1}`,
    usedStoryIds,
    repairWarnings,
    `User story at epic ${epicIndex + 1}, index ${storyIndex} was missing id.`,
    (original, replacement) => `Renumbered duplicate user story id ${original} to ${replacement}.`,
  )

  return {
    id,
    title: getRequiredString(value, ['title', 'name'], `user story title at index ${storyIndex}`),
    acceptance_criteria: toStringArray(getValueByAliases(value, ['acceptance_criteria', 'acceptancecriteria'])),
    implementation_steps: toStringArray(getValueByAliases(value, ['implementation_steps', 'implementationsteps', 'steps'])),
    verification: normalizeVerification(value, repairWarnings, `User story ${id}`, commandOptions),
  }
}

function normalizeEpic(
  value: unknown,
  index: number,
  usedEpicIds: Set<string>,
  usedStoryIds: Set<string>,
  repairWarnings: string[],
  commandOptions: CommandSpecRepairOptions,
): PrdDocument['epics'][number] {
  if (!isRecord(value)) throw new Error(`Epic at index ${index} is not an object`)

  const rawStories = getValueByAliases(value, ['user_stories', 'userstories', 'stories'])
  const userStories = Array.isArray(rawStories)
    ? rawStories.map((story, storyIndex) => normalizeUserStory(story, index, storyIndex, usedStoryIds, repairWarnings, commandOptions))
    : []

  if (userStories.length === 0) {
    throw new Error(`Epic at index ${index} is missing user stories`)
  }

  const rawId = readOptionalString(value, ['id', 'epicid'])
  const id = allocateDeterministicId(
    rawId,
    `EPIC-${index + 1}`,
    usedEpicIds,
    repairWarnings,
    `Epic at index ${index} was missing id.`,
    (original, replacement) => `Renumbered duplicate epic id ${original} to ${replacement}.`,
  )

  return {
    id,
    title: getRequiredString(value, ['title', 'name'], `epic title at index ${index}`),
    objective: getRequiredString(value, ['objective', 'goal'], `epic objective at index ${index}`),
    implementation_steps: toStringArray(getValueByAliases(value, ['implementation_steps', 'implementationsteps', 'steps'])),
    user_stories: userStories,
  }
}

function ensureInterviewArtifactForPrd(
  interviewContent: string | undefined,
  ticketId: string,
): string {
  if (!interviewContent?.trim()) {
    throw new Error('Canonical interview artifact is required for PRD normalization')
  }

  const result = normalizeInterviewDocumentOutput(interviewContent, { ticketId })
  if (!result.ok) {
    throw new Error(`Interview artifact is invalid: ${result.error}`)
  }

  return result.normalizedContent
}

function unwrapPrdArtifactObjectWrapper(value: unknown): unknown {
  if (!isRecord(value)) return value

  const artifact = getValueByAliases(value, ['artifact'])
  if (!isRecord(artifact)) return value

  const nestedPrd = getValueByAliases(artifact, ['prd'])
  if (!isRecord(nestedPrd)) return value

  return {
    ...value,
    ...nestedPrd,
    artifact: 'prd',
  }
}

export function getPrdDraftMetrics(document: Pick<PrdDocument, 'epics'>): PrdDraftMetrics {
  return {
    epicCount: document.epics.length,
    userStoryCount: document.epics.reduce((sum, epic) => sum + epic.user_stories.length, 0),
  }
}

export function normalizePrdYamlOutput(
  rawContent: string,
  options: {
    ticketId: string
    interviewContent?: string
    losingDraftMeta?: Array<{ memberId: string }>
    /** The directory the model worked in; see `CommandSpecRepairOptions`. */
    repoRoot?: string
  },
): StructuredOutputResult<PrdDocument & { changes?: RefinementChange[] }> {
  if (looksLikePromptEcho(rawContent)) {
    return buildStructuredOutputFailure(
      rawContent,
      PRD_PROMPT_ECHO_ERROR,
    )
  }

  const candidates = collectStructuredCandidates(rawContent, {
    topLevelHints: ['schema_version', 'artifact', 'product', 'scope', 'technical_requirements', 'epics'],
  })
  const failures = createStructuredCandidateFailureTracker('No PRD content found')

  for (const candidate of candidates) {
    const repairWarnings: string[] = []
    const releaseAliasConflicts = collectAliasConflictWarnings(repairWarnings)

    try {
      if (looksLikeStructuredPromptSchemaEcho(candidate, {
        rootKeys: ['schema_version', 'ticket_id', 'artifact', 'product', 'scope', 'technical_requirements', 'epics'],
      })) {
        failures.recordPromptEcho(candidate, PRD_PROMPT_ECHO_ERROR)
        continue
      }

      const parsed = unwrapPrdArtifactObjectWrapper(unwrapExplicitWrapperRecord(parseYamlOrJsonCandidate(candidate, {
        nestedMappingChildren: PRD_NESTED_MAPPING_CHILDREN,
        sequenceItemPrimaryKeys: PRD_SEQUENCE_ITEM_PRIMARY_KEYS,
        allowTrailingTerminalNoise: true,
        repairWarnings,
      }), [
        'prd',
        'document',
        'output',
        'result',
        'data',
      ]))
      if (!isRecord(parsed)) throw new Error('PRD output is not a YAML/JSON object')

      // `changes` is not part of the PRD schema, so it comes off before validation.
      const parsedRefinementChanges = takeRefinementChanges(parsed, options.losingDraftMeta)
      repairWarnings.push(...parsedRefinementChanges.repairWarnings)

      const product = getNestedRecord(parsed, ['product'])
      const scope = getNestedRecord(parsed, ['scope'])
      const technicalRequirements = getNestedRecord(parsed, ['technical_requirements', 'technicalrequirements'])
      const sourceInterview = getNestedRecord(parsed, ['source_interview', 'sourceinterview'])
      const approval = getNestedRecord(parsed, ['approval'])
      const rawEpics = getValueByAliases(parsed, ['epics'])
      const usedEpicIds = new Set<string>()
      const usedStoryIds = new Set<string>()
      const epics = Array.isArray(rawEpics)
        ? rawEpics.map((epic, index) => normalizeEpic(epic, index, usedEpicIds, usedStoryIds, repairWarnings, { repoRoot: options.repoRoot }))
        : []

      if (epics.length === 0) {
        throw new Error('PRD is missing epics')
      }

      const normalizedInterviewContent = ensureInterviewArtifactForPrd(options.interviewContent, options.ticketId)
      const runtimeInterviewHash = contentSha256(normalizedInterviewContent ?? '')
      const providedTicketId = readOptionalString(parsed, ['ticket_id', 'ticketid'])
      const providedInterviewHash = readOptionalString(sourceInterview, ['content_sha256', 'contentsha256'])
      const runtimeTicketId = options.ticketId.trim()
      const canonicalTicketId = runtimeTicketId || providedTicketId
      if (!providedTicketId) {
        repairWarnings.push('Filled missing ticket_id from runtime context.')
      } else if (providedTicketId !== runtimeTicketId) {
        repairWarnings.push(`Canonicalized ticket_id from ${providedTicketId} to ${runtimeTicketId}.`)
      }
      if (providedInterviewHash && providedInterviewHash !== runtimeInterviewHash) {
        repairWarnings.push('Canonicalized source_interview.content_sha256 from the approved Interview Results artifact.')
      }

      const document: PrdDocument = {
        schema_version: normalizeSchemaVersion(getValueByAliases(parsed, ['schema_version', 'schemaversion']), repairWarnings),
        ticket_id: canonicalTicketId,
        artifact: 'prd',
        status: normalizeStatus(getValueByAliases(parsed, ['status']), repairWarnings),
        source_interview: {
          content_sha256: runtimeInterviewHash,
        },
        product: {
          problem_statement: getRequiredString(product, ['problem_statement', 'problemstatement'], 'product.problem_statement'),
          target_users: toStringArray(getValueByAliases(product, ['target_users', 'targetusers'])),
        },
        scope: {
          in_scope: toStringArray(getValueByAliases(scope, ['in_scope', 'inscope'])),
          out_of_scope: toStringArray(getValueByAliases(scope, ['out_of_scope', 'outofscope'])),
        },
        technical_requirements: {
          architecture_constraints: toStringArray(getValueByAliases(technicalRequirements, ['architecture_constraints', 'architectureconstraints'])),
          data_model: toStringArray(getValueByAliases(technicalRequirements, ['data_model', 'datamodel'])),
          api_contracts: toStringArray(getValueByAliases(technicalRequirements, ['api_contracts', 'apicontracts'])),
          security_constraints: toStringArray(getValueByAliases(technicalRequirements, ['security_constraints', 'securityconstraints'])),
          performance_constraints: toStringArray(getValueByAliases(technicalRequirements, ['performance_constraints', 'performanceconstraints'])),
          reliability_constraints: toStringArray(getValueByAliases(technicalRequirements, ['reliability_constraints', 'reliabilityconstraints'])),
          error_handling_rules: toStringArray(getValueByAliases(technicalRequirements, ['error_handling_rules', 'errorhandlingrules'])),
          tooling_assumptions: toStringArray(getValueByAliases(technicalRequirements, ['tooling_assumptions', 'toolingassumptions'])),
        },
        epics,
        risks: toStringArray(getValueByAliases(parsed, ['risks'])),
        approval: {
          approved_by: readOptionalString(approval, ['approved_by', 'approvedby']),
          approved_at: readOptionalString(approval, ['approved_at', 'approvedat']),
        },
      }

      const valueWithChanges = parsedRefinementChanges.changes.length > 0
        ? { ...document, changes: parsedRefinementChanges.changes }
        : document
      appendStructuredCandidateRecoveryWarning(repairWarnings, rawContent, candidate)

      return {
        ok: true,
        value: valueWithChanges,
        normalizedContent: buildYamlDocument(document),
        repairApplied: candidate !== rawContent.trim() || repairWarnings.length > 0,
        repairWarnings,
      }
    } catch (error) {
      failures.recordCandidateError(candidate, error, (message) => /echoed the prompt/i.test(message))
    } finally {
      releaseAliasConflicts()
    }
  }

  return failures.build(rawContent, {
    ...(looksLikePromptEcho(rawContent) ? { fallbackError: PRD_PROMPT_ECHO_ERROR } : {}),
  })
}
