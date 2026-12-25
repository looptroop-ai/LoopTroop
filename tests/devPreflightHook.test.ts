import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

// The hook runs from a copy, against stand-in tools: it works out the repository
// from its own location and would otherwise stop this checkout's dev processes.
describe.skipIf(process.platform === 'win32')('dev preflight hook', () => {
  let repo: string

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'looptroop-preflight-'))
    for (const directory of ['scripts', 'server/lib', 'node_modules/.bin']) {
      mkdirSync(join(repo, directory), { recursive: true })
    }
    for (const file of ['scripts/dev-preflight.mjs', 'scripts/tool-path.ts', 'server/lib/executablePath.ts']) {
      copyFileSync(file, join(repo, file))
    }
    writeFileSync(join(repo, 'package.json'), '{"type":"module"}')
    writeFileSync(join(repo, 'package-lock.json'), '{}')
    writeFileSync(join(repo, 'node_modules/.package-lock.json'), '{}')
    for (const name of ['vite', 'concurrently']) writeTool(name, 'exit 0')
  })

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true })
  })

  function writeTool(name: string, body: string) {
    writeFileSync(join(repo, 'node_modules/.bin', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  }

  function runHook() {
    return spawnSync(process.execPath, [join(repo, 'scripts/dev-preflight.mjs')], { cwd: repo, encoding: 'utf8' })
  }

  it.each([
    ['succeeds', 'exit 0', 0],
    ['fails', 'exit 3', 3],
    ['is killed', 'kill -9 $$', 1],
  ])('reports the outcome when the TypeScript preflight %s', (_name, body, status) => {
    writeTool('tsx', body)

    const result = runHook()

    expect(result.stdout).toContain('Running startup maintenance')
    expect(result.status).toBe(status)
  })
})
