import { describe, expect, it } from 'vitest'
import { cn, cnWithDefaultLeading } from '../utils'

describe('cnWithDefaultLeading', () => {
  it('keeps the default leading when a caller changes the text size', () => {
    const classes = cnWithDefaultLeading('text-lg font-semibold leading-none tracking-tight', 'text-sm')

    expect(classes).toContain('text-sm')
    expect(classes).not.toContain('text-lg')
    expect(classes).toContain('leading-none')
  })

  it('keeps a caller-provided leading utility', () => {
    const classes = cnWithDefaultLeading('text-lg font-semibold leading-none tracking-tight', 'leading-snug')

    expect(classes).toContain('leading-snug')
    expect(classes).not.toContain('leading-none')
  })

  it('does not add leading-none when the caller already sets leading with a text size', () => {
    const classes = cnWithDefaultLeading('text-lg font-semibold leading-none tracking-tight', 'text-sm leading-[1.1]')

    expect(classes).toContain('text-sm')
    expect(classes).toContain('leading-[1.1]')
    expect(classes).not.toContain('leading-none')
  })

  it('leaves ordinary merges unchanged', () => {
    expect(cn('px-2', 'px-4')).toBe('px-4')
  })
})
