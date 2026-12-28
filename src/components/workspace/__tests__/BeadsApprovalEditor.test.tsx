import { fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import type { NormalizedBead } from '../../../lib/beadsDocument'
import { describe, expect, it } from 'vitest'
import { BeadsApprovalEditor } from '../BeadsApprovalEditor'

const bead = {
  id: 'B-1',
  title: 'Accessible bead',
  description: 'A bead with labelled fields.',
  prdRefs: [],
  acceptanceCriteria: ['It can be edited.'],
  tests: ['The fields have names.'],
  testCommands: [{ mode: 'process' as const, program: 'npm', args: ['test'], cwd: '.', env: {} }],
  targetFiles: [],
  contextGuidance: { patterns: [], anti_patterns: [] },
  dependencies: { blocked_by: [], blocks: [] },
  status: 'pending',
}

function ControlledEditor() {
  const [beads, setBeads] = useState<NormalizedBead[]>([bead])
  return <BeadsApprovalEditor beads={beads} onChange={setBeads} />
}

describe('BeadsApprovalEditor accessibility', () => {
  it('marks external targets on their bead before opening the editor', () => {
    render(<BeadsApprovalEditor beads={[
      { ...bead, targetFiles: ['src/app.txt', 'C:/Users/user/config.json'] },
      { ...bead, id: 'B-2', title: 'Repository bead', targetFiles: ['src/app.txt'] },
    ]} onChange={() => {}} />)

    const externalBead = screen.getByRole('button', { name: /Accessible bead/ })
    expect(within(externalBead).getByText('External files')).toBeInTheDocument()
    expect(within(screen.getByRole('button', { name: /Repository bead/ })).queryByText('External files')).not.toBeInTheDocument()
    fireEvent.click(externalBead)
    expect(screen.getByRole('textbox', { name: 'Target file 2' })).toHaveValue('C:/Users/user/config.json')
  })

  it('shows the server warning for a relative symlink target', () => {
    render(<BeadsApprovalEditor beads={[{ ...bead, targetFiles: ['linked/config.json'], externalTargetFiles: ['linked/config.json'] }]} onChange={() => {}} />)
    expect(screen.getByRole('note', { name: 'External files: linked/config.json' })).toBeInTheDocument()
  })

  it('leaves PRD References out when the ticket has no PRD, unless a bead names one', () => {
    const view = render(<BeadsApprovalEditor beads={[bead]} onChange={() => {}} hasPrd={false} />)
    fireEvent.click(screen.getByRole('button', { name: /Accessible bead/ }))
    expect(screen.queryByRole('group', { name: 'PRD References' })).not.toBeInTheDocument()

    view.rerender(<BeadsApprovalEditor beads={[{ ...bead, prdRefs: ['EPIC-1'] }]} onChange={() => {}} hasPrd={false} />)
    expect(screen.getByRole('group', { name: 'PRD References' })).toBeInTheDocument()
  })

  it('exposes disclosure state and labels every structured field', () => {
    render(<ControlledEditor />)

    const disclosure = screen.getByRole('button', { name: /Accessible bead/ })
    expect(disclosure).toHaveAttribute('aria-expanded', 'false')
    expect(disclosure).not.toHaveAttribute('aria-controls')

    fireEvent.click(disclosure)

    expect(disclosure).toHaveAttribute('aria-expanded', 'true')
    const panelId = disclosure.getAttribute('aria-controls')
    expect(panelId).toBeTruthy()
    const panel = panelId ? document.getElementById(panelId) : null
    expect(panel).toHaveAttribute('role', 'region')
    expect(panel).toHaveAttribute('aria-labelledby', disclosure.id)
    expect(screen.getByLabelText('Title')).toHaveValue('Accessible bead')
    expect(screen.getByLabelText('Description')).toHaveValue('A bead with labelled fields.')
    expect(within(screen.getByRole('group', { name: 'Acceptance Criteria' })).getByRole('textbox')).toHaveValue('It can be edited.')
    expect(screen.getByRole('textbox', { name: 'Acceptance criterion 1' })).toHaveValue('It can be edited.')
    fireEvent.click(screen.getByRole('button', { name: 'Add Acceptance criterion' }))
    expect(screen.getByRole('textbox', { name: 'Acceptance criterion 2' })).toHaveValue('')
    expect(within(screen.getByRole('group', { name: 'Tests' })).getByRole('textbox')).toHaveValue('The fields have names.')
    expect(screen.getByRole('group', { name: 'Planned Test Commands' })).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Target Files' })).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Context Guidance: Patterns' })).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Context Guidance: Anti-patterns' })).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'PRD References' })).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Blocked By' })).toBeInTheDocument()

    const argument = screen.getByRole('textbox', { name: 'Planned test command for bead 1, item 1 argument 1' })
    fireEvent.change(argument, { target: { value: '[' } })
    expect(argument).toHaveValue('[')
    fireEvent.change(argument, { target: { value: 'two words\nwith a newline' } })
    expect(argument).toHaveValue('two words\nwith a newline')
  })
})
