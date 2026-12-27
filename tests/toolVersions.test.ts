import { afterEach, describe, expect, it } from 'vitest'
import { makeTempDir, removeTempDir } from '../server/test/tempDir'
import { getLatestToolVersions, TOOL_CHECK_INTERVAL_MS } from '../server/lib/toolVersions'

const tempDirs: string[] = []

/**
 * nodejs.org lists releases by date, newest first: an older line's security
 * release can come before a newer line's, and 24.9.0 sorts after 24.21.0 as
 * text. Both are what the npm `node` package's `latest` tag got wrong.
 */
const NODE_RELEASES = [
  { version: 'v22.23.3', lts: 'Jod' },
  { version: 'v26.10.0', lts: false },
  { version: 'v24.21.0', lts: 'Krypton' },
  { version: 'v24.9.0', lts: 'Krypton' },
  { version: 'v24.19.0', lts: 'Krypton' },
  // Not a release: a suffix never counts, whatever its number.
  { version: 'v24.99.0-nightly20260930', lts: false },
]

function fixtureFetch(requested: string[]): typeof fetch {
  return async (input) => {
    const url = String(input)
    requested.push(url)
    const body = url === 'https://nodejs.org/dist/index.json'
      ? NODE_RELEASES
      : url.endsWith('/@opencode/cli/latest')
        ? { version: '2.6.7' }
        : url.endsWith('/repos/cli/cli/releases/latest')
          ? { tag_name: 'v2.83.0' }
          : url.endsWith('/repos/git/git/tags?per_page=100')
            ? [{ name: 'v2.50.1' }]
            : { version: '24.8.0' }
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) removeTempDir(dir)
  }
})

function tempConfigDir(): string {
  const configDir = makeTempDir('looptroop-tool-versions-')
  tempDirs.push(configDir)
  return configDir
}

describe('latest Node version', () => {
  it('is the newest release of the running Node\'s own major line', async () => {
    const versions = await getLatestToolVersions({
      configDir: tempConfigDir(),
      fetchImpl: fixtureFetch([]),
      now: () => Date.parse('2026-09-24T00:00:00.000Z'),
      nodeVersion: 'v24.19.0',
    })

    expect(versions.node).toBe('24.21.0')
  })

  it('is unknown for a line with no release listed', async () => {
    const versions = await getLatestToolVersions({
      configDir: tempConfigDir(),
      fetchImpl: fixtureFetch([]),
      now: () => Date.parse('2026-09-24T00:00:00.000Z'),
      nodeVersion: '27.0.0',
    })

    expect(versions.node).toBeNull()
  })

  it('asks again after a Node upgrade rather than reusing the last line\'s answer', async () => {
    const configDir = tempConfigDir()
    const now = () => Date.parse('2026-09-24T00:00:00.000Z')
    await getLatestToolVersions({ configDir, fetchImpl: fixtureFetch([]), now, nodeVersion: '24.19.0' })

    const requested: string[] = []
    const upgraded = await getLatestToolVersions({ configDir, fetchImpl: fixtureFetch(requested), now, nodeVersion: '26.9.0' })

    expect(requested).toContain('https://nodejs.org/dist/index.json')
    expect(upgraded.node).toBe('26.10.0')
  })
})

describe('latest OpenCode version', () => {
  const SOURCE = 'https://registry.npmjs.org/@opencode/cli/latest'
  const now = () => Date.parse('2026-09-24T00:00:00.000Z')

  it('comes from the @opencode/cli package', async () => {
    const requested: string[] = []

    const versions = await getLatestToolVersions({ configDir: tempConfigDir(), fetchImpl: fixtureFetch(requested), now })

    expect(versions.opencode).toBe('2.6.7')
    expect(requested.filter((url) => url.includes('opencode'))).toEqual([SOURCE])
  })

  it('reuses a fresh cache without requests', async () => {
    const configDir = tempConfigDir()
    await getLatestToolVersions({ configDir, fetchImpl: fixtureFetch([]), now })

    const requested: string[] = []
    const cached = await getLatestToolVersions({ configDir, fetchImpl: fixtureFetch(requested), now })

    expect(requested).toEqual([])
    expect(cached.opencode).toBe('2.6.7')
  })

  it('keeps a stale version when the registry is offline', async () => {
    const configDir = tempConfigDir()
    await getLatestToolVersions({ configDir, fetchImpl: fixtureFetch([]), now })

    const requested: string[] = []
    const offlineFetch: typeof fetch = async (input) => {
      requested.push(String(input))
      throw new Error('offline')
    }
    const stale = await getLatestToolVersions({
      configDir,
      fetchImpl: offlineFetch,
      now: () => now() + TOOL_CHECK_INTERVAL_MS + 1,
    })

    expect(requested).toContain(SOURCE)
    expect(stale.opencode).toBe('2.6.7')
  })
})
