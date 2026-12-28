import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import type { GitHookPolicy } from '@/lib/executionSetupPlan'
import { normalizeGitHookPolicySetting } from '@/lib/gitHookPolicySetting'
import { DEFAULT_IGNORE_MODE, normalizeIgnoreMode, type IgnoreMode } from '@shared/ignoreMode'
import { DEFAULT_GIT_HOOK_POLICY } from '@shared/gitHookPolicy'
import { throwIfNotOk } from '@/lib/fetchError'

interface Profile {
  id: number
  mainImplementer: string | null
  mainImplementerVariant: string | null
  chatModel: string | null
  chatModelVariant: string | null
  saveChatSessions: boolean
  councilMembers: string | null
  councilMemberVariants: string | null
  minCouncilQuorum: number
  perIterationTimeout: number
  executionSetupTimeout: number
  councilResponseTimeout: number
  interviewQuestions: number
  coverageFollowUpBudgetPercent: number
  maxCoveragePasses: number
  maxPrdCoveragePasses: number
  maxBeadsCoveragePasses: number
  structuredRetryCount: number
  maxIterations: number
  opencodeRetryLimit: number
  opencodeRetryDelay: number
  opencodeSteps: number
  toolInputMaxChars: number
  toolOutputMaxChars: number
  toolErrorMaxChars: number
  manualQaEnabled: boolean
  aiQuestionsEnabled: boolean
  unattendedEnabled: boolean
  fastTrackEnabled: boolean
  fastTrackInterviewEnabled: boolean
  /** Milliseconds a mid-run question waits for an answer. */
  aiQuestionWindow: number
  gitHookPolicy: GitHookPolicy
  ignoreMode: IgnoreMode
  createdAt: string
  updatedAt: string
}

interface CreateProfileInput {
  mainImplementer?: string
  mainImplementerVariant?: string
  chatModel?: string | null
  chatModelVariant?: string | null
  saveChatSessions?: boolean
  councilMembers?: string
  councilMemberVariants?: string
  minCouncilQuorum?: number
  perIterationTimeout?: number
  executionSetupTimeout?: number
  councilResponseTimeout?: number
  interviewQuestions?: number
  coverageFollowUpBudgetPercent?: number
  maxCoveragePasses?: number
  maxPrdCoveragePasses?: number
  maxBeadsCoveragePasses?: number
  structuredRetryCount?: number
  maxIterations?: number
  opencodeRetryLimit?: number
  opencodeRetryDelay?: number
  opencodeSteps?: number
  toolInputMaxChars?: number
  toolOutputMaxChars?: number
  toolErrorMaxChars?: number
  manualQaEnabled?: boolean
  aiQuestionsEnabled?: boolean
  unattendedEnabled?: boolean
  fastTrackEnabled?: boolean
  fastTrackInterviewEnabled?: boolean
  aiQuestionWindow?: number
  gitHookPolicy?: GitHookPolicy
  ignoreMode?: IgnoreMode
}

function normalizeProfile(profile: Profile): Profile {
  return {
    ...profile,
    gitHookPolicy: normalizeGitHookPolicySetting(profile.gitHookPolicy) ?? DEFAULT_GIT_HOOK_POLICY,
    ignoreMode: normalizeIgnoreMode(profile.ignoreMode) ?? DEFAULT_IGNORE_MODE,
  }
}

async function fetchProfile(signal?: AbortSignal): Promise<Profile | null> {
  const res = await fetch('/api/profile', { signal })
  await throwIfNotOk(res, 'Failed to fetch profile')
  const profile = await res.json() as Profile | null
  return profile ? normalizeProfile(profile) : null
}

async function createProfile(input: CreateProfileInput): Promise<Profile> {
  const res = await fetch('/api/profile', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  await throwIfNotOk(res, 'Failed to create profile')
  const profile = await res.json() as Profile
  return normalizeProfile(profile)
}

async function updateProfile(input: Partial<CreateProfileInput>): Promise<Profile> {
  const res = await fetch('/api/profile', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  await throwIfNotOk(res, 'Failed to update profile')
  const profile = await res.json() as Profile
  return normalizeProfile(profile)
}

export function useProfile() {
  return useQuery({
    queryKey: ['profile'],
    queryFn: ({ signal }) => fetchProfile(signal),
    staleTime: Infinity,
  })
}

export function useCreateProfile() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: createProfile,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['profile'] })
    },
  })
}

export function useUpdateProfile() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: updateProfile,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['profile'] })
    },
  })
}

export type { Profile, CreateProfileInput }
