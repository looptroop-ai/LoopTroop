import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createTestRepoManager, resetTestDb } from '../../test/integration'
import { attachProject, deleteAllProjectWorktrees, deleteProject, listProjects, replaceExistingProjectState } from '../projects'

const windows = vi.hoisted(() => ({ heldPath: null as string | null, failures: 0, waits: 0 }))

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  return {
    ...actual,
    rmSync: (path: string, options?: Parameters<typeof actual.rmSync>[1]) => {
      if (path === windows.heldPath && windows.failures > 0) {
        windows.failures -= 1
        throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
      }
      actual.rmSync(path, options)
    },
  }
})
vi.mock('../../io/atomicWrite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../io/atomicWrite')>()
  return {
    ...actual,
    retryWhileWindowsHoldsTheFile: <T>(operation: () => T) => actual.retryWhileWindowsHoldsTheFile(operation, {
      platform: 'win32',
      rename: () => undefined,
      wait: () => { windows.waits += 1 },
    }),
  }
})

const repoManager = createTestRepoManager('project-removal-retry-')

describe('project removal while Windows briefly holds an entry', () => {
  beforeEach(() => {
    resetTestDb()
    windows.waits = 0
  })

  afterAll(() => {
    resetTestDb()
    repoManager.cleanup()
  })

  function attach() {
    const folderPath = repoManager.createRepo()
    const project = attachProject({ folderPath, name: 'Held', shortname: 'HLD' })
    return { project, dataDir: join(project.folderPath, '.looptroop') }
  }

  function hold(path: string) {
    windows.heldPath = path
    windows.failures = 2
  }

  it('deletes the project once the entry is released', () => {
    const { project, dataDir } = attach()
    hold(dataDir)
    expect(deleteProject(project.id)).toBe(true)
    expect(windows.waits).toBe(2)
    expect(existsSync(dataDir)).toBe(false)
    expect(listProjects()).toEqual([])
  })

  it('starts fresh once the entry is released', async () => {
    const { project, dataDir } = attach()
    writeFileSync(join(dataDir, 'old.txt'), 'old')
    hold(dataDir)
    await replaceExistingProjectState({ folderPath: project.folderPath, name: 'Held', shortname: 'HLD' })
    expect(windows.waits).toBe(2)
    expect(existsSync(join(dataDir, 'old.txt'))).toBe(false)
  })

  it('removes a stray worktree-root file once it is released', async () => {
    const { project, dataDir } = attach()
    const stray = join(dataDir, 'worktrees', 'stray.txt')
    mkdirSync(join(dataDir, 'worktrees'), { recursive: true })
    writeFileSync(stray, 'x')
    hold(stray)
    await deleteAllProjectWorktrees(project.folderPath)
    expect(windows.waits).toBe(2)
    expect(existsSync(stray)).toBe(false)
  })
})
