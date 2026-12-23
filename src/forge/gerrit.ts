/**
 * The Gerrit forge: resolves the agent's Gerrit account, its project catalog and default branches through Gerrit's own REST
 * API (with a netrc credential and optional CA), reads repository paths and originals, and registers itself for the main
 * plugin entry. The Gerrit Source polls changes; the forge supplies account setup, analysis reads, reviews and the worker's
 * credential-free environment.
 */
import { lstat, readFile } from 'node:fs/promises'
import { z } from 'zod'
import { GerritAccountsSchema, type Deployment, type GerritAccount, type GerritRepoConfig, type Machine, type Probe, type RepoAccount }
  from '../deployment.ts'
import { CliError } from '../infra/commands.ts'
import { SetupError } from '../setup.ts'
import { readGerrit, readPath as readGerritPath } from '../sources/gerrit-read.ts'
import { parseNetrc, gerritRequest, type GerritCredential } from './gerrit-http.ts'
import { gerritReview } from './gerrit-change.ts'
import { gerritEnvironment } from './gerrit-environment.ts'
import { registerForge } from './index.ts'
import type { Forge, ForgeAccount, ForgeReview } from './types.ts'

const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const nonEmpty = (value: string | null | undefined): string | undefined => value?.trim() ? value.trim() : undefined
/** Gerrit project paths compare without case for duplicate configuration. */
const projectKey = (project: string): string => project.toLowerCase()
/** Companion repository ids that would collide with the primary repository, a secondary Gerrit connection's primary (`gerrit`) or the `gerrit/changes/…` resource prefix. */
export const GERRIT_RESERVED_REPO_IDS = ['main', 'gerrit', 'changes'] as const

const AccountDetailSchema = z.looseObject({
  _account_id: z.number().int().nullish(), name: z.string().nullish(), display_name: z.string().nullish(), email: z.string().nullish(),
  username: z.string().nullish(), tags: z.array(z.string()).nullish(), secondary_emails: z.array(z.string()).nullish(),
})
const EmailListSchema = z.array(z.looseObject({ email: z.string(), preferred: z.boolean().nullish() }))
const GroupListSchema = z.array(z.looseObject({ name: z.string().nullish(), id: z.string().nullish() }))
const UsernameSchema = z.union([z.string(), z.looseObject({ username: z.string() })])
const AccountQuerySchema = z.array(z.looseObject({ _account_id: z.number().int().nullish(), username: z.string().nullish(), email: z.string().nullish() }))
const ProjectSchema = z.looseObject({ name: z.string().nullish(), id: z.string().nullish() })
const HeadSchema = z.looseObject({ ref: z.string().nullish() })

/** The HTTP status of an auth refusal (bad HTTP password or auth token, or a credential not allowed on the endpoint). */
const authStatus = (error: unknown): number | undefined => error instanceof CliError && (error.code === 401 || error.code === 403) ? error.code : undefined
const authFailed = (host: string, error: unknown): never => { throw new SetupError('gerritAuthFailed', { host, status: String(authStatus(error) ?? '') }) }

/**
 * Verifies the credential file: an absolute path to a regular, non-symlink file readable only by its owner (no group or
 * other bits), holding a netrc entry for `host` with a login and password. Returns the parsed credential for this setup
 * run; every request still reads the file again.
 */
async function checkCredentialFile(file: string, host: string): Promise<GerritCredential> {
  if (!file.startsWith('/')) throw new SetupError('gerritCredentialFile', { host, output: `${file} is not an absolute path` })
  let stat
  try { stat = await lstat(file) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new SetupError('gerritCredentialMissing', { output: file })
    throw new SetupError('gerritCredentialFile', { host, output: reason(error) })
  }
  if (stat.isSymbolicLink()) throw new SetupError('gerritCredentialFile', { host, output: `${file} is a symbolic link` })
  if (!stat.isFile()) throw new SetupError('gerritCredentialFile', { host, output: `${file} is not a regular file` })
  if ((stat.mode & 0o077) !== 0) {
    throw new SetupError('gerritCredentialFile', { host, output: `${file} has mode ${(stat.mode & 0o777).toString(8).padStart(4, '0')}; make it readable only by its owner (0600)` })
  }
  let text: string
  try { text = await readFile(file, 'utf8') } catch (error) { throw new SetupError('gerritCredentialFile', { host, output: reason(error) }) }
  const credential = parseNetrc(text, host)
  if (!credential) throw new SetupError('gerritCredentialFile', { host, output: `no netrc entry for ${host} with a login and password in ${file}` })
  return credential
}

/** Verifies the optional CA file: an absolute path to a readable PEM certificate file. */
async function checkCaFile(file: string): Promise<void> {
  if (!file.startsWith('/')) throw new SetupError('gerritCaInvalid', { file, output: 'not an absolute path' })
  try {
    const text = await readFile(file, 'utf8')
    if (!text.includes('-----BEGIN CERTIFICATE-----')) throw new Error('no PEM certificate in the file')
  } catch (error) { throw new SetupError('gerritCaInvalid', { file, output: reason(error) }) }
}

/** Rejects reserved and repeated companion ids before any project is probed. */
function checkCompanionIds(repos: readonly GerritRepoConfig[]): void {
  const ids = new Set<string>()
  for (const repo of repos) {
    if ((GERRIT_RESERVED_REPO_IDS as readonly string[]).includes(repo.id)) {
      throw new SetupError('gerritRepoReservedId', { repo: repo.id, reserved: GERRIT_RESERVED_REPO_IDS.join(', ') })
    }
    if (ids.has(repo.id)) throw new SetupError('gerritRepoDuplicateId', { repo: repo.id })
    ids.add(repo.id)
  }
}

/** A catalog entry for a resolved Gerrit project, keeping only non-empty description, target branch and command overrides. */
function gerritRepo(id: string, project: string, defaultBranch: string, url: string, extra: GerritRepoConfig = { id, project }): RepoAccount {
  const description = extra.description?.trim(), prepare = extra.prepare, cleanup = extra.cleanup, targetBranch = extra.targetBranch?.trim()
  return { id, forge: 'gerrit', source: 'gerrit', connection: 'gerrit', project, defaultBranch, web: url,
    ...targetBranch ? { targetBranch } : {}, ...description ? { description } : {}, ...prepare?.trim() ? { prepare } : {},
    ...cleanup?.trim() ? { cleanup } : {} }
}

/**
 * Resolves a Gerrit connection from the Gerrit Source's configuration: the netrc credential and its file checks, the
 * account behind it (`/a/accounts/self/detail` first, then username/emails/groups and an account query by username), the
 * primary project and companions with their default branches from `HEAD` (fallback `master`), and the identity rules
 * (personal mode refuses a service user). `primary` names the deployment's primary forge: a Gerrit-primary deployment's
 * primary repository is `main`, while the Gerrit added to a GitLab/GitHub deployment gets the secondary id `gerrit`.
 * @throws SetupError
 */
export async function resolveGerrit(machine: Machine, config: unknown, _probe?: Probe, _path?: string, primary = true): Promise<Deployment> {
  const accounts = GerritAccountsSchema.parse(config ?? {})
  const { url, project, credential, ca, identity, trigger, targetBranch, repos: companions } = accounts
  if (!url) throw new SetupError('gerritUrlUnset')
  if (!project) throw new SetupError('gerritProjectUnset')
  if (!credential) throw new SetupError('gerritCredentialUnset')
  const { host } = new URL(url)
  const netrc = await checkCredentialFile(credential, host)
  if (ca) await checkCaFile(ca)

  const stub: GerritAccount = { url, host, web: url, project, login: '', accountId: 0, email: '', emails: [], identity, trigger,
    credentialFile: credential, ...ca ? { caFile: ca } : {}, serviceUser: false }
  /** One optional setup read; an auth refusal fails setup, any other failure leaves the fallback to run. */
  async function optional<T>(schema: z.ZodType<T>, path: string): Promise<T | undefined> {
    try {
      const answer = await gerritRequest<unknown>(stub, { path })
      const parsedResult = schema.safeParse(answer)
      return parsedResult.success ? parsedResult.data : undefined
    } catch (error) {
      if (authStatus(error)) authFailed(host, error)
      return undefined
    }
  }

  // `/accounts/self` may 404 on some instances, so the detail endpoint is the primary read and the sub-resources the fallback.
  let detail: z.infer<typeof AccountDetailSchema> | undefined
  let failure: unknown
  try {
    const raw = await gerritRequest<unknown>(stub, { path: 'accounts/self/detail' })
    const parsedDetail = AccountDetailSchema.safeParse(raw)
    if (parsedDetail.success && parsedDetail.data._account_id != null) detail = parsedDetail.data
    else failure = new Error('Gerrit did not report the account in /accounts/self/detail')
  } catch (error) {
    if (authStatus(error)) authFailed(host, error)
    failure = error
  }
  let username = nonEmpty(detail?.username)
  if (!username) {
    const answer = await optional(UsernameSchema, 'accounts/self/username')
    if (answer !== undefined) username = nonEmpty(typeof answer === 'string' ? answer : answer.username)
  }
  const listed = await optional(EmailListSchema, 'accounts/self/emails')
  const emails: string[] = []
  const addEmail = (value: string | null | undefined): void => {
    const email = nonEmpty(value)
    if (email && !emails.some(item => item.toLowerCase() === email.toLowerCase())) emails.push(email)
  }
  for (const item of listed ?? []) addEmail(item.email)
  addEmail(detail?.email)
  for (const item of detail?.secondary_emails ?? []) addEmail(item)
  const preferred = nonEmpty(listed?.find(item => item.preferred)?.email) ?? nonEmpty(detail?.email) ?? emails[0] ?? ''
  if (preferred) {
    const at = emails.findIndex(item => item.toLowerCase() === preferred.toLowerCase())
    if (at > 0) emails.unshift(...emails.splice(at, 1))
  }
  const groups = await optional(GroupListSchema, 'accounts/self/groups') ?? []
  let accountId = detail?._account_id ?? undefined
  const login = username ?? netrc.login
  if (accountId == null) {
    // Resolve the numeric account id by querying the account by its username (or email), as setup may be on a Gerrit whose
    // detail endpoint is unavailable to this credential.
    const terms: { field: 'username' | 'email'; value: string }[] = []
    const addTerm = (field: 'username' | 'email', value: string | undefined): void => {
      if (value && !terms.some(term => term.field === field && term.value.toLowerCase() === value.toLowerCase())) terms.push({ field, value })
    }
    addTerm('username', username)
    addTerm(netrc.login.includes('@') ? 'email' : 'username', netrc.login)
    addTerm('email', preferred || emails[0])
    for (const term of terms) {
      const found = await optional(AccountQuerySchema, `accounts/?q=${encodeURIComponent(`${term.field}:${term.value}`)}`)
      if (!found) continue
      const match = found.find(item => term.field === 'username'
        ? !!item.username && item.username.toLowerCase() === term.value.toLowerCase()
        : !!item.email && item.email.toLowerCase() === term.value.toLowerCase())
      const pick = match ?? (found.length === 1 ? found[0] : undefined)
      if (pick?._account_id != null) { accountId = pick._account_id; break }
    }
  }
  if (accountId == null) throw new SetupError('gerritNoAccount', { host, ...failure ? { output: reason(failure) } : {} })
  const tags = detail?.tags ?? []
  const serviceUser = tags.some(tag => tag.toUpperCase() === 'SERVICE_USER')
    || groups.some(group => !!group.name && group.name.trim().toLowerCase() === 'service users')
  if (identity === 'personal' && serviceUser) throw new SetupError('gerritPersonalServiceUser', { account: login || String(accountId) })

  // Read the primary project, then the companions: canonical names come from Gerrit so a renamed project still matches.
  async function readProject(name: string, repo?: string): Promise<string> {
    let answer: unknown
    try { answer = await gerritRequest<unknown>(stub, { path: `projects/${encodeURIComponent(name)}` }) }
    catch (error) {
      if (authStatus(error)) authFailed(host, error)
      const account = login || String(accountId)
      if (repo) throw new SetupError('gerritRepoUnreadable', { account, project: name, repo, output: reason(error) })
      throw new SetupError('gerritProjectUnreadable', { account, project: name, output: reason(error) })
    }
    const parsedProject = ProjectSchema.safeParse(answer)
    const canonical = parsedProject.success ? nonEmpty(parsedProject.data.name) : undefined
    if (!canonical) {
      if (repo) throw new SetupError('gerritRepoUnreported', { project: name, repo })
      throw new SetupError('gerritProjectUnreported', { project: name })
    }
    return canonical
  }
  /** The default branch from a project's HEAD ref; `master` when HEAD cannot be read, an error for a non-branch ref. */
  async function headBranch(name: string): Promise<string> {
    let raw: unknown
    try { raw = await gerritRequest<unknown>(stub, { path: `projects/${encodeURIComponent(name)}/HEAD` }) }
    catch (error) {
      if (authStatus(error)) authFailed(host, error)
      return 'master'
    }
    const parsedHead = HeadSchema.safeParse(raw)
    const ref = parsedHead.success ? nonEmpty(parsedHead.data.ref) : undefined
    if (!ref) return 'master'
    if (!ref.startsWith('refs/heads/')) throw new SetupError('gerritHeadUnknown', { project: name })
    return ref.slice('refs/heads/'.length) || 'master'
  }
  const canonical = await readProject(project)
  const primaryId = primary ? 'main' : 'gerrit'
  checkCompanionIds(companions)
  const configured = new Map<string, string>([[projectKey(project), primaryId], [projectKey(canonical), primaryId]])
  for (const companion of companions) {
    if (configured.has(projectKey(companion.project))) throw new SetupError('gerritRepoDuplicateProject', { project: companion.project, repo: companion.id })
    configured.set(projectKey(companion.project), companion.id)
  }
  const primaryBranch = await headBranch(canonical)
  const canonicalPaths = new Map<string, string>([[projectKey(canonical), primaryId]])
  const extras: RepoAccount[] = []
  for (const companion of companions) {
    const companionProject = await readProject(companion.project, companion.id)
    const owner = canonicalPaths.get(projectKey(companionProject))
    if (owner && owner !== companion.id) throw new SetupError('gerritRepoDuplicateProject', { project: companionProject, repo: companion.id })
    canonicalPaths.set(projectKey(companionProject), companion.id)
    extras.push(gerritRepo(companion.id, companionProject, await headBranch(companionProject), url, companion))
  }
  const email = preferred || emails[0] || ''
  const resolved: GerritAccount = { url, host, web: url, project: canonical, login, accountId, email, emails, identity, trigger,
    credentialFile: credential, ...ca ? { caFile: ca } : {}, serviceUser }
  const account: ForgeAccount = { kind: 'gerrit', login, email, repository: canonical, web: url }
  const repos = [gerritRepo(primaryId, canonical, primaryBranch, url,
    { id: primaryId, project: canonical, ...targetBranch ? { targetBranch } : {} }), ...extras]
  return { ...machine, repository: canonical, repos, gerrit: resolved, account, forges: ['gerrit'],
    connections: [{ id: 'gerrit', forge: 'gerrit', source: 'gerrit', account, web: url }] }
}

export const gerritForge: Forge = {
  kind: 'gerrit',
  source: 'gerrit',
  setupFields: ['url', 'project', 'credential', 'ca', 'identity', 'trigger', 'targetBranch', 'repos'] satisfies (keyof typeof GerritAccountsSchema.shape)[],
  resolve: (machine, config, probe, path, primary) => resolveGerrit(machine, config, probe, path, primary),
  environment: gerritEnvironment,
  review: gerritReview as ForgeReview<never>,
  readPath: (commands, repo, path, kind) => readGerritPath(commands, repo, path, kind),
  resource: { prefix: 'gerrit/', read: readGerrit },
  threadExample: 'gerrit:<number>',
  skill: 'gerrit',
}
registerForge(gerritForge)
