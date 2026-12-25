import { useState, useRef, useEffect, useId, useMemo, useCallback, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, Search, Zap, Eye, Wrench, Brain, AlertCircle, Loader2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import { DROPDOWN_MAX_HEIGHT, DROPDOWN_OFFSET, DROPDOWN_PADDING, DROPDOWN_FOCUS_DELAY_MS, DROPDOWN_Z_INDEX } from '@/lib/constants'
import { PORTAL_ATTRIBUTE, PORTAL_SELECTOR } from '@/lib/overlays'
import { describeQueryError } from '@/lib/fetchError'
import { OpenCodeModelsError, useOpenCodeModelCatalog, useOpenCodeModels, useAllOpenCodeModels } from '@/hooks/useOpenCodeModels'
import type { OpenCodeModel } from '@/hooks/useOpenCodeModels'

interface ModelPickerProps {
  id?: string
  label?: string
  value: string
  onChange: (modelFullId: string) => void
  placeholder?: string
  disabledValues?: string[]
  isRefreshing?: boolean
}

function singleCostLabel(input: number): { label: string; color: string } {
  if (input === 0) return { label: 'Free', color: 'text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/60' }
  if (input < 0.5) return { label: 'Cheap', color: 'text-green-700 dark:text-green-300 bg-green-50 dark:bg-green-950/60' }
  if (input < 2) return { label: '$', color: 'text-amber-800 dark:text-amber-300 bg-yellow-50 dark:bg-amber-950/60' }
  if (input < 8) return { label: '$$', color: 'text-orange-800 dark:text-orange-300 bg-orange-50 dark:bg-orange-950/60' }
  return { label: '$$$', color: 'text-red-800 dark:text-red-300 bg-red-50 dark:bg-red-950/60' }
}

function isFreeModel(model: OpenCodeModel): boolean {
  if (model.costTiers?.length) {
    return model.costTiers.every((tier) =>
      tier.input === 0 && tier.output === 0 && (tier.cacheRead ?? 0) === 0 && (tier.cacheWrite ?? 0) === 0,
    )
  }
  return model.costInput === 0 && model.costOutput === 0
}

function costLabel(model: OpenCodeModel): { label: string; color: string } | null {
  if (isFreeModel(model)) return singleCostLabel(0)
  const prices = model.costTiers?.length
    ? model.costTiers.map((tier) => Math.max(tier.input, tier.output, tier.cacheRead ?? 0, tier.cacheWrite ?? 0))
    : [model.costInput, model.costOutput].filter((price): price is number => price !== null)
  const paidPrices = prices.filter((price) => price > 0)
  if (paidPrices.length === 0) return null
  const min = Math.min(...paidPrices)
  const max = Math.max(...paidPrices)
  const lower = singleCostLabel(min)
  const upper = singleCostLabel(max)
  return {
    label: lower.label === upper.label ? lower.label : `${lower.label} to ${upper.label}`,
    color: upper.color,
  }
}

function ctxLabel(ctx: number): string {
  if (!ctx) return ''
  if (ctx >= 1_000_000) return `${(ctx / 1_000_000).toFixed(0)}M`
  if (ctx >= 1_000) return `${(ctx / 1_000).toFixed(0)}K`
  return String(ctx)
}

function getModelQueryErrorCopy(error: unknown): { trigger: string; detail: string } {
  const detail = describeQueryError(error)
  const message = detail?.toLowerCase() ?? ''
  if ((error instanceof OpenCodeModelsError && error.code === 'OPENCODE_DISCOVERY_TIMEOUT')
    || message.includes('model discovery timed out')) {
    return {
      trigger: 'Model loading timed out',
      detail: 'Loading models from OpenCode took too long. Use the reload button next to AI Models to try again.',
    }
  }
  if (message.includes('not reachable')) {
    return {
      trigger: 'OpenCode not reachable',
      detail: 'LoopTroop could not reach OpenCode. LoopTroop starts OpenCode itself, so run looptroop restart to start it again, or looptroop doctor to see why it is not answering.',
    }
  }
  if (message.includes('requires a password, and none is configured')) {
    return {
      trigger: 'OpenCode needs a password',
      detail: 'OpenCode asked for a password and LoopTroop has none. Set OPENCODE_PASSWORD to that server\'s password, then run looptroop restart.',
    }
  }
  if (message.includes('rejected the configured credentials')) {
    return {
      trigger: 'OpenCode credentials rejected',
      detail: 'Check OPENCODE_PASSWORD for v2 or OPENCODE_SERVER_PASSWORD and OPENCODE_SERVER_USERNAME for v1, then run looptroop restart.',
    }
  }
  if (message.includes('active work') || message.includes('unanswered requests')) {
    return {
      trigger: 'OpenCode is busy',
      detail: 'Wait for OpenCode prompts and questions to finish, then retry refreshing models.',
    }
  }
  if (message.includes('model discovery failed') || message.includes('catalog')) {
    return {
      trigger: 'OpenCode connected, models unavailable',
      detail: 'LoopTroop reached OpenCode, but could not load its model catalog. Retry after OpenCode finishes starting or check the OpenCode server logs.',
    }
  }
  return {
    trigger: 'OpenCode models unavailable',
    detail: detail
      ? `LoopTroop could not load models from OpenCode. ${detail.length > 200 ? `${detail.slice(0, 200)}…` : detail}`
      : 'LoopTroop could not load models from OpenCode.',
  }
}

function ModelRow({ model, selected, disabled, onSelect, id, active }: {
  model: OpenCodeModel
  selected: boolean
  disabled?: boolean
  onSelect: () => void
  id: string
  active: boolean | undefined
}) {
  const cost = costLabel(model)
  const showFullId = model.name !== model.fullId
  return (
    <button
      type="button"
      id={id}
      role="option"
      aria-selected={selected}
      aria-disabled={disabled || undefined}
      tabIndex={-1}
      onMouseDown={event => event.preventDefault()}
      onClick={onSelect}
      disabled={disabled}
      title={showFullId ? `${model.name} (${model.fullId})` : model.name}
      className={cn(
        'w-full text-left px-3 py-2.5 flex items-start gap-3 transition-colors',
        'hover:bg-accent focus:bg-accent outline-none',
        selected && 'bg-primary/8',
        active && 'bg-accent',
        disabled && 'opacity-40 cursor-not-allowed hover:bg-transparent focus:bg-transparent',
      )}
    >
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className={cn('text-sm font-medium truncate min-w-0', selected && 'text-primary')}>
            {model.name}
          </span>
          {showFullId && (
            <span className="font-mono text-xs text-muted-foreground truncate shrink-0 max-w-[min(100%,18rem)]">
              ({model.fullId})
            </span>
          )}
          {selected && (
            <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-primary text-primary-foreground font-medium shrink-0">
              selected
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 mt-0.5 flex-wrap">
          {cost && (
            <span className={cn('text-[10px] font-medium px-1.5 py-0.5 rounded-full', cost.color)}>
              {cost.label}
            </span>
          )}
          {model.contextWindow > 0 && (
            <span className="text-[10px] text-muted-foreground font-mono">
              {ctxLabel(model.contextWindow)} ctx
            </span>
          )}
          {model.canReason && (
            <span className="flex items-center gap-0.5 text-[10px] text-purple-600 dark:text-purple-400">
              <Brain className="h-2.5 w-2.5" aria-hidden="true" />reasoning
            </span>
          )}
          {model.canSeeImages && (
            <span className="flex items-center gap-0.5 text-[10px] text-blue-600 dark:text-blue-400">
              <Eye className="h-2.5 w-2.5" aria-hidden="true" />vision
            </span>
          )}
          {model.canUseTools && (
            <span className="flex items-center gap-0.5 text-[10px] text-slate-500 dark:text-slate-400">
              <Wrench className="h-2.5 w-2.5" aria-hidden="true" />tools
            </span>
          )}
        </div>
      </div>
    </button>
  )
}

export function ModelPicker({ id, label, value, onChange, placeholder = 'Search models…', disabledValues = [], isRefreshing = false }: ModelPickerProps) {
  const [isShowingAll, setIsShowingAll] = useState(false)
  const {
    data: connectedModels,
    isLoading: loadingConnected,
    isError: hasConnectedError,
    error: connectedError,
    isFetching: fetchingConnected,
  } = useOpenCodeModels()
  const { data: catalog } = useOpenCodeModelCatalog()
  const supportsAllModels = catalog?.catalogScope === 'connected' || catalog?.catalogScope === 'all'
  const {
    data: allModels,
    isLoading: loadingAll,
    isError: hasAllError,
    error: allError,
    isFetching: fetchingAll,
  } = useAllOpenCodeModels(isShowingAll && supportsAllModels)
  const showingAll = isShowingAll && supportsAllModels
  const models = showingAll ? allModels : connectedModels
  const isLoading = isRefreshing || (showingAll ? loadingAll : loadingConnected)
  const isError = showingAll ? hasAllError : hasConnectedError
  const isFetching = isRefreshing || (showingAll ? fetchingAll : fetchingConnected)
  const activeError = showingAll ? allError : connectedError
  const errorCopy = useMemo(() => getModelQueryErrorCopy(activeError), [activeError])
  const [isOpen, setIsOpen] = useState(false)
  // Names this picker to the list it portals away; see `PORTAL_ATTRIBUTE`.
  const ownerId = useId()
  const [query, setQuery] = useState('')
  const [collapsedProviders, setCollapsedProviders] = useState<string[]>([])
  const [activeOptionId, setActiveOptionId] = useState<string>()
  const popupId = `${ownerId}-popup`
  const listboxId = `${ownerId}-models`
  const [isShowingOnlyFree, setIsShowingOnlyFree] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const dropdownNodeRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  const applyPosition = useCallback((node: HTMLDivElement) => {
    if (!triggerRef.current) return
    const rect = triggerRef.current.getBoundingClientRect()
    const spaceBelow = window.innerHeight - rect.bottom
    const spaceAbove = rect.top
    node.style.position = 'fixed'
    node.style.left = `${rect.left}px`
    node.style.width = `${rect.width}px`
    node.style.zIndex = String(DROPDOWN_Z_INDEX)
    if (spaceAbove > spaceBelow) {
      node.style.bottom = `${window.innerHeight - rect.top + DROPDOWN_OFFSET}px`
      node.style.top = ''
      node.style.maxHeight = `${Math.min(DROPDOWN_MAX_HEIGHT, spaceAbove - DROPDOWN_PADDING)}px`
    } else {
      node.style.top = `${rect.bottom + DROPDOWN_OFFSET}px`
      node.style.bottom = ''
      node.style.maxHeight = `${Math.min(DROPDOWN_MAX_HEIGHT, spaceBelow - DROPDOWN_PADDING)}px`
    }
  }, [])

  // Focusing the search field is deferred until the dropdown has been positioned, so
  // the timer has to be cancellable: a dropdown closed inside the delay would
  // otherwise focus an input that is no longer on the page.
  const focusTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined)

  const dropdownRef = useCallback((node: HTMLDivElement | null) => {
    dropdownNodeRef.current = node
    clearTimeout(focusTimerRef.current)
    if (node) {
      applyPosition(node)
      focusTimerRef.current = setTimeout(() => inputRef.current?.focus(), DROPDOWN_FOCUS_DELAY_MS)
    }
  }, [applyPosition])

  useEffect(() => () => clearTimeout(focusTimerRef.current), [])

  // Close on outside click. "Outside" means outside *this* picker: the portal is
  // matched by the owner it names, not by being a model list, so a click in another
  // picker's list is outside this one and closes it.
  useEffect(() => {
    if (!isOpen) return
    const handler = (e: MouseEvent) => {
      const target = e.target as Element | null
      if (containerRef.current?.contains(target as Node)) return
      if (target?.closest?.(PORTAL_SELECTOR)?.getAttribute(PORTAL_ATTRIBUTE) === ownerId) return
      setIsOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [isOpen, ownerId])

  /**
   * Selecting a model closes the list from inside it, which detaches the button the
   * user was on and leaves the document focused on nothing. Escape already hands focus
   * back explicitly; this covers every other way the list goes away.
   */
  useEffect(() => {
    if (!isOpen) return
    const trigger = triggerRef.current
    return () => {
      const active = document.activeElement
      if (active && active !== document.body) return
      trigger?.focus()
    }
  }, [isOpen])

  // Reposition on scroll/resize
  useEffect(() => {
    if (!isOpen) return
    const handler = () => { if (dropdownNodeRef.current) applyPosition(dropdownNodeRef.current) }
    window.addEventListener('scroll', handler, true)
    window.addEventListener('resize', handler)
    return () => {
      window.removeEventListener('scroll', handler, true)
      window.removeEventListener('resize', handler)
    }
  }, [isOpen, applyPosition])

  const cleanModelId = useCallback((id: string): string => {
    if (id && id.startsWith('openrouter/')) {
      return id.split(':')[0]!
    }
    return id
  }, [])

  const findModel = (fullId: string) => models?.find(m => m.fullId === fullId) ?? allModels?.find(m => m.fullId === fullId) ?? connectedModels?.find(m => m.fullId === fullId)
  // The catalog lists some ids with a suffix of their own (`…:free`), so the exact id wins
  // and stripping is only for a suffix the routing picker added.
  const selected = findModel(value) ?? findModel(cleanModelId(value))
  const cleanValue = selected?.fullId ?? cleanModelId(value)
  const cleanDisabledValues = useMemo(() => disabledValues.flatMap(id => [id, cleanModelId(id)]), [disabledValues, cleanModelId])

  const modelCountLabel = models?.length
    ? `${models.length.toLocaleString()} ${models.length === 1 ? 'model' : 'models'} found.`
    : undefined

  const filtered = useMemo(() => {
    if (!models) return []
    let result = models
    if (isShowingOnlyFree) {
      result = result.filter(isFreeModel)
    }
    const q = query.trim().toLowerCase()
    if (!q) return result
    return result.filter(m =>
      m.name.toLowerCase().includes(q) ||
      m.providerName.toLowerCase().includes(q) ||
      m.providerID.toLowerCase().includes(q) ||
      m.id.toLowerCase().includes(q) ||
      m.fullId.toLowerCase().includes(q) ||
      m.family.toLowerCase().includes(q)
    )
  }, [models, query, isShowingOnlyFree])

  // Group by provider
  const grouped = useMemo(() => {
    const groups = new Map<string, { providerName: string; models: OpenCodeModel[] }>()
    for (const m of filtered) {
      // Kept from the `set`, rather than set-then-get-then-assert: the map is
      // built here, so the group is in hand.
      const group = groups.get(m.providerID) ?? { providerName: m.providerName, models: [] }
      groups.set(m.providerID, group)
      group.models.push(m)
    }
    return Array.from(groups.entries())
  }, [filtered])

  const activeId = grouped.some(([providerID, group]) =>
    !collapsedProviders.includes(providerID) && group.models.some(model =>
      `${ownerId}-option-${encodeURIComponent(model.fullId)}` === activeOptionId &&
      (model.fullId === cleanValue || !cleanDisabledValues.includes(model.fullId))
    )
  ) ? activeOptionId : undefined

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey) return
    if (event.key === 'Enter' && activeId) {
      event.preventDefault()
      document.getElementById(activeId)?.click()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const options = Array.from(dropdownNodeRef.current?.querySelectorAll<HTMLElement>(
      '[role="option"]:not([aria-disabled="true"])',
    ) ?? []).filter(option => !option.closest('[hidden]'))
    const index = options.findIndex(option => option.id === activeId)
    const nextIndex = event.key === 'ArrowDown'
      ? Math.min(index + 1, options.length - 1)
      : index < 0 ? options.length - 1 : Math.max(index - 1, 0)
    const option = options[nextIndex]
    setActiveOptionId(option?.id)
    option?.scrollIntoView({ block: 'nearest' })
  }

  /**
   * Escape closes the list and nothing else. The list is portaled to `document.body`,
   * so an unstopped Escape carries on to the Configuration window's own document
   * listener and closes the whole thing instead of the picker in front of it. Portal
   * events still travel the React tree, so this one handler covers the trigger and the
   * list, and it only claims the key while the list is open.
   */
  const handleKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key !== 'Escape' || !isOpen) return
    event.stopPropagation()
    setIsOpen(false)
    triggerRef.current?.focus()
  }

  return (
    <div ref={containerRef} id={ownerId} className="relative" onKeyDown={handleKeyDown}>
      {/* Trigger button */}
      <button
        ref={triggerRef}
        id={id}
        type="button"
        aria-controls={isOpen ? popupId : undefined}
        aria-expanded={isOpen}
        aria-busy={isFetching || undefined}
        aria-labelledby={`${ownerId}-label ${ownerId}-value`}
        onClick={() => {
          setIsOpen(v => !v)
          setActiveOptionId(undefined)
          setCollapsedProviders([])
        }}
        className={cn(
          'w-full flex items-center gap-2 rounded-lg border border-input bg-background px-3 py-2.5',
          'text-sm text-left transition-colors',
          'hover:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          isOpen && 'border-ring ring-2 ring-ring',
        )}
      >
        <span id={`${ownerId}-label`} className="sr-only">{label ?? 'Pick a model'}</span>
        {(isLoading || (isError && isFetching)) ? (
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground shrink-0" aria-hidden="true" />
        ) : (
          <Zap className="h-4 w-4 text-muted-foreground shrink-0" aria-hidden="true" />
        )}
        <span id={`${ownerId}-value`} className="flex-1 truncate">
          {isError && !isFetching ? (
            <span className="text-destructive text-xs">{errorCopy.trigger}</span>
          ) : isError && isFetching ? (
            <span className="text-muted-foreground text-xs">Connecting to OpenCode…</span>
          ) : selected ? (
            <>
              <span className="font-medium">{selected.name}</span>{' '}
              <span className="text-muted-foreground ml-1.5 text-xs">{selected.providerName}</span>
            </>
          ) : value ? (
            <span className="font-mono text-xs">{value}</span>
          ) : (
            <span className="text-muted-foreground">
              {isLoading ? 'Loading models…' : models && models.length === 0 ? 'No models available' : modelCountLabel ? `${modelCountLabel} ${placeholder}` : placeholder}
            </span>
          )}
        </span>
        <ChevronDown className={cn('h-4 w-4 text-muted-foreground shrink-0 transition-transform', isOpen && 'rotate-180')} aria-hidden="true" />
      </button>

      {/* Dropdown — portaled to body to escape modal overflow */}
      {isOpen && createPortal(
        <div
          ref={dropdownRef}
          {...{ [PORTAL_ATTRIBUTE]: ownerId }}
          id={popupId}
          className={cn(
            'rounded-lg border border-border bg-popover shadow-xl',
            'flex flex-col overflow-hidden',
          )}
        >
          {/* Search */}
          <div className="flex flex-col border-b border-border shrink-0">
            <div className="flex items-center gap-2 px-3 py-2">
              <Search className="h-3.5 w-3.5 text-muted-foreground shrink-0" aria-hidden="true" />
              <input
                ref={inputRef}
                type="search"
                role="combobox"
                aria-expanded={true}
                aria-controls={listboxId}
                aria-autocomplete="list"
                aria-activedescendant={activeId}
                onKeyDown={handleSearchKeyDown}
                onBlur={() => setActiveOptionId(undefined)}
                value={query}
                onChange={e => {
                  if (!query.trim() && e.target.value.trim()) setCollapsedProviders([])
                  setQuery(e.target.value)
                  setActiveOptionId(undefined)
                }}
                placeholder={modelCountLabel ? `${modelCountLabel} Search by name, provider, family…` : 'Search by name, provider, family…'}
                className="flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
                aria-label={label ? `${label}: search models` : 'Search models'}
                aria-describedby={`${ownerId}-value`}
                autoComplete="off"
                spellCheck={false}
              />
              {query && (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => { setQuery(''); setActiveOptionId(undefined); inputRef.current?.focus() }}
                  className="text-muted-foreground hover:text-foreground text-xs"
                >
                  ✕
                </button>
              )}
            </div>
            <label className="flex items-center gap-2 px-3 pb-2 cursor-pointer">
              <input
                type="checkbox"
                checked={isShowingOnlyFree}
                onChange={e => setIsShowingOnlyFree(e.target.checked)}
                className="rounded border-input text-primary focus:ring-primary"
              />
              <span className="text-xs text-muted-foreground">Show free models only</span>
            </label>
          </div>

          {/* Results */}
          <div className="overflow-y-auto scroll-pt-8 flex-1">
            {isError && !isFetching && (
              <div role="alert" aria-live="assertive" className="flex items-center gap-2 px-4 py-6 text-sm text-destructive">
                <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                {errorCopy.detail}
              </div>
            )}

            {(isLoading || (isError && isFetching)) && (
              <div role="status" aria-live="polite" className="flex items-center justify-center gap-2 px-4 py-6 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                {isError ? 'Connecting to OpenCode…' : 'Loading models from OpenCode…'}
              </div>
            )}

            {!isLoading && !isError && grouped.length === 0 && (
              <div role="status" className="px-4 py-6 text-sm text-muted-foreground text-center">
                {query
                  ? `No models match "${query}"`
                  : isShowingOnlyFree
                    ? 'No free models match the current filters.'
                    : 'OpenCode is connected, but no models are currently available.'}
              </div>
            )}

            {/* Own model groups without including their interactive provider headings. */}
            <div
              id={listboxId}
              role="listbox"
              aria-label={label ? `${label}: available models` : 'Available models'}
              aria-owns={grouped.filter(([providerID]) => !collapsedProviders.includes(providerID))
                .map(([providerID]) => `${ownerId}-provider-${encodeURIComponent(providerID)}`).join(' ') || undefined}
            />
            {grouped.map(([providerID, { providerName, models: providerModels }]) => (
              <div key={providerID}>
                <button
                  type="button"
                  aria-expanded={!collapsedProviders.includes(providerID)}
                  aria-controls={`${ownerId}-provider-${encodeURIComponent(providerID)}`}
                  onClick={() => {
                    setCollapsedProviders(current => current.includes(providerID)
                      ? current.filter(id => id !== providerID)
                      : [...current, providerID])
                    setActiveOptionId(undefined)
                  }}
                  className="sticky top-0 z-10 flex w-full items-center gap-2 bg-popover/95 backdrop-blur-sm h-8 px-3 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground border-b border-border/40 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <span className="truncate">{providerName}</span>
                  <span className="text-[10px] font-normal normal-case tracking-normal opacity-60">{providerModels.length} {providerModels.length === 1 ? 'model' : 'models'}</span>
                  <ChevronDown className={cn('ml-auto h-3 w-3 shrink-0', collapsedProviders.includes(providerID) && '-rotate-90')} aria-hidden="true" />
                </button>
                <div
                  id={`${ownerId}-provider-${encodeURIComponent(providerID)}`}
                  role="group"
                  aria-label={providerName}
                  hidden={collapsedProviders.includes(providerID)}
                >
                  {providerModels.map(model => (
                    <ModelRow
                      key={model.fullId}
                      id={`${ownerId}-option-${encodeURIComponent(model.fullId)}`}
                      model={model}
                      active={activeId ? activeId === `${ownerId}-option-${encodeURIComponent(model.fullId)}` : undefined}
                      selected={model.fullId === cleanValue}
                      disabled={model.fullId !== cleanValue && cleanDisabledValues.includes(model.fullId)}
                      onSelect={() => {
                        onChange(model.fullId)
                        setIsOpen(false)
                        setQuery('')
                        setActiveOptionId(undefined)
                        setCollapsedProviders([])
                        triggerRef.current?.focus()
                      }}
                    />
                  ))}
                </div>
              </div>
            ))}
          </div>

          {supportsAllModels && (
            <label className="flex items-center gap-2 px-3 py-2 border-t border-border/40 cursor-pointer shrink-0">
              <input
                type="checkbox"
                checked={isShowingAll}
                onChange={e => setIsShowingAll(e.target.checked)}
                className="rounded border-input"
              />
              <span className="text-xs text-muted-foreground">
                Show all providers {allModels ? `(${allModels.length} models)` : ''}: currently showing {connectedModels?.length ?? 0} connected
              </span>
            </label>
          )}
        </div>,
        document.body
      )}
    </div>
  )
}
