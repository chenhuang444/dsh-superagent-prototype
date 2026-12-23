/**
 * Host-side Git plumbing for a Gerrit deployment. Workers get no Gerrit credential: the host keeps a bare mirror of each
 * Gerrit project under the state directory, clones a ticket's worktree from that mirror, and makes every network call
 * (mirror fetch, upload push) itself, answering git's credential prompts from the netrc file through a temporary askpass
 * program. The secret never appears in argv, in a worker environment, in a log line or in an error message.
 */
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Deployment, GerritAccount, RepoAccount } from '../deployment.ts'
import { gerritOf } from '../deployment.ts'
import { GIT_LOCATION } from '../infra/environment.ts'
import { gerritCredential } from './gerrit-http.ts'
import type { Ticket } from '../core/index.ts'

/** One host git invocation: its arguments, working directory, extra environment and abort signal. */
export interface GitRunOptions {
  cwd?: string
  /** Environment variables added to the clean host git environment. */
  env?: Record<string, string | undefined>
  signal?: AbortSignal
  /** How long the command may run, in milliseconds (2 minutes by default; fetches allow more). */
  timeoutMs?: number
}
/** Runs one host `git` command and resolves with its standard output. @throws Error carrying git's diagnostics, never a secret */
export type GitRunner = (args: string[], options?: GitRunOptions) => Promise<string>
/** The default timeout of a host git command. */
const GIT_TIMEOUT_MS = 120_000

/**
 * The environment of every host git command: the operator's environment without git's repository-location variables
 * (`GIT_DIR` and friends), without inherited askpass programs or prompts, and with system, global and repository hooks
 * disabled, so the host's git acts only on the directory it is given and never runs a repository's own hook.
 */
export function cleanGitEnv(extra: Record<string, string | undefined> = {}, signal?: AbortSignal): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env }
  for (const name of [...GIT_LOCATION, 'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_TERMINAL_PROMPT', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS',
    'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'GIT_SSL_CAINFO', 'GIT_SSL_NO_VERIFY', 'GIT_SSH_COMMAND', 'GIT_SSH']) {
    delete env[name]
  }
  void signal
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = '/dev/null'
  env.GIT_TERMINAL_PROMPT = '0'
  return { ...env, ...extra }
}

/**
 * The host's git runner: runs `git` with `cleanGitEnv`, no hooks (`core.hooksPath=/dev/null`), no prompts and a timeout.
 * Errors keep git's diagnostics without the arguments of a request body.
 */
export function hostGit(): GitRunner {
  return (args, options = {}) => new Promise<string>((resolve, reject) => {
    const env = cleanGitEnv(options.env, options.signal)
    execFile('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      ...options.cwd ? { cwd: options.cwd } : {}, env: env as NodeJS.ProcessEnv, signal: options.signal, timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (!error) { resolve(stdout); return }
      if ((error as { name?: string }).name === 'AbortError') { reject(new Error('git was stopped')); return }
      const code = (error as { code?: unknown }).code
      const message = String(stderr ?? '').trim() || (typeof code === 'number' ? `exited with code ${code}` : String(error.message))
      reject(new Error(`git ${args.find(arg => !arg.startsWith('-')) ?? ''} failed: ${message.slice(0, 4000)}`))
    })
  })
}

/** The bare mirror of a Gerrit repository: `<stateDir>/gerrit-mirrors/<repoId>.git`; workers see it as `DSH_SUPERAGENT_GERRIT_MIRROR`. */
export const gerritMirrorPath = (stateDir: string, repoId: string): string => join(stateDir, 'gerrit-mirrors', `${repoId}.git`)

/** The URL git fetches and pushes a project through on `account`: the authenticated `/a/` namespace of the configured server. */
export const gerritRemoteUrl = (account: Pick<GerritAccount, 'url'>, project: string): string =>
  `${account.url}/a/${project.split('/').map(segment => encodeURIComponent(segment)).join('/')}`

/**
 * The askpass program git runs for a Gerrit URL. It reads the netrc file on every prompt, so the secret never sits in the
 * script, in argv, in git's configuration or in an environment variable; the file's mode is 0700 inside a private temp dir.
 */
export async function askpassScript(account: Pick<GerritAccount, 'credentialFile' | 'host' | 'url'>, path: string): Promise<string> {
  const host = account.host || new URL(account.url).host
  const source = `#!/usr/bin/env node
'use strict'
// Host-only askpass for Gerrit: answers git's Username/Password prompts from the netrc file named below, at prompt time.
const fs = require('node:fs')
const file = ${JSON.stringify(account.credentialFile)}
const host = ${JSON.stringify(host)}
function tokens(text) {
  const stripped = text.replace(/^[ \\t]*macdef\\b[^\\n]*\\n(?:.*\\n)*?\\n/gm, '')
  const out = []
  let index = 0
  while (index < stripped.length) {
    const char = stripped[index]
    if (/\\s/.test(char)) { index += 1; continue }
    if (char === '#') { while (index < stripped.length && stripped[index] !== '\\n') index += 1; continue }
    if (char === '"' || char === "'") {
      const quote = char
      let value = ''
      index += 1
      while (index < stripped.length && stripped[index] !== quote) {
        if (stripped[index] === '\\\\' && index + 1 < stripped.length) { value += stripped[index + 1]; index += 2; continue }
        value += stripped[index]; index += 1
      }
      index += 1
      out.push(value)
      continue
    }
    let value = ''
    while (index < stripped.length && !/\\s/.test(stripped[index])) { value += stripped[index]; index += 1 }
    out.push(value)
  }
  return out
}
function credential(text) {
  const hostname = host.replace(/:\\d+$/, '')
  const wanted = [host.toLowerCase(), hostname.toLowerCase()].filter((name, index, all) => name && all.indexOf(name) === index)
  const words = tokens(text)
  const entries = []
  let current
  for (let index = 0; index < words.length; index += 1) {
    const token = words[index]
    if (token === 'machine') { current = { machine: words[index + 1] || '' }; entries.push(current); index += 1 }
    else if (token === 'default') { current = {}; entries.push(current) }
    else if (token === 'login') { if (current) { current.login = words[index + 1] || ''; index += 1 } }
    else if (token === 'password') { if (current) { current.password = words[index + 1] || ''; index += 1 } }
    else if (token === 'account') { index += 1 }
  }
  const explicit = entries.find(entry => entry.machine !== undefined && wanted.includes(entry.machine.toLowerCase()))
  const fallback = entries.find(entry => entry.machine === undefined)
  const found = explicit || fallback
  return found && found.login && found.password ? found : undefined
}
const prompt = process.argv[2] || ''
let source
try { source = fs.readFileSync(file, 'utf8') } catch { process.exit(1) }
const found = credential(source)
if (!found) process.exit(1)
if (/^username/i.test(prompt)) { process.stdout.write(found.login + '\\n'); process.exit(0) }
if (/^password/i.test(prompt)) { process.stdout.write(found.password + '\\n'); process.exit(0) }
process.exit(1)
`
  await writeFile(path, source, { mode: 0o700 })
  await chmod(path, 0o700)
  return path
}

/**
 * The environment that lets one git call authenticate to Gerrit as the account: the askpass program above and, when
 * configured, the server's CA certificate. Prompts are disabled so a missing credential fails at once instead of hanging.
 */
export const gerritAuthEnv = (account: Pick<GerritAccount, 'caFile'>, askpass: string): Record<string, string | undefined> => ({
  GIT_ASKPASS: askpass, SSH_ASKPASS: askpass, GIT_TERMINAL_PROMPT: '0',
  ...account.caFile ? { GIT_SSL_CAINFO: account.caFile } : {},
})

/** Runs `work` with a temporary askpass program for `account`, removing it and its directory afterwards. */
export async function withAskpass<T>(account: GerritAccount, work: (askpass: string, authEnv: Record<string, string | undefined>) => Promise<T>): Promise<T> {
  // Read the credential first: a missing or unreadable entry fails here with a clear message, before any network call.
  await gerritCredential(account)
  const dir = await mkdtemp(join(tmpdir(), 'dsh-gerrit-askpass-'))
  try {
    const script = await askpassScript(account, join(dir, 'askpass.cjs'))
    return await work(script, gerritAuthEnv(account, script))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** In-process serialization of mirror updates: two tickets of one repository never fetch into the same mirror at once. */
const locks = new Map<string, Promise<unknown>>()
async function withLock<T>(name: string, work: () => Promise<T>): Promise<T> {
  const previous = locks.get(name) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(work)
  const tracked = next.catch(() => undefined)
  locks.set(name, tracked)
  try { return await next } finally { if (locks.get(name) === tracked) locks.delete(name) }
}

/** Characters git accepts in a branch name; the rest of a ticket short name becomes `-`. */
const BRANCH_UNSAFE = /[\s~^:?*[\\]+/g
/** A ticket short name as a branch: unsafe characters become `-`, runs of separators collapse, and an empty result falls back to `ticket`. */
export function branchOfName(name: string | undefined): string {
  const raw = (name ?? '').trim()
  const clean = raw.replace(BRANCH_UNSAFE, '-').replace(/\/{2,}/g, '/').replace(/\.\.+/g, '.').replace(/^[-./]+|[-./]+$/g, '').replace(/\.lock$/i, '')
  return clean || 'ticket'
}

/** The local branch the host checks out for a ticket's Gerrit worktree: its short name, made safe for git. */
export const gerritWorkBranch = (ticket: Pick<Ticket, 'execution'>): string => branchOfName(ticket.execution?.name)

/**
 * The branches that count as a ticket's own for an upload: its short name as written and as sanitized (the branch prepare
 * created), or a branch ending in either, such as `agent/<name>`. The target branch is not the ticket's own.
 */
export function ticketBranches(ticket: Pick<Ticket, 'execution'>): { names: string[]; branch: string } {
  const raw = (ticket.execution?.name ?? '').trim()
  const sanitized = branchOfName(raw)
  const names = [raw, sanitized].filter((name, index, all) => name && all.indexOf(name) === index)
  return { names, branch: sanitized }
}

/** A target branch name a host git command can use; unsafe ref syntax is refused before any fetch. */
const TARGET_BRANCH_UNSAFE = /[\s~^:?*[\\]/
/**
 * The branch a ticket's Gerrit change targets: the branch the requester named for the ticket (`explicit`), else the
 * repository's configured `targetBranch`, else its default branch. `undefined` when none is known.
 */
export function gerritTargetBranch(repo: Pick<RepoAccount, 'defaultBranch' | 'targetBranch'>, explicit?: string): string | undefined {
  return explicit?.trim() || repo.targetBranch?.trim() || repo.defaultBranch?.trim() || undefined
}
/**
 * Returns the usable target branch, or throws naming what to fix: no target and no default branch, or a branch name git
 * cannot address. The host fetches the branch fresh and verifies it exists.
 */
export function assertGerritTargetBranch(branch: string | undefined, project: string): string {
  if (!branch) throw new Error(`The target branch of ${project} is unknown; set a target branch or check the project's default branch`)
  if (TARGET_BRANCH_UNSAFE.test(branch) || branch === '.' || branch === '..' || branch.startsWith('-') || branch.startsWith('/')
    || branch.endsWith('/') || branch.includes('//') || branch.includes('..') || branch.endsWith('.lock')) {
    throw new Error(`The target branch ${JSON.stringify(branch)} of ${project} is not a usable git branch name`)
  }
  return branch
}
/**
 * Refreshes the persistent mirror's `refs/heads/<branch>` from a repository that just fetched the target from Gerrit, so
 * the ticket worktree can `git fetch origin <branch>` and rebase onto the target an upload just validated. The mirror's
 * other branches stay at the snapshot `prepareGerritWorkspace` fetched.
 */
export async function refreshGerritMirrorBranch(input: {
  mirror: string; branch: string; source: string; sourceRef?: string; git?: GitRunner; signal?: AbortSignal
}): Promise<void> {
  const git = input.git ?? hostGit()
  const exists = await git(['-C', input.mirror, 'rev-parse', '--git-dir'], { signal: input.signal }).then(() => true, () => false)
  if (!exists) return
  await withLock(input.mirror, async () => {
    await git(['-C', input.mirror, 'fetch', '--no-tags', input.source, `+${input.sourceRef ?? 'refs/heads/target'}:refs/heads/${input.branch}`],
      { signal: input.signal })
  })
}

/** One Gerrit ticket workspace to prepare: its repository, worktree directory and the ticket whose branch it gets. */
export interface PrepareGerritInput {
  deployment: Pick<Deployment, 'stateDir' | 'gerrit'>
  repo: RepoAccount
  ticket: Pick<Ticket, 'execution'>
  /** The ticket's worktree directory; a missing or empty directory is cloned from the mirror, a non-empty one is left alone. */
  directory: string
  signal?: AbortSignal
  /** Host git runner; tests inject a stand-in. */
  git?: GitRunner
  /** How long one network fetch may run, in milliseconds. */
  fetchTimeoutMs?: number
}

/** The empty or missing state of `directory`: true when it does not exist or holds no entries (so a clone may fill it). */
async function emptyOrMissing(directory: string): Promise<boolean> {
  try { return (await readdir(directory)).length === 0 } catch { return true }
}

/**
 * Ensures the ticket's Gerrit worktree exists and starts from its target branch, without giving the worker any Gerrit
 * credential:
 * 1. Ensures the host's bare mirror `<stateDir>/gerrit-mirrors/<repoId>.git` exists, points at the project's authenticated
 *    `/a/` URL and is updated from Gerrit with host-only netrc authentication (`+refs/heads/*:refs/heads/*`).
 * 2. When `directory` is missing or empty, clones the mirror into it, checks out the ticket's target branch (the ticket's
 *    `execution.targetBranch`, else `repo.targetBranch`, else `repo.defaultBranch`) and switches to a local branch named
 *    for the ticket (`gerritWorkBranch`), tracking `origin/<target>`, with the agent's name and commit email as its local
 *    identity. A non-empty directory is left as it is, so a retried launch keeps the worker's commits.
 * @throws Error with a clear message when the mirror cannot be fetched, the target branch is unknown or missing from the
 * mirror, or the clone fails.
 */
export async function prepareGerritWorkspace(input: PrepareGerritInput): Promise<void> {
  const { deployment, repo, ticket, directory } = input
  const account = gerritOf(deployment)
  if (repo.forge !== 'gerrit') throw new Error(`Repository ${repo.id} is not a Gerrit repository`)
  const project = repo.project
  const targetBranch = assertGerritTargetBranch(gerritTargetBranch(repo, ticket.execution?.targetBranch), project)
  const mirror = gerritMirrorPath(deployment.stateDir, repo.id)
  const mirrorHead = repo.defaultBranch ?? targetBranch
  const git = input.git ?? hostGit()
  const timeoutMs = input.fetchTimeoutMs ?? 300_000
  await withLock(mirror, async () => {
    const remote = gerritRemoteUrl(account, project)
    await withAskpass(account, async (_askpass, authEnv) => {
      const exists = await git(['-C', mirror, 'rev-parse', '--git-dir'], { signal: input.signal }).then(() => true, () => false)
      if (!exists) {
        await mkdir(dirname(mirror), { recursive: true })
        await git(['init', '--bare', mirror], { signal: input.signal })
      }
      const hasOrigin = await git(['-C', mirror, 'config', '--get', 'remote.origin.url'], { signal: input.signal }).then(() => true, () => false)
      if (!hasOrigin) await git(['-C', mirror, 'remote', 'add', 'origin', remote], { signal: input.signal })
      else await git(['-C', mirror, 'remote', 'set-url', 'origin', remote], { signal: input.signal })
      try {
        await git(['-C', mirror, 'fetch', '--prune', '--no-tags', 'origin', '+refs/heads/*:refs/heads/*'], { env: authEnv, signal: input.signal, timeoutMs })
      } catch (error) {
        throw new Error(`Could not fetch ${project} from Gerrit into ${mirror}: ${error instanceof Error ? error.message : String(error)}`)
      }
      const branch = await git(['-C', mirror, 'rev-parse', '--verify', `refs/heads/${targetBranch}`], { signal: input.signal })
        .then(() => true, () => false)
      if (!branch) {
        const named = targetBranch === repo.defaultBranch ? 'default branch' : 'target branch'
        throw new Error(`The ${named} ${targetBranch} of ${project} is not in the Gerrit mirror`)
      }
      await git(['-C', mirror, 'symbolic-ref', 'HEAD', `refs/heads/${mirrorHead}`], { signal: input.signal })
      if (!(await emptyOrMissing(directory))) return
      await mkdir(directory, { recursive: true })
      try {
        await git(['clone', mirror, directory], { signal: input.signal })
        const { branch: workBranch } = ticketBranches(ticket)
        // Clone starts on the mirror's HEAD (the default branch); switch to the ticket branch based on the target branch.
        if (workBranch !== targetBranch || targetBranch !== mirrorHead) {
          await git(['-C', directory, 'checkout', '-B', workBranch, `origin/${targetBranch}`], { signal: input.signal })
        }
        // Track the target branch so git status reports progress against what the change must land on, not the default.
        await git(['-C', directory, 'branch', '--set-upstream-to', `origin/${targetBranch}`, workBranch], { signal: input.signal })
        // The worker's commits must be authored and committed as the agent account; a local identity makes the default do so.
        if (account.login) await git(['-C', directory, 'config', 'user.name', account.login], { signal: input.signal })
        if (account.email) await git(['-C', directory, 'config', 'user.email', account.email], { signal: input.signal })
      } catch (error) {
        // A failed clone or checkout must not leave an empty or partial directory that a retry would mistake for a prepared workspace.
        await rm(directory, { recursive: true, force: true }).catch(() => {})
        throw error
      }
    })
  })
}
