import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProjectForm } from '../ProjectForm'
import { TooltipProvider } from '@/components/ui/tooltip'
import type { Project } from '@/hooks/useProjects'
import { answerConfirmDialog, createJsonResponse } from '@/test/renderHelpers'
import { ConfirmDialogHost } from '@/components/shared/ConfirmDialog'

const mockProjectMutations = vi.hoisted(() => ({
  create: {
    mutate: vi.fn(),
    isPending: false,
    error: null as Error | null,
  },
  update: {
    mutate: vi.fn(),
    isPending: false,
    error: null as Error | null,
  },
  remove: {
    mutate: vi.fn(),
    isPending: false,
    error: null as Error | null,
  },
}))

const mockAddToast = vi.hoisted(() => vi.fn())
const mockProjectList = vi.hoisted(() => ({
  data: [] as Array<{ name: string; shortname: string }>,
}))
const mockProfileState = vi.hoisted(() => ({
  data: undefined as {
    manualQaEnabled: boolean
    gitHookPolicy: string
    ignoreMode: string
    aiQuestionsEnabled?: boolean
    aiQuestionWindow?: number
    unattendedEnabled?: boolean
    fastTrackEnabled?: boolean
  } | undefined,
  isLoading: false,
}))

vi.mock('@/hooks/useProjects', () => ({
  useCreateProject: () => mockProjectMutations.create,
  useUpdateProject: () => mockProjectMutations.update,
  useDeleteProject: () => mockProjectMutations.remove,
  useProjects: () => ({ data: mockProjectList.data }),
  useProjectWorktreesSize: () => ({
    data: undefined,
    isFetching: false,
    refetch: vi.fn(),
  }),
  useDeleteProjectWorktrees: () => ({
    mutate: vi.fn(),
    isPending: false,
  }),
}))

vi.mock('@/components/shared/useToast', () => ({
  useToast: () => ({ addToast: mockAddToast }),
}))

vi.mock('@/hooks/useProfile', () => ({
  useProfile: () => mockProfileState,
}))

vi.mock('../FolderPicker', () => ({
  FolderPicker: ({
    open,
    onClose,
    onSelect,
    initialPath,
  }: {
    open: boolean
    onClose: () => void
    onSelect: (path: string) => void
    initialPath: string
  }) => (open ? (
    <div>
      <span>Current picker path: {initialPath}</span>
      <button type="button" onClick={() => onSelect('/work/picked')}>Choose folder</button>
      <button type="button" onClick={onClose}>Close picker</button>
    </div>
  ) : null),
}))

vi.mock('../AppearancePickers', () => ({
  EmojiPickerSection: () => <div>Emoji Picker</div>,
  ColorPickerSection: () => <div>Color Picker</div>,
}))

function Wrapper({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity },
      mutations: { retry: false, gcTime: Infinity },
    },
  })

  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        {children}
        <ConfirmDialogHost />
      </TooltipProvider>
    </QueryClientProvider>
  )
}

function makeCreatedProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 7,
    name: 'Created project',
    shortname: 'CREA',
    folderPath: '/work/created',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as Project
}

const requireElement = (element: Element | null | undefined, description: string) => {
  expect(element).toBeInstanceOf(HTMLElement)
  if (!(element instanceof HTMLElement)) throw new Error(`Missing ${description}.`)
  return element
}

const projectWaitCases = [
  {
    mode: 'new',
    project: undefined,
    saveLabel: 'Create Project',
    mutation: mockProjectMutations.create,
    fillRequiredFields: () => {
      fireEvent.change(screen.getByLabelText(/Project Name/i), { target: { value: 'Demo' } })
      fireEvent.change(screen.getByLabelText(/Short Name/i), { target: { value: 'DEMO' } })
      fireEvent.change(screen.getByLabelText(/Project Folder/i), { target: { value: '/work/demo' } })
    },
  },
  {
    mode: 'existing',
    project: makeCreatedProject(),
    saveLabel: 'Save Changes',
    mutation: mockProjectMutations.update,
    fillRequiredFields: () => undefined,
  },
]

describe('ProjectForm', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  beforeEach(() => {
    // The repository check is debounced; let the clock advance itself past it.
    vi.useFakeTimers()
    vi.setTimerTickMode('nextTimerAsync')
    mockProjectMutations.create.mutate.mockReset()
    mockProjectMutations.update.mutate.mockReset()
    mockProjectMutations.remove.mutate.mockReset()
    mockProjectMutations.create.error = null
    mockProjectMutations.update.error = null
    mockProjectMutations.create.isPending = false
    mockProjectMutations.update.isPending = false
    mockProjectMutations.remove.isPending = false
    mockAddToast.mockReset()
    mockProjectList.data = []
    mockProfileState.data = { manualQaEnabled: false, gitHookPolicy: 'validate_advisory', ignoreMode: 'local' }
    mockProfileState.isLoading = false
  })

  it('keeps a name typed during profile hydration dirty after defaults arrive', async () => {
    mockProfileState.data = undefined
    mockProfileState.isLoading = true
    const dirty = vi.fn()
    const view = render(<ProjectForm onClose={vi.fn()} onDirtyChange={dirty} />, { wrapper: Wrapper })

    fireEvent.change(screen.getByLabelText(/Project Name/i), { target: { value: 'Unsaved project' } })
    mockProfileState.data = { manualQaEnabled: true, gitHookPolicy: 'validate_advisory', ignoreMode: 'local' }
    mockProfileState.isLoading = false
    view.rerender(<ProjectForm onClose={vi.fn()} onDirtyChange={dirty} />)

    await waitFor(() => expect(screen.getByLabelText(/Project Name/i)).toHaveValue('Unsaved project'))
    expect(dirty).toHaveBeenLastCalledWith(true)
  })

  it('applies profile defaults to an untouched form after profile loading', async () => {
    mockProfileState.data = undefined
    mockProfileState.isLoading = true
    const dirty = vi.fn()
    const view = render(<ProjectForm onClose={vi.fn()} onDirtyChange={dirty} />, { wrapper: Wrapper })
    fireEvent.click(screen.getByRole('button', { name: /Advanced/ }))
    const questions = within(screen.getByRole('radiogroup', { name: /AI questions setting/i }))
    const waits = within(screen.getByRole('radiogroup', { name: /AI question wait source/i }))
    for (const control of [...questions.getAllByRole('radio'), ...waits.getAllByRole('radio')]) {
      expect(control).toBeDisabled()
    }

    mockProfileState.data = { manualQaEnabled: true, gitHookPolicy: 'use_native_hooks', ignoreMode: 'skip' }
    mockProfileState.isLoading = false
    view.rerender(<ProjectForm onClose={vi.fn()} onDirtyChange={dirty} />)

    await waitFor(() => {
      expect(screen.getByRole('radio', { name: 'Enabled' })).toHaveAttribute('aria-checked', 'true')
      expect(screen.getByRole('radio', { name: 'Run' })).toHaveAttribute('aria-checked', 'true')
    })
    expect(dirty).toHaveBeenLastCalledWith(false)
    for (const control of [...questions.getAllByRole('radio'), ...waits.getAllByRole('radio')]) {
      expect(control).toBeEnabled()
    }
  })

  it('shows AI question settings and adjacent documentation only inside expanded Advanced', () => {
    render(<ProjectForm onClose={vi.fn()} project={makeCreatedProject()} />, { wrapper: Wrapper })
    const advancedButton = screen.getByRole('button', { name: /Advanced/ })
    expect(advancedButton).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByText('AI questions')).not.toBeVisible()
    expect(screen.getByText('AI question wait')).not.toBeVisible()
    expect(screen.queryAllByRole('radiogroup', { name: /^AI (questions setting|question wait source)$/i })).toHaveLength(0)

    fireEvent.click(advancedButton)
    const advanced = within(requireElement(advancedButton.parentElement, 'Advanced section'))
    const waitRow = advanced.getByText('AI question wait').closest('.pl-4')
    expect(waitRow).toHaveClass('pl-4')
    expect(waitRow).not.toHaveClass('border-t')
    expect(waitRow?.previousElementSibling).toContainElement(advanced.getByRole('radiogroup', { name: 'AI questions setting' }))

    fireEvent.click(advancedButton)
    expect(screen.getByText('AI questions')).not.toBeVisible()
    expect(screen.getByText('AI question wait')).not.toBeVisible()
  })

  it.each([
    { label: 'AI questions', path: '/configuration#ai-questions' },
    { label: 'AI question wait', path: '/configuration#ai-question-wait' },
    { label: 'Fast Track', path: '/configuration#fast-track' },
    { label: 'Fast Track interview', path: '/configuration#fast-track-interview' },
  ])('keeps the project $label help beside its label in Advanced', ({ label, path }) => {
    render(<ProjectForm onClose={vi.fn()} project={makeCreatedProject()} />, { wrapper: Wrapper })
    fireEvent.click(screen.getByRole('button', { name: /Advanced/ }))
    const help = screen.getByRole('link', { name: `Open documentation for project ${label}` })

    expect(help).toHaveAttribute('href', `${__LOOPTROOP_DOCS_ORIGIN__}${path}`)
    expect(requireElement(help.parentElement, `${label} help row`)).toContainElement(screen.getByText(label))
  })

  it('saves Fast Track for a project and shows Manual QA Off without changing the saved choice', () => {
    render(<ProjectForm onClose={vi.fn()} project={makeCreatedProject({ manualQaOverride: true })} />, { wrapper: Wrapper })
    fireEvent.click(screen.getByRole('button', { name: /Advanced/ }))
    const group = (name: string) => within(screen.getByRole('radiogroup', { name }))
    for (const radio of group('Fast Track interview setting').getAllByRole('radio')) expect(radio).toBeDisabled()

    fireEvent.click(group('Fast Track setting').getByRole('radio', { name: 'On' }))

    for (const radio of group('Manual QA setting').getAllByRole('radio')) expect(radio).toBeDisabled()
    expect(group('Manual QA setting').getByRole('radio', { name: 'Disabled' })).toHaveAttribute('aria-checked', 'true')
    for (const radio of group('AI questions setting').getAllByRole('radio')) expect(radio).toBeEnabled()
    fireEvent.click(group('Fast Track interview setting').getByRole('radio', { name: 'Off' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }))

    expect(mockProjectMutations.update.mutate).toHaveBeenCalledWith(
      expect.objectContaining({ fastTrackOverride: true, fastTrackInterviewOverride: false, manualQaOverride: true }),
      expect.any(Object),
    )
  })

  it('saves unattended mode for a project, which can also inherit it', () => {
    mockProfileState.data = {
      manualQaEnabled: false,
      gitHookPolicy: 'validate_advisory',
      ignoreMode: 'local',
      ...mockProfileState.data,
      unattendedEnabled: true,
    }
    render(<ProjectForm onClose={vi.fn()} project={makeCreatedProject()} />, { wrapper: Wrapper })
    fireEvent.click(screen.getByRole('button', { name: /Advanced/ }))

    const unattended = screen.getByRole('radiogroup', { name: 'Unattended mode setting' })
    expect(within(unattended).getByRole('radio', { name: 'Inherit' })).toHaveAttribute('aria-checked', 'true')
    expect(unattended.parentElement).toHaveTextContent('Inherits On from Configuration.')
    expect(unattended.parentElement).toHaveTextContent('While this is On, Manual QA, AI questions and the Fast Track interview are Off.')
    const group = (name: string) => within(screen.getByRole('radiogroup', { name }))
    for (const name of ['Manual QA setting', 'AI questions setting', 'Fast Track interview setting']) {
      for (const radio of group(name).getAllByRole('radio')) expect(radio).toBeDisabled()
    }
    expect(group('Manual QA setting').getByRole('radio', { name: 'Disabled' })).toHaveAttribute('aria-checked', 'true')
    expect(group('AI questions setting').getByRole('radio', { name: 'Off' })).toHaveAttribute('aria-checked', 'true')

    fireEvent.click(within(unattended).getByRole('radio', { name: 'Off' }))
    expect(unattended.parentElement).not.toHaveTextContent('While this is On')
    for (const radio of group('AI questions setting').getAllByRole('radio')) expect(radio).toBeEnabled()
    expect(group('AI questions setting').getByRole('radio', { name: 'Inherit' })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }))

    expect(mockProjectMutations.update.mutate).toHaveBeenCalledWith(
      expect.objectContaining({ unattendedOverride: false }),
      expect.any(Object),
    )
  })

  it('shows effective Configuration values and keeps inheriting on save', () => {
    mockProfileState.data = {
      manualQaEnabled: false,
      gitHookPolicy: 'validate_advisory',
      ignoreMode: 'local',
      ...mockProfileState.data,
      aiQuestionsEnabled: false,
      aiQuestionWindow: 720_000,
    }
    render(<ProjectForm onClose={vi.fn()} project={makeCreatedProject()} />, { wrapper: Wrapper })
    fireEvent.click(screen.getByRole('button', { name: /Advanced/ }))

    const questions = screen.getByRole('radiogroup', { name: 'AI questions setting' })
    expect(within(questions).getByRole('radio', { name: 'Inherit' })).toHaveAttribute('aria-checked', 'true')
    expect(questions.parentElement).toHaveTextContent('Inherits Off from Configuration.')
    expect(screen.getByRole('radio', { name: /Inherit ai question wait/i })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByText('12 minutes').parentElement).toHaveTextContent('12 minutes from Configuration')
    const modes = within(screen.getByRole('radiogroup', { name: 'AI question wait source' })).getAllByRole('radio')
    for (const mode of modes) expect(mode).toBeDisabled()

    fireEvent.click(within(questions).getByRole('radio', { name: 'On' }))
    for (const mode of modes) expect(mode).toBeEnabled()
    expect(screen.getByRole('radio', { name: /Inherit ai question wait/i })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByText('12 minutes').parentElement).toHaveTextContent('12 minutes from Configuration')
    fireEvent.click(within(questions).getByRole('radio', { name: 'Inherit' }))
    for (const mode of modes) expect(mode).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }))
    expect(mockProjectMutations.update.mutate).toHaveBeenCalledWith(
      expect.objectContaining({ aiQuestionsOverride: null, aiQuestionWindowOverride: null }),
      expect.any(Object),
    )
  })

  it.each([
    { override: null, minutes: 12 },
    { override: 900_000, minutes: 15 },
  ])('edits and saves a custom wait starting from $minutes minutes', ({ override, minutes }) => {
    mockProfileState.data = {
      manualQaEnabled: false,
      gitHookPolicy: 'validate_advisory',
      ignoreMode: 'local',
      ...mockProfileState.data,
      aiQuestionWindow: 720_000,
    }
    render(
      <ProjectForm onClose={vi.fn()} project={makeCreatedProject({ aiQuestionWindowOverride: override })} />,
      { wrapper: Wrapper },
    )
    fireEvent.click(screen.getByRole('button', { name: /Advanced/ }))
    fireEvent.click(screen.getByRole('radio', { name: /Set a custom ai question wait/i }))

    const wait = screen.getByLabelText('AI question wait')
    expect(wait).toHaveValue(minutes)
    expect(screen.queryByRole('button', { name: 'Clear override' })).not.toBeInTheDocument()
    fireEvent.change(wait, { target: { value: '7' } })
    fireEvent.click(screen.getByRole('radio', { name: /Set a custom ai question wait/i }))
    expect(wait).toHaveValue(7)
    const questions = within(screen.getByRole('radiogroup', { name: 'AI questions setting' }))
    const modes = within(screen.getByRole('radiogroup', { name: 'AI question wait source' })).getAllByRole('radio')
    fireEvent.click(questions.getByRole('radio', { name: 'Off' }))
    for (const mode of modes) expect(mode).toBeDisabled()
    expect(wait).toBeDisabled()
    expect(wait).toHaveValue(7)
    expect(screen.getByRole('radio', { name: /Set a custom ai question wait/i })).toHaveAttribute('aria-checked', 'true')

    fireEvent.click(questions.getByRole('radio', { name: 'On' }))
    for (const mode of modes) expect(mode).toBeEnabled()
    expect(wait).toBeEnabled()
    expect(wait).toHaveValue(7)
    fireEvent.click(questions.getByRole('radio', { name: 'Off' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }))

    expect(mockProjectMutations.update.mutate).toHaveBeenCalledWith(
      expect.objectContaining({ aiQuestionsOverride: false, aiQuestionWindowOverride: 420_000 }),
      expect.any(Object),
    )
  })

  it.each(projectWaitCases)('validates active waits in a $mode project, suspends errors while Off, and resets with Inherit', async ({ project, saveLabel, mutation, fillRequiredFields }) => {
    vi.stubGlobal('fetch', vi.fn(() => createJsonResponse({ isGit: true, status: 'valid', message: 'Git repository root selected' })))
    render(
      <ProjectForm onClose={vi.fn()} project={project} />,
      { wrapper: Wrapper },
    )
    fillRequiredFields()
    const save = screen.getByRole('button', { name: saveLabel })
    await waitFor(() => expect(save).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: /Advanced/ }))
    fireEvent.click(screen.getByRole('radio', { name: /Set a custom ai question wait/i }))
    const wait = screen.getByLabelText('AI question wait')
    fireEvent.change(wait, { target: { value: '61' } })

    expect(wait).toHaveValue(61)
    expect(wait).toHaveAttribute('aria-invalid', 'true')
    expect(save).toBeDisabled()
    fireEvent.submit(requireElement(save.closest('form'), 'project form'))
    expect(mockProjectMutations.create.mutate).not.toHaveBeenCalled()
    expect(mockProjectMutations.update.mutate).not.toHaveBeenCalled()

    const questions = within(screen.getByRole('radiogroup', { name: 'AI questions setting' }))
    fireEvent.click(questions.getByRole('radio', { name: 'Off' }))
    expect(wait).toBeDisabled()
    expect(wait).toHaveValue(5)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(save).toBeEnabled()
    fireEvent.click(save)
    expect(mutation.mutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ aiQuestionsOverride: false, aiQuestionWindowOverride: 300_000 }),
      expect.any(Object),
    )

    fireEvent.click(questions.getByRole('radio', { name: 'On' }))
    expect(wait).toBeEnabled()
    expect(wait).toHaveValue(61)
    expect(wait).toHaveAttribute('aria-invalid', 'true')
    expect(save).toBeDisabled()

    fireEvent.click(screen.getByRole('radio', { name: /Inherit ai question wait/i }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(save).toBeEnabled()
    fireEvent.click(save)
    expect(mutation.mutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ aiQuestionWindowOverride: null }),
      expect.any(Object),
    )
  })

  it.each(projectWaitCases)('preserves an invalid $mode project wait and blocks saving with Advanced collapsed', async ({ project, saveLabel, fillRequiredFields }) => {
    vi.stubGlobal('fetch', vi.fn(() => createJsonResponse({ isGit: true, status: 'valid', message: 'Git repository root selected' })))
    render(<ProjectForm onClose={vi.fn()} project={project} />, { wrapper: Wrapper })
    fillRequiredFields()
    const save = screen.getByRole('button', { name: saveLabel })
    await waitFor(() => expect(save).toBeEnabled())
    const advanced = screen.getByRole('button', { name: /Advanced/ })
    fireEvent.click(advanced)
    fireEvent.click(screen.getByRole('radio', { name: /Set a custom ai question wait/i }))
    const wait = screen.getByLabelText('AI question wait')
    fireEvent.change(wait, { target: { value: '61' } })

    fireEvent.click(advanced)
    expect(wait).toHaveValue(61)
    expect(wait).not.toBeVisible()
    expect(screen.getByText('Fix AI question wait in Advanced.')).toBeVisible()
    expect(save).toBeDisabled()
    fireEvent.submit(requireElement(save.closest('form'), 'project form'))
    expect(mockProjectMutations.create.mutate).not.toHaveBeenCalled()
    expect(mockProjectMutations.update.mutate).not.toHaveBeenCalled()

    fireEvent.click(advanced)
    expect(wait).toBeVisible()
    expect(wait).toHaveValue(61)
    expect(wait).toHaveAttribute('aria-invalid', 'true')
    expect(screen.queryByText('Fix AI question wait in Advanced.')).not.toBeInTheDocument()
    fireEvent.change(wait, { target: { value: '12' } })
    expect(save).toBeEnabled()
  })

  it('opens the folder picker, handles dismissal, and adopts the selected folder', () => {
    render(<ProjectForm onClose={vi.fn()} />, { wrapper: Wrapper })

    fireEvent.click(screen.getByRole('button', { name: 'Browse...' }))
    expect(screen.getByText('Current picker path:')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Close picker' }))
    expect(screen.queryByText(/Current picker path:/)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Browse...' }))
    fireEvent.click(screen.getByRole('button', { name: 'Choose folder' }))
    expect(screen.getByLabelText(/Project Folder/i)).toHaveValue('/work/picked')
    expect(screen.queryByText(/Current picker path:/)).not.toBeInTheDocument()
  })

  it('shows a recovery message when repository validation fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    render(<ProjectForm onClose={vi.fn()} />, { wrapper: Wrapper })

    fireEvent.change(screen.getByLabelText(/Project Folder/i), { target: { value: '/work/offline' } })

    expect(await screen.findByText('Git check failed. Verify the absolute folder path and try again.'))
      .toBeInTheDocument()
  })

  it('guards implicit form submission until repository validation succeeds', async () => {
    vi.stubGlobal('fetch', vi.fn(() => createJsonResponse({ isGit: false, status: 'invalid', message: 'Invalid repository' })))
    render(<ProjectForm onClose={vi.fn()} />, { wrapper: Wrapper })
    fireEvent.change(screen.getByLabelText(/Project Name/i), { target: { value: 'Demo' } })
    fireEvent.change(screen.getByLabelText(/Short Name/i), { target: { value: 'DEMO' } })
    const save = screen.getByRole('button', { name: 'Create Project' })
    const form = requireElement(save.closest('form'), 'project form')

    fireEvent.submit(form)
    expect(mockProjectMutations.create.mutate).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText(/Project Folder/i), { target: { value: '/work/invalid' } })
    fireEvent.submit(form)
    expect(mockProjectMutations.create.mutate).not.toHaveBeenCalled()
    await screen.findByText('Invalid repository')
    fireEvent.submit(form)
    expect(mockProjectMutations.create.mutate).not.toHaveBeenCalled()

    vi.mocked(fetch).mockImplementation(() => createJsonResponse({ isGit: true, status: 'valid' }))
    fireEvent.change(screen.getByLabelText(/Project Folder/i), { target: { value: '/work/valid' } })
    await waitFor(() => expect(save).toBeEnabled())
    fireEvent.submit(form)
    expect(mockProjectMutations.create.mutate).toHaveBeenCalledTimes(1)
  })

  it('reports an invalid wait edit as dirty and confirms before Cancel or Back discards it', async () => {
    const onBack = vi.fn()
    const onClose = vi.fn()
    const dirty = vi.fn()
    render(<ProjectForm onClose={onClose} onBack={onBack} onDirtyChange={dirty} project={makeCreatedProject({ aiQuestionWindowOverride: 900_000 })} />, { wrapper: Wrapper })
    fireEvent.click(screen.getByRole('button', { name: /Advanced/ }))
    const wait = screen.getByLabelText('AI question wait')
    expect(dirty).toHaveBeenLastCalledWith(false)

    fireEvent.change(wait, { target: { value: '61' } })
    expect(dirty).toHaveBeenLastCalledWith(true)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await answerConfirmDialog('Discard unsaved changes?', 'Keep editing')
    fireEvent.click(screen.getByRole('button', { name: 'Back to list' }))
    await answerConfirmDialog('Discard unsaved changes?', 'Keep editing')
    expect(onBack).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.change(wait, { target: { value: '15' } })
    expect(dirty).toHaveBeenLastCalledWith(false)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(onBack).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('ignores a repository-check failure that arrives after unmount', async () => {
    let rejectCheck!: (reason: Error) => void
    const check = new Promise<Response>((_resolve, reject) => { rejectCheck = reject })
    const fetchMock = vi.fn(() => check)
    const dirty = vi.fn()
    const reportError = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal('fetch', fetchMock)
    const view = render(<ProjectForm onClose={vi.fn()} onDirtyChange={dirty} />, { wrapper: Wrapper })

    try {
      fireEvent.change(screen.getByLabelText(/Project Folder/i), { target: { value: '/work/offline' } })
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
      const dirtyCallsBeforeUnmount = dirty.mock.calls.length
      view.unmount()

      await act(async () => {
        rejectCheck(new Error('offline'))
        await expect(check).rejects.toThrow('offline')
      })

      expect(dirty).toHaveBeenCalledTimes(dirtyCallsBeforeUnmount)
      expect(reportError).not.toHaveBeenCalled()
    } finally {
      reportError.mockRestore()
    }
  })

  it('does not replace edits made while the restore check is pending', async () => {
    let resolveCheck!: (response: Response) => void
    const checkResponse = new Promise<Response>((resolve) => { resolveCheck = resolve })
    const fetchMock = vi.fn(() => checkResponse)
    vi.stubGlobal('fetch', fetchMock)
    render(<ProjectForm onClose={vi.fn()} />, { wrapper: Wrapper })

    fireEvent.change(screen.getByLabelText(/Project Folder/i), { target: { value: '/work/meili' } })
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    fireEvent.change(screen.getByLabelText(/Project Name/i), { target: { value: 'My draft' } })

    resolveCheck(new Response(JSON.stringify({
      isGit: true,
      status: 'valid',
      repoRoot: '/work/meili',
      hasLoopTroopState: true,
      existingProject: {
        name: 'Saved project',
        shortname: 'SAVE',
        icon: '📦',
        color: '#a855f7',
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }))

    await waitFor(() => expect(screen.getByLabelText(/Project Name/i)).toHaveValue('My draft'))
    expect(screen.queryByDisplayValue('Saved project')).not.toBeInTheDocument()
    expect(screen.getByText('Existing LoopTroop project detected')).toBeInTheDocument()
  })

  it('replaces an untouched prefill when another saved project folder is chosen, but not edits to it', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const repoRoot = decodeURIComponent(input.split('path=')[1] ?? '')
      const name = repoRoot.split('/').pop()!
      return new Response(JSON.stringify({
        isGit: true,
        status: 'valid',
        repoRoot,
        hasLoopTroopState: true,
        existingProject: { name, shortname: name.toUpperCase(), icon: '📦', color: '#a855f7' },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    render(<ProjectForm onClose={vi.fn()} />, { wrapper: Wrapper })
    const folder = screen.getByLabelText(/Project Folder/i)
    const name = screen.getByLabelText(/Project Name/i)

    fireEvent.change(folder, { target: { value: '/work/one' } })
    await waitFor(() => expect(name).toHaveValue('one'))
    fireEvent.change(folder, { target: { value: '/work/two' } })
    await waitFor(() => expect(name).toHaveValue('two'))
    expect(screen.getByText('TWO')).toBeInTheDocument()

    fireEvent.change(name, { target: { value: 'My name' } })
    fireEvent.change(folder, { target: { value: '/work/one' } })
    await waitFor(() => expect(fetch).toHaveBeenLastCalledWith(expect.stringContaining('one')))
    expect(await screen.findByText('Existing LoopTroop project detected')).toBeInTheDocument()
    expect(name).toHaveValue('My name')
  })

  it('guards Back to list and Cancel while the project form is dirty', async () => {
    const onBack = vi.fn()
    const onClose = vi.fn()
    const view = render(<ProjectForm onClose={onClose} onBack={onBack} />, { wrapper: Wrapper })

    fireEvent.change(screen.getByLabelText(/Project Name/i), { target: { value: 'Unsaved project' } })
    fireEvent.click(screen.getByRole('button', { name: 'Back to list' }))
    await answerConfirmDialog('Discard unsaved changes?', 'Keep editing')
    expect(onBack).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Back to list' }))
    await answerConfirmDialog('Discard unsaved changes?', 'Discard changes')
    expect(onBack).toHaveBeenCalledTimes(1)

    view.unmount()
    render(<ProjectForm onClose={onClose} />, { wrapper: Wrapper })
    fireEvent.change(screen.getByLabelText(/Project Name/i), { target: { value: 'Another unsaved project' } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await answerConfirmDialog('Discard unsaved changes?', 'Discard changes')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('keeps the form open when a create finishes after a later edit', async () => {
    vi.stubGlobal('fetch', vi.fn(() => createJsonResponse({ isGit: true, status: 'valid' })))
    const onClose = vi.fn()
    const dirty = vi.fn()
    render(<ProjectForm onClose={onClose} onDirtyChange={dirty} />, { wrapper: Wrapper })

    fireEvent.change(screen.getByLabelText(/Project Name/i), { target: { value: 'Saved project' } })
    fireEvent.change(screen.getByLabelText(/Short Name/i), { target: { value: 'SAVE' } })
    fireEvent.change(screen.getByLabelText(/Project Folder/i), { target: { value: '/work/subfolder' } })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create Project' })).toBeEnabled())
    fireEvent.submit(requireElement(screen.getByRole('button', { name: 'Create Project' }).closest('form'), 'project form'))

    fireEvent.change(screen.getByLabelText(/Project Name/i), { target: { value: 'Later project' } })
    const createdProject = makeCreatedProject({
      name: 'Saved project',
      shortname: 'SAVE',
      folderPath: '/work/repository',
    })
    const options = mockProjectMutations.create.mutate.mock.calls[0]?.[1] as { onSuccess: (created: Project) => void }
    act(() => options.onSuccess(createdProject))

    expect(onClose).not.toHaveBeenCalled()
    expect(dirty).toHaveBeenLastCalledWith(true)
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeInTheDocument()
    expect(screen.getByText('/work/repository')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }))
    expect(mockProjectMutations.update.mutate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 7, name: 'Later project' }),
      expect.any(Object),
    )
    expect(mockProjectMutations.create.mutate).toHaveBeenCalledTimes(1)

    const updatedProject = makeCreatedProject({
      name: 'Later project',
      shortname: 'SAVE',
      folderPath: '/work/repository',
    })
    const updateOptions = mockProjectMutations.update.mutate.mock.calls[0]?.[1] as {
      onSuccess: (updated: Project) => void
    }
    act(() => updateOptions.onSuccess(updatedProject))

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(dirty).toHaveBeenLastCalledWith(false)
    expect(mockAddToast).toHaveBeenCalledWith('success', 'Project updated.')
  })

  it('warns and blocks adding a directory that is already attached', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        isGit: true,
        status: 'valid',
        message: 'Project already added as Existing Project',
        alreadyAttached: true,
        attachedProject: {
          id: 1,
          name: 'Existing Project',
          shortname: 'EXI',
          folderPath: '/work/existing',
        },
      }),
    })))

    render(<ProjectForm onClose={vi.fn()} />, { wrapper: Wrapper })
    fireEvent.change(screen.getByLabelText(/Project Name/i), { target: { value: 'Another Name' } })
    fireEvent.change(screen.getByLabelText(/Short Name/i), { target: { value: 'NEW' } })
    fireEvent.change(screen.getByLabelText(/Project Folder/i), { target: { value: '/work/existing' } })

    expect(await screen.findByText('Project already added')).toBeInTheDocument()
    expect(screen.getByText(/already attached as Existing Project \(EXI\)/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Create Project' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Create Project' }))
    expect(mockProjectMutations.create.mutate).not.toHaveBeenCalled()
  })

  it('warns and blocks duplicate project names and short names', async () => {
    mockProjectList.data = [{ name: 'Existing Project', shortname: 'EXI' }]
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ isGit: true, status: 'valid', message: 'Git repository root selected' }),
    })))

    render(<ProjectForm onClose={vi.fn()} />, { wrapper: Wrapper })
    fireEvent.change(screen.getByLabelText(/Project Name/i), { target: { value: 'existing project' } })
    fireEvent.change(screen.getByLabelText(/Short Name/i), { target: { value: 'exi' } })
    fireEvent.change(screen.getByLabelText(/Project Folder/i), { target: { value: '/work/new-project' } })

    const alerts = screen.getAllByRole('alert').map((alert) => alert.textContent ?? '')
    expect(alerts).toContain('A project named existing project is already added. Choose a different project name.')
    expect(alerts).toContain('The short name EXI is already used by Existing Project. Choose a different short name.')
    expect(await screen.findByRole('button', { name: 'Create Project' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Create Project' }))
    expect(mockProjectMutations.create.mutate).not.toHaveBeenCalled()
  })

  it('shows the WSL mounted-drive warning returned by project path validation', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        isGit: true,
        status: 'valid',
        message: 'Git repository root selected',
        performanceWarning:
          'This project folder resolves to /mnt/d/work/app while LoopTroop is running in WSL. Windows-mounted drives can significantly degrade Git, scanning, and workflow performance. Prefer a copy under /home or another Linux filesystem path.',
      }),
    })))

    render(<ProjectForm onClose={vi.fn()} />, { wrapper: Wrapper })

    expect(screen.queryByRole('radio', { name: 'Inherit' })).not.toBeInTheDocument()
    const advancedButton = screen.getByRole('button', { name: /Advanced/ })
    expect(advancedButton.parentElement).toHaveClass('border-2')
    expect(advancedButton).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('radio', { name: 'Disabled' })).not.toBeInTheDocument()
    fireEvent.click(advancedButton)
    expect(advancedButton).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('radio', { name: 'Disabled' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('link', { name: 'Open documentation for project Manual QA checkpoint' })).toHaveAttribute(
      'href',
      `${__LOOPTROOP_DOCS_ORIGIN__}/configuration#manual-qa`,
    )
    expect(screen.getByRole('radio', { name: 'Check' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('radio', { name: 'Check' })).toHaveAttribute('data-state', 'checked')
    expect(screen.getByRole('link', { name: 'Open documentation for project Git hook policy' })).toHaveAttribute(
      'href',
      `${__LOOPTROOP_DOCS_ORIGIN__}/configuration#git-hook-policy`,
    )

    fireEvent.change(screen.getByLabelText(/Project Name/i), { target: { value: 'Mounted Repo' } })
    fireEvent.change(screen.getByLabelText(/Short Name/i), { target: { value: 'MNT' } })
    fireEvent.change(screen.getByLabelText(/Project Folder/i), { target: { value: '/mnt/d/work/app' } })

    await waitFor(() => {
      expect(screen.getByText('WSL mounted-drive warning')).toBeInTheDocument()
    })

    expect(screen.getByText(/resolves to \/mnt\/d\/work\/app while LoopTroop is running in WSL/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Create Project' }))
    expect(mockProjectMutations.create.mutate).toHaveBeenCalledWith(
      expect.objectContaining({ gitHookPolicy: 'validate_advisory', manualQaOverride: false, ignoreMode: 'local' }),
      expect.any(Object),
    )
  })

  it('shows a non-blocking warning when GitHub write access is not detected', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        isGit: true,
        status: 'valid',
        message: 'Git repository root selected',
        githubRepoSlug: 'iamkun/dayjs',
        githubOriginWriteAccess: 'read_only',
        githubViewerPermission: 'READ',
        githubWriteWarning:
          "The active GitHub CLI account has READ access to iamkun/dayjs, which does not include branch write access. You can attach this project, but LoopTroop's bead pushes may fail unless origin uses writable credentials.",
      }),
    })))

    render(<ProjectForm onClose={vi.fn()} />, { wrapper: Wrapper })
    fireEvent.change(screen.getByLabelText(/Project Name/i), { target: { value: 'Day.js' } })
    fireEvent.change(screen.getByLabelText(/Short Name/i), { target: { value: 'DAY' } })
    fireEvent.change(screen.getByLabelText(/Project Folder/i), { target: { value: '/work/dayjs' } })

    expect(await screen.findByText('GitHub write access not detected')).toBeInTheDocument()
    expect(screen.getByText(/active GitHub CLI account has READ access to iamkun\/dayjs/i)).toBeInTheDocument()

    const createButton = screen.getByRole('button', { name: 'Create Project' })
    expect(createButton).toBeEnabled()
    fireEvent.click(createButton)
    expect(mockProjectMutations.create.mutate).toHaveBeenCalled()
  })

  /**
   * LoopTroop writes into the repository it works on, so where the ignore rules
   * go is the user's call: .gitignore is a tracked file their colleagues see in
   * a diff, and some repositories have a policy about it.
   */
  describe('ignore choice', () => {
    function stubValidRepo() {
      vi.stubGlobal('fetch', vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ isGit: true, status: 'valid', message: 'Git repository root selected' }),
      })))
    }

    async function fillInValidProject() {
      stubValidRepo()
      render(<ProjectForm onClose={vi.fn()} />, { wrapper: Wrapper })
      fireEvent.change(screen.getByLabelText(/Project Name/i), { target: { value: 'Demo' } })
      fireEvent.change(screen.getByLabelText(/Short Name/i), { target: { value: 'DEMO' } })
      fireEvent.change(screen.getByLabelText(/Project Folder/i), { target: { value: '/work/demo' } })
      fireEvent.click(screen.getByText('Advanced'))
      return await screen.findByLabelText('Repository')
    }

    it('offers all three destinations inside Advanced once the folder is a repository, defaulting to this clone', async () => {
      const repoOption = await fillInValidProject()

      expect(repoOption).not.toBeChecked()
      expect(screen.getByRole('radio', { name: 'This clone' })).toBeChecked()
      expect(screen.getByRole('radio', { name: 'Nowhere' })).not.toBeChecked()
      const helpLink = screen.getByRole('link', { name: 'Open documentation for project folder-ignore policy' })
      expect(helpLink).toHaveAttribute(
        'href',
        `${__LOOPTROOP_DOCS_ORIGIN__}/configuration#looptroop-folder-ignore-policy`,
      )
      fireEvent.focus(helpLink)
      expect(await screen.findByRole('tooltip')).toHaveTextContent('.looptroop/ project state and .ticket/ ticket workspaces')

      fireEvent.click(screen.getByRole('button', { name: 'Create Project' }))
      expect(mockProjectMutations.create.mutate).toHaveBeenCalledWith(
        expect.objectContaining({ ignoreMode: 'local' }),
        expect.any(Object),
      )
    })

    it('submits the destination the user picked', async () => {
      await fillInValidProject()

      fireEvent.click(screen.getByRole('radio', { name: 'This clone' }))
      fireEvent.click(screen.getByRole('button', { name: 'Create Project' }))

      expect(mockProjectMutations.create.mutate).toHaveBeenCalledWith(
        expect.objectContaining({ ignoreMode: 'local' }),
        expect.any(Object),
      )
    })

    it('warns about what skipping means, without blocking it', async () => {
      await fillInValidProject()

      fireEvent.click(screen.getByRole('radio', { name: 'Nowhere' }))

      expect(screen.getByText(/Git will see LoopTroop's runtime files as changes to commit/)).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Create Project' }))
      expect(mockProjectMutations.create.mutate).toHaveBeenCalledWith(
        expect.objectContaining({ ignoreMode: 'skip' }),
        expect.any(Object),
      )
    })

    it('is not offered for a folder that is not a repository', () => {
      vi.stubGlobal('fetch', vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ isGit: false, status: 'invalid', message: 'Not a git repository' }),
      })))
      render(<ProjectForm onClose={vi.fn()} />, { wrapper: Wrapper })

      // Nothing can be written until there is a repository to write it into.
      expect(screen.queryByRole('radio', { name: 'Repository' })).not.toBeInTheDocument()
    })
  })

  it('shows the project-local .looptroop path in edit mode', async () => {
    render(
      <ProjectForm
        onClose={vi.fn()}
        project={{
          id: 1,
          name: 'LoopTroop',
          shortname: 'LOOP',
          icon: '📦',
          color: '#3b82f6',
          folderPath: '/home/liviu/LoopTroop',
          profileId: null,
          councilMembers: null,
          maxIterations: null,
          perIterationTimeout: null,
          executionSetupTimeout: null,
          gitHookPolicy: null,
          councilResponseTimeout: null,
          minCouncilQuorum: null,
          interviewQuestions: null,
          ticketCounter: 4,
          ignoreMode: 'local',
          createdAt: '2000-06-01T10:00:00.000Z',
          updatedAt: '2001-06-29T10:00:00.000Z',
        }}
      />, 
      { wrapper: Wrapper },
    )

    expect(screen.getByText('State Folder')).toBeInTheDocument()
    expect(screen.getByText('/home/liviu/LoopTroop/.looptroop')).toBeInTheDocument()
    expect(screen.getAllByText(/\d+ years ago/)).toHaveLength(2)

    fireEvent.click(screen.getByRole('button', { name: /Advanced/ }))
    expect(screen.getByRole('radio', { name: 'This clone' })).toBeChecked()
    expect(screen.getByRole('radio', { name: 'This clone' })).toBeDisabled()
    expect(screen.getByText(/Saved when this project was attached/)).toBeInTheDocument()

    fireEvent.focus(screen.getByRole('button', { name: 'State folder info' }))
    expect(await screen.findByRole('tooltip')).toHaveTextContent("LoopTroop keeps this project's local runtime state here.")
  })

  it('defaults existing state to restore and submits the restore action with saved editable settings', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        isGit: true,
        status: 'valid',
        scope: 'root',
        repoRoot: '/work/meili',
        hasLoopTroopState: true,
        existingProject: {
          name: 'MeiliSearch',
          shortname: 'MESE',
          icon: '🔎',
          color: '#a855f7',
          ticketCounter: 7,
          ticketCount: 7,
          activeTicketCount: 2,
          aiQuestionsOverride: true,
          aiQuestionWindowOverride: 5 * 60_000,
          fastTrackOverride: false,
          fastTrackInterviewOverride: false,
          gitHookPolicy: 'use_native_hooks',
          manualQaOverride: true,
          ignoreMode: 'skip',
        },
      }),
    })))

    render(<ProjectForm onClose={vi.fn()} />, { wrapper: Wrapper })
    fireEvent.change(screen.getByLabelText(/Project Folder/i), { target: { value: '/work/meili' } })

    expect(await screen.findByText('Existing LoopTroop project detected')).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: /Restore everything/i })).toBeChecked()
    await waitFor(() => {
      expect(screen.getByDisplayValue('MeiliSearch')).toBeInTheDocument()
      expect(screen.getByText('MESE')).toBeInTheDocument()
    })
    expect(screen.queryByLabelText(/Short Name/i)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Advanced/ }))
    expect(screen.getByRole('radio', { name: 'Run' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('radio', { name: 'Enabled' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('radio', { name: 'Nowhere' })).toBeChecked()
    expect(screen.getByText('7 tickets and all workflow/artifact data')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Restore Project' }))

    expect(mockProjectMutations.create.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'MeiliSearch',
        shortname: 'MESE',
        folderPath: '/work/meili',
        existingStateAction: 'restore',
        gitHookPolicy: 'use_native_hooks',
        manualQaOverride: true,
        aiQuestionsOverride: true,
        aiQuestionWindowOverride: 5 * 60_000,
        fastTrackOverride: false,
        fastTrackInterviewOverride: false,
        ignoreMode: 'skip',
      }),
      expect.any(Object),
    )
    act(() => mockProjectMutations.create.mutate.mock.calls[0]?.[1]?.onSuccess(makeCreatedProject({
      name: 'MeiliSearch',
      shortname: 'MESE',
      folderPath: '/work/meili',
    })))
    expect(mockAddToast).toHaveBeenCalledWith('success', 'Project restored from existing LoopTroop data.')
  })

  it('shows clear-ticket impact, confirms destruction, and submits clear_tickets', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        isGit: true,
        status: 'valid',
        scope: 'root',
        repoRoot: '/work/meili',
        hasLoopTroopState: true,
        existingProject: {
          name: 'MeiliSearch',
          shortname: 'MESE',
          icon: '🔎',
          color: '#a855f7',
          ticketCounter: 7,
          ticketCount: 7,
          activeTicketCount: 2,
        },
      }),
    })))

    render(<ProjectForm onClose={vi.fn()} />, { wrapper: Wrapper })
    fireEvent.change(screen.getByLabelText(/Project Folder/i), { target: { value: '/work/meili' } })
    fireEvent.click(await screen.findByRole('radio', { name: /Keep project settings, clear tickets/i }))

    expect(screen.getByText(/2 tickets are currently active and will be deleted/i)).toBeInTheDocument()
    expect(screen.getByText('Managed worktrees and saved OpenCode sessions')).toBeInTheDocument()
    expect(screen.queryByLabelText(/Short Name/i)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Clear Tickets & Attach' }))

    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(screen.getByText('7 tickets will be deleted', { exact: false })).toBeInTheDocument()
    expect(screen.getByText(/including 2 active/i)).toBeInTheDocument()
    expect(screen.getByText(/Existing Git branches are not deleted/i)).toBeInTheDocument()
    expect(screen.getByText(/repository source files, commits, and remote branches are not changed/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Clear Tickets & Attach' }))

    expect(mockProjectMutations.create.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        shortname: 'MESE',
        existingStateAction: 'clear_tickets',
        manualQaOverride: false,
      }),
      expect.any(Object),
    )
    act(() => mockProjectMutations.create.mutate.mock.calls[0]?.[1]?.onSuccess(makeCreatedProject({
      name: 'MeiliSearch',
      shortname: 'MESE',
      folderPath: '/work/meili',
    })))
    expect(mockAddToast).toHaveBeenCalledWith('success', 'Project attached with its settings and a clean ticket list.')
  })

  it('unlocks the short name for start-fresh and submits only after confirmation', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        isGit: true,
        status: 'valid',
        scope: 'root',
        repoRoot: '/work/meili',
        hasLoopTroopState: true,
        existingProject: {
          name: 'MeiliSearch',
          shortname: 'MESE',
          icon: '🔎',
          color: '#a855f7',
          ticketCounter: 7,
          ticketCount: 7,
          activeTicketCount: 0,
        },
      }),
    })))

    render(<ProjectForm onClose={vi.fn()} />, { wrapper: Wrapper })
    fireEvent.change(screen.getByLabelText(/Project Folder/i), { target: { value: '/work/meili' } })
    fireEvent.click(await screen.findByRole('radio', { name: /Start fresh/i }))

    const shortnameInput = screen.getByLabelText(/Short Name/i)
    expect(shortnameInput).toHaveValue('MESE')
    fireEvent.change(shortnameInput, { target: { value: 'NEW' } })
    expect(screen.getByText(/All tickets, artifacts, worktrees, and saved metadata/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Start Fresh' }))
    expect(mockProjectMutations.create.mutate).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toHaveTextContent('New project settings used')
    expect(screen.getByRole('dialog')).toHaveTextContent('NEW-1')

    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Start Fresh' }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Start Fresh' }))
    expect(mockProjectMutations.create.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        shortname: 'NEW',
        existingStateAction: 'start_fresh',
      }),
      expect.any(Object),
    )
    act(() => mockProjectMutations.create.mutate.mock.calls[0]?.[1]?.onSuccess(makeCreatedProject({
      name: 'MeiliSearch',
      shortname: 'NEW',
      folderPath: '/work/meili',
    })))
    expect(mockAddToast).toHaveBeenCalledWith('success', 'Fresh project created after removing existing LoopTroop state.')
  })

  it('deletes an edited project only after confirmation and reports mutation outcomes', async () => {
    const onClose = vi.fn()
    render(<ProjectForm onClose={onClose} project={makeCreatedProject()} />, { wrapper: Wrapper })

    fireEvent.click(screen.getByRole('button', { name: 'Delete Project' }))
    expect(await screen.findByText(/its local .looptroop state, and its ticket assistant conversations/)).toBeInTheDocument()
    await answerConfirmDialog('Delete this project?', 'Keep project')
    expect(mockProjectMutations.remove.mutate).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Delete Project' }))
    await answerConfirmDialog('Delete this project?', 'Delete project')
    const failure = mockProjectMutations.remove.mutate.mock.calls[0]?.[1] as {
      onError: (error: Error) => void
    }
    act(() => failure.onError(new Error('Delete failed')))
    expect(mockAddToast).toHaveBeenCalledWith('error', 'Delete failed', 5000)

    fireEvent.click(screen.getByRole('button', { name: 'Delete Project' }))
    await answerConfirmDialog('Delete this project?', 'Delete project')
    const success = mockProjectMutations.remove.mutate.mock.calls[1]?.[1] as {
      onSuccess: () => void
    }
    act(() => success.onSuccess())
    expect(mockAddToast).toHaveBeenCalledWith('success', 'Project deleted and local LoopTroop state removed.')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('opens and closes disk cleanup for the edited project', () => {
    render(<ProjectForm onClose={vi.fn()} project={makeCreatedProject()} />, { wrapper: Wrapper })

    fireEvent.click(screen.getByRole('button', { name: 'Free Disk Space…' }))
    expect(screen.getByRole('dialog')).toHaveTextContent('Delete worktrees for completed & canceled tickets in Created project')
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('keeps destructive confirmation open and disabled while submission is pending or fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        isGit: true,
        status: 'valid',
        scope: 'root',
        repoRoot: '/work/meili',
        hasLoopTroopState: true,
        existingProject: {
          name: 'MeiliSearch',
          shortname: 'MESE',
          icon: null,
          color: null,
          ticketCounter: 1,
          ticketCount: 1,
          activeTicketCount: 1,
        },
      }),
    })))

    const view = render(<ProjectForm onClose={vi.fn()} />, { wrapper: Wrapper })
    fireEvent.change(screen.getByLabelText(/Project Folder/i), { target: { value: '/work/meili' } })
    fireEvent.click(await screen.findByLabelText(/Keep project settings, clear tickets/i))
    fireEvent.click(screen.getByRole('button', { name: 'Clear Tickets & Attach' }))

    mockProjectMutations.create.isPending = true
    view.rerender(<ProjectForm onClose={vi.fn()} />)
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Clear Tickets & Attach' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()

    mockProjectMutations.create.isPending = false
    mockProjectMutations.create.error = new Error('Unable to clear project state')
    view.rerender(<ProjectForm onClose={vi.fn()} />)

    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(mockAddToast).toHaveBeenCalledWith('error', 'Unable to clear project state', 5000)
  })
})
