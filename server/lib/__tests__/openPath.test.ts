import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeTempDir } from '../../test/tempDir'
import * as containment from '../containedPath'

const { launch } = vi.hoisted(() => ({ launch: vi.fn(async (_program: string, _args: string[], _options: { env: NodeJS.ProcessEnv }) => ({ stdout: '' })) }))
vi.mock('node:child_process', () => ({
  execFile: Object.assign(() => {}, { [Symbol.for('nodejs.util.promisify.custom')]: launch }),
}))
vi.mock('../executablePath', async (importOriginal) => ({
  ...await importOriginal<typeof import('../executablePath')>(),
  resolveTrustedExecutable: (name: string) => ({ path: `/trusted/${name}` }),
}))

import { encodedInvokeItem, revealFolderInExplorer } from '../openPath'

const roots: string[] = []
beforeEach(() => {
  vi.stubEnv('WSL_DISTRO_NAME', '')
  vi.stubEnv('WSL_INTEROP', '')
  vi.spyOn(fs, 'readFile').mockResolvedValue('Linux')
})
function fixture() {
  const root = makeTempDir('looptroop-open-path-')
  roots.push(root)
  const project = join(root, 'project')
  const outside = join(root, 'outside')
  mkdirSync(project)
  mkdirSync(outside)
  return { root, project, outside }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  launch.mockReset()
  launch.mockResolvedValue({ stdout: '' })
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('folder opener containment', () => {
  it('opens attached project folders, worktrees, and the parent of an existing file', async () => {
    const { project } = fixture()
    const worktree = join(project, '.looptroop', 'worktrees', 'ABC-1')
    mkdirSync(worktree, { recursive: true })
    const file = join(worktree, 'note.txt')
    writeFileSync(file, 'hello')
    for (const target of [project, worktree, file]) await revealFolderInExplorer(target, [project])
    expect(launch).toHaveBeenCalled()
    expect(launch.mock.calls.at(-1)?.[1]).toEqual([worktree])
  })

  it('refuses outside paths, traversal, missing paths and NUL before launching', async () => {
    const { project, outside } = fixture()
    for (const target of [outside, `${project}/../outside`, join(project, 'missing'), `${project}\0`, '../outside']) {
      await expect(revealFolderInExplorer(target, [project])).rejects.toThrow()
    }
    expect(launch).not.toHaveBeenCalled()
  })

  it('refuses an escaping directory link and accepts one that stays inside', async () => {
    const { project, outside } = fixture()
    const internal = join(project, 'internal')
    mkdirSync(internal)
    symlinkSync(outside, join(project, 'escape'), 'junction')
    symlinkSync(internal, join(project, 'alias'), 'junction')
    await expect(revealFolderInExplorer(join(project, 'escape'), [project])).rejects.toThrow()
    expect(launch).not.toHaveBeenCalled()
    await revealFolderInExplorer(join(project, 'alias'), [project])
    expect(launch.mock.calls.at(-1)?.[1]).toEqual([internal])
  })

  it('compares the canonical request with every allowed root', async () => {
    const { project, outside } = fixture()
    const alias = join(outside, 'project-alias')
    symlinkSync(project, alias, 'junction')
    await revealFolderInExplorer(alias, [project])
    expect(launch.mock.calls.at(-1)?.[1]).toEqual([project])
  })

  it.each(['removed', 'linked'] as const)('refuses a target %s after containment before inspecting it', async (change) => {
    const { project, outside } = fixture()
    const folder = join(project, 'folder')
    mkdirSync(folder)
    const resolve = containment.resolveContainedPath
    vi.spyOn(containment, 'resolveContainedPath').mockImplementationOnce((...args) => {
      const result = resolve(...args)
      rmSync(folder, { recursive: true })
      if (change === 'linked') symlinkSync(outside, folder, 'junction')
      return result
    })
    await expect(revealFolderInExplorer(folder, [project])).rejects.toBeInstanceOf(containment.ContainedPathError)
    expect(launch).not.toHaveBeenCalled()
  })

  it('encodes spaces, apostrophes and PowerShell metacharacters as literal text', () => {
    const target = "C:\\project folder\\O'Brien’\"; Write-Output injected; #$x"
    const script = Buffer.from(encodedInvokeItem(target), 'base64').toString('utf16le')
    const encoded = Buffer.from(target, 'utf16le').toString('base64')
    expect(script).toBe(`Invoke-Item -LiteralPath ([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encoded}')))`)
    expect(script).not.toContain('Write-Output')
    expect(Buffer.from(encoded, 'base64').toString('utf16le')).toBe(target)
  })

  it.skipIf(process.platform !== 'linux')('rechecks the folder after WSL path translation and before PowerShell', async () => {
    const { project, outside } = fixture()
    const folder = join(project, 'folder')
    mkdirSync(folder)
    vi.stubEnv('WSL_DISTRO_NAME', 'test')
    launch.mockImplementationOnce(async () => {
      rmSync(folder, { recursive: true })
      symlinkSync(outside, folder, 'junction')
      return { stdout: "C:\\project folder\\O'Brien" }
    })
    await expect(revealFolderInExplorer(folder, [project])).rejects.toThrow()
    expect(launch).toHaveBeenCalledTimes(1)
  })

  it.skipIf(process.platform !== 'linux')('reports a removed folder as an invalid path without an Explorer fallback', async () => {
    const { project } = fixture()
    const folder = join(project, 'folder')
    mkdirSync(folder)
    vi.stubEnv('WSL_DISTRO_NAME', 'test')
    launch.mockImplementationOnce(async () => {
      rmSync(folder, { recursive: true })
      return { stdout: 'C:\\project\\folder\n' }
    })
    await expect(revealFolderInExplorer(folder, [project])).rejects.toBeInstanceOf(containment.ContainedPathError)
    expect(launch).toHaveBeenCalledTimes(1)
  })

  it.skipIf(process.platform !== 'linux')('keeps translated trailing spaces in the PowerShell and Explorer arguments', async () => {
    const { project } = fixture()
    vi.stubEnv('WSL_DISTRO_NAME', 'test')
    vi.stubEnv('PSModulePath', 'PowerShell 7 modules')
    const windowsPath = 'C:\\project with trailing space '
    launch.mockResolvedValueOnce({ stdout: `${windowsPath}\n` })
      .mockRejectedValueOnce(new Error('PowerShell unavailable'))
    await revealFolderInExplorer(project, [project])
    expect(launch.mock.calls[0]?.[1]).toEqual(['-w', project])
    expect(launch.mock.calls[1]?.[1]).toContain(encodedInvokeItem(windowsPath))
    expect(launch.mock.calls[1]?.[2].env.PSModulePath).toBeUndefined()
    expect(launch.mock.calls[2]?.[1]).toEqual([windowsPath])
    expect(launch.mock.calls[2]?.[2].env.PSModulePath).toBe('PowerShell 7 modules')
  })

  it.skipIf(process.platform !== 'linux')('accepts the exit code 1 Explorer reports for a folder it opened, but not a failed launch', async () => {
    const { project } = fixture()
    vi.stubEnv('WSL_DISTRO_NAME', 'test')
    const openWith = async (code: number | string) => {
      launch.mockResolvedValueOnce({ stdout: 'C:\\project\n' })
        .mockRejectedValueOnce(new Error('PowerShell unavailable'))
        .mockRejectedValueOnce(Object.assign(new Error(`explorer ${code}`), { code }))
      await revealFolderInExplorer(project, [project])
    }
    await expect(openWith(1)).resolves.toBeUndefined()
    await expect(openWith('ENOENT')).rejects.toThrow('explorer ENOENT')
  })

  it.skipIf(process.platform !== 'linux')('does not launch Explorer with an untranslated POSIX path', async () => {
    const { project } = fixture()
    vi.stubEnv('WSL_DISTRO_NAME', 'test')
    launch.mockRejectedValueOnce(new Error('Translation failed'))
    await expect(revealFolderInExplorer(project, [project])).rejects.toThrow('Translation failed')
    expect(launch).toHaveBeenCalledTimes(1)
  })
})
