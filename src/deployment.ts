/** Plugin configuration and startup verification for repository access and agent CLI identities. */
import { LIMITS } from './limits.ts'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import type { Volatile } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { runAsWorker, sameDirectory, withoutDirectory, workerBin } from './infra/environment.ts'
import { SetupError } from './setup.ts'
import { ticketRepoId, type Ticket } from './core/index.ts'
import { FORGE_KINDS, type ForgeAccount, type ForgeKind } from './forge/types.ts'

const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
const absolute = (description: string) => s.string().pattern(/^\//).description(`${description} Absolute path.`)
/** Plugin configuration of the dsh-superagent entry. Volatile fields apply without a restart because dsh-superagent reads them on each use; changing `stateDir` remounts the plugin. */
export const Config = s.object({
  stateDir: absolute('Directory for the database, locks, worker shims, the agent\'s git configuration and, by default, the ticket directories.').required(),
  promptMaxChars: s.number().min(LIMITS.promptMaxChars.min).max(LIMITS.promptMaxChars.max).step(1).default(100000)
    .description('Largest saved prompt configuration, in characters.').volatile(),
  admissionContextMaxPages: s.number().min(LIMITS.admissionContextMaxPages.min).max(LIMITS.admissionContextMaxPages.max).step(1).default(10)
    .description('Pages of thread context one assessment may read.').volatile(),
  admissionContextTimeoutMs: s.number().min(LIMITS.admissionContextTimeoutMs.min).max(LIMITS.admissionContextTimeoutMs.max).step(1)
    .default(15000).description('Time limit of one context read during an assessment, in milliseconds.').volatile(),
  forge: s.union(FORGE_KINDS).default('github')
    .description('The primary code host of this deployment: github, gitlab or gerrit. Its Source plugin must be enabled; with gitlab or github, an enabled and configured Gerrit Source is added as a second connection. Changing it remounts the plugin.'),
})
export type DeploymentConfig = ReturnType<typeof Config>
export interface Machine {
  stateDir: string
  promptMaxChars: Volatile<number>
  admissionContextMaxPages: Volatile<number>
  admissionContextTimeoutMs: Volatile<number>
  /** The deployment's primary code host. */
  forge: ForgeKind
}
const MOVED: Record<string, string> = {
  repository: 'on the GitHub Source', branchPrefix: 'in the prepare command of the Execution settings', github: 'on the GitHub Source',
  feishu: 'on the Feishu Source', author: 'prompt text', repositoryPath: 'in the prepare command of the Execution settings',
  worktreeRoot: 'the ticket directory of the Execution settings', blockedCommands: 'in the Execution settings',
}

/** Read machine settings and reject unknown configuration keys (naming where deprecated keys moved). */
export function machineOf(config: DeploymentConfig): Machine {
  const unknown = Object.keys(config).filter(key => !(key in (Config.dict ?? {})))
  if (unknown.length) throw new Error(`dsh-superagent configuration has keys it does not use: ${unknown.map(key => MOVED[key] ? `${key} (now ${MOVED[key]})` : key).join(', ')}; docs/006-deployment.md lists the keys`)
  const { stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs } = config
  const forge = config.forge ?? 'github'
  if (!FORGE_KINDS.includes(forge)) throw new Error(`dsh-superagent configuration names forge ${String(forge)}; forge takes only ${FORGE_KINDS.join(' or ')}`)
  return { stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs, forge }
}

export const GithubAccountsSchema = z.object({
  repository: z.string().trim().regex(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?$/, 'owner/name').default(''),
  cli: z.string().trim().default(''),
})
export const FeishuBotSchema = z.object({ cli: z.string().trim().default('') })
/** The Meego Source's configuration that setup reads: the host's `meegle` and the profile it signs in with. */
export const MeegoCliSchema = z.object({
  cli: z.string().trim().default(''),
  profile: z.string().trim().regex(/^[A-Za-z0-9_.-]{1,64}$/, 'letters, digits, _ . and -').default('superagent'),
})
/**
 * A companion repository of the GitLab Source's `repos` list: its stable routing id, the project (`group/name`), what it
 * holds for assessments choosing repositories, and optional prepare/cleanup commands that override the global ones.
 */
export const GitlabRepoConfigSchema = z.object({
  id: z.string().trim().regex(/^[a-z][a-z0-9-]{0,31}$/, 'a lowercase id of letters, digits and -, starting with a letter'),
  project: z.string().trim().regex(/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)+$/, 'group/name'),
  description: z.string().trim().max(LIMITS.repoDescription).optional(),
  prepare: z.string().max(LIMITS.prepareCommand).optional(),
  cleanup: z.string().max(LIMITS.prepareCommand).optional(),
})
export type GitlabRepoConfig = z.infer<typeof GitlabRepoConfigSchema>
/**
 * Another GitLab server connected beside the primary one: its own address, primary project, `glab`, identity and trigger.
 * Its `id` is both the connection id and the repository id of its primary project; the server's other repositories are in
 * `extraRepos`, each naming this id as its `connection`.
 */
export const GitlabServerConfigSchema = z.object({
  id: z.string().trim().regex(/^[a-z][a-z0-9-]{0,31}$/, 'a lowercase id of letters, digits and -, starting with a letter'),
  url: z.string().trim().regex(/^(https:\/\/[A-Za-z0-9.-]+(:\d+)?)?$/, 'https://host[:port], without a path or trailing slash').default(''),
  project: z.string().trim().regex(/^([A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)+)?$/, 'group/name').default(''),
  description: z.string().trim().max(LIMITS.repoDescription).optional(),
  cli: z.string().trim().default(''),
  identity: z.enum(['dedicated', 'personal']).default('dedicated'),
  workerCli: z.string().trim().default(''),
  trigger: z.string().trim().regex(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/, 'a word of letters, digits, _ and -').default('agent'),
  prepare: z.string().max(LIMITS.prepareCommand).optional(),
  cleanup: z.string().max(LIMITS.prepareCommand).optional(),
})
export type GitlabServerConfig = z.infer<typeof GitlabServerConfigSchema>
/** A companion repository of another GitLab server: a companion repository plus the server id it belongs to. */
export const GitlabExtraRepoConfigSchema = GitlabRepoConfigSchema.extend({
  connection: z.string().trim().regex(/^[a-z][a-z0-9-]{0,31}$/, 'a GitLab server id'),
})
export type GitlabExtraRepoConfig = z.infer<typeof GitlabExtraRepoConfigSchema>
/**
 * The GitLab Source's configuration that setup reads: the primary server's address (`https://host[:port]`, no path), the
 * project (`group/name`, subgroups allowed), the agent's `glab`, the companion repositories beyond the primary project, and
 * optional other GitLab servers with their own accounts and companion repositories.
 */
export const GitlabAccountsSchema = z.object({
  url: z.string().trim().regex(/^(https:\/\/[A-Za-z0-9.-]+(:\d+)?)?$/, 'https://host[:port], without a path or trailing slash').default(''),
  project: z.string().trim().regex(/^([A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)+)?$/, 'group/name').default(''),
  cli: z.string().trim().default(''),
  identity: z.enum(['dedicated', 'personal']).default('dedicated'),
  workerCli: z.string().trim().default(''),
  trigger: z.string().trim().regex(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/, 'a word of letters, digits, _ and -').default('agent'),
  repos: z.array(GitlabRepoConfigSchema).max(LIMITS.repos).default([]),
  servers: z.array(GitlabServerConfigSchema).max(LIMITS.repos).default([]),
  extraRepos: z.array(GitlabExtraRepoConfigSchema).max(LIMITS.repos).default([]),
})
/**
 * Whose GitLab account the agent's glab holds: `dedicated`, an account of the agent's own (a bot, or a user made for it);
 * `personal`, the operator's own account, whose notes the agent tells apart from the operator's by a marker it adds.
 */
export type GitlabIdentityKind = z.infer<typeof GitlabAccountsSchema>['identity']
/** A configured Gerrit target branch: a git branch name such as `feat/i18n`, without whitespace or ref syntax. */
export const GERRIT_BRANCH_NAME = /^(?![-./])(?!.*(?:\.\.|\/\/|@\{|\.lock(?:$|\/)))[A-Za-z0-9._/-]+(?<![-./])$/
/**
 * A companion repository of the Gerrit Source's `repos` list: its stable routing id, the Gerrit project, what it holds for
 * assessments choosing repositories, optional prepare/cleanup commands that override the global ones, and the branch its
 * changes target when different from its default branch.
 */
export const GerritRepoConfigSchema = z.object({
  id: z.string().trim().regex(/^[a-z][a-z0-9-]{0,31}$/, 'a lowercase id of letters, digits and -, starting with a letter'),
  project: z.string().trim().regex(/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/, 'project name, optionally group/name'),
  description: z.string().trim().max(LIMITS.repoDescription).optional(),
  targetBranch: z.string().trim().max(200).refine(value => value === '' || GERRIT_BRANCH_NAME.test(value), 'a branch name such as feat/i18n').optional(),
  prepare: z.string().max(LIMITS.prepareCommand).optional(),
  cleanup: z.string().max(LIMITS.prepareCommand).optional(),
})
export type GerritRepoConfig = z.infer<typeof GerritRepoConfigSchema>
/**
 * The Gerrit Source's configuration that setup reads: the server's address (`https://host[:port]`, no path), the primary
 * project, the netrc credential file, an optional CA file, who acts (a service account or the operator), the primary
 * project's target branch when different from its default branch, and companion projects.
 */
export const GerritAccountsSchema = z.object({
  url: z.string().trim().regex(/^(https:\/\/[A-Za-z0-9.-]+(:\d+)?)?$/, 'https://host[:port], without a path or trailing slash').default(''),
  project: z.string().trim().regex(/^([A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*)?$/, 'project name, optionally group/name').default(''),
  credential: z.string().trim().default(''),
  ca: z.string().trim().default(''),
  identity: z.enum(['dedicated', 'personal']).default('dedicated'),
  trigger: z.string().trim().regex(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/, 'a word of letters, digits, _ and -').default('agent'),
  targetBranch: z.string().trim().max(200).refine(value => value === '' || GERRIT_BRANCH_NAME.test(value), 'a branch name such as feat/i18n').default(''),
  repos: z.array(GerritRepoConfigSchema).max(LIMITS.repos).default([]),
})
export type GerritIdentityKind = z.infer<typeof GerritAccountsSchema>['identity']
/** Source configuration keys that setup reads, by Source; a change to one of the forge's or Feishu's restarts dsh-superagent. */
const ACCOUNT_FIELDS: Readonly<Record<string, readonly string[]>> = { github: Object.keys(GithubAccountsSchema.shape),
  gitlab: Object.keys(GitlabAccountsSchema.shape), gerrit: Object.keys(GerritAccountsSchema.shape),
  feishu: Object.keys(FeishuBotSchema.shape), meego: Object.keys(MeegoCliSchema.shape) }
/** The Source configuration keys setup reads under `forge`: the forge's Source's, Feishu's and Meego's; another forge's Source has none. */
export const setupFields = (forge: ForgeKind): Readonly<Record<string, readonly string[]>> =>
  ({ [forge]: ACCOUNT_FIELDS[forge]!, feishu: ACCOUNT_FIELDS.feishu!, meego: ACCOUNT_FIELDS.meego! })
/** The keys setup reads of a GitHub deployment; `setupFields` gives them for any forge. */
export const SETUP_FIELDS: Readonly<Record<string, readonly string[]>> = setupFields('github')

export interface Deployment extends Machine {
  /** The primary forge's account (the deployment's `Machine.forge`). */
  account: ForgeAccount
  /** The primary repository or project; the same as `account.repository`. */
  repository: string
  /**
   * Every repository this deployment works on, the primary `main` first; a GitHub deployment has only `main`. The primary
   * repository is also `repository` and `account.repository`, which existing callers keep reading.
   */
  repos: RepoAccount[]
  /** The active code-host connections, the primary forge first; GitLab may have several servers (one per connection). */
  connections?: ForgeConnection[]
  /** The active forges, the primary first; absent on legacy records and derived from the accounts present. */
  forges?: ForgeKind[]
  /** The GitHub CLI and account, present only when this deployment has a GitHub connection. */
  github?: GithubAccount
  /** The primary GitLab server, project and account, present only when this deployment has a GitLab connection. */
  gitlab?: GitlabAccount
  /** Accounts of additional GitLab servers besides the primary one, keyed by connection id (`GitlabServerConfig.id`). */
  gitlabAccounts?: Record<string, GitlabAccount>
  /** The Gerrit server, projects and account, present only when this deployment has a Gerrit connection. */
  gerrit?: GerritAccount
  feishu?: FeishuBot
  /** The Feishu Project `meegle` and the profile the host signs in with, present when the Meego Source names one that exists. */
  meego?: MeegoCli
}
/** One active code-host connection of a deployment: its stable id (the forge kind in v1), forge, Source, account and web address. */
export interface ForgeConnection {
  id: string
  forge: ForgeKind
  source: string
  account: ForgeAccount
  web: string
}
/**
 * One repository of a deployment's catalog: how generic code addresses it (`id`), which forge and Source poll it, its
 * canonical project path and numeric id on GitLab, its web address, and what assessments and prepare/cleanup commands read.
 */
export interface RepoAccount {
  /** `main` for the primary repository, else the companion's configured id. */
  id: string
  /** The code host of the repository; currently the deployment's forge. */
  forge: ForgeKind
  /** The Source instance that polls the repository. */
  source: string
  /** The connection this repository belongs to; the forge kind in v1, absent on legacy records. */
  connection?: string
  /** Canonical project path (`group/name` on GitLab, `owner/name` on GitHub). */
  project: string
  /** The numeric id GitLab's API paths address the project by. */
  projectId?: number
  /** The repository's default branch, when setup learned it. */
  defaultBranch?: string
  /** For Gerrit: the branch new changes target, when the Source configures one different from `defaultBranch`. */
  targetBranch?: string
  /** The forge's web address, such as `https://github.com` or the GitLab server's URL. */
  web: string
  /** What the repository holds, for assessments choosing repositories. */
  description?: string
  /** A prepare command for this repository, overriding the global one when non-empty. */
  prepare?: string
  /** A cleanup command for this repository, overriding the global one when non-empty. */
  cleanup?: string
}
/** The parts of a deployment a repository lookup reads: its repository catalog, or the primary account of a legacy record. */
export type RepoCatalog = Pick<Deployment, 'repository'> & Partial<Pick<Deployment, 'account' | 'github' | 'gitlab' | 'repos'>>
/** The `main` repository of a deployment; legacy callers without `repos` still get the primary account. */
export function primaryRepo(deployment: RepoCatalog): RepoAccount {
  const main = deployment.repos?.find(repo => repo.id === 'main')
  if (main) return main
  const kind = deployment.account?.kind ?? (deployment.gitlab ? 'gitlab' : 'github')
  const web = deployment.account?.web ?? deployment.gitlab?.url ?? 'https://github.com'
  return {
    id: 'main', forge: kind, source: kind, project: deployment.repository,
    ...deployment.gitlab ? { projectId: deployment.gitlab.projectId } : {}, web,
  }
}
/**
 * The repository of `deployment` named `repoId`, defaulting to `main`.
 * @throws Error when the deployment has no such repository.
 */
export function repoOf(deployment: RepoCatalog, repoId = 'main'): RepoAccount {
  if (repoId === 'main') return primaryRepo(deployment)
  const found = deployment.repos?.find(repo => repo.id === repoId)
  if (found) return found
  const known = ['main', ...(deployment.repos ?? []).map(repo => repo.id)].filter((id, index, all) => all.indexOf(id) === index)
  throw new Error(`Unknown repository ${JSON.stringify(repoId)}; this deployment's repositories are ${known.join(', ')}`)
}
/** The repository a ticket works in, by `ticketRepoId` (default `main`); throws for an unknown repository. */
export function repoForTicket(deployment: RepoCatalog, ticket: Pick<Ticket, 'execution'>): RepoAccount {
  return repoOf(deployment, ticketRepoId(ticket))
}
/** The host's `meegle` (absolute path) and its profile, kept apart from the profile the operator uses themselves, and the account it is signed in to. */
export interface MeegoCli {
  cli: string; profile: string
  /** The Feishu Project site the profile is signed in to, as `auth status` reports it (a host name, no scheme). */
  host: string
  /** The operator's user_key, under which the agent writes. */
  userKey: string
  /** The operator's display name, which signatures name. */
  name: string
  /** The operator's lark_user_id, which a mention of them in a comment carries. */
  larkUserId: string
}
export interface GithubAccount { cli: string; login: string; noreply: string }
/** The deployment's GitHub account; the GitHub Source and the GitHub forge run only when the forge is GitHub. @throws otherwise */
export function githubOf(deployment: Pick<Deployment, 'github'>): GithubAccount {
  if (!deployment.github) throw new Error('This deployment\'s code host is not GitHub')
  return deployment.github
}
/** The connection id of the primary GitLab server; also its repository id is `main`. */
export const GITLAB_PRIMARY = 'gitlab'
/**
 * The deployment's GitLab account for `connection`: the primary server by default (`gitlab`), or an additional server by its
 * connection id. @throws when the deployment has no GitLab at all or no such server.
 */
export function gitlabOf(deployment: Pick<Deployment, 'gitlab' | 'gitlabAccounts'>, connection = GITLAB_PRIMARY): GitlabAccount {
  if (!deployment.gitlab) throw new Error('This deployment\'s code host is not GitLab')
  if (connection === GITLAB_PRIMARY) return deployment.gitlab
  const account = deployment.gitlabAccounts?.[connection]
  if (!account) throw new Error(`This deployment has no GitLab server ${connection}`)
  return account
}
/** The GitLab account a repository belongs to, by its connection; the primary for legacy records or callers without a repository. */
export function gitlabForRepo(deployment: Pick<Deployment, 'gitlab' | 'gitlabAccounts'>, repo?: Pick<RepoAccount, 'connection'>): GitlabAccount {
  return gitlabOf(deployment, repo?.connection ?? GITLAB_PRIMARY)
}
/** All resolved GitLab accounts, primary first, then additional servers in configured order. */
export function gitlabAccountsOf(deployment: Pick<Deployment, 'gitlab' | 'gitlabAccounts'>): GitlabAccount[] {
  return deployment.gitlab ? [deployment.gitlab, ...Object.values(deployment.gitlabAccounts ?? {})] : []
}
/**
 * The ForgeAccount of the repository's own connection: primary first, then an additional GitLab server (or another forge's
 * connection), deriving it from the forge's account when a legacy record or fixture has no `connections`.
 */
export function accountOfRepo(deployment: Pick<Deployment, 'account' | 'connections' | 'github' | 'gitlab' | 'gitlabAccounts' | 'gerrit'>,
  repo: Pick<RepoAccount, 'id' | 'forge' | 'connection' | 'project'>): ForgeAccount {
  const connection = deployment.connections?.find(item => item.id === (repo.connection ?? repo.forge))
  if (connection) return connection.account
  if (repo.forge === 'gitlab') {
    const account = gitlabForRepo(deployment, repo)
    return { kind: 'gitlab', login: account.login, email: account.email, repository: repo.project, web: account.url }
  }
  if (repo.forge === 'gerrit' && deployment.gerrit) return { kind: 'gerrit', login: deployment.gerrit.login, email: deployment.gerrit.email, repository: repo.project, web: deployment.gerrit.url }
  if (repo.forge === 'github' && deployment.github) return { kind: 'github', login: deployment.github.login, email: deployment.github.noreply, repository: repo.project, web: 'https://github.com' }
  return deployment.account?.kind === repo.forge ? deployment.account : accountOf(deployment, repo.forge)
}
/** The deployment's Gerrit account; the Gerrit Source and forge run only when the deployment has a Gerrit connection. @throws otherwise */
export function gerritOf(deployment: Pick<Deployment, 'gerrit'>): GerritAccount {
  if (!deployment.gerrit) throw new Error('This deployment has no Gerrit connection')
  return deployment.gerrit
}
/**
 * The active forges of a deployment, primary first. Legacy records without `forges` derive them from the accounts present;
 * resolved deployments carry `forges` explicitly.
 */
export function activeForges(deployment: Pick<Deployment, 'account' | 'forges' | 'github' | 'gitlab' | 'gerrit'>): ForgeKind[] {
  if (deployment.forges?.length) return [...new Set(deployment.forges)]
  const primary = deployment.account?.kind ?? (deployment.gitlab ? 'gitlab' : deployment.gerrit ? 'gerrit' : 'github')
  const found: ForgeKind[] = [primary]
  for (const kind of ['github', 'gitlab', 'gerrit'] as const) {
    if (kind !== primary && (kind === 'github' ? deployment.github : kind === 'gitlab' ? deployment.gitlab : deployment.gerrit)) found.push(kind)
  }
  return found
}
/** The account of `forge` on this deployment, from `connections` or the per-forge fields of a legacy record. @throws when absent */
export function accountOf(deployment: Pick<Deployment, 'account' | 'connections' | 'github' | 'gitlab' | 'gerrit'>, forge: ForgeKind): ForgeAccount {
  const connection = deployment.connections?.find(item => item.forge === forge)
  if (connection) return connection.account
  if (forge === 'github' && deployment.github) return { kind: 'github', login: deployment.github.login, email: deployment.github.noreply, repository: deployment.account?.repository ?? '', web: 'https://github.com' }
  if (forge === 'gitlab' && deployment.gitlab) return { kind: 'gitlab', login: deployment.gitlab.login, email: deployment.gitlab.email, repository: deployment.account?.kind === 'gitlab' ? deployment.account.repository : '', web: deployment.gitlab.url }
  if (forge === 'gerrit' && deployment.gerrit) return { kind: 'gerrit', login: deployment.gerrit.login, email: deployment.gerrit.email, repository: deployment.gerrit.project, web: deployment.gerrit.url }
  if (deployment.account?.kind === forge) return deployment.account
  throw new Error(`This deployment has no ${forge} account`)
}
/** The connections of a deployment, primary first; legacy records derive them from `account` and the per-forge fields. */
export function connectionsOf(deployment: Pick<Deployment, 'account' | 'connections' | 'forges' | 'github' | 'gitlab' | 'gerrit'>): ForgeConnection[] {
  if (deployment.connections?.length) return deployment.connections
  return activeForges(deployment).map(forge => {
    const account = accountOf(deployment, forge)
    return { id: forge, forge, source: forge, account, web: account.web }
  })
}
/** The connection of `forge`, or undefined when the deployment has none. */
export function connectionOf(deployment: Pick<Deployment, 'account' | 'connections' | 'forges' | 'github' | 'gitlab' | 'gerrit'>, forge: ForgeKind): ForgeConnection | undefined {
  return connectionsOf(deployment).find(item => item.forge === forge)
}
/** The GitLab server, the agent's `glab` and account, and the project's numeric id. */
export interface GitlabAccount {
  /** Absolute path of the agent's glab (usually a wrapper that sets `GLAB_CONFIG_DIR`). */
  cli: string
  /** `https://host[:port]`, as configured. */
  url: string
  /** `new URL(url).host`, which `glab api --hostname` takes. */
  host: string
  /** The agent's username. */
  login: string
  /** The agent's user id. */
  id: number
  /** The agent's commit email. */
  email: string
  /** The project's numeric id, which every API path uses. */
  projectId: number
  /** Whose account `cli` is signed in to; see `GitlabIdentityKind`. */
  identity: GitlabIdentityKind
  /** With `personal`: the glab workers run, signed in to the same account with only `read_api` and `write_repository`. */
  workerCli?: string
  /** With `personal`: the word that, followed by a colon at the start of a line, addresses the agent. */
  trigger: string
  /** The account's role on the project (GitLab access level, the higher of project and group); 40 and above is Maintainer. */
  accessLevel: number
  /** True when the account is a bot user, such as the user of a project or group access token. */
  bot?: boolean
  /** The day `cli`'s token expires (`YYYY-MM-DD`), when GitLab reported it. */
  expiresAt?: string
  /** With `personal`: the day `workerCli`'s token expires (`YYYY-MM-DD`), when GitLab reported it. */
  workerExpiresAt?: string
  /** With `personal`: true when GitLab could not report the tokens (before GitLab 15.5), so their scopes went unchecked. */
  tokenUnchecked?: boolean
}
export interface FeishuBot { cli: string; appId: string; brand: 'feishu' | 'lark'; botId: string; name: string }
/** The Gerrit server, primary project, account and credential file. The host makes every Gerrit call; workers get no Gerrit credential. */
export interface GerritAccount {
  /** `https://host[:port]`, as configured. */
  url: string
  /** `new URL(url).host`. */
  host: string
  /** The server's web address, `https://host[:port]`, the same as `url`. */
  web: string
  /** The primary project's canonical name. */
  project: string
  /** The agent's Gerrit username, which HTTP BasicAuth uses. */
  login: string
  /** The agent's numeric Gerrit account id, which own-message filtering and mentions use. */
  accountId: number
  /** The preferred/commit email registered on the account. */
  email: string
  /** Every email registered on the account, which commits may use. */
  emails: string[]
  /** Whose account the credential is: a service account (`dedicated`) or the operator (`personal`). */
  identity: GerritIdentityKind
  /** With `personal`: the word that, followed by a colon at the start of a line, addresses the agent. */
  trigger: string
  /** Absolute path of the netrc credential file; read on every request, never copied to worker config. */
  credentialFile: string
  /** Optional absolute path of the CA certificate file for the server's TLS certificate. */
  caFile?: string
  /** True when the account is in Gerrit's built-in Service Users group. */
  serviceUser: boolean
}

/** Resolve a command name or absolute path to an executable file, ignoring the worker shim directory. */
export function executable(name: string, path: string, exclude?: string): string {
  if (name.includes('/') && !isAbsolute(name)) throw new Error(`${name} must be a command name or an absolute path`)
  const candidates = isAbsolute(name) ? [name] : path.split(delimiter).filter(dir => isAbsolute(dir) && !(exclude && sameDirectory(dir, exclude))).map(dir => join(dir, name))
  for (const candidate of candidates) {
    try { if (statSync(candidate).isFile()) { accessSync(candidate, constants.X_OK); return candidate } }
    catch { /* Not an executable file here; try the next PATH directory. */ }
  }
  throw new Error(`${name} is not an executable file${isAbsolute(name) ? '' : ' on PATH'}`)
}

export type Probe = (argv: string[]) => Promise<string>
/** Run startup checks through DSH's worker subprocess service with worker shims removed from PATH so a `gh` wrapper script reaches the real binary. */
export function workerProbe(subprocess: SubprocessRuntime, stateDir: string, cwd: string, signal: AbortSignal): Probe {
  const path = withoutDirectory(process.env.PATH ?? '', workerBin(stateDir))
  return argv => runAsWorker(subprocess, ['env', `PATH=${path}`, ...argv], cwd, AbortSignal.any([signal, AbortSignal.timeout(60_000)]))
}

const GithubUser = z.object({ login: z.string().regex(/^[A-Za-z0-9-]+$/), id: z.number().int().positive() })
const RepositoryAccess = z.object({ name: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/), push: z.boolean().nullable() })
function parsed<T>(schema: z.ZodType<T>, text: string): T | undefined {
  let value: unknown
  try { value = JSON.parse(text) } catch { return undefined /* Non-JSON output; the caller surfaces the setup failure. */ }
  const result = schema.safeParse(value)
  return result.success ? result.data : undefined
}
/** Verify the agent's GitHub CLI identity and push access to the configured repository. */
export async function resolveDeployment(machine: Machine, github: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<Deployment> {
  const { stateDir } = machine
  const accounts = GithubAccountsSchema.parse(github ?? {})
  const remote = accounts.repository
  if (!remote) throw new SetupError('repositoryUnset')
  if (!accounts.cli) throw new SetupError('agentCliUnset')
  let cli: string
  try { cli = executable(accounts.cli, path, workerBin(stateDir)) } catch (error) { throw new SetupError('agentCliMissing', { output: reason(error) }) }
  const text = await probe([cli, 'api', 'user']).catch((error: unknown) => { throw new SetupError('agentCliSignedOut', { output: reason(error) }) })
  const agent = parsed(GithubUser, text)
  if (!agent) throw new SetupError('agentCliNoAccount')
  // Use the canonical repository name returned by GitHub so renamed repositories match incoming notifications.
  const access = parsed(RepositoryAccess, await probe([cli, 'api', `repos/${remote}`, '--jq', '{name: .full_name, push: .permissions.push}']).catch((error: unknown) => {
    throw new SetupError('repositoryUnreadable', { account: agent.login, repository: remote, output: reason(error) })
  }))
  if (!access) throw new SetupError('repositoryUnreported', { repository: remote })
  const repository = access.name
  if (access.push !== true) throw new SetupError('repositoryReadOnly', { account: agent.login, repository })
  const noreply = `${agent.id}+${agent.login}@users.noreply.github.com`
  const web = 'https://github.com'
  const account: ForgeAccount = { kind: 'github', login: agent.login, email: noreply, repository, web }
  return { ...machine, repository, forges: ['github'], connections: [{ id: 'github', forge: 'github', source: 'github', account, web }],
    repos: [{ id: 'main', forge: 'github', source: 'github', connection: 'github', project: repository, web }],
    github: { cli, login: agent.login, noreply }, account }
}

/** GitLab's Developer role, the lowest that may push branches. */
const DEVELOPER = 30
const GitlabUser = z.object({
  id: z.number().int().positive(), username: z.string().regex(/^[A-Za-z0-9_.-]+$/),
  email: z.string().nullish(), commit_email: z.string().nullish(), public_email: z.string().nullish(), bot: z.boolean().nullish(),
})
const Access = z.object({ access_level: z.number().int() }).nullish()
const GitlabProject = z.object({
  id: z.number().int().positive(), path_with_namespace: z.string().regex(/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)+$/),
  default_branch: z.string().nullish(), permissions: z.object({ project_access: Access, group_access: Access }).nullish(),
})
/** The access level of a project, the higher of the account's project and group roles. */
const accessOf = (project: { permissions?: { project_access?: { access_level: number } | null; group_access?: { access_level: number } | null } | null }): number =>
  Math.max(project.permissions?.project_access?.access_level ?? 0, project.permissions?.group_access?.access_level ?? 0)
/** The key under which two project paths name the same GitLab project: GitLab's paths compare without case. */
const pathKey = (project: string): string => project.toLowerCase()
/**
 * A catalog entry for a resolved GitLab project: the primary repository (`main` for the primary server, the server id for
 * another server) or a companion, with its configured description and overrides, keeping only non-empty ones so an empty
 * value falls back to the global one.
 */
function gitlabRepo(id: string, project: string, access: GitlabProjectInfo, web: string, connection: string, extra: GitlabRepoConfig = { id, project }): RepoAccount {
  const description = extra.description?.trim(), prepare = extra.prepare, cleanup = extra.cleanup
  return { id, forge: 'gitlab', source: 'gitlab', connection, project, projectId: access.id, ...access.default_branch ? { defaultBranch: access.default_branch } : {}, web,
    ...description ? { description } : {}, ...prepare?.trim() ? { prepare } : {}, ...cleanup?.trim() ? { cleanup } : {} }
}
type GitlabProjectInfo = z.infer<typeof GitlabProject>
/**
 * Companion ids that would collide with the primary repository (`main`), a default-branch CI Thread (`ci:…`) or the first
 * path segment of a `gitlab/<repoId>/…` resource (`issues`, `merge_requests`, `commits`).
 */
export const RESERVED_REPO_IDS = ['main', 'ci', 'issues', 'merge_requests', 'commits'] as const
/** Rejects reserved and repeated companion ids before any project is probed. */
function checkCompanionIds(repos: readonly GitlabRepoConfig[]): void {
  const ids = new Set<string>()
  for (const repo of repos) {
    if ((RESERVED_REPO_IDS as readonly string[]).includes(repo.id)) {
      throw new SetupError('gitlabRepoReservedId', { repo: repo.id, reserved: RESERVED_REPO_IDS.join(', ') })
    }
    if (ids.has(repo.id)) throw new SetupError('gitlabRepoDuplicateId', { repo: repo.id })
    ids.add(repo.id)
  }
}
/** Rejects reserved and repeated additional-server ids; a server id is also its primary repository id. */
function checkServerIds(servers: readonly GitlabServerConfig[]): void {
  const reserved = [...RESERVED_REPO_IDS, GITLAB_PRIMARY] as const
  const ids = new Set<string>()
  for (const server of servers) {
    if ((reserved as readonly string[]).includes(server.id)) {
      throw new SetupError('gitlabServerReservedId', { server: server.id, reserved: reserved.join(', ') })
    }
    if (ids.has(server.id)) throw new SetupError('gitlabServerDuplicateId', { server: server.id })
    ids.add(server.id)
  }
}
/** Rejects a repository whose `connection` names no configured additional GitLab server. */
function checkExtraRepoConnections(extraRepos: readonly GitlabExtraRepoConfig[], servers: readonly GitlabServerConfig[]): void {
  const ids = servers.map(server => server.id)
  for (const repo of extraRepos) {
    if (!ids.includes(repo.connection)) {
      throw new SetupError('gitlabRepoUnknownConnection', { repo: repo.id, connection: repo.connection, servers: ids.length ? ids.join(', ') : 'none' })
    }
  }
}
/** Rejects a repository id used twice anywhere in the deployment's GitLab catalog. */
function checkGitlabRepoIds(repos: readonly GitlabRepoConfig[], servers: readonly GitlabServerConfig[], extraRepos: readonly GitlabExtraRepoConfig[]): void {
  const seen = new Set<string>()
  for (const id of ['main', ...repos.map(repo => repo.id), ...servers.map(server => server.id), ...extraRepos.map(repo => repo.id)]) {
    if (seen.has(id)) throw new SetupError('gitlabRepoDuplicateId', { repo: id })
    seen.add(id)
  }
}
/** One GitLab server to resolve: the primary connection or an additional server from the Source's `servers`. */
interface GitlabConnectionSpec {
  id: string
  primary: boolean
  url: string
  project: string
  cli: string
  identity: GitlabIdentityKind
  workerCli: string
  trigger: string
  /** For an additional server's primary project: what it holds and its prepare/cleanup command overrides. */
  description?: string
  prepare?: string
  cleanup?: string
  /** This connection's companion repositories, from `repos` (primary) or `extraRepos` (an additional server). */
  companions: readonly GitlabRepoConfig[]
  /** The additional server's configured id, absent for the primary server; used to name it in setup errors. */
  server?: string
}
/** One resolved GitLab connection: its account, catalog and connection record. */
interface ResolvedGitlabConnection {
  account: GitlabAccount
  forgeAccount: ForgeAccount
  connection: ForgeConnection
  repos: RepoAccount[]
}
async function resolveGitlabConnection(machine: Machine, spec: GitlabConnectionSpec, probe: Probe, path: string): Promise<ResolvedGitlabConnection> {
  const { url, project, companions, server } = spec
  const at: Record<string, string> = server ? { server } : {}
  if (!url) throw new SetupError(server ? 'gitlabServerUrlUnset' : 'gitlabUrlUnset', at)
  if (!project) throw new SetupError(server ? 'gitlabServerProjectUnset' : 'gitlabProjectUnset', at)
  if (!spec.cli) throw new SetupError(server ? 'gitlabServerCliUnset' : 'gitlabCliUnset', at)
  let cli: string
  try { cli = executable(spec.cli, path, workerBin(machine.stateDir)) } catch (error) {
    throw new SetupError(server ? 'gitlabServerCliMissing' : 'gitlabCliMissing', { ...at, output: reason(error) })
  }
  const { host, hostname } = new URL(url)
  const call: Call = (program, endpoint) => probe([program, 'api', '--hostname', host, endpoint])
  const api = (endpoint: string): Promise<string> => call(cli, endpoint)
  const text = await api('user').catch((error: unknown) => { throw new SetupError('gitlabCliSignedOut', { host, output: reason(error), ...at }) })
  const agent = parsed(GitlabUser, text)
  if (!agent) throw new SetupError('gitlabNoAccount', { host, ...at })
  const login = agent.username
  // A project or group access token signs glab in as a bot user, which is never a person's own account.
  if (spec.identity === 'personal' && agent.bot) throw new SetupError('gitlabPersonalBot', { account: login, host, ...at })
  // Use the canonical path returned by GitLab so a renamed or moved project matches what the API reports later.
  const access = parsed(GitlabProject, await api(`projects/${encodeURIComponent(project)}`).catch((error: unknown) => {
    throw new SetupError('gitlabProjectUnreadable', { account: login, project, host, output: reason(error), ...at })
  }))
  if (!access) throw new SetupError('gitlabProjectUnreported', { project, host, ...at })
  const repository = access.path_with_namespace
  const level = accessOf(access)
  if (level < DEVELOPER) throw new SetupError('gitlabProjectReadOnly', { account: login, project: repository, host, ...at })
  const primaryId = spec.primary ? 'main' : spec.id
  // Companion ids, then the configured paths, are checked before probing so an entry that can never resolve names itself.
  checkCompanionIds(companions)
  const configured = new Map<string, string>([[pathKey(project), primaryId], [pathKey(repository), primaryId]])
  for (const companion of companions) {
    if (configured.has(pathKey(companion.project))) throw new SetupError('gitlabRepoDuplicateProject', { project: companion.project, repo: companion.id, host, ...at })
    configured.set(pathKey(companion.project), companion.id)
  }
  // Canonical paths are compared as each companion resolves, so renamed projects that land on the primary or on another
  // companion's canonical path are caught too.
  const canonicalPaths = new Map<string, string>([[pathKey(repository), primaryId]])
  const extras: RepoAccount[] = []
  for (const companion of companions) {
    const info = parsed(GitlabProject, await api(`projects/${encodeURIComponent(companion.project)}`).catch((error: unknown) => {
      throw new SetupError('gitlabRepoUnreadable', { account: login, project: companion.project, repo: companion.id, host, output: reason(error), ...at })
    }))
    if (!info) throw new SetupError('gitlabRepoUnreported', { project: companion.project, repo: companion.id, host, ...at })
    const canonical = info.path_with_namespace
    const owner = canonicalPaths.get(pathKey(canonical))
    if (owner && owner !== companion.id) throw new SetupError('gitlabRepoDuplicateProject', { project: canonical, repo: companion.id, host, ...at })
    canonicalPaths.set(pathKey(canonical), companion.id)
    if (accessOf(info) < DEVELOPER) throw new SetupError('gitlabRepoReadOnly', { account: login, project: canonical, repo: companion.id, host, ...at })
    extras.push(gitlabRepo(companion.id, canonical, info, url, spec.id, companion))
  }
  const email = agent.commit_email || agent.email || `${agent.id}-${login}@users.noreply.${hostname}`
  const common = { cli, url, host, login, id: agent.id, email, projectId: access.id, trigger: spec.trigger, accessLevel: level,
    ...agent.bot ? { bot: true } : {} }
  const resolved: GitlabAccount = spec.identity === 'personal'
    ? { ...common, identity: 'personal', ...await resolveWorker(machine, spec.workerCli, call, cli, { id: agent.id, login }, host, path) }
    : { ...common, identity: 'dedicated', ...await dedicatedExpiry(api) }
  const account: ForgeAccount = { kind: 'gitlab', login, email, repository, web: url }
  // An additional server's primary project may carry its own description and prepare/cleanup commands; the primary
  // server's main repository keeps using the global Execution commands, as before.
  const primaryExtra: GitlabRepoConfig = { id: primaryId, project: repository,
    ...spec.description !== undefined ? { description: spec.description } : {},
    ...spec.prepare !== undefined ? { prepare: spec.prepare } : {},
    ...spec.cleanup !== undefined ? { cleanup: spec.cleanup } : {} }
  return { account: resolved, forgeAccount: account, connection: { id: spec.id, forge: 'gitlab', source: 'gitlab', account, web: url },
    repos: [gitlabRepo(primaryId, repository, access, url, spec.id, primaryExtra), ...extras] }
}
/**
 * Verify the agent's glab account on the configured GitLab server and its Developer (push) access to the configured project
 * and to each companion repository of the Source's `repos` list, then resolve any additional GitLab servers from `servers` and
 * their companion repositories from `extraRepos`. Every server keeps its own glab, identity, trigger, project and web address;
 * the Source polls all of them. Every probe is `<cli> api --hostname <host> …`, so glab never falls back to another signed-in
 * host. In personal mode it also checks the worker's glab and both tokens (`resolveWorker`).
 */
export async function resolveGitlab(machine: Machine, gitlab: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<Deployment> {
  const config = GitlabAccountsSchema.parse(gitlab ?? {})
  const { url, project, cli, identity, workerCli, trigger, repos, servers, extraRepos } = config
  const primary = await resolveGitlabConnection(machine, { id: GITLAB_PRIMARY, primary: true, url, project, cli, identity, workerCli, trigger, companions: repos }, probe, path)
  // Additional servers are validated after the primary server, so a primary setup error keeps its established code and order.
  checkServerIds(servers)
  checkExtraRepoConnections(extraRepos, servers)
  checkGitlabRepoIds(repos, servers, extraRepos)
  const hosts = new Set([new URL(url).host])
  for (const server of servers) {
    if (!server.url) throw new SetupError('gitlabServerUrlUnset', { server: server.id })
    if (!server.project) throw new SetupError('gitlabServerProjectUnset', { server: server.id })
    if (!server.cli) throw new SetupError('gitlabServerCliUnset', { server: server.id })
    const { host } = new URL(server.url)
    if (hosts.has(host)) throw new SetupError('gitlabServerDuplicateHost', { host, server: server.id })
    hosts.add(host)
  }
  const resolvedExtras: ResolvedGitlabConnection[] = []
  for (const server of servers) {
    const companions = extraRepos.filter(repo => repo.connection === server.id)
    resolvedExtras.push(await resolveGitlabConnection(machine, { ...server, primary: false, companions, server: server.id }, probe, path))
  }
  const all = [primary, ...resolvedExtras]
  const account = primary.forgeAccount
  return { ...machine, repository: account.repository, forges: ['gitlab'], connections: all.map(item => item.connection),
    repos: all.flatMap(item => item.repos), gitlab: primary.account,
    ...resolvedExtras.length ? { gitlabAccounts: Object.fromEntries(resolvedExtras.map(item => [item.connection.id, item.account])) } : {},
    account }
}
/**
 * The day a dedicated account's token expires, which the panel warns about ahead of time; nothing when GitLab cannot report
 * the token (before 15.5) or reports none, since a dedicated account's setup never fails on this read.
 */
async function dedicatedExpiry(api: (endpoint: string) => Promise<string>): Promise<Pick<GitlabAccount, 'expiresAt'>> {
  const answer = await api('personal_access_tokens/self').catch(() => undefined)
  const token = answer === undefined ? undefined : parsed(TokenSelf, answer)
  return token?.expires_at ? { expiresAt: token.expires_at } : {}
}
/** The scopes a personal mode worker token may hold; it must hold `read_api` and `write_repository`, and never `api`. */
const WORKER_SCOPES: readonly string[] = ['read_api', 'read_repository', 'write_repository', 'read_user']
const WORKER_REQUIRED: readonly string[] = ['read_api', 'write_repository']
const TokenSelf = z.object({ scopes: z.array(z.string()), expires_at: z.string().nullish() })
/** True when a probe failed with HTTP 404, which a GitLab before 15.5 answers for `personal_access_tokens/self`. */
const notFound = (error: unknown): boolean =>
  (!!error && typeof error === 'object' && 'code' in error && error.code === 404) || /\bHTTP 404\b|\b404 Not Found\b/.test(reason(error))
const listed = (scopes: readonly string[]): string => scopes.length ? scopes.join(', ') : 'none'
type Call = (program: string, endpoint: string) => Promise<string>
type Tokens = Pick<GitlabAccount, 'workerCli' | 'expiresAt' | 'workerExpiresAt' | 'tokenUnchecked'>
/**
 * Personal mode: the worker's glab must be signed in to the same account as `cli`, with a token that reads the API and
 * pushes but cannot write through the API, and `cli`'s token must hold `api`. A GitLab that cannot report a token (404, as
 * before 15.5, or an answer that does not parse) leaves the scopes unchecked rather than failing.
 */
async function resolveWorker(machine: Machine, name: string, call: Call, cli: string, agent: { id: number; login: string }, host: string,
  path: string): Promise<Tokens> {
  if (!name) throw new SetupError('gitlabWorkerCliUnset', { host })
  let workerCli: string
  try { workerCli = executable(name, path, workerBin(machine.stateDir)) } catch (error) { throw new SetupError('gitlabWorkerCliMissing', { host, output: reason(error) }) }
  const text = await call(workerCli, 'user').catch((error: unknown) => { throw new SetupError('gitlabWorkerCliSignedOut', { host, output: reason(error) }) })
  const worker = parsed(GitlabUser, text)
  if (!worker) throw new SetupError('gitlabWorkerCliSignedOut', { host })
  if (worker.id !== agent.id) throw new SetupError('gitlabWorkerOtherAccount', { account: agent.login, worker: worker.username, host })
  /** The token `program` holds, or undefined when GitLab cannot report it. */
  const token = async (program: string) => {
    const answer = await call(program, 'personal_access_tokens/self').catch((error: unknown) => {
      if (notFound(error)) return undefined
      throw new SetupError('gitlabTokenUnreadable', { host, output: reason(error) })
    })
    return answer === undefined ? undefined : parsed(TokenSelf, answer)
  }
  const [main, own] = [await token(cli), await token(workerCli)]
  if (main && !main.scopes.includes('api')) throw new SetupError('gitlabHostScopes', { scopes: listed(main.scopes), host })
  if (own) {
    const extra = own.scopes.filter(scope => !WORKER_SCOPES.includes(scope)), missing = WORKER_REQUIRED.filter(scope => !own.scopes.includes(scope))
    if (extra.length || missing.length) throw new SetupError('gitlabWorkerScopes', { extra: listed(extra), missing: listed(missing), host })
  }
  return { workerCli, ...main?.expires_at ? { expiresAt: main.expires_at } : {}, ...own?.expires_at ? { workerExpiresAt: own.expires_at } : {},
    ...main && own ? {} : { tokenUnchecked: true } }
}

const AuthStatus = z.object({ appId: z.string().regex(/^cli_[A-Za-z0-9]+$/), brand: z.enum(['feishu', 'lark']).default('feishu'), identities: z.object({ bot: z.object({ status: z.string() }) }) })
const BotInfo = z.object({ bot: z.object({ open_id: z.string().regex(/^ou_[A-Za-z0-9]+$/), app_name: z.string().default('') }) })
/**
 * Verify that the configured Feishu CLI is authenticated as a bot and restricted to strict mode `bot`.
 * Workers invoke this CLI as `lark-cli`, so a CLI that also permits a user identity would let workers act as that user.
 */
export async function resolveFeishuBot(machine: Machine, feishu: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<FeishuBot | undefined> {
  const { cli: name } = FeishuBotSchema.parse(feishu ?? {})
  if (!name) return undefined
  const fail = (error: unknown): never => { throw error instanceof SetupError ? error : new SetupError('feishuCliFailed', { output: reason(error) }) }
  let cli = ''
  try { cli = executable(name, path, workerBin(machine.stateDir)) } catch (error) { fail(error) }
  const run = (...args: string[]): Promise<string> => probe(['env', 'LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1', 'LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1', cli, ...args]).catch(fail)
  const text = await run('auth', 'status')
  const status = parsed(AuthStatus, text.slice(text.indexOf('{')))
  if (!status) return fail(new SetupError('feishuNoApp'))
  if (status.identities.bot.status !== 'ready') fail(new SetupError('feishuBotNotReady', { app: status.appId, status: status.identities.bot.status }))
  const mode = /strict-mode:\s*(\w+)/.exec(await run('config', 'strict-mode'))?.[1]
  if (mode !== 'bot') fail(new SetupError('feishuUserIdentity', { mode: mode ?? 'unknown' }))
  // `--format json` unwraps only `data`, whereas this endpoint returns the payload under `bot`.
  const info = parsed(BotInfo, (await run('api', 'GET', '/open-apis/bot/v3/info', '--as', 'bot', '--format', 'ndjson')).split('\n')[0] ?? '')
  if (!info) return fail(new SetupError('feishuNoBot'))
  return { cli, appId: status.appId, brand: status.brand, botId: info.bot.open_id, name: info.bot.app_name }
}

const MeegoAuth = z.object({ authenticated: z.boolean(), host: z.string().nullish() })
const MeegoMe = z.object({ user_key: z.string().regex(/^\d+$/), name_cn: z.string().nullish(), name_en: z.string().nullish() })
/** The first JSON value of a `meegle` answer, which prints nothing but JSON on success. */
const meegoJson = <T>(schema: z.ZodType<T>, text: string): T | undefined => parsed(schema, text.trim())
/**
 * Verify that the Meego Source's `meegle` exists and its profile is signed in, and read the account the agent writes under.
 * A problem here pauses only the Meego Source (`Setup.meegoProblem`), as a Feishu bot problem pauses only Feishu.
 */
export async function resolveMeego(machine: Machine, meego: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<MeegoCli | undefined> {
  const { cli: name, profile } = MeegoCliSchema.parse(meego ?? {})
  if (!name) return undefined
  let cli: string
  try { cli = executable(name, path, workerBin(machine.stateDir)) } catch (error) { throw new SetupError('meegoCliMissing', { output: reason(error) }) }
  const run = (...args: string[]): Promise<string> => probe([cli, '--profile', profile, ...args])
  const login = `${name} --profile ${profile} auth login --host <host>`
  const signedOut = (output = ''): never => { throw new SetupError('meegoSignedOut', { profile, login, ...output ? { output } : {} }) }
  const auth = meegoJson(MeegoAuth, await run('auth', 'status', '--format', 'json').catch((error: unknown) => signedOut(reason(error))))
  if (!auth?.authenticated) return signedOut()
  if (!auth.host) throw new SetupError('meegoHostUnknown', { profile })
  const me = meegoJson(MeegoMe, await run('user', 'me').catch((error: unknown) => signedOut(reason(error))))
  if (!me) return signedOut()
  // `lark_user_id` is a number wider than JSON numbers keep exactly, so it is read from the text as digits.
  const found = await run('user', 'search', '--user-keys', me.user_key).catch(() => '')
  const larkUserId = /"lark_user_id"\s*:\s*"?(\d+)/.exec(found)?.[1] ?? ''
  return { cli, profile, host: auth.host, userKey: me.user_key, name: me.name_cn || me.name_en || me.user_key, larkUserId }
}
