import { StringDecoder } from 'node:string_decoder'
import { MAX_COMMAND_OUTPUT_BYTES } from './constants'

const TRUNCATION_NOTICE = `\n[LoopTroop truncated command output at ${MAX_COMMAND_OUTPUT_BYTES} bytes]`
const TRUNCATION_NOTICE_BYTES = Buffer.byteLength(TRUNCATION_NOTICE, 'utf8')

/**
 * Truncates a string to at most `maxBytes` of UTF-8 without splitting a code
 * point.
 *
 * `String.prototype.slice` counts UTF-16 code units, so slicing by a byte
 * budget is only correct for ASCII. A build log carrying box-drawing
 * characters, a CJK path or an emoji could therefore return up to four times
 * the advertised cap — and a naive byte slice would end mid-sequence and
 * produce a replacement character. `TextEncoder`/`TextDecoder` with
 * `stream: true` stops at the last whole code point instead.
 */
function truncateToBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: '', truncated: text.length > 0 }
  const encoded = new TextEncoder().encode(text)
  if (encoded.length <= maxBytes) return { text, truncated: false }
  // `stream: true` makes the decoder hold back a trailing partial sequence
  // rather than emitting U+FFFD for it.
  return {
    text: new TextDecoder('utf-8').decode(encoded.subarray(0, maxBytes), { stream: true }),
    truncated: true,
  }
}

/**
 * Appends already-decoded command output, stopping at the byte cap.
 *
 * Shared by the two command runners, which had near-identical copies of this
 * and the same character-versus-byte bug. ASCII output is unaffected: the cap,
 * the notice text and the point at which it appears are all unchanged.
 *
 * Takes a string, not a Buffer: decoding is the collector's job below, because
 * it needs state this function cannot have.
 */
export function appendBoundedOutput(current: string, chunk: string): string {
  return appendBounded(current, Buffer.byteLength(current, 'utf8'), chunk).text
}

/**
 * `appendBoundedOutput` with the UTF-8 length of `current` passed in and the
 * new length returned, so the collector does not rescan everything it already
 * holds for every chunk — which made a megabyte of small chunks quadratic.
 */
function appendBounded(current: string, currentBytes: number, chunk: string): { text: string; bytes: number } {
  if (currentBytes >= MAX_COMMAND_OUTPUT_BYTES) {
    // Already full. Anything arriving now is dropped, and dropped output has to
    // say so — but only once, so a run of later chunks does not stack notices.
    if (chunk.length === 0 || current.endsWith(TRUNCATION_NOTICE)) return { text: current, bytes: currentBytes }
    return { text: `${current}${TRUNCATION_NOTICE}`, bytes: currentBytes + TRUNCATION_NOTICE_BYTES }
  }

  const remaining = MAX_COMMAND_OUTPUT_BYTES - currentBytes
  const { text: appended, truncated } = truncateToBytes(chunk, remaining)
  const appendedBytes = Buffer.byteLength(appended, 'utf8')
  const next = `${current}${appended}`
  // Lengths add up except where lone surrogates meet at the join and become one
  // 4-byte character; the cap check below has always measured them apart.
  const first = appended.charCodeAt(0)
  // `current` is read only then: indexing a long concatenation flattens all of it.
  const last = first >= 0xDC00 && first <= 0xDFFF ? current.charCodeAt(current.length - 1) : 0
  const joinsPair = last >= 0xD800 && last <= 0xDBFF
  const nextBytes = currentBytes + appendedBytes - (joinsPair ? 2 : 0)

  // Two ways to be at the end: the cap was reached exactly, or a code point
  // boundary stopped us a byte or two short of it. Both dropped output, so both
  // have to say so — reporting only the first is what a byte-exact slice
  // happened to get away with on ASCII.
  const reachedCap = currentBytes + appendedBytes >= MAX_COMMAND_OUTPUT_BYTES
  return reachedCap || truncated
    ? { text: `${next}${TRUNCATION_NOTICE}`, bytes: nextBytes + TRUNCATION_NOTICE_BYTES }
    : { text: next, bytes: nextBytes }
}

export interface BoundedOutputCollector {
  /** Feeds one `data` event. */
  append(chunk: Buffer | string): void
  /** Appends text produced outside the stream, such as a spawn error message. */
  appendText(text: string): void
  /** Flushes the decoder and returns the final text. Safe to call more than once. */
  end(): string
}

/**
 * Collects one stream's output, bounded and correctly decoded.
 *
 * A child process emits bytes, not characters, and a `data` event boundary can
 * land in the middle of a multibyte sequence. Decoding each chunk on its own —
 * which both runners did, and which the caller cannot fix from outside — turns
 * every such character into `U+FFFD`: the bytes of `A文B` arriving as `[41 E6]`
 * and `[96 87 42]` decoded to `A���B`. That corruption happens far below the
 * cap, so no amount of care in the truncation logic addresses it.
 *
 * `StringDecoder` holds the trailing partial sequence back until the bytes that
 * complete it arrive, which is why each stream needs its own collector rather
 * than a shared pure function.
 */
export function createBoundedOutputCollector(): BoundedOutputCollector {
  const decoder = new StringDecoder('utf8')
  let text = ''
  let bytes = 0
  let ended = false

  const push = (value: string) => {
    if (value.length === 0) return
    const next = appendBounded(text, bytes, value)
    text = next.text
    bytes = next.bytes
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
        // Anything still held back is an incomplete sequence at end of stream.
        // `end()` renders it rather than dropping it, so truncated output is
        // visible as such instead of vanishing.
        push(decoder.end())
      }
      return text
    },
  }
}
