import { beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeExecutionSetupResultOutput, normalizePrdYamlOutput } from '../index'
import { buildInterviewDocumentYaml } from '../interviewDocument'
import { buildInterviewDocument, TEST } from '../../test/factories'
import { detectHostContext } from '../../lib/hostContext'

vi.mock('../../lib/hostContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/hostContext')>()
  return { ...actual, detectHostContext: vi.fn(actual.detectHostContext) }
})

const STRUCTURED = { mode: 'process', program: 'npm', args: ['test'], cwd: '.', env: {} }

function prdWithStoryCommands(storyCommands: unknown[][]): string {
  return JSON.stringify({
    schema_version: 1,
    ticket_id: TEST.externalId,
    artifact: 'prd',
    status: 'draft',
    product: { problem_statement: 'Ship a deterministic planning pipeline.', target_users: ['Maintainers'] },
    scope: { in_scope: ['Prompt hardening'], out_of_scope: ['Execution changes'] },
    technical_requirements: { architecture_constraints: ['Shared validator layer'] },
    epics: [{
      id: 'EPIC-1',
      title: 'Harden structured output',
      objective: 'Prevent format-only model mistakes from blocking tickets.',
      implementation_steps: ['Add validators'],
      user_stories: storyCommands.map((commands, index) => ({
        id: `US-${index + 1}`,
        title: `Story ${index + 1}`,
        acceptance_criteria: ['Artifacts are normalized before save'],
        implementation_steps: ['Reuse shared repair helpers'],
        verification: { required_commands: commands },
      })),
    }],
    risks: ['Permissive repairs could hide semantic issues'],
  })
}

function normalizePrd(storyCommands: unknown[][]) {
  return normalizePrdYamlOutput(prdWithStoryCommands(storyCommands), {
    ticketId: TEST.externalId,
    interviewContent: buildInterviewDocumentYaml(buildInterviewDocument(TEST.externalId)),
  })
}

function executionSetupResult(bootstrapCommands: unknown[]): string {
  return `<EXECUTION_SETUP_RESULT>${JSON.stringify({
    status: 'ready',
    summary: 'Setup is ready.',
    profile: {
      status: 'ready',
      summary: 'Ready.',
      bootstrap_commands: bootstrapCommands,
      project_commands: { prepare: [STRUCTURED], test_full: [STRUCTURED], lint_full: [], typecheck_full: [] },
    },
    checks: { workspace: 'pass', tooling: 'pass', temp_scope: 'pass', policy: 'pass' },
  })}</EXECUTION_SETUP_RESULT>`
}

describe('host detection while normalizing commands', () => {
  beforeEach(() => {
    vi.mocked(detectHostContext).mockClear()
  })

  it('skips host detection for PRD stories without legacy command text', () => {
    const result = normalizePrd([[STRUCTURED], [STRUCTURED, STRUCTURED], []])

    expect(result.ok).toBe(true)
    expect(detectHostContext).not.toHaveBeenCalled()
  })

  it('detects the host at most once per PRD story with legacy command text', () => {
    const result = normalizePrd([['npm test', 'npm run lint'], [STRUCTURED], [STRUCTURED, 'npm run build']])

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(detectHostContext).toHaveBeenCalledTimes(2)
    const shell = vi.mocked(detectHostContext).mock.results[0]?.value.preferredShell
    expect(result.value.epics[0]?.user_stories.map((story) => story.verification.required_commands.map((command) => (
      command.mode === 'shell' ? `${command.shell}:${command.script}` : command.program
    )))).toEqual([[`${shell}:npm test`, `${shell}:npm run lint`], ['npm'], ['npm', `${shell}:npm run build`]])
  })

  it('detects the host for execution setup commands only when one is legacy text', () => {
    // The profile records the live host once whatever its commands are.
    expect(normalizeExecutionSetupResultOutput(executionSetupResult([STRUCTURED])).ok).toBe(true)
    expect(detectHostContext).toHaveBeenCalledTimes(1)

    vi.mocked(detectHostContext).mockClear()
    const result = normalizeExecutionSetupResultOutput(executionSetupResult(['npm ci', STRUCTURED, 'npm install']))

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(detectHostContext).toHaveBeenCalledTimes(3)
    expect(result.value.profile.bootstrapCommands.map((command) => command.mode)).toEqual(['shell', 'process', 'shell'])
  })
})
