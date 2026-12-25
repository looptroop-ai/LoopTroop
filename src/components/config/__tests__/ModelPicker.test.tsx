import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ModelPicker } from '../ModelPicker'
import { OpenCodeModelsError, useAllOpenCodeModels, useOpenCodeModelCatalog, useOpenCodeModels, type OpenCodeModel } from '@/hooks/useOpenCodeModels'

vi.mock('@/hooks/useOpenCodeModels', async () => {
  const actual = await vi.importActual<typeof import('@/hooks/useOpenCodeModels')>('@/hooks/useOpenCodeModels')
  return {
    ...actual,
    useOpenCodeModelCatalog: vi.fn(),
    useOpenCodeModels: vi.fn(),
    useAllOpenCodeModels: vi.fn(),
  }
})

const models: OpenCodeModel[] = [
  {
    id: 'gpt-alpha',
    name: 'GPT Alpha',
    fullId: 'openai/gpt-alpha',
    providerID: 'openai',
    providerName: 'OpenAI',
    family: 'gpt',
    costInput: 1,
    costOutput: 2,
    contextWindow: 128_000,
    canReason: true,
    canSeeImages: true,
    canUseTools: true,
    status: 'stable',
  },
  {
    id: 'claude-gpt-bridge',
    name: 'Claude GPT Bridge',
    fullId: 'anthropic/claude-gpt-bridge',
    providerID: 'anthropic',
    providerName: 'Anthropic',
    family: 'claude',
    costInput: 3,
    costOutput: 15,
    contextWindow: 200_000,
    canReason: true,
    canSeeImages: false,
    canUseTools: true,
    status: 'stable',
  },
  {
    id: 'local/same-name',
    name: 'local/same-name',
    fullId: 'local/same-name',
    providerID: 'local',
    providerName: 'Local',
    family: 'local',
    costInput: 0,
    costOutput: 0,
    contextWindow: 8_000,
    canReason: false,
    canSeeImages: false,
    canUseTools: true,
    status: 'stable',
  },
  {
    id: 'unknown-cost',
    name: 'Unknown Cost',
    fullId: 'local/unknown-cost',
    providerID: 'local',
    providerName: 'Local',
    family: 'local',
    costInput: null,
    costOutput: null,
    contextWindow: 8_000,
    canReason: null,
    canSeeImages: null,
    canUseTools: null,
    status: 'stable',
  },
  {
    id: 'output-priced',
    name: 'Output priced',
    fullId: 'local/output-priced',
    providerID: 'local',
    providerName: 'Local',
    family: 'local',
    costInput: 0,
    costOutput: 1,
    contextWindow: 8_000,
    canReason: null,
    canSeeImages: null,
    canUseTools: null,
    status: 'stable',
  },
  {
    id: 'tiered-output',
    name: 'Tiered output',
    fullId: 'local/tiered-output',
    providerID: 'local',
    providerName: 'Local',
    family: 'local',
    costInput: null,
    costOutput: null,
    costTiers: [
      { input: 0, output: 1 },
      { input: 0, output: 4 },
    ],
    contextWindow: 8_000,
    canReason: null,
    canSeeImages: null,
    canUseTools: null,
    status: 'stable',
  },
  {
    id: 'same-bucket-range',
    name: 'Same bucket range',
    fullId: 'local/same-bucket-range',
    providerID: 'local',
    providerName: 'Local',
    family: 'local',
    costInput: null,
    costOutput: null,
    costTiers: [
      { input: 0.1, output: 0.2 },
      { input: 0.2, output: 0.3 },
    ],
    contextWindow: 8_000,
    canReason: null,
    canSeeImages: null,
    canUseTools: null,
    status: 'stable',
  },
  {
    id: 'cache-priced',
    name: 'Cache priced',
    fullId: 'local/cache-priced',
    providerID: 'local',
    providerName: 'Local',
    family: 'local',
    costInput: null,
    costOutput: null,
    costTiers: [{ input: 0, output: 0, cacheRead: 0.1 }],
    contextWindow: 8_000,
    canReason: null,
    canSeeImages: null,
    canUseTools: null,
    status: 'stable',
  },
]

function mockModelsQuery(data: OpenCodeModel[] = models, allData = data) {
  const connectedResult = {
    data,
    isLoading: false,
    isError: false,
    error: null,
    isFetching: false,
  }
  const allResult = { ...connectedResult, data: allData }

  vi.mocked(useOpenCodeModels).mockReturnValue(connectedResult as ReturnType<typeof useOpenCodeModels>)
  vi.mocked(useOpenCodeModelCatalog).mockReturnValue({
    data: { models: data, connectedProviders: ['openai', 'anthropic', 'local'], defaultModels: {}, catalogScope: 'connected' },
  } as ReturnType<typeof useOpenCodeModelCatalog>)
  vi.mocked(useAllOpenCodeModels).mockReturnValue(allResult as ReturnType<typeof useAllOpenCodeModels>)
}

describe('ModelPicker', () => {
  beforeEach(() => {
    mockModelsQuery()
  })

  it('keeps the picker loading during a manual refresh that cancelled its first read', () => {
    vi.mocked(useOpenCodeModels).mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: false,
      error: null,
      isFetching: false,
    } as ReturnType<typeof useOpenCodeModels>)
    render(<ModelPicker value="" onChange={vi.fn()} isRefreshing />)

    fireEvent.click(screen.getByRole('button', { name: 'Pick a model Loading models…' }))

    expect(screen.getByRole('status')).toHaveTextContent('Loading models from OpenCode…')
    expect(screen.queryByText('OpenCode is connected, but no models are currently available.')).not.toBeInTheDocument()
  })

  it('exposes manual refresh on the closed picker while retaining its selected model', () => {
    const onChange = vi.fn()
    const { rerender } = render(<ModelPicker value="openai/gpt-alpha" onChange={onChange} />)
    const trigger = screen.getByRole('button', { name: 'Pick a model GPT Alpha OpenAI' })
    expect(trigger).not.toHaveAttribute('aria-busy')

    rerender(<ModelPicker value="openai/gpt-alpha" onChange={onChange} isRefreshing />)

    expect(trigger).toHaveAttribute('aria-busy', 'true')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).toHaveAccessibleName('Pick a model GPT Alpha OpenAI')
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()

    rerender(<ModelPicker value="openai/gpt-alpha" onChange={onChange} />)

    expect(trigger).not.toHaveAttribute('aria-busy')
    expect(trigger).toHaveAccessibleName('Pick a model GPT Alpha OpenAI')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('shows the loaded model count in the picker and search field', () => {
    mockModelsQuery(models, [...models, { ...models[0]!, fullId: 'openai/extra-model' }])
    render(<ModelPicker value="" onChange={vi.fn()} />)

    expect(screen.getByRole('button', { name: 'Pick a model 8 models found. Search models…' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Pick a model/ }))
    expect(screen.getByLabelText('Search models')).toHaveAttribute('placeholder', '8 models found. Search by name, provider, family…')

    fireEvent.click(screen.getByRole('checkbox', { name: /Show all providers/i }))
    expect(screen.getByRole('button', { name: 'Pick a model 9 models found. Search models…' })).toBeInTheDocument()
    expect(screen.getByLabelText('Search models')).toHaveAttribute('placeholder', '9 models found. Search by name, provider, family…')
  })

  it('tells an OpenRouter catalog model whose own id has a suffix from its plain sibling', () => {
    const plain = { ...models[0]!, id: 'deepseek/r1', name: 'R1', fullId: 'openrouter/deepseek/r1', providerID: 'openrouter', providerName: 'OpenRouter' }
    const free = { ...plain, id: 'deepseek/r1:free', name: 'R1 (free)', fullId: 'openrouter/deepseek/r1:free' }
    mockModelsQuery([plain, free])

    const { rerender } = render(<ModelPicker value={free.fullId} onChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Pick a model R1 (free) OpenRouter' }))
    expect(screen.getAllByRole('option', { selected: true })).toHaveLength(1)
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent('R1 (free)')

    // Another council member already uses it.
    rerender(<ModelPicker value="" disabledValues={[free.fullId]} onChange={vi.fn()} />)
    expect(screen.getByTitle(`${free.name} (${free.fullId})`)).toBeDisabled()

    // A suffix that is only a routing choice still names the plain model.
    rerender(<ModelPicker value={`${plain.fullId}:nitro`} onChange={vi.fn()} />)
    expect(screen.getByRole('option', { selected: true })).toHaveAttribute('title', `R1 (${plain.fullId})`)
  })

  it('keeps the selected model visible while showing the singular count in search', () => {
    mockModelsQuery([models[0]!])
    render(<ModelPicker value={models[0]!.fullId} onChange={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: /Pick a model GPT Alpha OpenAI/ }))
    expect(screen.getByLabelText('Search models')).toHaveAttribute('placeholder', '1 model found. Search by name, provider, family…')
  })

  it('allows provider groups to collapse while search is active', () => {
    render(<ModelPicker value="" onChange={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: /^Pick a model/ }))
    fireEvent.change(screen.getByLabelText('Search models'), { target: { value: 'gpt' } })

    expect(screen.getByText('GPT Alpha')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /^OpenAI/ }))

    expect(screen.queryByRole('option', { name: /GPT Alpha/ })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /^OpenAI/ }))

    expect(screen.getByText('GPT Alpha')).toBeInTheDocument()
  })

  it('uses only inline provider headings to collapse models below the filters', () => {
    const onChange = vi.fn()
    render(<ModelPicker value="openai/gpt-alpha" onChange={onChange} />)
    fireEvent.click(screen.getByRole('button', { name: /^Pick a model/ }))
    const filters = screen.getByRole('checkbox', { name: 'Show free models only' }).closest('label')!.parentElement!
    expect(within(filters).queryByRole('button', { name: /^OpenAI/ })).not.toBeInTheDocument()
    const results = filters.nextElementSibling as HTMLElement
    const heading = within(results).getByRole('button', { name: /^OpenAI/ })
    const group = screen.getByRole('group', { name: 'OpenAI' })
    expect(heading.nextElementSibling).toBe(group)
    expect(heading).toHaveAttribute('type', 'button')

    fireEvent.click(heading)

    expect(heading).toBeVisible()
    expect(heading).toHaveAttribute('aria-expanded', 'false')
    expect(group).toHaveAttribute('hidden')
    expect(screen.queryByRole('option', { name: /GPT Alpha/ })).not.toBeInTheDocument()
    expect(screen.getByRole('option', { name: /Claude GPT Bridge/ })).toBeVisible()
    expect(onChange).not.toHaveBeenCalled()

    fireEvent.click(heading)

    expect(screen.getByRole('option', { name: /GPT Alpha/ })).toHaveAttribute('aria-selected', 'true')
  })

  it('loads the full catalog only after Show all providers is selected', () => {
    render(<ModelPicker value="" onChange={vi.fn()} />)

    expect(useAllOpenCodeModels).toHaveBeenLastCalledWith(false)

    fireEvent.click(screen.getByRole('button', { name: /^Pick a model/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Show all providers/i }))

    expect(useAllOpenCodeModels).toHaveBeenLastCalledWith(true)
  })

  it('selects a model found only in the all-provider catalog', () => {
    const allProviderModel: OpenCodeModel = {
      ...models[0]!,
      id: 'gemini-all-only',
      name: 'Gemini All Only',
      fullId: 'google/gemini-all-only',
      providerID: 'google',
      providerName: 'Google',
    }
    mockModelsQuery(models, [...models, allProviderModel])
    const onChange = vi.fn()
    render(<ModelPicker value="" onChange={onChange} />)

    fireEvent.click(screen.getByRole('button', { name: /^Pick a model/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Show all providers/i }))
    fireEvent.click(screen.getByRole('option', { name: /Gemini All Only/ }))

    expect(onChange).toHaveBeenCalledExactlyOnceWith(allProviderModel.fullId)
  })

  it('hides the all-provider control when v2 only reports available models', () => {
    vi.mocked(useOpenCodeModelCatalog).mockReturnValue({
      data: { models, connectedProviders: ['openai'], defaultModels: {}, catalogScope: 'available' },
    } as ReturnType<typeof useOpenCodeModelCatalog>)
    render(<ModelPicker value="" onChange={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: /^Pick a model/ }))

    expect(screen.queryByRole('checkbox', { name: /Show all providers/i })).not.toBeInTheDocument()
    expect(useAllOpenCodeModels).toHaveBeenLastCalledWith(false)
  })

  it('hides unknown cost and capability metadata and excludes unknown cost from the free filter', () => {
    render(<ModelPicker value="" onChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /^Pick a model/ }))

    const unknownOption = screen.getByRole('option', { name: /Unknown Cost/ })
    expect(within(unknownOption).queryByText('Free')).not.toBeInTheDocument()
    expect(within(unknownOption).queryByText('reasoning')).not.toBeInTheDocument()
    expect(within(unknownOption).queryByText('vision')).not.toBeInTheDocument()
    expect(within(unknownOption).queryByText('tools')).not.toBeInTheDocument()

    const outputPricedOption = screen.getByRole('option', { name: /Output priced/ })
    const tieredOutputOption = screen.getByRole('option', { name: /Tiered output/ })
    const sameBucketOption = screen.getByRole('option', { name: /Same bucket range/ })
    const cachePricedOption = screen.getByRole('option', { name: /Cache priced/ })
    expect(within(outputPricedOption).queryByText('Free')).not.toBeInTheDocument()
    expect(within(outputPricedOption).getByText('$')).toBeInTheDocument()
    expect(within(tieredOutputOption).queryByText('Free')).not.toBeInTheDocument()
    expect(within(tieredOutputOption).getByText('$ to $$')).toBeInTheDocument()
    expect(within(sameBucketOption).getByText('Cheap')).toBeInTheDocument()
    expect(within(sameBucketOption).queryByText(/ to /)).not.toBeInTheDocument()
    expect(within(cachePricedOption).queryByText('Free')).not.toBeInTheDocument()
    expect(within(cachePricedOption).getByText('Cheap')).toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('Show free models only'))
    expect(screen.getByRole('option', { name: /local\/same-name/ })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /Unknown Cost/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /Output priced/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /Tiered output/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /Cache priced/ })).not.toBeInTheDocument()
  })

  it('announces model discovery loading and errors without changing the picker role', () => {
    vi.mocked(useOpenCodeModels).mockReturnValue({
      data: undefined,
      isLoading: true,
      isError: false,
      error: null,
      isFetching: true,
    } as ReturnType<typeof useOpenCodeModels>)
    vi.mocked(useAllOpenCodeModels).mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: false,
      error: null,
      isFetching: false,
    } as ReturnType<typeof useAllOpenCodeModels>)
    render(<ModelPicker value="" onChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /^Pick a model/ }))
    expect(screen.getByRole('status')).toHaveTextContent('Loading models from OpenCode…')

    vi.mocked(useOpenCodeModels).mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      error: new Error('OpenCode not reachable'),
      isFetching: false,
    } as ReturnType<typeof useOpenCodeModels>)
    // Re-rendering with the failed query keeps the disclosure open and exposes the
    // error through the live-region contract used by the real query observer.
    fireEvent.click(screen.getByRole('button', { name: /^Pick a model/ }))
    fireEvent.click(screen.getByRole('button', { name: /^Pick a model/ }))
    expect(screen.getByRole('alert')).toHaveTextContent('could not reach OpenCode')
    // An installed LoopTroop starts OpenCode itself; `npm run dev` is not how.
    expect(screen.getByRole('alert')).toHaveTextContent('run looptroop restart to start it again')
    expect(screen.getByRole('alert')).not.toHaveTextContent('npm run dev')
  })

  it('shows the credential names to check after OpenCode rejects authentication', () => {
    const error = new Error('OpenCode rejected the configured credentials. Check OPENCODE_PASSWORD.')
    vi.mocked(useOpenCodeModels).mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      error,
      isFetching: false,
    } as ReturnType<typeof useOpenCodeModels>)
    vi.mocked(useAllOpenCodeModels).mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: false,
      error: null,
      isFetching: false,
    } as ReturnType<typeof useAllOpenCodeModels>)
    render(<ModelPicker value="" onChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /^Pick a model/ }))

    expect(screen.getByRole('alert')).toHaveTextContent('OPENCODE_PASSWORD')
    expect(screen.getByRole('alert')).toHaveTextContent('OPENCODE_SERVER_PASSWORD')
    // Restarting OpenCode by hand is what made a password nobody knows.
    expect(screen.getByRole('alert')).toHaveTextContent('then run looptroop restart')
  })

  it.each([
    {
      kind: 'timeout',
      message: 'OpenCode model discovery timed out. Try refreshing models.',
      trigger: 'Model loading timed out',
      detail: 'Loading models from OpenCode took too long. Use the reload button next to AI Models to try again.',
    },
    {
      kind: 'HTTP',
      message: 'Failed to fetch models (HTTP 503): upstream unavailable',
      trigger: 'OpenCode models unavailable',
      detail: 'LoopTroop could not load models from OpenCode. Failed to fetch models (HTTP 503): upstream unavailable',
    },
  ])('explains $kind failures in the trigger and alert', ({ message, trigger, detail }) => {
    vi.mocked(useOpenCodeModels).mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      error: new Error(message),
      isFetching: false,
    } as ReturnType<typeof useOpenCodeModels>)
    render(<ModelPicker value="" onChange={vi.fn()} />)
    const picker = screen.getByRole('button', { name: /^Pick a model/ })
    expect(picker).toHaveTextContent(trigger)

    fireEvent.click(picker)

    expect(screen.getByRole('alert')).toHaveTextContent(detail)
  })

  it('uses the timeout code before interpreting model catalog error text', () => {
    vi.mocked(useOpenCodeModels).mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      error: new OpenCodeModelsError('The model catalog request exceeded its deadline.', 'OPENCODE_DISCOVERY_TIMEOUT'),
      isFetching: false,
    } as ReturnType<typeof useOpenCodeModels>)
    render(<ModelPicker value="" onChange={vi.fn()} />)
    const picker = screen.getByRole('button', { name: /^Pick a model/ })
    expect(picker).toHaveTextContent('Model loading timed out')

    fireEvent.click(picker)

    expect(screen.getByRole('alert')).toHaveTextContent('Use the reload button next to AI Models to try again.')
    expect(screen.getByRole('alert')).not.toHaveTextContent('LoopTroop reached OpenCode')
  })

  it.each([
    { kind: 'Error', error: new Error('  Unexpected server response  '), detail: 'Unexpected server response' },
    { kind: 'string', error: '  Unexpected server response  ', detail: 'Unexpected server response' },
    { kind: 'blank', error: new Error('  '), detail: '' },
    { kind: 'unknown object', error: { status: 503 }, detail: '' },
    { kind: 'long response', error: new Error(`  ${'x'.repeat(250)}  `), detail: `${'x'.repeat(200)}…` },
  ])('trims and limits generic $kind error details', ({ error, detail }) => {
    vi.mocked(useOpenCodeModels).mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      error,
      isFetching: false,
    } as ReturnType<typeof useOpenCodeModels>)
    render(<ModelPicker value="" onChange={vi.fn()} />)
    const picker = screen.getByRole('button', { name: /^Pick a model/ })
    expect(picker).toHaveTextContent('OpenCode models unavailable')

    fireEvent.click(picker)

    expect(screen.getByRole('alert').textContent).toBe(`LoopTroop could not load models from OpenCode.${detail ? ` ${detail}` : ''}`)
  })

  it('says OpenCode needs a password when LoopTroop had none to send', () => {
    const error = new Error('OpenCode requires a password, and none is configured. Set OPENCODE_PASSWORD to that server\'s password.')
    vi.mocked(useOpenCodeModels).mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      error,
      isFetching: false,
    } as ReturnType<typeof useOpenCodeModels>)
    vi.mocked(useAllOpenCodeModels).mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: false,
      error: null,
      isFetching: false,
    } as ReturnType<typeof useAllOpenCodeModels>)
    render(<ModelPicker value="" onChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /^Pick a model/ }))

    expect(screen.getByRole('alert')).toHaveTextContent('OpenCode asked for a password and LoopTroop has none')
    expect(screen.getByRole('alert')).not.toHaveTextContent('rejected')
  })

  it('shows the stored full id in parentheses beside the pretty name in the open list', () => {
    render(<ModelPicker value="openai/gpt-alpha" onChange={vi.fn()} />)

    const trigger = screen.getByRole('button', { name: /^Pick a model/ })
    expect(trigger).toHaveTextContent('GPT Alpha')
    expect(trigger).toHaveTextContent('OpenAI')
    expect(trigger).not.toHaveTextContent('(openai/gpt-alpha)')
    expect(screen.queryByText('(openai/gpt-alpha)')).not.toBeInTheDocument()

    fireEvent.click(trigger)

    const dropdown = document.getElementById(trigger.getAttribute('aria-controls')!)!
    expect(within(dropdown).getByText('GPT Alpha')).toBeInTheDocument()
    expect(within(dropdown).getByText('(openai/gpt-alpha)')).toBeInTheDocument()
    expect(trigger).not.toHaveTextContent('(openai/gpt-alpha)')
  })

  it('does not repeat the full id when it already matches the pretty name', () => {
    render(<ModelPicker value="" onChange={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: /^Pick a model/ }))

    expect(screen.getByText('local/same-name')).toBeInTheDocument()
    expect(screen.queryByText('(local/same-name)')).not.toBeInTheDocument()
  })

  it('finds a model when the search query is the stored full id', () => {
    render(<ModelPicker value="" onChange={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: /^Pick a model/ }))
    fireEvent.change(screen.getByLabelText('Search models'), { target: { value: 'openai/gpt-alpha' } })

    expect(screen.getByText('GPT Alpha')).toBeInTheDocument()
    expect(screen.getByText('(openai/gpt-alpha)')).toBeInTheDocument()
    expect(screen.queryByText('Claude GPT Bridge')).not.toBeInTheDocument()
    expect(screen.queryByText('local/same-name')).not.toBeInTheDocument()
  })
})

/**
 * The list is portaled to `document.body`, so an unstopped Escape carried on to the
 * Configuration window's own document listener and closed the whole thing instead of
 * the picker in front of it.
 */
describe('ModelPicker — Escape', () => {
  beforeEach(() => {
    mockModelsQuery()
  })

  it('closes the list and returns focus to the trigger', () => {
    render(<ModelPicker value="" onChange={vi.fn()} />)
    const trigger = screen.getByRole('button', { name: /^Pick a model/ })
    fireEvent.click(trigger)

    fireEvent.keyDown(screen.getByLabelText('Search models'), { key: 'Escape' })

    expect(screen.queryByLabelText('Search models')).not.toBeInTheDocument()
    expect(document.activeElement).toBe(trigger)
  })

  it('keeps Escape to itself so the window behind it stays open', () => {
    const onDocumentEscape = vi.fn()
    document.addEventListener('keydown', onDocumentEscape)
    try {
      render(<ModelPicker value="" onChange={vi.fn()} />)
      fireEvent.click(screen.getByRole('button', { name: /^Pick a model/ }))
      onDocumentEscape.mockClear()

      fireEvent.keyDown(screen.getByLabelText('Search models'), { key: 'Escape' })

      expect(onDocumentEscape).not.toHaveBeenCalled()
    } finally {
      document.removeEventListener('keydown', onDocumentEscape)
    }
  })

  it('lets Escape through while the list is closed', () => {
    const onDocumentEscape = vi.fn()
    document.addEventListener('keydown', onDocumentEscape)
    try {
      render(<ModelPicker value="" onChange={vi.fn()} />)

      fireEvent.keyDown(screen.getByRole('button', { name: /^Pick a model/ }), { key: 'Escape' })

      expect(onDocumentEscape).toHaveBeenCalledTimes(1)
    } finally {
      document.removeEventListener('keydown', onDocumentEscape)
    }
  })
})

describe('ModelPicker — closing', () => {
  beforeEach(() => {
    mockModelsQuery()
  })

  it('hands focus back to the trigger after a model is chosen', () => {
    render(<ModelPicker value="" onChange={vi.fn()} />)
    const trigger = screen.getByRole('button', { name: /^Pick a model/ })
    fireEvent.click(trigger)

    // Selecting closes the list from inside it, detaching the button the user was on.
    fireEvent.click(screen.getByRole('option', { name: /GPT Alpha/ }))

    expect(screen.queryByLabelText('Search models')).not.toBeInTheDocument()
    expect(document.activeElement).toBe(trigger)
  })

  it('stays open for a click in its own list', () => {
    render(<ModelPicker value="" onChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /^Pick a model/ }))

    fireEvent.mouseDown(screen.getByLabelText('Search models'))

    expect(screen.getByLabelText('Search models')).toBeInTheDocument()
  })

  it('closes for a click in a list belonging to another picker', () => {
    render(<ModelPicker value="" onChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /^Pick a model/ }))

    // Another picker's portal: same kind of surface, a different owner. Matching on
    // "is a model list" rather than on the owner left this one open.
    const otherList = document.createElement('div')
    otherList.setAttribute('data-lt-portal', 'some-other-picker')
    document.body.appendChild(otherList)

    fireEvent.mouseDown(otherList)

    expect(screen.queryByLabelText('Search models')).not.toBeInTheDocument()
    document.body.removeChild(otherList)
  })
})

describe('ModelPicker — combobox', () => {
  beforeEach(() => {
    mockModelsQuery()
  })

  it('names each configuration picker and announces its current choice', () => {
    render(<>
      <label htmlFor="main-model">Main Implementer Model</label>
      <ModelPicker id="main-model" label="Main Implementer Model" value="openai/gpt-alpha" onChange={vi.fn()} />
      <ModelPicker label="Council member 2" value="unknown/model" onChange={vi.fn()} />
    </>)
    const main = screen.getByRole('button', { name: 'Main Implementer Model GPT Alpha OpenAI' })
    expect(screen.getByLabelText('Main Implementer Model')).toBe(main)
    fireEvent.click(main)
    const mainSearch = screen.getByRole('combobox', { name: 'Main Implementer Model: search models' })
    expect(mainSearch).toHaveAccessibleDescription('GPT Alpha OpenAI')
    fireEvent.keyDown(mainSearch, { key: 'Escape' })

    fireEvent.click(screen.getByRole('button', { name: 'Council member 2 unknown/model' }))
    const councilSearch = screen.getByRole('combobox', { name: 'Council member 2: search models' })
    expect(councilSearch).toHaveAccessibleDescription('unknown/model')
    expect(screen.getByRole('listbox', { name: 'Council member 2: available models' })).toBeInTheDocument()
  })

  it('keeps provider and option relationships valid for IDs containing spaces and percent signs', () => {
    const customModel = { ...models[0]!, fullId: 'custom provider/model 20% α', providerID: 'custom provider', providerName: 'Custom Provider' }
    mockModelsQuery([customModel, { ...customModel, fullId: 'custom provider/model%2020% α', name: 'Other model' }])
    const onChange = vi.fn()
    render(<ModelPicker value="" onChange={onChange} />)
    fireEvent.click(screen.getByRole('button', { name: /^Pick a model/ }))
    const disclosure = screen.getByRole('button', { name: /^Custom Provider/ })
    const groupId = disclosure.getAttribute('aria-controls')!
    expect(groupId).not.toMatch(/\s/)
    expect(document.getElementById(groupId)).toBe(screen.getByRole('group', { name: 'Custom Provider' }))
    const options = screen.getAllByRole('option')
    expect(new Set(options.map(option => option.id)).size).toBe(2)
    for (const option of options) expect(option.id).not.toMatch(/\s/)

    const search = screen.getByRole('combobox')
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(document.getElementById(search.getAttribute('aria-activedescendant')!)).toBe(options[0])
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(onChange).toHaveBeenCalledExactlyOnceWith(customModel.fullId)
  })

  it('keeps every provider heading available when all its models are collapsed', () => {
    render(<ModelPicker value="" onChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /^Pick a model/ }))
    for (const name of [/^OpenAI/, /^Anthropic/, /^Local/]) fireEvent.click(screen.getByRole('button', { name }))
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(screen.getAllByRole('button', { expanded: false })).toHaveLength(3)
    expect(screen.getByRole('listbox')).not.toHaveAttribute('aria-owns')
    expect(screen.queryByRole('option')).not.toBeInTheDocument()
    const search = screen.getByRole('combobox')
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(search).not.toHaveAttribute('aria-activedescendant')

    fireEvent.click(screen.getByRole('button', { name: /^OpenAI/ }))
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(search).toHaveAttribute('aria-activedescendant', screen.getByRole('option', { name: /GPT Alpha/ }).id)
  })

  it('clears a search and returns focus without accepting the active option', () => {
    const onChange = vi.fn()
    render(<ModelPicker value="" onChange={onChange} />)
    fireEvent.click(screen.getByRole('button', { name: /^Pick a model/ }))
    const search = screen.getByRole('combobox')
    fireEvent.change(search, { target: { value: 'gpt' } })
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(search).toHaveValue('')
    expect(search).toHaveFocus()
    expect(search).not.toHaveAttribute('aria-activedescendant')
    expect(screen.getAllByRole('option')).toHaveLength(8)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('links the search field to options only, keeping filters and disclosures outside the listbox', () => {
    render(<ModelPicker value="openai/gpt-alpha" onChange={vi.fn()} disabledValues={['anthropic/claude-gpt-bridge']} />)
    const trigger = screen.getByRole('button', { name: /^Pick a model/ })
    fireEvent.click(trigger)

    const search = screen.getByRole('combobox', { name: 'Search models' })
    const listbox = screen.getByRole('listbox', { name: 'Available models' })
    expect(search).toHaveAttribute('aria-controls', listbox.id)
    expect(search).toHaveAttribute('aria-expanded', 'true')
    expect(search).toHaveAttribute('aria-autocomplete', 'list')
    expect(document.getElementById(trigger.getAttribute('aria-controls')!)).toContainElement(search)
    expect(within(listbox).queryByRole('button')).not.toBeInTheDocument()
    expect(within(listbox).queryByRole('checkbox')).not.toBeInTheDocument()
    expect(within(listbox).queryByRole('combobox')).not.toBeInTheDocument()
    const groups = screen.getAllByRole('group')
    expect(listbox.getAttribute('aria-owns')?.split(' ')).toEqual(groups.map(group => group.id))
    for (const group of groups) {
      expect(within(group).getAllByRole('option').length).toBeGreaterThan(0)
      expect(within(group).queryByRole('button')).not.toBeInTheDocument()
      expect(within(group).queryByRole('checkbox')).not.toBeInTheDocument()
      expect(within(group).queryByRole('combobox')).not.toBeInTheDocument()
    }
    expect(screen.getByRole('option', { name: /GPT Alpha/ })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('option', { name: /Claude GPT Bridge/ })).toHaveAttribute('aria-disabled', 'true')
    for (const option of screen.getAllByRole('option')) expect(option).toHaveAttribute('tabindex', '-1')
  })

  it('uses arrows and Enter to choose an enabled model while focus stays in search', () => {
    const onChange = vi.fn()
    render(<ModelPicker value="" onChange={onChange} disabledValues={['anthropic/claude-gpt-bridge']} />)
    const trigger = screen.getByRole('button', { name: /^Pick a model/ })
    fireEvent.click(trigger)
    const search = screen.getByRole('combobox')
    search.focus()

    fireEvent.keyDown(search, { key: 'ArrowDown' })
    const first = screen.getByRole('option', { name: /GPT Alpha/ })
    expect(search).toHaveAttribute('aria-activedescendant', first.id)
    expect(first).toHaveAttribute('aria-selected', 'false')
    expect(search).toHaveFocus()
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    const last = screen.getByRole('option', { name: /local\/same-name/ })
    expect(search).toHaveAttribute('aria-activedescendant', last.id)
    expect(first).toHaveAttribute('aria-selected', 'false')
    fireEvent.keyDown(search, { key: 'ArrowUp' })
    expect(search).toHaveAttribute('aria-activedescendant', first.id)
    fireEvent.keyDown(search, { key: 'Enter' })

    expect(onChange).toHaveBeenCalledExactlyOnceWith('openai/gpt-alpha')
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it('skips collapsed groups and starts at the last option for ArrowUp', () => {
    render(<ModelPicker value="" onChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /^Pick a model/ }))
    const disclosure = screen.getByRole('button', { name: /^Local/ })
    fireEvent.click(disclosure)
    expect(disclosure).toHaveAttribute('aria-expanded', 'false')
    expect(document.getElementById(disclosure.getAttribute('aria-controls')!)).toHaveAttribute('hidden')
    expect(screen.getByRole('listbox').getAttribute('aria-owns')?.split(' ')).not.toContain(disclosure.getAttribute('aria-controls'))
    const search = screen.getByRole('combobox')
    fireEvent.keyDown(search, { key: 'ArrowUp' })
    expect(search).toHaveAttribute('aria-activedescendant', screen.getByRole('option', { name: /Claude GPT Bridge/ }).id)
  })

  it('clears active suggestions when searching and does not accept empty results', () => {
    const onChange = vi.fn()
    render(<ModelPicker value="" onChange={onChange} />)
    fireEvent.click(screen.getByRole('button', { name: /^Pick a model/ }))
    const search = screen.getByRole('combobox')
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    fireEvent.change(search, { target: { value: 'missing-model' } })
    expect(search).not.toHaveAttribute('aria-activedescendant')
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(search).not.toHaveAttribute('aria-activedescendant')
    expect(onChange).not.toHaveBeenCalled()
    expect(within(screen.getByRole('listbox')).queryByText(/No models match/)).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('No models match "missing-model"')
    fireEvent.change(search, { target: { value: 'gpt' } })
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(screen.getAllByRole('option')).toHaveLength(2)
  })

  it('leaves text editing and Tab keys to the browser', () => {
    render(<ModelPicker value="" onChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /^Pick a model/ }))
    const search = screen.getByRole('combobox')
    for (const key of ['Home', 'End', 'ArrowLeft', 'ArrowRight', 'Tab']) {
      expect(fireEvent.keyDown(search, { key })).toBe(true)
    }
  })

  it('drops an active option when refreshed configuration disables it', () => {
    const onChange = vi.fn()
    const { rerender } = render(<ModelPicker value="" onChange={onChange} />)
    fireEvent.click(screen.getByRole('button', { name: /^Pick a model/ }))
    const search = screen.getByRole('combobox')
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(search).toHaveAttribute('aria-activedescendant')

    rerender(<ModelPicker value="" onChange={onChange} disabledValues={models.map(model => model.fullId)} />)
    expect(search).not.toHaveAttribute('aria-activedescendant')
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(search).not.toHaveAttribute('aria-activedescendant')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('keeps independent IDs when several model pickers are open', () => {
    render(<><ModelPicker value="" onChange={vi.fn()} /><ModelPicker value="" onChange={vi.fn()} /></>)
    for (const trigger of screen.getAllByRole('button', { name: /^Pick a model/ })) fireEvent.click(trigger)
    const searches = screen.getAllByRole('combobox')
    expect(searches[0]!.getAttribute('aria-controls')).not.toBe(searches[1]!.getAttribute('aria-controls'))
    for (const search of searches) {
      fireEvent.keyDown(search, { key: 'ArrowDown' })
      const listbox = document.getElementById(search.getAttribute('aria-controls')!)!
      const activeOption = document.getElementById(search.getAttribute('aria-activedescendant')!)!
      expect(listbox.getAttribute('aria-owns')?.split(' ')).toContain(activeOption.closest('[role="group"]')!.id)
    }
  })
})
