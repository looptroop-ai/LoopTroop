import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { access, constants, readdir, stat } from 'fs/promises'
import { dirname, resolve as resolvePath } from 'path'
import { homedir } from 'os'

import {
  attachExistingProject,
  attachProject,
  clearExistingProjectTickets,
  deleteProject,
  deleteProjectWorktrees,
  findProjectIdentityConflicts,
  getAttachedProjectByRoot,
  getProjectWorktreesSize,
  type ExistingProjectMetadata,
  type ProjectIdentityConflict,
  ProjectIdentityConflictError,
  getProjectById,
  getProjectRootById,
  listProjectTickets,
  listProjects,
  resolveProjectState,
  replaceExistingProjectState,
  updateProject,
} from '../storage/projects'
import { getGitHubRepoWriteAccess, parseGitHubRemoteUrl, type GitHubRepoWriteAccess } from '../git/github'
import { logSafe } from '../lib/logSafe'
import { buildRuntimeStatus } from '../runtime'
import { normalizeFolderPath } from '../storage/paths'
import { buildWslProjectMountedDriveWarning, isWslWindowsMountPath } from '../../shared/wslPerformance'
import { aiQuestionWindowOverrideSchema, gitHookPolicySchema, ignoreModeSchema } from '../lib/settingSchemas'
import { getErrorMessage } from '@shared/typeGuards'
import { runGit } from '../git/runCommand'
import { ContainedPathError } from '../lib/containedPath'

const projectRouter = new Hono()

const perProjectOverrides = {
  gitHookPolicy: gitHookPolicySchema.optional(),
  manualQaOverride: z.boolean().optional(),
  // Nullable: null is how an override is cleared back to inheriting the profile.
  aiQuestionsOverride: z.boolean().nullable().optional(),
  aiQuestionWindowOverride: aiQuestionWindowOverrideSchema,
  unattendedOverride: z.boolean().nullable().optional(),
  fastTrackOverride: z.boolean().nullable().optional(),
  fastTrackInterviewOverride: z.boolean().nullable().optional(),
  councilMembers: z.string().optional(),
  maxIterations: z.number().int().min(0).max(20).optional(),
  perIterationTimeout: z.number().int().nonnegative().optional(),
  executionSetupTimeout: z.number().int().nonnegative().optional(),
  councilResponseTimeout: z.number().int().positive().optional(),
  minCouncilQuorum: z.number().int().min(1).max(6).optional(),
  interviewQuestions: z.number().int().min(0).max(50).optional(),
}

const createProjectSchema = z.object({
  name: z.string().min(1).max(100),
  shortname: z.string().min(3).max(5).regex(/^[A-Z0-9]+$/, 'Shortname must be 3-5 uppercase letters or numbers'),
  icon: z.string().optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  folderPath: z.string().min(1),
  profileId: z.number().int().positive().optional(),
  existingStateAction: z.enum(['restore', 'clear_tickets', 'start_fresh']).optional(),
  ignoreMode: ignoreModeSchema.optional(),
  ...perProjectOverrides,
})

const updateProjectSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  icon: z.string().optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  ...perProjectOverrides,
})

interface GitRepoInfo {
  isGit: boolean
  repoRoot?: string
  isRepoRoot?: boolean
  hasGitHubOrigin?: boolean
  githubRepoSlug?: string | null
  githubOriginWriteAccess?: GitHubRepoWriteAccess['status']
  githubViewerPermission?: string | null
  githubWriteWarning?: string
  hasLoopTroopState?: boolean
  existingProject?: ExistingProjectMetadata | null
  alreadyAttached?: boolean
  attachedProject?: {
    id: number
    name: string
    shortname: string
    folderPath: string
  }
}

async function existsAsync(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Both discovery probes run on the attach request path, so they use the async
 * runner with a short budget of their own rather than the 30s default: they are
 * local reads that should answer immediately, and a folder whose gitdir sits on
 * an unresponsive mount used to hang the request with no timeout at all.
 */
const REPO_DISCOVERY_TIMEOUT_MS = 5_000

async function resolveGitRepoRootAsync(folderPath: string): Promise<string | null> {
  const normalized = normalizeFolderPath(folderPath)
  if (!(await existsAsync(normalized))) return null

  const result = await runGit(normalized, ['rev-parse', '--show-toplevel'], {
    timeoutMs: REPO_DISCOVERY_TIMEOUT_MS,
    log: false,
    trimOutput: false,
  })
  if (!result.ok || !result.stdout) return null
  let output = result.stdout
  if (output.endsWith('\n')) output = output.slice(0, -1)
  if (process.platform === 'win32' && output.endsWith('\r')) output = output.slice(0, -1)
  return normalizeFolderPath(output)
}

async function readOriginRemoteUrlAsync(repoRoot: string): Promise<string | null> {
  try {
    const result = await runGit(repoRoot, ['remote', 'get-url', 'origin'], {
      timeoutMs: REPO_DISCOVERY_TIMEOUT_MS,
      log: false,
    })
    return result.ok ? result.stdout || null : null
  } catch {
    return null
  }
}

async function getGitRepoInfo(folderPath: string): Promise<GitRepoInfo> {
  const resolved = normalizeFolderPath(folderPath)
  if (!(await existsAsync(resolved))) {
    // POSIX permits control bytes, including newlines, in a filename. Keep a
    // diagnostic path readable without allowing one path to forge log records.
    console.warn(`[getGitRepoInfo] Path does not exist: ${logSafe(JSON.stringify(resolved))} (original: ${logSafe(JSON.stringify(folderPath))})`)
    return { isGit: false }
  }

  const repoRoot = await resolveGitRepoRootAsync(resolved)
  if (!repoRoot) return { isGit: false }
  const githubRepo = parseGitHubRemoteUrl(await readOriginRemoteUrlAsync(repoRoot))
  const writeAccess = githubRepo ? await getGitHubRepoWriteAccess(repoRoot) : null

  const state = resolveProjectState(repoRoot)
  const attachedProject = getAttachedProjectByRoot(repoRoot)
  const alreadyAttached = findProjectIdentityConflicts({ folderPath: repoRoot })
    .some((conflict) => conflict.kind === 'folder')
  return {
    isGit: true,
    repoRoot,
    isRepoRoot: repoRoot === resolved,
    hasGitHubOrigin: githubRepo !== null,
    githubRepoSlug: githubRepo?.slug ?? null,
    githubOriginWriteAccess: writeAccess?.status,
    githubViewerPermission: writeAccess?.permission ?? null,
    ...(githubRepo && writeAccess?.status === 'read_only'
      ? {
          githubWriteWarning: `The active GitHub CLI account has ${writeAccess.permission} access to ${githubRepo.slug}, which does not include branch write access. You can attach this project, but LoopTroop's bead pushes may fail unless origin uses writable credentials. Configure a writable fork or repository as origin before starting tickets.`,
        }
      : {}),
    hasLoopTroopState: state.exists,
    existingProject: state.existingProject,
    alreadyAttached,
    ...(attachedProject
      ? {
          attachedProject: {
            id: attachedProject.id,
            name: attachedProject.name,
            shortname: attachedProject.shortname,
            folderPath: attachedProject.folderPath,
          },
        }
      : {}),
  }
}

function describeProjectConflict(conflict: ProjectIdentityConflict): string {
  const projectLabel = conflict.projectName
    ? `"${conflict.projectName}"`
    : `project #${conflict.projectId}`

  if (conflict.kind === 'folder') {
    return `This directory is already attached as ${projectLabel}.`
  }
  if (conflict.kind === 'name') {
    return `The project name is already used by ${projectLabel}.`
  }
  return `The short name is already used by ${projectLabel}.`
}

function projectConflictResponse(c: Context, conflicts: ProjectIdentityConflict[]) {
  const hasFolderConflict = conflicts.some((conflict) => conflict.kind === 'folder')
  const message = conflicts.map(describeProjectConflict).join(' ')
  return c.json({
    error: hasFolderConflict ? 'Project already added' : 'Project name or short name already in use',
    code: hasFolderConflict ? 'PROJECT_ALREADY_ATTACHED' : 'PROJECT_IDENTITY_CONFLICT',
    message,
    conflicts,
  }, 409)
}

function getProjectPerformanceWarning(folderPath: string): string | null {
  const runtime = buildRuntimeStatus()
  const resolved = normalizeFolderPath(folderPath)
  if (!runtime.isWsl || !isWslWindowsMountPath(resolved)) return null
  return buildWslProjectMountedDriveWarning(resolved)
}

projectRouter.get('/projects/check-git', async (c) => {
  const rawPath = c.req.query('path')
  if (!rawPath) return c.json({ isGit: false, status: 'none', message: 'No path provided' })

  let folderPath: string
  try {
    folderPath = normalizeFolderPath(rawPath)
  } catch (error) {
    if (!(error instanceof ContainedPathError)) throw error
    return c.json({ isGit: false, status: 'invalid', message: error.message })
  }
  const performanceWarning = getProjectPerformanceWarning(folderPath)
  const warningPayload = performanceWarning ? { performanceWarning } : {}
  if (!(await existsAsync(folderPath))) {
    return c.json({
      isGit: false,
      status: 'invalid',
      message: `Folder does not exist: ${folderPath}`,
      ...warningPayload,
    })
  }

  const gitInfo = await getGitRepoInfo(folderPath)
  if (gitInfo.isGit) {
    if (!gitInfo.hasGitHubOrigin) {
      return c.json({
        isGit: true,
        status: 'invalid',
        scope: gitInfo.isRepoRoot ? 'root' : 'subfolder',
        repoRoot: gitInfo.repoRoot,
        hasLoopTroopState: gitInfo.hasLoopTroopState ?? false,
        existingProject: gitInfo.existingProject ?? null,
        alreadyAttached: gitInfo.alreadyAttached ?? false,
        attachedProject: gitInfo.attachedProject ?? null,
        message: 'Git repository found, but origin must resolve to github.com.',
        ...warningPayload,
      })
    }

    return c.json({
      isGit: true,
      status: 'valid',
      scope: gitInfo.isRepoRoot ? 'root' : 'subfolder',
      repoRoot: gitInfo.repoRoot,
      githubRepoSlug: gitInfo.githubRepoSlug ?? null,
      githubOriginWriteAccess: gitInfo.githubOriginWriteAccess ?? 'unknown',
      githubViewerPermission: gitInfo.githubViewerPermission ?? null,
      ...(gitInfo.githubWriteWarning ? { githubWriteWarning: gitInfo.githubWriteWarning } : {}),
      hasLoopTroopState: gitInfo.hasLoopTroopState ?? false,
      existingProject: gitInfo.existingProject ?? null,
      alreadyAttached: gitInfo.alreadyAttached ?? false,
      attachedProject: gitInfo.attachedProject ?? null,
      message: gitInfo.alreadyAttached
        ? `Project already added${gitInfo.attachedProject ? ` as "${gitInfo.attachedProject.name}"` : ''}`
        : gitInfo.isRepoRoot
          ? (gitInfo.hasLoopTroopState ? 'Existing LoopTroop project found at repository root' : 'Git repository root selected')
          : `Subfolder inside Git repository (root: ${gitInfo.repoRoot})`,
      ...warningPayload,
    })
  }

  return c.json({
    isGit: false,
    status: 'invalid',
    message: 'Folder is not a git repository',
    ...warningPayload,
  })
})

projectRouter.get('/projects/ls', async (c) => {
  const rawPath = c.req.query('path')
  let targetPath: string
  try {
    targetPath = normalizeFolderPath(rawPath || homedir())
  } catch (error) {
    if (!(error instanceof ContainedPathError)) throw error
    return c.json({ error: error.message }, 400)
  }

  if (!(await existsAsync(targetPath))) {
    return c.json({ error: `Path does not exist: ${targetPath}` }, 400)
  }

  try {
    const entries = await readdir(targetPath)
    const dirsWithNull = await Promise.all(
      entries.map(async (name) => {
        try {
          const full = resolvePath(targetPath, name)
          const s = await stat(full)
          return s.isDirectory() ? { name, path: full } : null
        } catch {
          return null
        }
      })
    )
    const dirs = dirsWithNull
      .filter((d): d is { name: string; path: string } => d !== null)
      .sort((a, b) => a.name.localeCompare(b.name))

    const parent = dirname(targetPath)
    return c.json({
      currentPath: targetPath,
      parentPath: parent === targetPath ? null : parent,
      dirs,
    })
  } catch {
    return c.json({ error: `Cannot read directory: ${targetPath}` }, 400)
  }
})

projectRouter.get('/projects', (c) => {
  return c.json(listProjects())
})

projectRouter.get('/projects/:id', (c) => {
  const id = Number(c.req.param('id'))
  if (Number.isNaN(id)) return c.json({ error: 'Invalid project ID' }, 400)
  const project = getProjectById(id)
  if (!project) return c.json({ error: 'Project not found' }, 404)
  return c.json(project)
})

projectRouter.post('/projects', async (c) => {
  const body = await c.req.json().catch(() => null)
  const parsed = createProjectSchema.safeParse(body)
  if (!parsed.success) {
    const fieldErrors = parsed.error.flatten().fieldErrors
    const message = Object.entries(fieldErrors)
      .map(([field, errors]) => `${field}: ${(errors as string[]).join(', ')}`)
      .join('; ')
    return c.json({ error: 'Invalid input', details: parsed.error.flatten(), message }, 400)
  }

  const repoRoot = await resolveGitRepoRootAsync(parsed.data.folderPath)
  if (process.env.NODE_ENV !== 'test' && !repoRoot) {
    return c.json({
      error: 'Folder is not a git repository',
      details: `No git repository found at: ${parsed.data.folderPath}. Please initialize the repository with 'git init' first.`,
    }, 400)
  }

  const projectRootPath = repoRoot ?? parsed.data.folderPath
  const conflicts = findProjectIdentityConflicts({
    folderPath: projectRootPath,
    name: parsed.data.name,
    shortname: parsed.data.shortname,
  })
  if (conflicts.length > 0) {
    return projectConflictResponse(c, conflicts)
  }

  const githubRepo = repoRoot ? parseGitHubRemoteUrl(await readOriginRemoteUrlAsync(repoRoot)) : null
  if (!githubRepo) {
    return c.json({
      error: 'GitHub origin remote is required',
      details: 'LoopTroop requires an origin remote that resolves to github.com before attaching a project.',
    }, 400)
  }

  const projectState = resolveProjectState(projectRootPath)
  try {
    const action = parsed.data.existingStateAction ?? 'restore'
    const input = { ...parsed.data, folderPath: projectRootPath }
    const result = projectState.exists
      ? action === 'clear_tickets'
        ? await clearExistingProjectTickets(input)
        : action === 'start_fresh'
          ? await replaceExistingProjectState(input)
          : attachExistingProject(input)
      : attachProject(input)
    return c.json(result, 201)
  } catch (err) {
    if (err instanceof ProjectIdentityConflictError) {
      return projectConflictResponse(c, err.conflicts)
    }
    return c.json({ error: 'Failed to attach project', details: getErrorMessage(err) }, 500)
  }
})

projectRouter.patch('/projects/:id', async (c) => {
  const id = Number(c.req.param('id'))
  if (Number.isNaN(id)) return c.json({ error: 'Invalid project ID' }, 400)
  const body = await c.req.json().catch(() => null)
  const parsed = updateProjectSchema.safeParse(body)
  if (!parsed.success) {
    return c.json({ error: 'Invalid input', details: parsed.error.flatten() }, 400)
  }

  try {
    const result = updateProject(id, parsed.data)
    if (!result) return c.json({ error: 'Project not found' }, 404)
    return c.json(result)
  } catch (err) {
    if (err instanceof ProjectIdentityConflictError) {
      return projectConflictResponse(c, err.conflicts)
    }
    throw err
  }
})

projectRouter.get('/projects/:id/worktrees/size', async (c) => {
  const id = Number(c.req.param('id'))
  if (Number.isNaN(id)) return c.json({ error: 'Invalid project ID' }, 400)
  const projectRoot = getProjectRootById(id)
  if (!projectRoot) return c.json({ error: 'Project not found' }, 404)

  const bytes = await getProjectWorktreesSize(projectRoot)
  return c.json({ bytes })
})

projectRouter.delete('/projects/:id/worktrees', async (c) => {
  const id = Number(c.req.param('id'))
  if (Number.isNaN(id)) return c.json({ error: 'Invalid project ID' }, 400)
  const projectRoot = getProjectRootById(id)
  if (!projectRoot) return c.json({ error: 'Project not found' }, 404)

  try {
    const result = await deleteProjectWorktrees(projectRoot)
    return c.json({ success: true, ...result })
  } catch (err) {
    return c.json({ error: 'Failed to delete worktrees', details: getErrorMessage(err) }, 500)
  }
})

projectRouter.delete('/projects/:id', (c) => {
  const id = Number(c.req.param('id'))
  if (Number.isNaN(id)) return c.json({ error: 'Invalid project ID' }, 400)
  const projectRoot = getProjectRootById(id)
  if (!projectRoot) return c.json({ error: 'Project not found' }, 404)

  const projectTickets = listProjectTickets(id)
  const allowedStatuses = ['DRAFT', 'COMPLETED', 'CANCELED']
  const hasInProgress = projectTickets.some(ticket => !allowedStatuses.includes(ticket.status))
  if (hasInProgress) {
    return c.json({ error: 'Cannot delete project. Some tickets are still in progress. Move all tickets to Done or cancel them first.' }, 409)
  }

  try {
    deleteProject(id)
    return c.json({ success: true, projectRoot })
  } catch (err) {
    return c.json({ error: 'Failed to delete project', details: getErrorMessage(err) }, 500)
  }
})

export { projectRouter }
