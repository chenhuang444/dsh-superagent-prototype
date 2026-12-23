/**
 * Repository selection for the main Session: which repository a Trigger is bound to, the repository catalog shown to
 * assessments, and the normalization of the repositories an accept declares into the tickets or requirement group it creates.
 */
import type { RepoAccount, Deployment } from '../deployment.ts'
import type { ForgeKind } from '../forge/types.ts'
import { ticketRepoId, type RepoTarget, type Ticket, type Trigger } from '../core/index.ts'

/** One repository as an assessment and the main Session read it. */
export interface RepositoryOption {
  id: string
  forge: string
  project: string
  description?: string
  /**
   * Whether this is the deployment's primary repository, `main` only, the primary forge's primary repository. This is the
   * catalog's notion of primary; a group's `repositories[].primary` instead names its primary ticket (the first one).
   */
  primary: boolean
  default_branch?: string
  /** The Gerrit target branch this repository's changes use when configured (otherwise its default branch). */
  target_branch?: string
}

/** One repository a routing item or assessment declared, with the role it plays in the request. */
export interface RequestedRepo { repo_id: string; role?: 'change' | 'context' | undefined }

/** The forge of repository `repoId` in `deployment`: the catalog's, else `main`'s account forge, else `fallback`. */
export function forgeOfRepo(deployment: Pick<Deployment, 'repos'> & Partial<Pick<Deployment, 'account'>>, repoId: string,
  fallback: ForgeKind = 'github'): ForgeKind {
  const found = deployment.repos?.find(repo => repo.id === repoId)
  if (found) return found.forge
  if (repoId === 'main' && deployment.account) return deployment.account.kind
  return fallback
}
/**
 * The forge of the repository a ticket works in: its repository's forge when the catalog names it, else `main`'s account
 * forge, else `fallback` (legacy records and minimal test hosts).
 */
export function ticketForge(deployment: Pick<Deployment, 'repos'> & Partial<Pick<Deployment, 'account'>>, ticket: Pick<Ticket, 'execution'>,
  fallback: ForgeKind = 'github'): ForgeKind {
  return forgeOfRepo(deployment, ticketRepoId(ticket), fallback)
}

/**
 * The repository a Trigger is bound to. A GitHub Trigger belongs to the deployment's `main` repository; a GitLab or Gerrit
 * Trigger names its companion repository (`meta.repoId`, or its reply address's `repo`) and otherwise belongs to `main`. A
 * secondary Gerrit connection's primary repository has its own id (`gerrit`), which its Triggers' meta names. Feishu and
 * Meego Triggers are bound to no repository: their requests choose repositories freely.
 */
export function sourceRepoOf(trigger: Pick<Trigger, 'source' | 'meta' | 'channel'>): string | undefined {
  if (trigger.source === 'github') return 'main'
  if (trigger.source === 'gitlab' || trigger.source === 'gerrit') {
    if (typeof trigger.meta.repoId === 'string' && trigger.meta.repoId) return trigger.meta.repoId
    const address = trigger.channel?.address['repo']
    return typeof address === 'string' && address ? address : 'main'
  }
  return undefined
}

/**
 * The repository catalog and, for a repository-bound Trigger, its source repository, as assessments and the main Session
 * read them. Empty for a deployment with one repository, so a single-repository payload stays as it was.
 */
export function repositoriesPayload(repos: readonly RepoAccount[] | undefined, sourceRepoId?: string): { repositories?: RepositoryOption[]; source_repo?: string } {
  if (!repos || repos.length <= 1) return {}
  return {
    repositories: repos.map(repo => ({ id: repo.id, forge: repo.forge, project: repo.project,
      ...repo.description ? { description: repo.description } : {}, primary: repo.id === 'main',
      ...repo.defaultBranch ? { default_branch: repo.defaultBranch } : {},
      ...repo.targetBranch ? { target_branch: repo.targetBranch } : {} })),
    ...sourceRepoId ? { source_repo: sourceRepoId } : {},
  }
}

/**
 * The repositories an accept declares, normalized into targets in primary-first order:
 * 1. Declared repositories and roles are validated against the deployment's catalog, deduplicated keeping the first, and
 *    default to `change`; an unknown repository throws with the configured ids.
 * 2. No declared repositories means the source repository (or `main`) alone, as `change`.
 * 3. For a repository-bound Trigger, its own repository is primary: moved to the front keeping its declared role when the
 *    request names it, else prepended as `context`, so it owns the request's source thread.
 * 4. A single target is always `change` (the single-ticket path); more than one creates a requirement group.
 * @throws Error naming the configured repositories or roles when a declared repository is unknown or a role is not `change`/`context`.
 */
export function resolveRepos(deployment: Pick<Deployment, 'repos'>, requested: readonly RequestedRepo[] | undefined, sourceRepoId: string | undefined): RepoTarget[] {
  const known = [...new Set(['main', ...(deployment.repos ?? []).map(repo => repo.id)])]
  const invalid = (id: string) => new Error(`Unknown repository ${JSON.stringify(id)}; this deployment's repositories are ${known.join(', ')}`)
  const declared: RepoTarget[] = []
  for (const item of requested ?? []) {
    if (!known.includes(item.repo_id)) throw invalid(item.repo_id)
    const role = item.role ?? 'change'
    if (role !== 'change' && role !== 'context') throw new Error(`Unknown repository role ${JSON.stringify(role)}; use change or context`)
    if (!declared.some(target => target.id === item.repo_id)) declared.push({ id: item.repo_id, role })
  }
  if (sourceRepoId !== undefined && !known.includes(sourceRepoId)) throw invalid(sourceRepoId)
  if (!declared.length) return [{ id: sourceRepoId ?? 'main', role: 'change' }]
  let targets = declared
  if (sourceRepoId !== undefined) {
    const at = declared.findIndex(target => target.id === sourceRepoId)
    targets = at >= 0 ? [...declared.slice(at, at + 1), ...declared.slice(0, at), ...declared.slice(at + 1)]
      : [{ id: sourceRepoId, role: 'context' }, ...declared]
  }
  return targets.length === 1 ? [{ ...targets[0]!, role: 'change' }] : targets
}
