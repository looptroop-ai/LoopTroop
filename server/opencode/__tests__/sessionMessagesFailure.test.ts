import { describe, expect, it } from 'vitest'
import { OpenCodeHttpAdapter } from '../adapter'
import type { OpenCodeTransport } from '../transport'

/**
 * `[]` from `getSessionMessages` has to mean "the list succeeded and was
 * empty". Swallowing a failure made a cancelled or 5xx call look like a
 * completed turn that produced nothing, and the snapshot retry above it then
 * returned an empty snapshot as though it were real.
 */
function adapterWithFailingTransport(error: Error): OpenCodeHttpAdapter {
  const transport = { getSessionMessages: () => Promise.reject(error) } as unknown as OpenCodeTransport
  return new OpenCodeHttpAdapter('http://127.0.0.1:1', async () => transport)
}

describe('getSessionMessages', () => {
  it('rethrows an abort rather than reporting an empty message list', async () => {
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' })
    await expect(adapterWithFailingTransport(abort).getSessionMessages('ses-1'))
      .rejects.toMatchObject({ name: 'AbortError' })
  })

  it('rethrows an ordinary transport failure too', async () => {
    await expect(adapterWithFailingTransport(new Error('HTTP 503')).getSessionMessages('ses-1'))
      .rejects.toThrow('HTTP 503')
  })
})
