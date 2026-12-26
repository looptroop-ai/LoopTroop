import { describe, expect, it } from 'vitest'
import { parse, relative, resolve } from 'node:path'
import type { OpenCodePermissionRule } from '../types'
import {
  OPENCODE_DISABLED_PERMISSIONS,
  OPENCODE_READ_ONLY_PERMISSIONS,
  SILENT_DEFAULT_PERMISSIONS,
  SILENT_DISABLED_PERMISSIONS,
  SILENT_READ_ONLY_PERMISSIONS,
  isPermissionDeniedByRules,
  resolveOpenCodePermissions,
  toolPolicyMayAskQuestions,
  assistantPermissions,
  type OpenCodeToolPolicy,
} from '../toolPolicy'

const ALL_POLICIES: OpenCodeToolPolicy[] = ['default', 'disabled', 'read_only', 'execution_setup_online']

function questionRules(rules: readonly OpenCodePermissionRule[] | undefined): OpenCodePermissionRule[] {
  return (rules ?? []).filter((rule) => rule.permission === 'question')
}

describe('resolveOpenCodePermissions', () => {
  it('confines assistant reads while denying writes, other tools, and external directories', () => {
    const directory = resolve('assistant-policy-test')
    const rules = assistantPermissions(directory)
    const rootRelativeEvidence = relative(parse(directory).root, resolve(directory, 'evidence')).replaceAll('\\', '/')
    const rootRelativeFile = `${rootRelativeEvidence}/manifest.json`
    expect(isPermissionDeniedByRules(rules, 'read', ['evidence/tickets/ticket.json'])).toBe(false)
    expect(isPermissionDeniedByRules(rules, 'read', [`${directory.replaceAll('\\', '/')}/evidence/manifest.json`])).toBe(false)
    expect(isPermissionDeniedByRules(rules, 'read', [rootRelativeFile])).toBe(false)
    expect(isPermissionDeniedByRules(rules, 'read', [resolve('outside/private.txt')])).toBe(true)
    expect(isPermissionDeniedByRules(rules, 'glob', ['evidence/**/*.md'])).toBe(false)
    expect(isPermissionDeniedByRules(rules, 'glob', ['**/*.md'])).toBe(true)
    expect(isPermissionDeniedByRules(rules, 'glob', [`${rootRelativeEvidence}/**/*.md`])).toBe(false)
    expect(isPermissionDeniedByRules(rules, 'grep', ['frontend'])).toBe(true)
    expect(isPermissionDeniedByRules(rules, 'external_directory', [resolve('outside')])).toBe(true)
    for (const tool of ['external_directory', 'shell', 'edit', 'subagent', 'question', 'webfetch']) {
      expect(isPermissionDeniedByRules(rules, tool, ['*'])).toBe(true)
    }
  })

  it('allows evidence paths relative to any enclosing worktree', () => {
    const worktree = resolve('nested-config-repo')
    const directory = resolve(worktree, '.config/looptroop/assistant/session-1')
    const rules = assistantPermissions(directory)
    const evidenceFile = relative(worktree, resolve(directory, 'evidence/manifest.json')).replaceAll('\\', '/')
    const evidenceGlob = relative(worktree, resolve(directory, 'evidence/**/*.json')).replaceAll('\\', '/')
    const otherSessionFile = relative(worktree, resolve(worktree, '.config/looptroop/assistant/session-2/evidence/manifest.json')).replaceAll('\\', '/')

    expect(isPermissionDeniedByRules(rules, 'read', [evidenceFile])).toBe(false)
    expect(isPermissionDeniedByRules(rules, 'read', [otherSessionFile])).toBe(true)
    expect(isPermissionDeniedByRules(rules, 'glob', [evidenceGlob])).toBe(false)
    expect(isPermissionDeniedByRules(rules, 'glob', [evidenceGlob.replace('session-1', 'session-2')])).toBe(true)
  })

  it('states the question rule exactly once, whatever the policy said', () => {
    for (const policy of ALL_POLICIES) {
      for (const questionsAllowed of [true, false]) {
        const rules = resolveOpenCodePermissions(policy, questionsAllowed)
        expect(questionRules(rules as OpenCodePermissionRule[])).toHaveLength(1)
      }
    }
  })

  it('denies by default, so a call site that forgets to opt in stays unattended', () => {
    for (const policy of ALL_POLICIES) {
      const rules = resolveOpenCodePermissions(policy) as OpenCodePermissionRule[]
      expect(questionRules(rules)[0]?.action).toBe('deny')
    }
  })

  it('lets the setting override the policies that hard-denied questions', () => {
    // `read_only` carries `question: false` in its table. Before this it was why
    // most steps could never ask, whatever the operator had configured.
    expect(questionRules(OPENCODE_READ_ONLY_PERMISSIONS as OpenCodePermissionRule[])[0]?.action).toBe('deny')
    const allowed = resolveOpenCodePermissions('read_only', true) as OpenCodePermissionRule[]
    expect(questionRules(allowed)[0]?.action).toBe('allow')
  })

  it('never lets a no-tool step ask', () => {
    // `disabled` means the step only reformats text it was handed. It has
    // nothing to investigate, so it has nothing to ask about.
    const allowed = resolveOpenCodePermissions('disabled', true) as OpenCodePermissionRule[]
    expect(questionRules(allowed)[0]?.action).toBe('deny')
    expect(toolPolicyMayAskQuestions('disabled')).toBe(false)
    expect(toolPolicyMayAskQuestions('default')).toBe(true)
  })

  it('leaves every other permission in the policy untouched', () => {
    const base = (OPENCODE_DISABLED_PERMISSIONS as OpenCodePermissionRule[])
      .filter((rule) => rule.permission !== 'question')
    const resolved = (resolveOpenCodePermissions('disabled') as OpenCodePermissionRule[])
      .filter((rule) => rule.permission !== 'question')
    expect(resolved).toEqual(base)
  })

  it('reports what the rules deny, so auto-approval cannot overturn them', () => {
    const silent = resolveOpenCodePermissions('default') as OpenCodePermissionRule[]
    const asking = resolveOpenCodePermissions('default', true) as OpenCodePermissionRule[]
    expect(isPermissionDeniedByRules(silent, 'question')).toBe(true)
    expect(isPermissionDeniedByRules(asking, 'question')).toBe(false)
  })

  it('reports a policy override rather than the base table it overrides', () => {
    // `external_directory` is allowed outright by the base allow-all table and
    // then denied by the disabled policy. Reading the *first* matching rule
    // returned the base allow, so auto-approval would have said yes to a tool the
    // policy had turned off — the same hole `question` had.
    expect(isPermissionDeniedByRules(SILENT_DISABLED_PERMISSIONS, 'external_directory')).toBe(true)
    expect(isPermissionDeniedByRules(SILENT_READ_ONLY_PERMISSIONS, 'external_directory')).toBe(false)
    expect(isPermissionDeniedByRules(SILENT_DEFAULT_PERMISSIONS, 'external_directory')).toBe(false)
  })

  it('allows external file access while preserving each step\'s tool policy', () => {
    for (const policy of ['default', 'execution_setup_online', 'read_only'] as const) {
      const rules = resolveOpenCodePermissions(policy)
      expect(isPermissionDeniedByRules(rules, 'external_directory', ['/outside/project'])).toBe(false)
      expect(isPermissionDeniedByRules(rules, 'read', ['/outside/project/settings.json'])).toBe(false)
      for (const permission of ['edit', 'shell']) {
        expect(isPermissionDeniedByRules(rules, permission, ['/outside/project/settings.json'])).toBe(policy === 'read_only')
      }
    }
    expect(isPermissionDeniedByRules(SILENT_DISABLED_PERMISSIONS, 'external_directory')).toBe(true)
  })

  it('uses the last matching specific or wildcard rule', () => {
    const specificAllowLast: OpenCodePermissionRule[] = [
      { permission: '*', pattern: '*', action: 'deny' },
      { permission: 'read', pattern: '*', action: 'allow' },
    ]
    const wildcardDenyLast: OpenCodePermissionRule[] = [
      { permission: 'read', pattern: '*', action: 'allow' },
      { permission: '*', pattern: '*', action: 'deny' },
    ]
    expect(isPermissionDeniedByRules(specificAllowLast, 'read')).toBe(false)
    expect(isPermissionDeniedByRules(specificAllowLast, 'shell')).toBe(true)
    expect(isPermissionDeniedByRules(wildcardDenyLast, 'read')).toBe(true)
    expect(isPermissionDeniedByRules(undefined, 'shell')).toBe(false)
    expect(isPermissionDeniedByRules(specificAllowLast, undefined)).toBe(false)
  })

  it('matches policy rules against the requested resources', () => {
    const rules: OpenCodePermissionRule[] = [
      { permission: '*', pattern: '*', action: 'allow' },
      { permission: 'shell', pattern: 'git push *', action: 'deny' },
      { permission: 'edit', pattern: 'src/**', action: 'deny' },
    ]
    expect(isPermissionDeniedByRules(rules, 'shell', ['git push origin main'])).toBe(true)
    expect(isPermissionDeniedByRules(rules, 'shell', ['git push origin\nmain'])).toBe(true)
    expect(isPermissionDeniedByRules(rules, 'shell', ['git status --short'])).toBe(false)
    expect(isPermissionDeniedByRules(rules, 'edit', ['/worktree/src/app.ts'], '/worktree')).toBe(true)
    expect(isPermissionDeniedByRules(rules, 'edit', ['/worktree/docs/app.ts'], '/worktree')).toBe(false)
  })

  it('treats regex punctuation in permission patterns as literal glob text', () => {
    const rules: OpenCodePermissionRule[] = [
      { permission: 'shell', pattern: 'tool.+(arg)[x] *', action: 'deny' },
    ]
    expect(isPermissionDeniedByRules(rules, 'shell', ['tool.+(arg)[x] value'])).toBe(true)
    expect(isPermissionDeniedByRules(rules, 'shell', ['toolZZargx value'])).toBe(false)
  })

  it('asks for shell and edits only on guarded permissive workflows', () => {
    for (const policy of ['default', 'execution_setup_online'] as const) {
      const rules = resolveOpenCodePermissions(policy, false, true) as OpenCodePermissionRule[]
      for (const permission of ['shell', 'edit']) {
        expect(rules.findLast((rule) => rule.permission === permission)?.action).toBe('ask')
      }
    }
    for (const policy of ['disabled', 'read_only'] as const) {
      const rules = resolveOpenCodePermissions(policy, false, true) as OpenCodePermissionRule[]
      expect(rules.some((rule) => rule.permission === 'shell' && rule.action === 'ask')).toBe(false)
      expect(rules.some((rule) => rule.permission === 'edit' && rule.action === 'ask')).toBe(false)
      for (const permission of ['shell', 'edit']) {
        expect(isPermissionDeniedByRules(rules, permission, ['/worktree/file.ts'], '/worktree')).toBe(true)
      }
    }
    expect(resolveOpenCodePermissions('default', false, true)).not.toBe(resolveOpenCodePermissions('default'))
  })

  it('returns the same frozen array for repeated calls', () => {
    expect(resolveOpenCodePermissions('default', true)).toBe(resolveOpenCodePermissions('default', true))
    expect(resolveOpenCodePermissions('default', true)).not.toBe(resolveOpenCodePermissions('default', false))
  })
})
