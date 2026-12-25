import { appendFileSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeTempDir, removeTempDir } from '../../test/tempDir'
import {
  enrichGenericOpenCodeProviderError,
  findOpenCodeLogErrorDetails,
  LOOPTROOP_OPENCODE_LOG_DIR,
  listOpenCodeNativeLogFiles,
  readOpenCodeNativeLogFile,
  readOpenCodeNativeLogs,
  type OpenCodeNativeLogReadStats,
} from '../logDiagnostics'
import { normalizeLogRecord } from '../../../src/context/logUtils'
import { foldHistoricalLogPages } from '../../../src/hooks/useTicketHistoricalLogs'

const tempDirs: string[] = []

function makeLogDir() {
  const dir = makeTempDir('looptroop-opencode-logs-')
  tempDirs.push(dir)
  return dir
}

function writeLog(dir: string, content: string, name = '2026-05-22T151603.log') {
  writeFileSync(join(dir, name), content)
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    removeTempDir(dir)
  }
})

describe('OpenCode log diagnostics', () => {
  it('extracts Kilo low-credit provider details from generic session logs', () => {
    const dir = makeLogDir()
    writeLog(dir, [
      'ERROR 2026-05-22T15:45:45 +166301ms service=llm providerID=kilo modelID=kilo-auto/free session.id=ses-kilo small=false agent=build mode=primary error={"error":{"name":"AI_APICallError","url":"https://api.kilo.ai/api/gateway/chat/completions?api_key=sk-url-secret","requestBodyValues":{"model":"anthropic/claude-haiku-4.5","messages":[{"role":"user","content":"prompt must not leak"}]},"statusCode":402,"isRetryable":false,"data":{"error":{"message":"Add credits to continue, or switch to a free model"}},"responseBody":"{\\"error\\":{\\"title\\":\\"Low Credit Warning!\\",\\"message\\":\\"Add credits to continue, or switch to a free model\\",\\"balance\\":-0.463916,\\"buyCreditsUrl\\":\\"https://app.kilo.ai/profile\\"},\\"error_type\\":\\"usage_limit_exceeded\\"}"}}} stream error',
    ].join('\n'))

    const details = findOpenCodeLogErrorDetails('ses-kilo', { logDirs: [dir] })

    expect(details).toMatchObject({
      name: 'AI_APICallError',
      providerId: 'kilo',
      providerModelId: 'kilo-auto/free',
      requestModel: 'anthropic/claude-haiku-4.5',
      statusCode: 402,
      isRetryable: false,
      responseErrorType: 'usage_limit_exceeded',
      responseErrorTitle: 'Low Credit Warning!',
      responseErrorMessage: 'Add credits to continue, or switch to a free model',
    })
    const serialized = JSON.stringify(details)
    expect(serialized).not.toContain('prompt must not leak')
    expect(serialized).not.toContain('requestBodyValues')
    expect(serialized).not.toContain('sk-url-secret')
    expect(details?.url).toBe('https://api.kilo.ai/api/gateway/chat/completions')
  })

  it('extracts OpenAI deactivated workspace errors', () => {
    const dir = makeLogDir()
    writeLog(dir, 'ERROR 2026-05-22T15:57:47 +3ms service=llm providerID=openai modelID=gpt-5.2 session.id=ses-deactivated small=false agent=build mode=primary error={"error":{"name":"AI_APICallError","url":"https://api.openai.com/v1/responses","statusCode":402,"isRetryable":false,"responseBody":"{\\"detail\\":{\\"code\\":\\"deactivated_workspace\\"}}"}}}')

    expect(findOpenCodeLogErrorDetails('ses-deactivated', { logDirs: [dir] })).toMatchObject({
      providerId: 'openai',
      providerModelId: 'gpt-5.2',
      statusCode: 402,
      isRetryable: false,
      responseErrorMessage: 'deactivated_workspace',
    })
  })

  it('extracts OpenAI usage-limit retry details', () => {
    const dir = makeLogDir()
    writeLog(dir, 'ERROR 2026-05-22T16:45:14 +2847102ms service=llm providerID=openai modelID=gpt-5.2 session.id=ses-limit small=false agent=build mode=primary error={"error":{"name":"AI_APICallError","url":"https://api.openai.com/v1/responses","statusCode":429,"isRetryable":true,"data":{"error":{"message":"The usage limit has been reached","type":"usage_limit_reached"}},"responseBody":"{\\"error\\":{\\"type\\":\\"usage_limit_reached\\",\\"message\\":\\"The usage limit has been reached\\",\\"plan_type\\":\\"team\\"}}"}}}')

    expect(findOpenCodeLogErrorDetails('ses-limit', { logDirs: [dir] })).toMatchObject({
      statusCode: 429,
      isRetryable: true,
      responseErrorType: 'usage_limit_reached',
      responseErrorMessage: 'The usage limit has been reached',
    })
  })

  it('does not use a provider error from a session sharing only an id prefix', () => {
    const dir = makeLogDir()
    writeLog(dir, 'timestamp=2026-09-25T07:46:43.645Z level=ERROR service=llm providerID=openai session.id=ses-123 error={"statusCode":401,"message":"another session expired"}')

    expect(findOpenCodeLogErrorDetails('ses-1', { logDirs: [dir] })).toBeUndefined()
    expect(findOpenCodeLogErrorDetails('ses-123', { logDirs: [dir] })).toMatchObject({ statusCode: 401 })
  })

  it('matches only the unquoted llm service and the exact session field, whatever else the line mentions', () => {
    const dir = makeLogDir()
    const error = 'error={"statusCode":401,"message":"token expired"}'
    writeLog(dir, [
      `service="llm" session.id=ses-quoted-service ${error}`,
      `service=llm session.id="ses-quoted-id" ${error}`,
      `service=session msg="service=llm" session.id=ses-service-in-message ${error}`,
      `service=session service=llm session.id=ses-second-service ${error}`,
      `service=llmx session.id=ses-llmx ${error}`,
      `service=llm msg="retrying session.id=ses-mentioned" session.id=ses-owner ${error}`,
      `msg="a \\"service=llm\\" b" service=llm session.id=ses-escaped ${error}`,
      `service=session session.id=ses-no-llm ${error}`,
      `service=llm ${error} session.id=ses-last-field`,
    ].join('\n'))
    const find = (sessionId: string) => findOpenCodeLogErrorDetails(sessionId, { logDirs: [dir] })

    for (const sessionId of [
      'ses-quoted-service',
      'ses-quoted-id',
      'ses-service-in-message',
      'ses-second-service',
      'ses-llmx',
      'ses-mentioned',
      'ses-no-llm',
      'ses-absent',
    ]) {
      expect(find(sessionId), sessionId).toBeUndefined()
    }
    for (const sessionId of ['"ses-quoted-id"', 'ses-owner', 'ses-escaped', 'ses-last-field']) {
      expect(find(sessionId), sessionId).toMatchObject({ statusCode: 401, message: 'token expired' })
    }
  })

  it('reads the provider failure OpenCode 2.x logs as a session cause', () => {
    const dir = makeLogDir()
    const cause = (message: string, reason: string) => JSON.stringify(
      `AI.Error: ${message}\n    at run (/$bunfs/root/server.js:1:1)\n {\n  [cause]: AI.Error.${reason}: ${message}\n      at run (/$bunfs/root/server.js:1:1)\n}`,
    )
    const line = (fields: string) => `timestamp=2026-12-20T10:00:00.000Z level=ERROR run=0a1b2c3d message="Failed to drain Session" ${fields}`
    writeLog(dir, [
      line(`cause=${cause('Your "team" key expired', 'Authentication')} role=server sessionID=ses_auth`),
      line(`cause=${cause('Provider returned error', 'Provider')} role=server sessionID=ses_generic`),
      line('cause="TypeError: undefined is not a function\\n    at x" role=server sessionID=ses_other_cause'),
      line(`cause=${cause('mentions sessionID=ses_mentioned here', 'Provider')} role=server sessionID=ses_owner`),
      line(`cause=${cause('Slow down', 'RateLimit')} role=server sessionID=ses_warning`).replace('level=ERROR', 'level=WARN'),
    ].join('\n'), 'opencode.log')
    const find = (sessionId: string) => findOpenCodeLogErrorDetails(sessionId, { logDirs: [dir] })

    expect(find('ses_auth')).toMatchObject({ name: 'AI.Error.Authentication', message: 'Your "team" key expired' })
    for (const sessionId of ['ses_generic', 'ses_other_cause', 'ses_mentioned', 'ses_warning', 'ses_aut']) {
      expect(find(sessionId), sessionId).toBeUndefined()
    }
    expect(enrichGenericOpenCodeProviderError('Provider returned error', 'ses_auth', { logDirs: [dir] }))
      .toMatchObject({ source: 'opencode_log', message: 'Your "team" key expired' })
  })

  it('returns a troubleshooting hint when a generic provider error has no matching local log', () => {
    const enrichment = enrichGenericOpenCodeProviderError('Provider returned error', 'ses-missing', {
      logDirs: [join(makeLogDir(), 'missing')],
    })

    expect(enrichment).toMatchObject({
      source: 'troubleshooting_hint',
    })
    expect(enrichment?.message).toContain(LOOPTROOP_OPENCODE_LOG_DIR)
  })

  it('ignores generic-only log lines and oversized logs', () => {
    const dir = makeLogDir()
    writeLog(dir, 'ERROR service=llm providerID=openrouter modelID=openrouter/free session.id=ses-generic error={"error":"Provider returned error"} stream error')
    writeLog(dir, 'ERROR service=llm providerID=openai modelID=gpt-5.2 session.id=ses-oversized error={"error":{"statusCode":429}}', 'large.log')

    expect(findOpenCodeLogErrorDetails('ses-generic', { logDirs: [dir] })).toBeUndefined()
    expect(findOpenCodeLogErrorDetails('ses-oversized', {
      logDirs: [dir],
      maxBytesPerFile: 10,
    })).toBeUndefined()
  })
})

describe('readOpenCodeNativeLogs', () => {
  it('reads a quoted timestamp instead of choking on its quotes', () => {
    const dir = makeLogDir()
    writeLog(dir, 'time="2026-05-22T15:16:03.000Z" level=INFO service=session session.id=ses-1 msg="hello"\n')

    const entries = readOpenCodeNativeLogs(['ses-1'], { logDirs: [dir] })

    expect(entries).toHaveLength(1)
    expect(entries[0]?.timestamp).toBe('2026-05-22T15:16:03.000Z')
  })

  it.each(['2026-09-25T07:46:43.645Z', '"2026-09-25T07:46:43.645Z"'])('reads the OpenCode v2 timestamp field: %s', async (timestamp) => {
    const dir = makeLogDir()
    writeLog(dir, `timestamp=${timestamp} level=ERROR service=llm session.id=ses-v2 message="authentication expired"\n`)

    const immediate = readOpenCodeNativeLogs(['ses-v2'], { logDirs: [dir] })
    const [file] = listOpenCodeNativeLogFiles({ logDirs: [dir] })
    assert(file)
    const indexed = await readOpenCodeNativeLogFile(file, ['ses-v2'])

    for (const entries of [immediate, indexed]) {
      expect(entries).toHaveLength(1)
      expect(entries[0]?.timestamp).toBe('2026-09-25T07:46:43.645Z')
      expect(entries[0]?.content).toContain('authentication expired')
    }
  })

  it('reads the sessionID field OpenCode 2.x writes, without matching another session', async () => {
    const dir = makeLogDir()
    writeLog(dir, [
      'timestamp=2026-12-20T10:00:00.000Z level=INFO run=0a1b2c3d message="sending session generation request" role=server sessionID=ses_new providerID=p modelID=m',
      'timestamp=2026-12-20T10:00:01.000Z level=INFO run=0a1b2c3d message="mentions sessionID=ses_new" role=server sessionID=ses_other',
      'timestamp=2026-12-20T10:00:02.000Z level=INFO run=0a1b2c3d message="listening" role=server',
      'time=2026-12-20T10:00:03.000Z level=INFO session.id=ses_other sessionID=ses_new msg="owned by session.id"',
    ].join('\n'), 'opencode.log')

    const immediate = readOpenCodeNativeLogs(['ses_new'], { logDirs: [dir] })
    const [file] = listOpenCodeNativeLogFiles({ logDirs: [dir] })
    assert(file)
    const indexed = await readOpenCodeNativeLogFile(file, ['ses_new'])
    for (const entries of [immediate, indexed]) {
      expect(entries.map(entry => [entry.sessionId, entry.timestamp, entry.content])).toEqual([
        ['ses_new', '2026-12-20T10:00:00.000Z', '[DEBUG] [INFO] [opencode] sending session generation request'],
      ])
    }
  })

  it('keeps spaces and escaped quotes and backslashes in a quoted native message', () => {
    const dir = makeLogDir()
    const message = 'a spaced "message" with a \\ path'
    writeLog(dir, `timestamp=2026-09-25T07:46:43.645Z level=ERROR service=llm session.id=ses-quoted msg=${JSON.stringify(message)}\n`)

    expect(readOpenCodeNativeLogs(['ses-quoted'], { logDirs: [dir] })[0]?.content)
      .toBe(`[DEBUG] [ERROR] [opencode:llm] ${message}`)
  })

  it('keeps a line whose timestamp cannot be parsed, with no timestamp at all', () => {
    const dir = makeLogDir()
    writeLog(dir, 'time="not-a-date" level=INFO session.id=ses-1 msg="still useful"\n')

    const entries = readOpenCodeNativeLogs(['ses-1'], { logDirs: [dir] })

    expect(entries).toHaveLength(1)
    // Substituting the current time would invent ordering data and float an old
    // event above newer ones in the merged view.
    expect(entries[0]?.timestamp).toBeNull()
    expect(entries[0]?.content).toContain('still useful')
  })

  it('keeps reading the file after a line it cannot use', () => {
    const dir = makeLogDir()
    writeLog(dir, [
      'time="not-a-date" level=INFO session.id=ses-1 msg="first"',
      'time="2026-05-22T15:16:04.000Z" level=INFO session.id=ses-1 msg="second"',
      '',
    ].join('\n'))

    // One unreadable line used to abort the rest of the file, and the merged
    // log channel answered 500.
    expect(readOpenCodeNativeLogs(['ses-1'], { logDirs: [dir] }).map((entry) => entry.content))
      .toEqual([expect.stringContaining('first'), expect.stringContaining('second')])
  })

  it('ignores lines belonging to another session', () => {
    const dir = makeLogDir()
    writeLog(dir, [
      'time="2026-05-22T15:16:03.000Z" session.id=ses-other msg="theirs"',
      'time="2026-05-22T15:16:03.000Z" sessionXid=ses-1 msg="wrong field"',
      'time="2026-05-22T15:16:03.000Z" msg="unrelated session.id=ses-1 text"',
      'time="2026-05-22T15:16:04.000Z" session.id=ses-1 msg="ours"',
      '',
    ].join('\n'))

    expect(readOpenCodeNativeLogs(['ses-1'], { logDirs: [dir] })).toHaveLength(1)
  })

  it('retains the original native line including structured error fields', () => {
    const dir = makeLogDir()
    const line = 'time="2026-05-22T15:16:04.000Z" session.id=ses-1 msg="request failed" error={"statusCode":401,"message":"token expired"}'
    writeLog(dir, `${line}\n`)

    expect(readOpenCodeNativeLogs(['ses-1'], { logDirs: [dir] })[0]?.data.rawLine).toBe(line)
  })

  it.each([
    '{"apiKey":"opaque-native-secret","url":"https://api.example.com/request?api_key=opaque-url-secret","statusCode":401,"message":"login expired"}',
    JSON.stringify('{"apiKey":"opaque-native-secret","url":"https://api.example.com/request?api_key=opaque-url-secret","statusCode":401,"message":"login expired"}'),
  ])('redacts raw native credentials for both readers without changing the source: %s', async (error) => {
    const dir = makeLogDir()
    const line = `timestamp=2026-09-25T07:46:43.645Z level=ERROR service=llm session.id=ses-1 message="request failed" error=${error}`
    writeLog(dir, `${line}\n`)
    const immediate = readOpenCodeNativeLogs(['ses-1'], { logDirs: [dir] })
    const [file] = listOpenCodeNativeLogFiles({ logDirs: [dir] })
    assert(file)
    const indexed = await readOpenCodeNativeLogFile(file, ['ses-1'])

    for (const entries of [immediate, indexed]) {
      expect(entries).toHaveLength(1)
      expect(entries[0]?.data.rawLine).toContain('[redacted]')
      expect(entries[0]?.data.rawLine).toContain('statusCode')
      expect(entries[0]?.data.rawLine).toContain('login expired')
      expect(JSON.stringify(entries)).not.toContain('opaque-native-secret')
      expect(JSON.stringify(entries)).not.toContain('opaque-url-secret')
      expect(entries[0]?.content).toBe('[DEBUG] [ERROR] [opencode:llm] request failed')
      const rawLine = entries[0]?.data.rawLine
      assert(typeof rawLine === 'string')
      const encodedError = rawLine.slice(rawLine.indexOf(' error=') + ' error='.length)
      const parsedError = JSON.parse(encodedError) as unknown
      expect(typeof parsedError === 'string' ? JSON.parse(parsedError) : parsedError).toMatchObject({
        apiKey: '[redacted]', url: 'https://api.example.com/request', statusCode: 401, message: 'login expired',
      })
    }
    expect(readFileSync(join(dir, '2026-05-22T151603.log'), 'utf8')).toBe(`${line}\n`)
  })

  it('complete reads include old and oversized files beyond diagnostic defaults', () => {
    const dir = makeLogDir()
    const now = Date.now() / 1000
    for (let index = 0; index < 11; index += 1) {
      const path = join(dir, `new-${index}.log`)
      writeFileSync(path, `time="2026-05-22T15:16:${String(index).padStart(2, '0')}.000Z" session.id=other msg="new"\n`)
      utimesSync(path, now + index, now + index)
    }
    const oldPath = join(dir, 'old.log')
    writeFileSync(oldPath, 'time="2026-05-22T15:16:00.000Z" session.id=ses-old msg="old history"\n')
    utimesSync(oldPath, now - 102, now - 102)
    const oversizedPath = join(dir, 'oversized.log')
    writeFileSync(oversizedPath, `${'x'.repeat(5 * 1024 * 1024)}\ntime="2026-05-22T15:17:00.000Z" session.id=ses-old msg="large history"\n`)
    utimesSync(oversizedPath, now - 101, now - 101)

    expect(readOpenCodeNativeLogs(['ses-old'], { logDirs: [dir] })).toHaveLength(0)
    const entries = readOpenCodeNativeLogs(['ses-old'], { logDirs: [dir], complete: true })
    expect(entries.map(entry => entry.content)).toEqual([
      expect.stringContaining('large history'),
      expect.stringContaining('old history'),
    ])
  })

  it('serializes stable native identities through the client fold', async () => {
    const dir = makeLogDir()
    writeLog(dir, [
      'time="2026-05-22T15:16:03.000Z" level=INFO session.id=ses-identical msg="same line"',
      'time="2026-05-22T15:16:03.000Z" level=INFO session.id=ses-identical msg="same line"',
    ].join('\n'))
    const [file] = listOpenCodeNativeLogFiles({ logDirs: [dir] })
    const records = await readOpenCodeNativeLogFile(file!, ['ses-identical'])
    expect(records).toHaveLength(2)
    expect(records[0]?.entryId).toMatch(/^native:[a-f0-9]{64}$/)
    expect(records[0]?.entryId).not.toBe(records[1]?.entryId)

    // This is the actual route boundary: nativeIdentity is intentionally
    // private, while the stable enumerable entryId must survive JSON.
    const wireRecords = JSON.parse(JSON.stringify(records)) as Array<Record<string, unknown>>
    const folded = foldHistoricalLogPages([{
      entries: wireRecords.map(record => normalizeLogRecord(record, 'opencode_native')),
      olderCursor: null,
      hasOlder: false,
      totalEntries: null,
      totalTextLines: null,
      modelIds: null,
    }], 'overview')
    expect(folded.entries).toHaveLength(2)
    expect(new Set(folded.entries.map(entry => entry.entryId)).size).toBe(2)
  })

  it('reads only the appended byte range and reports bounded indexing work', async () => {
    const dir = makeLogDir()
    const path = join(dir, 'append.log')
    writeLog(dir, 'time="2026-05-22T15:16:03.000Z" session.id=ses-append msg="first"\n', 'append.log')
    const firstStats = {} as OpenCodeNativeLogReadStats
    await readOpenCodeNativeLogFile(
      listOpenCodeNativeLogFiles({ logDirs: [dir] })[0]!,
      ['ses-append'],
      { stats: firstStats },
    )
    appendFileSync(path, 'time="2026-05-22T15:16:04.000Z" session.id=ses-append msg="second"\n')
    const candidate = listOpenCodeNativeLogFiles({ logDirs: [dir] })[0]!
    const secondStats = {} as OpenCodeNativeLogReadStats
    const appended = await readOpenCodeNativeLogFile(candidate, ['ses-append'], {
      startOffset: firstStats.indexedOffset,
      startLine: firstStats.indexedLines,
      stats: secondStats,
    })

    expect(firstStats.indexedOffset).toBeLessThan(candidate.size)
    expect(secondStats.bytesRead).toBe(candidate.size - firstStats.indexedOffset)
    expect(secondStats.bytesRead).toBeLessThan(candidate.size)
    expect(secondStats.linesRead).toBe(1)
    expect(appended.map(entry => entry.content)).toEqual([expect.stringContaining('second')])
  })

  it('does not read bytes appended after the captured file size', async () => {
    const dir = makeLogDir()
    const first = 'time="2026-05-22T15:16:03.000Z" session.id=ses-bound msg="first"\n'
    const second = 'time="2026-05-22T15:16:04.000Z" session.id=ses-bound msg="second"\n'
    writeLog(dir, first + second, 'bounded.log')
    const candidate = listOpenCodeNativeLogFiles({ logDirs: [dir] })[0]!
    const capturedSize = Buffer.byteLength(first)
    const stats = {} as OpenCodeNativeLogReadStats

    const entries = await readOpenCodeNativeLogFile(candidate, ['ses-bound'], {
      endOffset: capturedSize,
      stats,
    })

    expect(entries.map(entry => entry.content)).toEqual([expect.stringContaining('first')])
    expect(stats.bytesRead).toBe(capturedSize)
    expect(stats.indexedOffset).toBe(capturedSize)
    expect(stats.linesRead).toBe(1)
    expect(stats.indexedHash).toBe(createHash('sha256').update(first).digest('hex'))
  })

  it('hashes complete indexed bytes without including an unterminated tail', async () => {
    const dir = makeLogDir()
    const first = 'time="2026-05-22T15:16:03.000Z" session.id=ses-tail-hash msg="first"\n'
    const tail = 'time="2026-05-22T15:16:04.000Z" session.id=ses-tail-hash msg="partial"'
    writeLog(dir, first + tail, 'tail-hash.log')
    const candidate = listOpenCodeNativeLogFiles({ logDirs: [dir] })[0]!
    const stats = {} as OpenCodeNativeLogReadStats

    await readOpenCodeNativeLogFile(candidate, ['ses-tail-hash'], {
      endOffset: Buffer.byteLength(first + tail),
      stats,
    })

    expect(stats.bytesRead).toBe(Buffer.byteLength(first + tail))
    expect(stats.indexedOffset).toBe(Buffer.byteLength(first))
    expect(stats.indexedHash).toBe(createHash('sha256').update(first).digest('hex'))
    expect(stats.tailHash).toBe(createHash('sha256').update(tail).digest('hex'))
  })

  it('yields while parsing a large complete native file', async () => {
    const dir = makeLogDir()
    writeLog(dir, Array.from({ length: 1_001 }, (_, index) =>
      `time="2026-05-22T15:16:${String(index % 60).padStart(2, '0')}.000Z" session.id=ses-fair msg="row-${index}"`,
    ).join('\n') + '\n', 'fairness.log')
    const immediate = vi.spyOn(globalThis, 'setImmediate')

    const entries = await readOpenCodeNativeLogFile(
      listOpenCodeNativeLogFiles({ logDirs: [dir] })[0]!,
      ['ses-fair'],
    )

    expect(entries).toHaveLength(1_001)
    expect(immediate).toHaveBeenCalledTimes(2)
    immediate.mockRestore()
  })

  it('propagates index callback failures instead of treating them as bad log lines', async () => {
    const dir = makeLogDir()
    writeLog(dir, 'time="2026-05-22T15:16:03.000Z" session.id=ses-index msg="first"\n')
    const candidate = listOpenCodeNativeLogFiles({ logDirs: [dir] })[0]!

    await expect(readOpenCodeNativeLogFile(candidate, ['ses-index'], {
      onEntry: () => { throw new Error('SQLITE_FULL') },
    })).rejects.toThrow('SQLITE_FULL')
  })

  it('propagates a complete candidate metadata error instead of omitting it', () => {
    const dir = makeLogDir()
    symlinkSync(join(dir, 'missing.log'), join(dir, 'broken.log'))
    expect(() => listOpenCodeNativeLogFiles({ logDirs: [dir] })).toThrow()
  })

  it('propagates a complete-reader candidate error instead of caching an empty snapshot', async () => {
    const dir = makeLogDir()
    await expect(readOpenCodeNativeLogFile({ path: join(dir, 'missing.log'), mtimeMs: 0, size: 1 }, ['ses-missing']))
      .rejects.toThrow()
  })
})
