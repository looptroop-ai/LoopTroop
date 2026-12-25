import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const script = resolve('scripts/diagnose-runtime-stall.ts')
const tsx = resolve('node_modules/tsx/dist/cli.mjs')

describe('runtime stall diagnostics', () => {
  let scratch: string

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'looptroop-diagnose-'))
  })

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true })
  })

  it('starts when the config directory is set in the environment', () => {
    const result = spawnSync(process.execPath, [tsx, script, '--help'], {
      encoding: 'utf8',
      env: { ...process.env, LOOPTROOP_CONFIG_DIR: scratch },
    })

    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('npm run diagnose:stall')
  })

  // A `bash` that hangs only for the login-shell baseline and answers every
  // other probe at once, so the run reaches its report after one real timeout.
  it.skipIf(process.platform === 'win32')('reports a command that ran out of time as timed out', async () => {
    writeFileSync(join(scratch, 'bash'), '#!/bin/sh\n[ "$1" = "-lc" ] && exec /bin/sleep 30\nexit 1\n', { mode: 0o755 })
    const child = spawn(process.execPath, [
      '--import', 'tsx', script, '--no-color',
      '--backend-port', '1', '--frontend-port', '1', '--opencode-url', 'http://127.0.0.1:1',
      '--timeout-ms', '200', '--sample-ms', '100', '--trend-ms', '0',
    ], {
      env: { HOME: scratch, LOOPTROOP_CONFIG_DIR: scratch, PATH: [scratch, dirname(process.execPath)].join(delimiter) },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let output = ''
    child.stderr.on('data', (chunk) => { output += chunk })
    child.stdout.on('data', (chunk) => {
      output += chunk
      if (output.includes('Backend Environment Snapshot')) child.kill('SIGKILL')
    })
    await new Promise((done) => child.once('close', done))

    expect(output).toMatch(/- bash -lc true: .*\n {2}timed_out=true/)
  })

  // `ss -t` alone leaves out TIME-WAIT sockets, so the report always said 0.
  it.runIf(process.platform === 'linux')('counts TIME-WAIT sockets', () => {
    writeFileSync(join(scratch, 'ss'), [
      '#!/bin/sh',
      'echo "State Recv-Q Send-Q Local Peer"',
      'echo "ESTAB 0 0 127.0.0.1:1 127.0.0.1:2"',
      'case "$1" in -*a*) echo "TIME-WAIT 0 0 127.0.0.1:3 127.0.0.1:4"; echo "LISTEN 0 0 127.0.0.1:5 0.0.0.0:*" ;; esac',
      '',
    ].join('\n'), { mode: 0o755 })
    const result = spawnSync(process.execPath, [
      '--import', 'tsx', script, '--no-color',
      '--backend-port', '1', '--frontend-port', '1', '--opencode-url', 'http://127.0.0.1:1',
      '--timeout-ms', '200', '--sample-ms', '100', '--trend-ms', '0',
    ], {
      encoding: 'utf8',
      env: { HOME: scratch, LOOPTROOP_CONFIG_DIR: scratch, PATH: [scratch, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) },
    })

    expect(result.stdout).toMatch(/ESTABLISHED: 1\nTIME_WAIT: 1\nCLOSE_WAIT: 0\n/)
  }, 60_000)
})
