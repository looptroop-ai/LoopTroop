import { OpenCodeHttpAdapter, type OpenCodeAdapter } from './adapter'
import { MockOpenCodeAdapter } from './mockAdapter'
import { getOpenCodeBaseUrl, isOpenCodeMockMode } from './runtimeConfig'

let singleton: OpenCodeAdapter | null = null

export function isMockOpenCodeMode(): boolean {
  return isOpenCodeMockMode()
}

export function getOpenCodeAdapter(): OpenCodeAdapter {
  if (singleton) return singleton
  singleton = isMockOpenCodeMode() ? new MockOpenCodeAdapter() : new OpenCodeHttpAdapter(getOpenCodeBaseUrl())
  return singleton
}

/** Lets a host start a second runtime in-process without inheriting the old base URL. */
export function resetOpenCodeAdapter(): void {
  singleton = null
}

/** Re-resolves the transport without dropping per-session adapter state. */
export function resetOpenCodeAdapterTransport(): void {
  if (singleton instanceof OpenCodeHttpAdapter) singleton.resetTransportForFutureOperations()
}
