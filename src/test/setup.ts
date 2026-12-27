import { cleanup } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { ReadableStream } from 'node:stream/web'
import { afterEach, vi } from 'vitest'

// A vm pool's global is the jsdom window, which has no web streams.
if (!('ReadableStream' in globalThis)) Object.assign(globalThis, { ReadableStream })

// jsdom 31.1+ ships matchMedia reporting a 1024x768 screen, so every
// `(min-width: 768px)` query matches. Client fixtures exercise the narrow
// layout and spy on matchMedia where they need desktop, so keep the all-false
// fallback this setup installed when jsdom had no matchMedia.
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  }),
})

// ResizeObserver is not available in jsdom
class ResizeObserverMock {
  observe() {}
  disconnect() {}
  unobserve() {}
}
Object.defineProperty(globalThis, 'ResizeObserver', {
  configurable: true,
  writable: true,
  value: ResizeObserverMock,
})

// scrollIntoView is not available in jsdom
Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
  configurable: true,
  writable: true,
  value: vi.fn(),
})

// scrollTo is not available in jsdom
Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
  configurable: true,
  writable: true,
  value: vi.fn(),
})

let store: Record<string, string> = {}
const storage = {
  getItem: (key: string) => (key in store ? store[key]! : null),
  setItem: (key: string, value: string) => {
    store[key] = value
  },
  removeItem: (key: string) => {
    delete store[key]
  },
  clear: () => {
    store = {}
  },
  key: (index: number) => Object.keys(store)[index] ?? null,
  get length() {
    return Object.keys(store).length
  },
}

Object.defineProperty(window, 'localStorage', {
  configurable: true,
  value: storage,
})
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: storage,
})

afterEach(() => {
  cleanup()
  storage.clear()
  // jsdom keeps sessionStorage for a whole file, and the assistant window's
  // position and the chunk- and recovery-reload guards live there, so one
  // test's state became the next one's starting point. A shuffled run found it.
  window.sessionStorage.clear()
})
