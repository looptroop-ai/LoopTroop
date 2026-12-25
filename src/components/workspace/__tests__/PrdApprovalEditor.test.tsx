import { useState } from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { assert, describe, expect, it, vi } from 'vitest'
import { buildPrdApprovalDraft, type PrdApprovalDraft } from '@/lib/prdDocument'
import { makePrdDocument } from '@/test/factories'
import { PrdApprovalEditor } from '../PrdApprovalEditor'

function listEditor(container: HTMLElement, label: string) {
  const labelElement = within(container).getByText(label, { exact: true })
  const section = labelElement.closest('div.rounded-xl')
  if (!(section instanceof HTMLDivElement)) throw new Error(`Could not find list editor section: ${label}`)
  return within(section)
}

function epicEditor(trigger: HTMLElement) {
  const section = trigger.closest('div.border')
  if (!(section instanceof HTMLDivElement)) throw new Error('Could not find epic editor section')
  return within(section)
}

function ControlledEditor({
  initialDraft,
  onChange,
  disabled = false,
}: {
  initialDraft: PrdApprovalDraft
  onChange: (draft: PrdApprovalDraft) => void
  disabled?: boolean
}) {
  const [draft, setDraft] = useState(initialDraft)
  return (
    <PrdApprovalEditor
      draft={draft}
      disabled={disabled}
      onChange={(nextDraft) => {
        onChange(nextDraft)
        setDraft(nextDraft)
      }}
    />
  )
}

describe('PrdApprovalEditor', () => {
  it('edits problem details and adds an epic and a user story to an empty draft', () => {
    const onChange = vi.fn()
    const draft = buildPrdApprovalDraft(makePrdDocument({ epics: [] }))
    render(<ControlledEditor initialDraft={draft} onChange={onChange} />)

    fireEvent.change(screen.getByLabelText('Problem Statement'), { target: { value: 'Make setup reliable.' } })
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      product: expect.objectContaining({ problem_statement: 'Make setup reliable.' }),
    }))
    expect(screen.getByText('No epics recorded yet.')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Add Epic' }))
    expect(screen.getByRole('button', { name: /EPIC-1 Untitled epic 0 stories/ })).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(screen.getByRole('button', { name: /EPIC-1 Untitled epic 0 stories/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Add User Story' }))

    expect(screen.getByRole('button', { name: /EPIC-1 Untitled epic 1 story/ })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByDisplayValue('US-1-1')).toBeInTheDocument()
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      epics: [expect.objectContaining({
        id: 'EPIC-1',
        user_stories: [expect.objectContaining({ id: 'US-1-1', verification: { required_commands: [] } })],
      })],
    }))
  })

  it('edits, reorders, and removes stories while keeping epic and story fields in the draft', () => {
    const onChange = vi.fn()
    const draft = buildPrdApprovalDraft(makePrdDocument())
    render(<ControlledEditor initialDraft={draft} onChange={onChange} />)

    fireEvent.click(screen.getByRole('button', { name: /EPIC-A Test epic 1 story/ }))
    fireEvent.change(screen.getByLabelText('Objective'), { target: { value: 'Ship the feature.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add User Story' }))

    fireEvent.change(screen.getByDisplayValue('US-1-2'), { target: { value: 'US-A2' } })
    const newStory = screen.getByText('Untitled user story').closest('article')
    assert(newStory)
    fireEvent.change(within(newStory).getByLabelText('Title'), { target: { value: 'Add a clear flow' } })
    fireEvent.click(within(newStory).getByRole('button', { name: 'Move Up' }))

    expect(screen.getByRole('button', { name: /EPIC-A Test epic 2 stories/ })).toBeInTheDocument()
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      epics: [expect.objectContaining({
        objective: 'Ship the feature.',
        user_stories: [
          expect.objectContaining({ id: 'US-A2', title: 'Add a clear flow' }),
          expect.objectContaining({ id: 'US-A1', title: 'As a user, I can perform the test action.' }),
        ],
      })],
    }))

    const reorderedStory = screen.getByText('Add a clear flow').closest('article')
    assert(reorderedStory)
    fireEvent.click(within(reorderedStory).getByRole('button', { name: 'Move Down' }))
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      epics: [expect.objectContaining({
        user_stories: [
          expect.objectContaining({ id: 'US-A1' }),
          expect.objectContaining({ id: 'US-A2', title: 'Add a clear flow' }),
        ],
      })],
    }))

    const removableStory = screen.getByText('Add a clear flow').closest('article')
    assert(removableStory)
    fireEvent.click(within(removableStory).getByRole('button', { name: 'Remove' }))
    expect(screen.queryByText('Add a clear flow')).not.toBeInTheDocument()
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      epics: [expect.objectContaining({ user_stories: [expect.objectContaining({ id: 'US-A1' })] })],
    }))
  })

  it('adds and edits an epic while showing a fallback ID for an empty value', () => {
    const onChange = vi.fn()
    const draft = buildPrdApprovalDraft(makePrdDocument())
    render(<ControlledEditor initialDraft={draft} onChange={onChange} />)

    fireEvent.click(screen.getByRole('button', { name: 'Add Epic' }))
    const secondEpicTrigger = screen.getByRole('button', { name: /EPIC-2 Untitled epic 0 stories/ })
    fireEvent.click(secondEpicTrigger)
    fireEvent.change(epicEditor(secondEpicTrigger).getByLabelText('Epic ID'), { target: { value: 'EPIC-B' } })
    const updatedEpicTrigger = screen.getByRole('button', { name: /EPIC-B Untitled epic 0 stories/ })
    fireEvent.change(epicEditor(updatedEpicTrigger).getByLabelText('Title'), { target: { value: 'Second epic' } })
    const namedEpicTrigger = screen.getByRole('button', { name: /EPIC-B Second epic 0 stories/ })
    fireEvent.change(epicEditor(namedEpicTrigger).getByLabelText('Epic ID'), { target: { value: '' } })
    expect(screen.getByRole('button', { name: /EPIC-2 Second epic 0 stories/ })).toBeInTheDocument()
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      epics: [draft.epics[0], expect.objectContaining({ id: '', title: 'Second epic' })],
    }))
  })

  it('reorders and removes epics without changing their stored fields', () => {
    const onChange = vi.fn()
    const draft = buildPrdApprovalDraft(makePrdDocument())
    draft.epics.push({ id: '', title: 'Second epic', objective: '', implementation_steps: [], user_stories: [] })
    render(<ControlledEditor initialDraft={draft} onChange={onChange} />)

    const firstEpicTrigger = screen.getByRole('button', { name: /EPIC-A Test epic 1 story/ })
    fireEvent.click(firstEpicTrigger)
    const moveDown = epicEditor(firstEpicTrigger).getAllByRole('button', { name: 'Move Down' })[0]
    assert(moveDown)
    fireEvent.click(moveDown)
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      epics: [expect.objectContaining({ id: '' }), expect.objectContaining({ id: 'EPIC-A' })],
    }))
    const movedEpicTrigger = screen.getByRole('button', { name: /EPIC-A Test epic 1 story/ })
    const moveUp = epicEditor(movedEpicTrigger).getAllByRole('button', { name: 'Move Up' })[0]
    assert(moveUp)
    fireEvent.click(moveUp)
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      epics: [expect.objectContaining({ id: 'EPIC-A' }), expect.objectContaining({ id: '' })],
    }))

    const removableEpicTrigger = screen.getByRole('button', { name: /EPIC-2 Second epic 0 stories/ })
    fireEvent.click(removableEpicTrigger)
    fireEvent.click(epicEditor(removableEpicTrigger).getByRole('button', { name: 'Remove Epic' }))
    expect(screen.queryByText('Second epic')).not.toBeInTheDocument()
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ epics: [expect.objectContaining({ id: 'EPIC-A' })] }))
  })

  it('updates scope, requirement, epic-step, story criteria, and verification lists', () => {
    const onChange = vi.fn()
    const draft = buildPrdApprovalDraft(makePrdDocument())
    render(<ControlledEditor initialDraft={draft} onChange={onChange} />)

    const targetUsers = listEditor(document.body, 'Target Users')
    fireEvent.click(targetUsers.getByRole('button', { name: 'Add User' }))
    fireEvent.change(targetUsers.getAllByRole('textbox')[1]!, { target: { value: 'Administrators' } })
    fireEvent.click(targetUsers.getAllByRole('button', { name: '↑' })[1]!)
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      product: expect.objectContaining({ target_users: ['Administrators', 'Operators'] }),
    }))
    fireEvent.click(targetUsers.getAllByRole('button', { name: '↓' })[0]!)
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      product: expect.objectContaining({ target_users: ['Operators', 'Administrators'] }),
    }))
    fireEvent.click(targetUsers.getAllByRole('button', { name: '↑' })[1]!)
    fireEvent.click(targetUsers.getAllByRole('button', { name: '×' })[1]!)
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      product: expect.objectContaining({ target_users: ['Administrators'] }),
    }))

    for (const [label, button, field] of [
      ['Risks', 'Add Risk', 'risks'],
      ['In Scope', 'Add Scope Item', 'in_scope'],
      ['Out Of Scope', 'Add Exclusion', 'out_of_scope'],
    ] as const) {
      fireEvent.click(listEditor(document.body, label).getByRole('button', { name: button }))
      const nextDraft = onChange.mock.lastCall?.[0] as PrdApprovalDraft
      if (field === 'risks') expect(nextDraft.risks).toEqual([''])
      if (field === 'in_scope') expect(nextDraft.scope.in_scope).toEqual(['Test scope item', ''])
      if (field === 'out_of_scope') expect(nextDraft.scope.out_of_scope).toEqual(['Out of scope item', ''])
    }

    fireEvent.click(listEditor(document.body, 'API Contracts').getByRole('button', { name: 'Add Entry' }))
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      technical_requirements: expect.objectContaining({ api_contracts: [''] }),
    }))

    const epicTrigger = screen.getByRole('button', { name: /EPIC-A Test epic 1 story/ })
    fireEvent.click(epicTrigger)
    const epicSection = epicTrigger.closest('div.border')
    if (!(epicSection instanceof HTMLDivElement)) throw new Error('Could not find epic editor section')
    const epicSteps = listEditor(epicSection, 'Epic Implementation Steps')
    fireEvent.click(epicSteps.getByRole('button', { name: 'Add Step' }))
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      epics: [expect.objectContaining({ implementation_steps: ['Add test step', ''] })],
    }))

    const story = screen.getByText('As a user, I can perform the test action.').closest('article')!
    fireEvent.click(listEditor(story, 'Acceptance Criteria').getByRole('button', { name: 'Add Criterion' }))
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      epics: [expect.objectContaining({
        user_stories: [expect.objectContaining({ acceptance_criteria: ['Test criterion is met.', ''] })],
      })],
    }))
    fireEvent.click(listEditor(story, 'Implementation Steps').getByRole('button', { name: 'Add Step' }))
    fireEvent.click(within(story).getByRole('button', { name: 'Add command' }))
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      epics: [expect.objectContaining({
        user_stories: [expect.objectContaining({
          verification: { required_commands: [...draft.epics[0]!.user_stories[0]!.verification.required_commands, {
            mode: 'process', program: '', args: [], cwd: '.', env: {},
          }] },
        })],
      })],
    }))
  })

  it('disables edits when the draft is read-only', () => {
    const draft = buildPrdApprovalDraft(makePrdDocument())
    render(<ControlledEditor initialDraft={draft} onChange={vi.fn()} disabled />)

    expect(screen.getByLabelText('Problem Statement')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Add Epic' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: /EPIC-A Test epic 1 story/ }))
    expect(screen.getByLabelText('Objective')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Add User Story' })).toBeDisabled()
  })

  it('keeps the epic open and the field focused while an epic or story id is typed', () => {
    render(<ControlledEditor initialDraft={buildPrdApprovalDraft(makePrdDocument({ epics: [] }))} onChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add Epic' }))
    fireEvent.click(screen.getByRole('button', { name: /EPIC-1 Untitled epic/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Add User Story' }))

    for (const label of ['Epic ID', 'Story ID']) {
      const input = screen.getByLabelText(label)
      input.focus()
      fireEvent.change(input, { target: { value: 'NEW' } })
      expect(screen.getByLabelText(label)).toHaveValue('NEW')
      expect(screen.getByLabelText(label)).toHaveFocus()
    }
  })

  it('does not hand the open state of a removed epic to the next one', () => {
    render(<ControlledEditor initialDraft={buildPrdApprovalDraft(makePrdDocument({ epics: [] }))} onChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add Epic' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add Epic' }))
    const first = screen.getByRole('button', { name: /EPIC-1 Untitled epic/ })
    fireEvent.click(first)
    fireEvent.click(epicEditor(first).getByRole('button', { name: 'Remove Epic' }))

    expect(screen.queryByRole('button', { name: /EPIC-1 Untitled epic/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /EPIC-2 Untitled epic/ })).toHaveAttribute('aria-expanded', 'false')
  })

  it.each([
    ['moved', 'Move Down', true],
    ['shifted by removing the epic before it', 'Remove Epic', false],
  ])('keeps an open epic open when it is %s', (_name, button, isActedOn) => {
    render(<ControlledEditor initialDraft={buildPrdApprovalDraft(makePrdDocument({ epics: [] }))} onChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add Epic' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add Epic' }))
    const [first, second] = [/EPIC-1 Untitled/, /EPIC-2 Untitled/].map((name) => screen.getByRole('button', { name }))
    fireEvent.click(first!)
    if (!isActedOn) fireEvent.click(second!)
    fireEvent.click(epicEditor(first!).getByRole('button', { name: button }))

    const kept = screen.getByRole('button', { name: isActedOn ? /EPIC-1 Untitled/ : /EPIC-2 Untitled/ })
    expect(kept).toHaveAttribute('aria-expanded', 'true')
    if (isActedOn) expect(screen.getByRole('button', { name: /EPIC-2 Untitled/ })).toHaveAttribute('aria-expanded', 'false')

    // An epic added afterwards starts closed.
    fireEvent.click(screen.getByRole('button', { name: 'Add Epic' }))
    expect(screen.getAllByRole('button', { name: /EPIC-\d Untitled/ }).at(-1)).toHaveAttribute('aria-expanded', 'false')
  })
})
