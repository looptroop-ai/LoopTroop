import { existsSync, readFileSync } from 'node:fs'
import { LOOPTROOP_OPENCODE_ROUTING_CONFIG, isOpenRouterRoutingModel } from '../../shared/openRouterRouting'
import { safeAtomicWrite } from '../io/atomicWrite'
import { isRecord } from '@shared/typeGuards'

type JsonObject = Record<string, unknown>

function buildRoutingConfigUpdate(modelIds: readonly string[]): { path: string; config: JsonObject } | null {
  const path = process.env[LOOPTROOP_OPENCODE_ROUTING_CONFIG]?.trim()
  const routingModels = Array.from(new Set(modelIds.filter(isOpenRouterRoutingModel)))
  if (!path || routingModels.length === 0) return null

  const config = readConfig(path)
  const providers = isRecord(config.providers) ? config.providers : {}
  const openRouter = isRecord(providers.openrouter) ? providers.openrouter : {}
  const models = isRecord(openRouter.models) ? openRouter.models : {}
  let changed = false

  for (const modelId of routingModels) {
    const openRouterModelId = modelId.slice('openrouter/'.length)
    if (!(openRouterModelId in models)) {
      models[openRouterModelId] = {}
      changed = true
    }
  }

  if (!changed) return null
  return {
    path,
    config: {
      ...config,
      providers: {
        ...providers,
        openrouter: {
          ...openRouter,
          models,
        },
      },
    },
  }
}

export function openRouterRoutingModelsWouldChangeConfig(modelIds: readonly string[]): boolean {
  return buildRoutingConfigUpdate(modelIds) !== null
}

function readConfig(configPath: string): JsonObject {
  if (!existsSync(configPath)) return {}

  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf8'))
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * Adds selected OpenRouter routing IDs to the LoopTroop-owned OpenCode config.
 * OpenCode only accepts a routing suffix after that exact model ID is registered.
 */
export function registerOpenRouterRoutingModels(modelIds: readonly string[]): boolean {
  const update = buildRoutingConfigUpdate(modelIds)
  if (!update) return false
  // Dirname-relative writing is safe here: trusted startup config fixes this path, not model IDs.
  safeAtomicWrite(update.path, `${JSON.stringify(update.config, null, 2)}\n`)
  return true
}
