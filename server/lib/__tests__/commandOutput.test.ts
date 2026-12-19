import { StringDecoder } from 'node:string_decoder'
import { describe, expect, it, vi } from 'vitest'
import { appendBoundedOutput, createBoundedOutputCollector } from '../commandOutput'
import { MAX_COMMAND_OUTPUT_BYTES } from '../constants'

const TRUNCATION_NOTICE = `\n[LoopTroop truncated command output at ${MAX_COMMAND_OUTPUT_BYTES} bytes]`

/** The text kept, with the notice removed if one was appended. */
function keptText(result: string): string {
  return result.endsWith(TRUNCATION_NOTICE) ? result.slice(0, -TRUNCATION_NOTICE.length) : result
}

describe('appendBoundedOutput', () => {
  it('appends without a notice while under the cap', () => {
    expect(appendBoundedOutput('one', ' two')).toBe('one two')
  })

  it('caps ASCII output at the advertised byte count', () => {
    const result = appendBoundedOutput('', 'a'.repeat(MAX_COMMAND_OUTPUT_BYTES + 500))
    expect(result.endsWith(TRUNCATION_NOTICE)).toBe(true)
    expect(Buffer.byteLength(keptText(result), 'utf8')).toBe(MAX_COMMAND_OUTPUT_BYTES)
  })

  it('caps multibyte output on a code-point boundary below the cap', () => {
    // Three bytes per character and the cap is not a multiple of three, so the
    // last whole character ends short of it. Slicing by JavaScript characters
    // against a byte budget kept three times the cap instead.
    const result = appendBoundedOutput('', '文'.repeat(MAX_COMMAND_OUTPUT_BYTES))
    const kept = keptText(result)

    expect(result.endsWith(TRUNCATION_NOTICE)).toBe(true)
    expect(Buffer.byteLength(kept, 'utf8')).toBe(Math.floor(MAX_COMMAND_OUTPUT_BYTES / 3) * 3)
    expect(kept).not.toContain('�')
  })

  it('reports truncation even when the boundary lands short of the cap', () => {
    // One byte of room and a three-byte character: nothing fits, so nothing is
    // appended and the cap is never technically reached. It still dropped
    // output and still has to say so.
    const existing = 'x'.repeat(MAX_COMMAND_OUTPUT_BYTES - 1)
    const result = appendBoundedOutput(existing, '文')

    expect(result.endsWith(TRUNCATION_NOTICE)).toBe(true)
    expect(keptText(result)).toBe(existing)
  })

  it('counts what is already there before deciding how much fits', () => {
    const existing = 'x'.repeat(MAX_COMMAND_OUTPUT_BYTES - 10)
    const result = appendBoundedOutput(existing, 'y'.repeat(100))
    expect(Buffer.byteLength(keptText(result), 'utf8')).toBe(MAX_COMMAND_OUTPUT_BYTES)
  })

  it('reports output dropped after the cap was already reached', () => {
    const full = 'x'.repeat(MAX_COMMAND_OUTPUT_BYTES)
    const result = appendBoundedOutput(full, 'more')

    expect(keptText(result)).toBe(full)
    expect(result.endsWith(TRUNCATION_NOTICE)).toBe(true)
  })

  it('does not stack notices across repeated dropped chunks', () => {
    const full = 'x'.repeat(MAX_COMMAND_OUTPUT_BYTES)
    const once = appendBoundedOutput(full, 'more')

    expect(appendBoundedOutput(once, 'and more')).toBe(once)
  })

  it('says nothing when an empty chunk arrives after the cap', () => {
    const full = 'x'.repeat(MAX_COMMAND_OUTPUT_BYTES)
    expect(appendBoundedOutput(full, '')).toBe(full)
  })
})

describe('createBoundedOutputCollector', () => {
  it('joins string chunks', () => {
    const collector = createBoundedOutputCollector()
    collector.append('one')
    collector.append(' two')
    expect(collector.end()).toBe('one two')
  })

  it('keeps a multibyte character split across two chunks intact', () => {
    // The bytes of 'A文B', cut inside the three-byte character. Decoding each
    // chunk on its own produced 'A���B'.
    const collector = createBoundedOutputCollector()
    collector.append(Buffer.from([0x41, 0xE6]))
    collector.append(Buffer.from([0x96, 0x87, 0x42]))

    expect(collector.end()).toBe('A文B')
  })

  it('keeps a character split across three chunks intact', () => {
    const collector = createBoundedOutputCollector()
    collector.append(Buffer.from([0xE6]))
    collector.append(Buffer.from([0x96]))
    collector.append(Buffer.from([0x87]))

    expect(collector.end()).toBe('文')
  })

  it('renders an incomplete sequence at end of stream rather than dropping it', () => {
    const collector = createBoundedOutputCollector()
    collector.append(Buffer.from([0x41, 0xE6]))

    // The truncated character becomes a replacement character, but the 'A'
    // before it survives — the alternative is losing the whole tail silently.
    const result = collector.end()
    expect(result.startsWith('A')).toBe(true)
    expect(result.length).toBeGreaterThan(1)
  })

  it('is safe to end more than once', () => {
    const collector = createBoundedOutputCollector()
    collector.append('one')
    expect(collector.end()).toBe('one')
    expect(collector.end()).toBe('one')
  })

  it('bounds text appended outside the stream', () => {
    const collector = createBoundedOutputCollector()
    collector.append('x'.repeat(MAX_COMMAND_OUTPUT_BYTES))
    collector.appendText('spawn failed')

    expect(Buffer.byteLength(keptText(collector.end()), 'utf8')).toBe(MAX_COMMAND_OUTPUT_BYTES)
  })

  it('still bounds output that arrives in many chunks', () => {
    const collector = createBoundedOutputCollector()
    for (let index = 0; index < 12; index += 1) {
      collector.append('a'.repeat(100_000))
    }

    const result = collector.end()
    expect(result.endsWith(TRUNCATION_NOTICE)).toBe(true)
    expect(Buffer.byteLength(keptText(result), 'utf8')).toBe(MAX_COMMAND_OUTPUT_BYTES)
  })
})

/**
 * The algorithm from before the collector kept a running byte count, when each
 * append measured everything collected so far. The cap is a parameter so the
 * comparison can also run against a cap small enough to hit every boundary.
 */
function previousAppend(cap: number): (current: string, chunk: string) => string {
  const notice = `\n[LoopTroop truncated command output at ${cap} bytes]`
  const truncateToBytes = (text: string, maxBytes: number) => {
    if (maxBytes <= 0) return { text: '', truncated: text.length > 0 }
    const encoded = new TextEncoder().encode(text)
    if (encoded.length <= maxBytes) return { text, truncated: false }
    return { text: new TextDecoder('utf-8').decode(encoded.subarray(0, maxBytes), { stream: true }), truncated: true }
  }
  return (current, chunk) => {
    const currentBytes = Buffer.byteLength(current, 'utf8')
    if (currentBytes >= cap) {
      if (chunk.length === 0 || current.endsWith(notice)) return current
      return `${current}${notice}`
    }
    const { text: appended, truncated } = truncateToBytes(chunk, cap - currentBytes)
    const next = `${current}${appended}`
    const reachedCap = currentBytes + Buffer.byteLength(appended, 'utf8') >= cap
    return reachedCap || truncated ? `${next}${notice}` : next
  }
}

type Collector = ReturnType<typeof createBoundedOutputCollector>

function previousCollector(cap: number): Collector {
  const append = previousAppend(cap)
  const decoder = new StringDecoder('utf8')
  let text = ''
  let ended = false
  const push = (value: string) => {
    if (value.length > 0) text = append(text, value)
  }
  return {
    append(chunk) {
      push(typeof chunk === 'string' ? chunk : decoder.write(chunk))
    },
    appendText(value) {
      push(value)
    },
    end() {
      if (!ended) {
        ended = true
        push(decoder.end())
      }
      return text
    },
  }
}

/** Seeded, so a failure reproduces. Returns an integer below `limit`. */
function seededRandom(seed: number): (limit: number) => number {
  let state = seed
  return (limit) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0
    return Math.floor((state / 2 ** 32) * limit)
  }
}

// 1-, 2-, 3- and 4-byte characters, plus lone surrogates: a string chunk can
// carry those, and two of them meeting at a join count 4 bytes, not 6.
const PIECES = ['a', 'xyz', '\n', 'é', '文', '😀', '\uD83D', '\uDE00']

function randomText(random: (limit: number) => number, maxRepeat: number): string {
  let text = ''
  const segments = random(7)
  for (let index = 0; index < segments; index += 1) {
    text += PIECES[random(PIECES.length)]!.repeat(1 + random(maxRepeat))
  }
  return text
}

/** Feeds both collectors the same random stream, empty chunks included. */
function expectSameCollection(random: (limit: number) => number, ours: Collector, previous: Collector, steps: number, maxRepeat: number) {
  for (let step = 0; step < steps; step += 1) {
    const text = randomText(random, maxRepeat)
    const operation = random(10)
    if (operation < 5) {
      // Cut at any byte, so data events often end inside a character.
      const bytes = Buffer.from(text)
      const cut = random(bytes.length + 1)
      for (const part of [bytes.subarray(0, cut), bytes.subarray(cut)]) {
        ours.append(part)
        previous.append(part)
      }
    } else if (operation < 7) {
      ours.append(text)
      previous.append(text)
    } else if (operation < 8) {
      ours.appendText(text)
      previous.appendText(text)
    } else if (operation < 9) {
      const unfinished = Buffer.from([0xF0, 0x9F, 0x98].slice(0, 1 + random(3)))
      ours.append(unfinished)
      previous.append(unfinished)
    } else {
      expect(ours.end()).toBe(previous.end())
    }
  }
  expect(ours.end()).toBe(previous.end())
}

describe('the running byte count', () => {
  it.each([1, 2, 3, 4, 5, 7, 64])('collects what re-measuring on every append did, with a %i-byte cap', async (cap) => {
    vi.doMock('../constants', async (importOriginal) => ({
      ...await importOriginal<typeof import('../constants')>(),
      MAX_COMMAND_OUTPUT_BYTES: cap,
    }))
    vi.resetModules()
    try {
      const smallCap = await import('../commandOutput')
      const previous = previousAppend(cap)
      const random = seededRandom(cap)
      for (let trial = 0; trial < 300; trial += 1) {
        expectSameCollection(random, smallCap.createBoundedOutputCollector(), previousCollector(cap), 1 + random(16), 4)

        let current = ''
        for (let step = 0; step < 8; step += 1) {
          const chunk = randomText(random, 4)
          const expected = previous(current, chunk)
          expect(smallCap.appendBoundedOutput(current, chunk)).toBe(expected)
          current = expected
        }
      }
    } finally {
      vi.doUnmock('../constants')
      vi.resetModules()
    }
  })

  it('collects what re-measuring on every append did, across the real cap and past it', () => {
    const random = seededRandom(MAX_COMMAND_OUTPUT_BYTES)
    for (let trial = 0; trial < 3; trial += 1) {
      expectSameCollection(random, createBoundedOutputCollector(), previousCollector(MAX_COMMAND_OUTPUT_BYTES), 40, 20_000)
    }
  })

  it('counts a surrogate pair completed across two string chunks as the 4 bytes it is', () => {
    // Counted as two lone 3-byte halves, the last 2 bytes of room would be lost.
    const collector = createBoundedOutputCollector()
    collector.append(`${'x'.repeat(10)}\uD83D`)
    collector.append('\uDE00')
    collector.append('y'.repeat(MAX_COMMAND_OUTPUT_BYTES - 14))

    const result = collector.end()
    expect(result.endsWith(TRUNCATION_NOTICE)).toBe(true)
    expect(keptText(result)).toBe(`${'x'.repeat(10)}😀${'y'.repeat(MAX_COMMAND_OUTPUT_BYTES - 14)}`)
  })

  it('still reports the cap reached when the halves of such a pair add up to it', () => {
    // Measured apart, 3 + 3 bytes reach the cap, as they always did; the joined pair is 4.
    const collector = createBoundedOutputCollector()
    collector.append(`${'x'.repeat(MAX_COMMAND_OUTPUT_BYTES - 6)}\uD83D`)
    collector.append('\uDE00')
    collector.append('y')

    expect(collector.end()).toBe(`${'x'.repeat(MAX_COMMAND_OUTPUT_BYTES - 6)}😀${TRUNCATION_NOTICE}`)
  })
})
