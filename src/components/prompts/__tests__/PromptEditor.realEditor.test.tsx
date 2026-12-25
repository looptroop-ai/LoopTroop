import { act, fireEvent, render, screen } from '@testing-library/react'
import { EditorView } from '@codemirror/view'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PromptEditor } from '../PromptEditor'

const state = vi.hoisted(() => ({
  prompt: { id: 'interview', description: '', kind: 'template', modified: false, current: '', default: 'original: yes\n' },
}))
const saveMutateAsync = vi.hoisted(() => vi.fn())

vi.mock('@/hooks/usePrompts', () => ({
  usePrompt: () => ({ data: state.prompt, isLoading: false, error: null }),
  useSavePrompt: () => ({ mutateAsync: saveMutateAsync, isPending: false }),
  useRevertPrompt: () => ({ mutateAsync: vi.fn(), isPending: false }),
  usePromptPreview: () => ({ mutateAsync: vi.fn(), reset: vi.fn(), data: undefined, isPending: false }),
}))

const onDirtyChange = vi.fn()
const ui = () => <PromptEditor promptId="interview" wordWrap={false} onToggleWordWrap={vi.fn()} onDirtyChange={onDirtyChange} />

beforeEach(() => {
  onDirtyChange.mockReset()
  saveMutateAsync.mockReset()
})

/** The sibling suite swaps CodeMirror for a textarea, which never reports a value it was handed. */
describe('PromptEditor with the real editor', () => {
  it('opens a prompt file with Windows line endings without unsaved changes', () => {
    state.prompt = { ...state.prompt, current: 'original: yes\r\n' }
    render(ui())

    expect(onDirtyChange).not.toHaveBeenCalledWith(true)
  })

  it('keeps the warnings of a save when the stored copy comes back rewritten', async () => {
    state.prompt = { ...state.prompt, current: 'original: yes\n' }
    saveMutateAsync.mockResolvedValue({ errors: [], warnings: ['unused variable'] })
    const { container, rerender } = render(ui())
    const editor = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-content')!)!
    act(() => editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: 'original:   no\n' } }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^save/i })) })
    expect(screen.getByText(/unused variable/)).toBeInTheDocument()

    state.prompt = { ...state.prompt, current: 'original: no\n' }
    rerender(ui())

    expect(editor.state.doc.toString()).toBe('original: no\n')
    expect(screen.getByText(/unused variable/)).toBeInTheDocument()
  })
})
