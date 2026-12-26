import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeTempDir, removeTempDir } from '../../test/tempDir'
import { LOOPTROOP_OPENCODE_ROUTING_CONFIG } from '../../../shared/openRouterRouting'
import {
  openRouterRoutingModelsWouldChangeConfig,
  registerOpenRouterRoutingModels,
} from '../openRouterRoutingConfig'

const temporaryDirectories: string[] = []

afterEach(() => {
  vi.unstubAllEnvs()
  for (const directory of temporaryDirectories.splice(0)) {
    removeTempDir(directory)
  }
})

describe('registerOpenRouterRoutingModels', () => {
  it('adds selected routing suffixes to the managed OpenCode config without changing base models', () => {
    const directory = makeTempDir('looptroop-routing-config-')
    temporaryDirectories.push(directory)
    const configPath = join(directory, 'opencode.json')
    vi.stubEnv(LOOPTROOP_OPENCODE_ROUTING_CONFIG, configPath)

    expect(openRouterRoutingModelsWouldChangeConfig(['openrouter/deepseek/deepseek-v4-flash:floor'])).toBe(true)
    expect(registerOpenRouterRoutingModels([
      'openrouter/deepseek/deepseek-v4-flash:floor',
      'openrouter/anthropic/claude-sonnet-4:nitro',
      'openrouter/google/gemini-2.5-pro',
      'openai/gpt-5.4',
    ])).toBe(true)
    expect(openRouterRoutingModelsWouldChangeConfig(['openrouter/deepseek/deepseek-v4-flash:floor'])).toBe(false)
    expect(registerOpenRouterRoutingModels(['openrouter/deepseek/deepseek-v4-flash:floor'])).toBe(false)

    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual({
      providers: {
        openrouter: {
          models: {
            'deepseek/deepseek-v4-flash:floor': {},
            'anthropic/claude-sonnet-4:nitro': {},
          },
        },
      },
    })
  })

  it('adds routes to an existing providers map and leaves the rest of the file alone', () => {
    const directory = makeTempDir('looptroop-routing-config-v2-')
    temporaryDirectories.push(directory)
    const configPath = join(directory, 'opencode.json')
    vi.stubEnv(LOOPTROOP_OPENCODE_ROUTING_CONFIG, configPath)
    const original = {
      providers: {
        openrouter: {
          models: { existing: { name: 'existing', options: { temperature: 0.4 } } },
          options: { baseURL: 'https://provider.example' },
        },
      },
      unrelated: { preserve: true },
    }
    writeFileSync(configPath, JSON.stringify(original))

    expect(openRouterRoutingModelsWouldChangeConfig(['openrouter/deepseek/deepseek-v4-flash:floor'])).toBe(true)
    expect(registerOpenRouterRoutingModels([
      'openrouter/deepseek/deepseek-v4-flash:floor',
      'openai/gpt-5.4',
    ])).toBe(true)
    expect(openRouterRoutingModelsWouldChangeConfig(['openrouter/deepseek/deepseek-v4-flash:floor'])).toBe(false)
    expect(registerOpenRouterRoutingModels(['openrouter/deepseek/deepseek-v4-flash:floor'])).toBe(false)

    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual({
      providers: {
        openrouter: {
          models: {
            existing: { name: 'existing', options: { temperature: 0.4 } },
            'deepseek/deepseek-v4-flash:floor': {},
          },
          options: { baseURL: 'https://provider.example' },
        },
      },
      unrelated: { preserve: true },
    })
  })

  it('changes nothing without a managed config or a routing suffix', () => {
    const directory = makeTempDir('looptroop-routing-config-none-')
    temporaryDirectories.push(directory)
    const configPath = join(directory, 'opencode.json')

    vi.stubEnv(LOOPTROOP_OPENCODE_ROUTING_CONFIG, '')
    expect(openRouterRoutingModelsWouldChangeConfig(['openrouter/deepseek/deepseek-v4-flash:floor'])).toBe(false)
    vi.stubEnv(LOOPTROOP_OPENCODE_ROUTING_CONFIG, configPath)
    expect(registerOpenRouterRoutingModels(['openai/gpt-5.4'])).toBe(false)

    expect(existsSync(configPath)).toBe(false)
  })
})
