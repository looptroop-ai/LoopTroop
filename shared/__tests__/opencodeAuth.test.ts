import { describe, expect, it } from 'vitest'
import { getOpenCodeBasicAuthHeader, getOpenCodePassword, hasOpenCodePassword } from '../opencodeAuth'

const header = (password: string) => `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`

describe('opencode auth helpers', () => {
  it('returns nothing when no password is configured', () => {
    expect(getOpenCodePassword({})).toBeUndefined()
    expect(getOpenCodeBasicAuthHeader({})).toBeUndefined()
    expect(hasOpenCodePassword({})).toBe(false)
  })

  it('uses OPENCODE_PASSWORD first, under the fixed username', () => {
    const env = { OPENCODE_PASSWORD: 'new', OPENCODE_SERVER_PASSWORD: 'fallback', OPENCODE_SERVER_USERNAME: 'ignored' }
    expect(getOpenCodePassword(env)).toBe('new')
    expect(getOpenCodeBasicAuthHeader(env)).toBe(header('new'))
  })

  it('falls back to OPENCODE_SERVER_PASSWORD when OPENCODE_PASSWORD is blank', () => {
    const env = { OPENCODE_PASSWORD: ' ', OPENCODE_SERVER_PASSWORD: ' legacy with spaces ' }
    expect(getOpenCodeBasicAuthHeader(env)).toBe(header(' legacy with spaces '))
    expect(hasOpenCodePassword(env)).toBe(true)
  })

  it('preserves surrounding spaces and treats whitespace-only values as unset', () => {
    expect(getOpenCodeBasicAuthHeader({ OPENCODE_PASSWORD: ' leading and trailing ' }))
      .toBe(header(' leading and trailing '))
    expect(hasOpenCodePassword({ OPENCODE_PASSWORD: ' ', OPENCODE_SERVER_PASSWORD: '\t' })).toBe(false)
  })
})
