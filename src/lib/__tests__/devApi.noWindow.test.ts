import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Run in the node project: a vm pool's `window` cannot be replaced.
describe('devApi without a browser', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('leaves API paths relative during server rendering', async () => {
    vi.stubGlobal('window', undefined)
    const { getApiUrl } = await import('../devApi')

    expect(getApiUrl('/api/stream')).toBe('/api/stream')
    expect(getApiUrl('/api/stream', { directInDevelopment: true })).toBe('/api/stream')
  })

  it('reports when the runtime has no native fetch implementation', async () => {
    vi.stubGlobal('window', { fetch: undefined })
    vi.stubGlobal('fetch', undefined)

    await expect(import('../devApi')).rejects.toThrow('Global fetch is not available')
  })
})
