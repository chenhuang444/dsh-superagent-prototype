/**
 * The Executor tools of a Gerrit deployment: the host writes to Gerrit for a worker, on the ticket's own changes only,
 * signed and tagged, with no vote, submit or abandon. A stand-in Gerrit server answers `Commands.gerrit` and the git push
 * protocol, so the tests exercise the tools, the upload and the change binding together without a live Gerrit.
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
// The Executor tools first: they load the resources the shared tool primitives read.
import { executorTools, type ExecutorToolsHost } from '../src/app/tools/executor.ts'
import { gerritForge } from '../src/forge/gerrit.ts'
import { gitlabForge } from '../src/forge/gitlab.ts'
import type { Ticket, Trigger } from '../src/core/index.ts'
import { Commands, CliError } from '../src/infra/commands.ts'
import { KV, type Family, type GerritUploadRecord, type Key } from '../src/kv.ts'
import type { Group, Thread } from '../src/core/index.ts'
import type { SourceContext } from '../src/sources/host.ts'
import { gerritTools, type GerritToolsOptions } from '../src/app/tools/gerrit.ts'
import type { Tool } from '../src/app/tools/tool.ts'
import { hostGit, type GitRunner } from '../src/forge/gerrit-git.ts'
import { gerritThread, gerritThreadKey } from '../src/sources/gerrit-trigger.ts'
import { PREFIX } from '../src/sources/gerrit-identity.ts'
import { testGerrit, testGerritDeployment, testGerritRepo, testMixedDeployment } from './fixtures/deployment.ts'
import { gitEnv } from './fixtures/git.ts'

const roots: string[] = []
vi.setConfig({ testTimeout: 60_000 })
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const AGENT = { name: 'agent-bot', email: 'agent-bot@example.com' }
const OWNER = { GIT_AUTHOR_NAME: 'Owner', GIT_AUTHOR_EMAIL: 'owner@example.com', GIT_COMMITTER_NAME: 'Owner', GIT_COMMITTER_EMAIL: 'owner@example.com' }
const SECRET = 's3cret-token-xyz'
const WEB = 'https://gerrit.example.com'
const PROJECT = 'infra/widgets'
const REMOTE = `${WEB}/a/${PROJECT}`
const ALICE = { _account_id: 2001, username: 'alice', email: 'alice@example.com', name: 'Alice' }

function gitSync(args: string[], cwd: string, extra: Record<string, string> = {}): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv({ GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: AGENT.name, GIT_AUTHOR_EMAIL: AGENT.email, GIT_COMMITTER_NAME: AGENT.name, GIT_COMMITTER_EMAIL: AGENT.email, ...extra }) }).trim()
}
interface FakeMessage { id: string; author: Record<string, unknown>; date: string; message: string; tag?: string; _revision_number?: number }
interface FakeComment { id: string; path: string; line?: number; side?: string; patch_set?: number; in_reply_to?: string; message: string; unresolved?: boolean; tag?: string
  author: Record<string, unknown>; updated: string; range?: { start_line: number; end_line: number } }
interface FakeChange {
  number: number; project: string; changeId: string; subject: string; status: 'NEW' | 'MERGED' | 'ABANDONED'
  commit: string; patchset: number; topic?: string; branch: string; owner: Record<string, unknown>
  messages: FakeMessage[]; comments: Record<string, FakeComment[]>; reviewers: string[]; attention: { user: string; reason: string }[]
}
interface ReviewBody { message?: string; tag?: string; notify?: string; omit_duplicate_comments?: boolean
  comments?: Record<string, { line?: number; side?: string; in_reply_to?: string; message?: string; unresolved?: boolean }[]> }
interface PushRecord { refspec: string; sha: string; askpassPassword: string }
interface Env {
  root: string; worktree: string; netrc: string; main: string; git: GitRunner
  account: ReturnType<typeof testGerrit>; deployment: ReturnType<typeof testGerritDeployment>
  ctx: SourceContext; tickets: Map<string, Ticket>; threads: Map<string, Thread>; triggers: Map<string, Trigger>; kv: Map<string, unknown>
  changes: Map<number, FakeChange>; calls: { method: string; path: string; body?: unknown }[]; pushes: PushRecord[]
  addTicket(ticket: Ticket): void
  addTrigger(trigger: Trigger): void
  addChange(change: Partial<FakeChange> & { number: number; project?: string }): FakeChange
  addThread(key: string, options?: { context?: string[] }): void
  /** A ticket commit on the ticket branch. */
  commit(files: Record<string, string>, message: string, identity?: { author?: string }): string
  /** Makes the stand-in server reject pushes with `message` when set. */
  failPush?: string
  run(ticketId: string, name: string, args: unknown, options?: GerritToolsOptions): Promise<unknown>
  upload(ticketId: string, repoId?: string): GerritUploadRecord | undefined
  triggerOf(changeNumber: number, options?: { repoId?: string; project?: string; id?: string }): Trigger
  ticketOf(fields?: Partial<Ticket> & { id?: string }): Ticket
}
/** Builds a stand-in Gerrit server and a Source context over one ticket workspace. */
function makeEnv(options: { identity?: 'dedicated' | 'personal'; mixed?: boolean; group?: { id: string; name: string }; project?: string } = {}): Env {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gerrit-tools-')))
  roots.push(root)
  const project = options.project ?? PROJECT
  const server = join(root, 'server', 'widgets.git')
  mkdirSync(join(root, 'server'), { recursive: true })
  gitSync(['init', '--bare', '-b', 'main', server], root)
  const seed = join(root, 'seed')
  mkdirSync(seed)
  gitSync(['init', '-b', 'main', seed], seed)
  writeFileSync(join(seed, 'README.md'), 'widgets\n')
  gitSync(['add', 'README.md'], seed)
  gitSync(['commit', '-m', 'Initial commit'], seed, OWNER)
  gitSync(['push', server, 'main:refs/heads/main'], seed)
  const main = gitSync(['rev-parse', 'refs/heads/main'], server)
  const netrc = join(root, 'gerrit.netrc')
  writeFileSync(netrc, `machine gerrit.example.com login agent-bot password ${SECRET}\n`, { mode: 0o600 })
  chmodSync(netrc, 0o600)
  const account = testGerrit({ credentialFile: netrc, emails: ['agent-bot@example.com', 'agent@example.org'], identity: options.identity ?? 'dedicated' })
  const worktree = join(root, 'worktrees', 'fix-gap')
  mkdirSync(join(root, 'worktrees'), { recursive: true })
  gitSync(['clone', server, worktree], root)
  gitSync(['checkout', '-b', 'fix-gap'], worktree)
  gitSync(['config', 'user.name', AGENT.name], worktree)
  gitSync(['config', 'user.email', AGENT.email], worktree)
  const repo = testGerritRepo('main', project, { defaultBranch: 'main' })
  const deployment = options.mixed
    ? testMixedDeployment({ stateDir: root, gerrit: account })
    : testGerritDeployment({ stateDir: root, gerrit: account, repos: [repo] })
  const agentAuthor = { _account_id: account.accountId, username: account.login, email: account.email, name: 'Agent Bot' }
  const accounts: Record<string, unknown>[] = [
    agentAuthor, ALICE, { _account_id: 2002, username: 'bob', email: 'bob@example.com', name: 'Bob' },
    { _account_id: 2003, username: 'svc-bot', email: 'svc@example.com', name: 'Service Bot', tags: ['SERVICE_USER'] },
  ]
  const findAccount = (who: string): Record<string, unknown> | undefined =>
    accounts.find(item => [String(item._account_id), item.username, item.email, item.name].some(value => value === who))
  const changes = new Map<number, FakeChange>()
  const calls: { method: string; path: string; body?: unknown }[] = []
  const pushes: PushRecord[] = []
  let seq = 0
  let nextNumber = 101
  const changeOf = (projectName: string, number: number): FakeChange => {
    const found = changes.get(number)
    if (!found || found.project !== projectName) throw new CliError(`change ${number} not found`, 404)
    return found
  }
  const changeInfo = (change: FakeChange) => ({ _number: change.number, project: change.project, change_id: change.changeId, status: change.status,
    current_revision: change.commit, current_revision_number: change.patchset,
    revisions: { [change.commit]: { _number: change.patchset, commit: change.commit } } })
  const changeDetail = (change: FakeChange) => ({ _number: change.number, project: change.project, change_id: change.changeId, subject: change.subject,
    status: change.status, branch: change.branch, topic: change.topic, owner: change.owner, current_revision: change.commit,
    current_revision_number: change.patchset, messages: change.messages, labels: {} })
  const commentsMap = (change: FakeChange) => Object.fromEntries(Object.entries(change.comments)
    .map(([path, list]) => [path, list.map(({ path: _path, ...rest }) => rest)]))
  const applyReview = (change: FakeChange, review: ReviewBody): unknown => {
    if (review.message !== undefined) {
      change.messages.push({ id: `msg-${++seq}`, author: agentAuthor, date: '2026-09-09 00:00:00.000000000', message: review.message,
        ...review.tag ? { tag: review.tag } : {}, _revision_number: change.patchset })
    }
    for (const [path, list] of Object.entries(review.comments ?? {})) {
      for (const item of list) {
        const parent = item.in_reply_to ? Object.values(change.comments).flat().find(comment => comment.id === item.in_reply_to) : undefined
        const comment: FakeComment = { id: `cmt-${++seq}`, path, ...item.line != null ? { line: item.line } : {}, side: item.side ?? 'REVISION',
          patch_set: change.patchset, ...item.in_reply_to ? { in_reply_to: item.in_reply_to } : {}, message: item.message ?? '',
          unresolved: item.unresolved ?? parent?.unresolved ?? false, ...review.tag ? { tag: review.tag } : {}, author: agentAuthor,
          updated: '2026-09-09 00:00:00.000000000' }
        ;(change.comments[path] ??= []).push(comment)
      }
    }
    return { labels: {} }
  }
  const rest = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    calls.push({ method, path, ...body !== undefined ? { body } : {} })
    if (method === 'GET' && path.startsWith('changes/?')) {
      const query = new URLSearchParams(path.slice('changes/?'.length)).get('q') ?? ''
      const wantedProject = /(?:^|\s)project:(\S+)/.exec(query)?.[1]
      const changeId = /(?:^|\s)change:(\S+)/.exec(query)?.[1]
      return [...changes.values()].filter(change => (!wantedProject || change.project === wantedProject) && (!changeId || change.changeId === changeId)).map(changeInfo)
    }
    const detail = /^changes\/(.+?)~(\d+)(?:\?.*)?$/.exec(path)
    if (method === 'GET' && detail) return changeDetail(changeOf(decodeURIComponent(detail[1]!), Number(detail[2])))
    const sub = /^changes\/(.+?)~(\d+)\/(messages|comments|reviewers|attention|revisions\/current\/review)(?:\?.*)?$/.exec(path)
    if (sub) {
      const change = changeOf(decodeURIComponent(sub[1]!), Number(sub[2]))
      if (method === 'GET' && sub[3] === 'messages') return change.messages
      if (method === 'GET' && sub[3] === 'comments') return commentsMap(change)
      if (method === 'POST' && sub[3] === 'revisions/current/review') return applyReview(change, body as ReviewBody)
      if (method === 'POST' && sub[3] === 'reviewers') {
        const person = findAccount((body as { reviewer: string }).reviewer)
        if (!person) throw new CliError('Reviewer not found', 400)
        const id = String(person._account_id)
        if (!change.reviewers.includes(id)) change.reviewers.push(id)
        return person
      }
      if (method === 'POST' && sub[3] === 'attention') {
        const { user, reason } = body as { user: string; reason: string }
        const person = findAccount(user)
        if (!person) throw new CliError('user not found', 400)
        const id = String(person._account_id)
        const allowed = change.reviewers.includes(id) || String(change.owner._account_id) === id
        if (!allowed) throw new CliError('user is not a reviewer', 400)
        change.attention.push({ user: id, reason })
        return person
      }
    }
    const lookup = /^accounts\/(.+?)\/detail(?:\?.*)?$/.exec(path)
    if (method === 'GET' && lookup) {
      const person = findAccount(decodeURIComponent(lookup[1]!))
      if (!person) throw new CliError('Account not found', 404)
      return person
    }
    throw new Error(`Unexpected Gerrit ${method} ${path}`)
  }
  vi.spyOn(Commands.prototype, 'gerrit').mockImplementation(async (schema, method, path, body) => {
    const value = await rest(method, path, body)
    return schema.parse(value)
  })
  const real = hostGit()
  const git: GitRunner = async (args, run = {}) => {
    const isPush = args.includes('push')
    const isFetch = args.includes('fetch')
    let remoteAt = args.findIndex(arg => arg.startsWith(`${WEB}/a/`))
    if (isFetch && remoteAt === -1 && args.includes('origin')) {
      const c = args.indexOf('-C')
      const repoDir = c !== -1 ? args[c + 1] : undefined
      const configured = repoDir ? (() => { try { return gitSync(['-C', repoDir, 'config', '--get', 'remote.origin.url'], repoDir) } catch { return '' } })() : ''
      if (configured.startsWith(`${WEB}/a/`)) remoteAt = args.indexOf('origin')
    }
    if (isPush) {
      const bare = args[args.indexOf('-C') + 1]!
      const refspec = args.at(-1)!
      const askpass = run.env?.GIT_ASKPASS ?? ''
      const askpassPassword = askpass ? execFileSync(askpass, [`Password for 'https://agent-bot@gerrit.example.com':`], { encoding: 'utf8' }).trim() : ''
      if (env.failPush) throw new Error(`git push failed: remote: ${env.failPush}`)
      const sha = (await real(['-C', bare, 'rev-parse', 'refs/heads/work'])).trim()
      const message = await real(['-C', bare, 'log', '-1', '--format=%B', sha])
      const changeId = /^Change-Id: (I[0-9a-f]{40})\s*$/m.exec(message)?.[1]
      if (!changeId) throw new Error('git push failed: remote: ERROR: missing Change-Id')
      const [destination = '', ...optionParts] = refspec.split('%')
      const branch = /^refs\/heads\/[^:]+:refs\/for\/(.+)$/.exec(destination)?.[1] ?? ''
      const topic = optionParts.map(part => /^topic=(.*)$/.exec(part)?.[1]).find(Boolean)
      const existing = [...changes.values()].find(change => change.changeId === changeId)
      const number = existing?.number ?? nextNumber++
      const patchset = existing ? existing.patchset + 1 : 1
      const subject = (await real(['-C', bare, 'log', '-1', '--format=%s', sha])).trim()
      changes.set(number, { ...existing ?? { number, project, changeId, subject, status: 'NEW', owner: agentAuthor, messages: [], comments: {}, reviewers: [], attention: [] },
        project, changeId, status: 'NEW', commit: sha, patchset, branch, ...topic ? { topic: decodeURIComponent(topic) } : {} })
      await real(['-C', server, 'fetch', bare, `+refs/heads/work:refs/changes/${String(number % 100).padStart(2, '0')}/${number}/${patchset}`])
      pushes.push({ refspec, sha, askpassPassword })
      return ''
    }
    if (isFetch && remoteAt !== -1) return await real(args.map((arg, index) => index === remoteAt ? server : arg), run)
    return await real(args, run)
  }
  const tickets = new Map<string, Ticket>()
  const threads = new Map<string, Thread>()
  const triggers = new Map<string, Trigger>()
  const kv = new Map<string, unknown>()
  const groups = new Map<string, Group>()
  if (options.group) groups.set(options.group.id, { id: options.group.id, name: options.group.name, directory: '', repos: [],
    origin: { triggerId: '', triggerIds: [] }, createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-01T00:00:00Z' })
  const addThread = (key: string, threadOptions: { context?: string[] } = {}): void => {
    if (threads.has(key)) return
    threads.set(key, { key, ref: { source: 'gerrit', id: key.slice('gerrit:'.length) }, createdAt: '2026-09-01T00:00:00Z',
      subscriptions: [], correlated: [], pending: [], meta: {}, ...threadOptions.context ? { context: threadOptions.context } : {} })
  }
  const commands = new Commands(() => env.deployment, {}, new AbortController().signal)
  const ctx = {
    deployment, commands, ready: Promise.resolve(), configured: () => true, config: () => undefined,
    receive: async () => ({ admitted: true }), atomic: <T>(work: () => T) => work(),
    state: {
      get: <V>(name: Key<V>) => kv.get(name as string) as V | undefined,
      set: <V>(name: Key<V>, value: V | undefined) => { if (value === undefined) kv.delete(name as string); else kv.set(name as string, value) },
      keys: <V>(family: Family<V, never>) => [...kv.keys()].filter(name => name.startsWith(family.prefix)) as Key<V>[],
    },
    threads: {
      get: (key: string) => threads.get(key),
      subscribed: () => [...threads.values()],
      describe: (key: string, description: { label?: string }) => { const thread = threads.get(key); if (thread) thread.meta.title = description.label },
      patch: (key: string, meta: Record<string, unknown>) => { addThread(key); Object.assign(threads.get(key)!.meta, meta) },
    },
    tickets: {
      get: (id: string) => tickets.get(id),
      open: () => [...tickets.values()].filter(ticket => !ticket.ended),
      bindThread: (id: string, ref: { source: string; id: string }, own: boolean) => {
        const ticket = tickets.get(id); if (!ticket) return
        const key = `${ref.source}:${ref.id}`
        const existing = ticket.follows?.find(follow => follow.thread === key)
        if (existing) { existing.own ||= own; delete existing.closed } else ticket.follows = [...ticket.follows ?? [], { thread: key, own }]
        addThread(key)
      },
      threadClosed: (ref: { source: string; id: string }, outcome: 'merged' | 'closed', at: string) => {
        const key = `${ref.source}:${ref.id}`
        for (const ticket of tickets.values()) for (const follow of ticket.follows ?? []) if (follow.thread === key) follow.closed = { at, outcome }
      },
    },
    triggers: { get: (id: string) => triggers.get(id), latest: () => undefined },
    groups: { get: (id: string) => groups.get(id) },
    notify: () => {}, report: () => {},
  } as unknown as SourceContext
  const env: Env = {
    root, worktree, netrc, main, git, account, deployment, ctx, tickets, threads, triggers, kv, changes, calls, pushes,
    failPush: undefined,
    addTicket(ticket) { tickets.set(ticket.id, ticket) },
    addTrigger(trigger) { triggers.set(trigger.id, trigger); for (const ref of trigger.threads) addThread(`${ref.source}:${ref.id}`) },
    addChange(change) {
      const built: FakeChange = { number: change.number, project: change.project ?? PROJECT, changeId: change.changeId ?? `I${String(change.number).padStart(40, '0')}`,
        subject: change.subject ?? `Change ${change.number}`, status: change.status ?? 'NEW', commit: change.commit ?? main,
        patchset: change.patchset ?? 1, branch: change.branch ?? 'main', owner: change.owner ?? ALICE, messages: change.messages ?? [],
        comments: change.comments ?? {}, reviewers: change.reviewers ?? [], attention: change.attention ?? [], ...change.topic ? { topic: change.topic } : {} }
      changes.set(built.number, built)
      return built
    },
    addThread,
    commit(files, message, identity = {}) {
      for (const [path, content] of Object.entries(files)) { mkdirSync(join(worktree, path, '..'), { recursive: true }); writeFileSync(join(worktree, path), content) }
      gitSync(['add', '-A'], worktree)
      gitSync(['commit', '-m', message], worktree, identity.author ? { GIT_AUTHOR_EMAIL: identity.author } : {})
      return gitSync(['rev-parse', 'HEAD'], worktree)
    },
    run(_ticketId, name, args, options = {}) {
      const tools = new Map(gerritTools(ctx, _ticketId, { git, ...options }).map(tool => [tool.name, tool]))
      const found: Tool | undefined = tools.get(name)
      if (!found) throw new Error(`No Gerrit tool ${name}`)
      return found.execute(found.schema.parse(args), new AbortController().signal)
    },
    upload(ticketId, repoId = 'main') { return kv.get(KV.gerrit.upload(ticketId, repoId) as string) as GerritUploadRecord | undefined },
    triggerOf(changeNumber, triggerOptions = {}) {
      const repoId = triggerOptions.repoId ?? 'main'
      const changeProject = triggerOptions.project ?? project
      return { id: triggerOptions.id ?? `tr-${changeNumber}`, source: 'gerrit', threads: [{ source: 'gerrit', id: gerritThread(repoId, changeNumber) }],
        actor: { source: 'gerrit', id: 'alice' }, human: true, addressed: 'mention', at: '2026-09-09T00:00:00Z', text: 'agent: fix the gap',
        channel: { source: 'gerrit', thread: gerritThreadKey(repoId, changeNumber), address: { kind: 'change', number: String(changeNumber), project: changeProject, ...repoId === 'main' ? {} : { repo: repoId } } },
        url: `${WEB}/c/${changeProject}/+/${changeNumber}`,
        meta: { repoId, project: changeProject, changeNumber, kind: 'message', messageId: `m-${changeNumber}`, addressed: 'mention' } }
    },
    ticketOf(fields = {}) {
      const { id = 't1', ...rest } = fields
      return { id, title: 'fix-gap', decisionId: `d-${id}`,
        mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'gerrit', id: 'alice' }, scope: '' } as Ticket['mandate'],
        channels: [], assignments: [], inputs: [], undelivered: [], createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-01T00:00:00Z',
        origin: { triggerId: 'tr-12', triggerIds: [] }, execution: { name: 'fix-gap', directory: worktree, assignment: '' }, ...rest }
    },
  }
  return env
}
/** A ticket created from source change 12 of the primary repository, with its origin trigger and the change on the server. */
function sourceSetup(env: Env, changeNumber = 12, fields: Partial<Ticket> = {}, change: Partial<FakeChange> & { number: number } = { number: changeNumber }): Ticket {
  const trigger = env.triggerOf(changeNumber)
  env.addTrigger(trigger)
  if (!env.changes.has(changeNumber)) env.addChange({ project: PROJECT, ...change })
  const ticket = env.ticketOf({ origin: { triggerId: trigger.id, triggerIds: [] }, ...fields })
  env.addTicket(ticket)
  return ticket
}
const reviewPosts = (env: Env) => env.calls.filter(call => call.method === 'POST' && call.path.endsWith('/revisions/current/review'))
const bodyOf = (env: Env, index = -1): Record<string, unknown> => reviewPosts(env).at(index)!.body as Record<string, unknown>

it('registers the Gerrit tools for a Gerrit ticket only, and no GitLab tool on one', () => {
  const deployment = testMixedDeployment()
  const context = { deployment, commands: new Commands(() => deployment, {}, new AbortController().signal), state: { get: () => undefined, set: () => {}, keys: () => [] } } as unknown as SourceContext
  const host = { forge: gerritForge, forgeContext: context, forgeFor: (kind: string) => kind === 'gerrit' ? gerritForge : gitlabForge,
    forgeContextFor: () => context, resources: { forge: 'gerrit' }, store: { groups: { get: () => undefined } } } as unknown as ExecutorToolsHost
  const gerritTicket = { id: 't-g', title: 'g', decisionId: 'd', mandate: { answer: false }, channels: [], assignments: [], inputs: [], undelivered: [],
    createdAt: '', updatedAt: '', origin: { triggerId: 'x', triggerIds: [] }, execution: { name: 'fix', directory: '/w', assignment: '', repoId: 'gerrit' } } as unknown as Ticket
  const gitlabTicket = { ...gerritTicket, id: 't-l', execution: { name: 'fix', directory: '/w', assignment: '', repoId: 'main' } } as Ticket
  const names = (ticket: Ticket) => executorTools(host, ticket).map(tool => tool.name)
  expect(names(gerritTicket).filter(name => name.startsWith('gerrit_'))).toEqual(['gerrit_upload', 'gerrit_reply', 'gerrit_resolve', 'gerrit_add_reviewer', 'gerrit_request_attention'])
  expect(names(gerritTicket).filter(name => name.startsWith('gitlab_'))).toEqual([])
  expect(names(gitlabTicket).filter(name => name.startsWith('gerrit_'))).toEqual([])
  expect(names(gitlabTicket).filter(name => name.startsWith('gitlab_'))).toContain('gitlab_reply')
  const upload = executorTools(host, gerritTicket).find(tool => tool.name === 'gerrit_upload')!
  expect(upload.schema.safeParse({}).success).toBe(true)
})

it('registers exactly the five Gerrit write tools, with no vote, submit, abandon or raw write argument', () => {
  const env = makeEnv()
  const tools = gerritTools(env.ctx, 't1', { git: env.git })
  expect(tools.map(tool => tool.name)).toEqual(['gerrit_upload', 'gerrit_reply', 'gerrit_resolve', 'gerrit_add_reviewer', 'gerrit_request_attention'])
  const upload = tools[0]!
  expect(upload.schema.safeParse({}).success).toBe(true)
  expect(upload.schema.safeParse({ message: 'x' }).success).toBe(false)
  for (const tool of tools) expect(JSON.stringify(z.toJSONSchema(tool.schema))).not.toMatch(/vote|label|submit|abandon|Code-Review|Verified/i)
})

it('uploads and binds a ticket change, signs its replies under personal, records it, and reuses it on retry', async () => {
  const env = makeEnv({ identity: 'personal' })
  env.addTicket(env.ticketOf())
  env.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap to 8px')
  expect(await env.run('t1', 'gerrit_upload', {})).toEqual({ change_number: 101, url: `${WEB}/c/infra/widgets/+/101`, patchset: 1, reused: false })
  const record = env.upload('t1')!
  expect(record).toMatchObject({ ticketId: 't1', repoId: 'main', project: PROJECT, change: 101, patchset: 1, url: `${WEB}/c/infra/widgets/+/101` })
  expect(record.changeId).toMatch(/^I[0-9a-f]{40}$/)
  // The uploaded change is bound to the ticket as its own, and its Thread carries the change's details.
  expect(env.tickets.get('t1')!.follows).toContainEqual({ thread: 'gerrit:101', own: true })
  expect(env.threads.get('gerrit:101')?.meta).toMatchObject({ number: 101, project: PROJECT, repoId: 'main', url: `${WEB}/c/infra/widgets/+/101`, changeId: record.changeId })
  expect(env.pushes).toHaveLength(1)
  expect(env.pushes[0]!.refspec).toBe('refs/heads/work:refs/for/main%topic=fix-gap')
  expect(env.pushes[0]!.askpassPassword).toBe(SECRET)
  // No Gerrit credential or URL reached the worker's git configuration.
  const config = gitSync(['-C', env.worktree, 'config', '--list'], env.worktree)
  expect(config).not.toContain(SECRET)
  expect(config).not.toContain('/a/infra')
  // A retry reuses the uploaded change and pushes nothing.
  expect(await env.run('t1', 'gerrit_upload', {})).toEqual({ change_number: 101, url: `${WEB}/c/infra/widgets/+/101`, patchset: 1, reused: true })
  expect(env.pushes).toHaveLength(1)
  // Replying on its own uploaded change is signed under personal and tagged; every review carries no vote.
  const reply = await env.run('t1', 'gerrit_reply', { text: '已修复。' }) as { message_id: string; url: string; reused: boolean }
  const message = env.changes.get(101)!.messages.at(-1)!
  expect(message.tag).toBe(`dsh-superagent:${(message.tag ?? '').slice('dsh-superagent:'.length)}`)
  expect(message.tag).toMatch(/^dsh-superagent:[0-9a-f]{32}$/)
  expect(message.message).toBe([PREFIX, '已修复。', '—— 由 DSH superagent 代 agent-bot 发出。👉 找 agent-bot 的 agent 请写 `@\u200bagent-bot agent:`；直接 @\u200bagent-bot 是找本人。'].join('\n\n'))
  expect(reply).toEqual({ message_id: message.id, url: `${WEB}/c/infra/widgets/+/101#message-${message.id}`, reused: false })
  expect(await env.run('t1', 'gerrit_reply', { text: '已修复。' })).toEqual({ ...reply, reused: true })
  expect(env.changes.get(101)!.messages).toHaveLength(1)
  for (const post of reviewPosts(env)) {
    const body = post.body as Record<string, unknown>
    expect(body).not.toHaveProperty('labels')
    expect(body).not.toHaveProperty('submit')
    expect(body).not.toHaveProperty('abandon')
    expect(body.notify).toBe('OWNER_REVIEWERS')
    expect(body.omit_duplicate_comments).toBe(true)
  }
})

it('replies on the source change by default, and on the change the ticket follows when it has one', async () => {
  const env = makeEnv()
  sourceSetup(env, 12)
  // A ticket with only its source change replies there without naming a change.
  await env.run('t1', 'gerrit_reply', { text: '收到。' })
  expect(env.changes.get(12)!.messages).toHaveLength(1)
  expect(env.changes.get(12)!.messages[0]!.message).toBe('收到。')
  // A ticket that follows its own upload and its source replies on the followed change by default.
  env.addChange({ number: 101, project: PROJECT, subject: 'Fix the gap' })
  env.addTicket(env.ticketOf({ id: 't2', origin: { triggerId: 'tr-12', triggerIds: [] }, follows: [{ thread: 'gerrit:101', own: true }] }))
  await env.run('t2', 'gerrit_reply', { text: '已提交。' })
  expect(env.changes.get(101)!.messages).toHaveLength(1)
  expect(env.changes.get(12)!.messages).toHaveLength(1)
})

it('replies inline in a comment thread, accepting the raw id or the URL/#comment- form, and finds the comment on any change in scope', async () => {
  const env = makeEnv()
  env.addChange({ number: 12, project: PROJECT, comments: { 'src/render.ts': [{ id: 'cmt-1', path: 'src/render.ts', line: 43, side: 'PARENT',
    patch_set: 1, message: 'agent: fix this', unresolved: true, author: ALICE, updated: '2026-09-09 00:00:00.000000000' }] } })
  env.addTrigger(env.triggerOf(12))
  env.addTicket(env.ticketOf({ origin: { triggerId: 'tr-12', triggerIds: [] } }))
  const reply = await env.run('t1', 'gerrit_reply', { comment_id: 'cmt-1', text: '改好了。' }) as { message_id: string; url: string; reused: boolean }
  const posted = env.changes.get(12)!.comments['src/render.ts']!.at(-1)!
  expect(posted).toMatchObject({ in_reply_to: 'cmt-1', path: 'src/render.ts', line: 43, side: 'PARENT', message: '改好了。' })
  expect(posted.tag).toMatch(/^dsh-superagent:[0-9a-f]{32}$/)
  expect(reply).toEqual({ message_id: posted.id, url: `${WEB}/c/infra/widgets/+/12#comment-${posted.id}`, reused: false })
  // The URL form names the same call: it dedupes against the raw id and posts nothing new.
  expect(await env.run('t1', 'gerrit_reply', { comment_id: `${WEB}/c/infra/widgets/+/12#comment-cmt-1`, text: '改好了。' }))
    .toEqual({ ...reply, reused: true })
  expect(env.changes.get(12)!.comments['src/render.ts']).toHaveLength(2)
  // A comment on the source change is found even when the ticket's preferred change is its own upload.
  env.addChange({ number: 101, project: PROJECT })
  env.addTicket(env.ticketOf({ id: 't2', origin: { triggerId: 'tr-12', triggerIds: [] }, follows: [{ thread: 'gerrit:101', own: true }] }))
  expect(env.changes.get(101)!.comments).toEqual({})
  const inline = await env.run('t2', 'gerrit_reply', { comment_id: 'cmt-1', text: '补充说明。' }) as { url: string }
  expect(inline.url).toContain('/c/infra/widgets/+/12#comment-')
  expect(env.changes.get(101)!.comments).toEqual({})
  // A comment that is on none of the ticket's changes is refused.
  await expect(env.run('t2', 'gerrit_reply', { comment_id: 'cmt-404', text: 'x' })).rejects.toThrow('Comment cmt-404 is not on any of this ticket\'s Gerrit changes')
  await expect(env.run('t2', 'gerrit_reply', { change_number: 12, comment_id: 'cmt-404', text: 'x' })).rejects.toThrow('Comment cmt-404 is not on change !12')
})

it('resolves and reopens comment threads with an empty tagged reply, once, and casts no vote', async () => {
  const env = makeEnv()
  env.addChange({ number: 12, project: PROJECT, comments: { 'src/render.ts': [{ id: 'cmt-1', path: 'src/render.ts', line: 43, side: 'REVISION',
    patch_set: 1, message: 'agent: fix this', unresolved: true, author: ALICE, updated: '2026-09-09 00:00:00.000000000' }] } })
  env.addTrigger(env.triggerOf(12))
  env.addTicket(env.ticketOf({ origin: { triggerId: 'tr-12', triggerIds: [] } }))
  expect(await env.run('t1', 'gerrit_resolve', { comment_id: 'cmt-1' })).toEqual({ change_number: 12, comment_id: 'cmt-1', unresolved: false, reused: false })
  const resolved = env.changes.get(12)!.comments['src/render.ts']!.at(-1)!
  expect(resolved).toMatchObject({ in_reply_to: 'cmt-1', path: 'src/render.ts', line: 43, unresolved: false })
  expect(resolved.message).toBe('')
  expect(resolved.tag).toMatch(/^dsh-superagent:[0-9a-f]{32}$/)
  const body = bodyOf(env)
  expect(body).not.toHaveProperty('labels')
  expect(body).not.toHaveProperty('message')
  expect(body).toMatchObject({ notify: 'OWNER_REVIEWERS', omit_duplicate_comments: true, comments: { 'src/render.ts': [{ path: 'src/render.ts', in_reply_to: 'cmt-1', line: 43, unresolved: false }] } })
  // The same call resolves once; reopening is another call with its own tag.
  expect(await env.run('t1', 'gerrit_resolve', { comment_id: 'cmt-1' })).toEqual({ change_number: 12, comment_id: 'cmt-1', unresolved: false, reused: true })
  expect(env.changes.get(12)!.comments['src/render.ts']).toHaveLength(2)
  expect(await env.run('t1', 'gerrit_resolve', { comment_id: 'cmt-1', unresolved: true })).toEqual({ change_number: 12, comment_id: 'cmt-1', unresolved: true, reused: false })
  expect(env.changes.get(12)!.comments['src/render.ts']!.at(-1)).toMatchObject({ in_reply_to: 'cmt-1', unresolved: true })
  await expect(env.run('t1', 'gerrit_resolve', { comment_id: 'cmt-9' })).rejects.toThrow('Comment cmt-9 is not on any of this ticket\'s Gerrit changes')
})

it('adds a person as reviewer, refuses a service account or an unknown one, and adds attention only to a reviewer', async () => {
  const env = makeEnv()
  sourceSetup(env, 12, { follows: [{ thread: 'gerrit:12', own: false }] })
  expect(await env.run('t1', 'gerrit_add_reviewer', { reviewer: 'bob' })).toEqual({ reviewer: 'bob', change_number: 12 })
  expect(env.changes.get(12)!.reviewers).toEqual(['2002'])
  expect(env.calls.find(call => call.path === 'accounts/bob/detail')).toBeDefined()
  expect(env.calls.find(call => call.path === 'changes/infra%2Fwidgets~12/reviewers')?.body).toEqual({ reviewer: '2002' })
  // A service account is refused before any reviewer request.
  await expect(env.run('t1', 'gerrit_add_reviewer', { reviewer: 'svc-bot' })).rejects.toThrow('svc-bot is a service account; choose a person\'s Gerrit account')
  // An unknown account goes to Gerrit as given and its refusal is reported.
  await expect(env.run('t1', 'gerrit_add_reviewer', { reviewer: 'carol' })).rejects.toThrow('Could not add carol as a reviewer of !12')
  // A change not in scope is refused before touching Gerrit.
  const before = env.calls.length
  await expect(env.run('t1', 'gerrit_add_reviewer', { change_number: 99, reviewer: 'bob' })).rejects.toThrow('!99 is not one of this ticket\'s Gerrit changes')
  expect(env.calls.length).toBe(before)
  // Attention needs the person on the change: bob is a reviewer now; alice is the owner; a stranger is refused by Gerrit.
  expect(await env.run('t1', 'gerrit_request_attention', { user: 'bob', reason: '请确认间距是否符合设计稿' }))
    .toEqual({ change_number: 12, user: 'bob', reason: '请确认间距是否符合设计稿' })
  expect(env.changes.get(12)!.attention).toEqual([{ user: '2002', reason: '请确认间距是否符合设计稿' }])
  expect(env.calls.find(call => call.path === 'changes/infra%2Fwidgets~12/attention')?.body).toEqual({ user: '2002', reason: '请确认间距是否符合设计稿' })
  expect(await env.run('t1', 'gerrit_request_attention', { user: 'alice', reason: 'owner' })).toMatchObject({ user: 'alice' })
  env.changes.get(12)!.reviewers = []
  await expect(env.run('t1', 'gerrit_request_attention', { user: 'bob', reason: 'x' })).rejects.toThrow('Could not add bob to the attention set of !12')
  await expect(env.run('t1', 'gerrit_request_attention', { user: 'svc-bot', reason: 'x' })).rejects.toThrow('svc-bot is a service account')
})

it('acts only on its source, own and followed changes of its repository, never on context-only or foreign ones', async () => {
  const env = makeEnv()
  env.addChange({ number: 12, project: PROJECT })
  env.addChange({ number: 15, project: PROJECT })
  env.addChange({ number: 16, project: PROJECT })
  env.addChange({ number: 17, project: PROJECT })
  env.addChange({ number: 7, project: 'infra/proto' })
  env.addTrigger(env.triggerOf(12))
  env.addThread('gerrit:15')
  env.addThread('gerrit:16', { context: ['t1'] })
  env.addTicket(env.ticketOf({ origin: { triggerId: 'tr-12', triggerIds: [] },
    follows: [{ thread: 'gerrit:15', own: false }, { thread: 'gerrit:16', own: false }] }))
  // Followed change 15 and the source change 12 are in scope; context-only 16, unfollowed 17 and foreign project 7 are not.
  await env.run('t1', 'gerrit_reply', { change_number: 15, text: '看过了。' })
  await env.run('t1', 'gerrit_reply', { change_number: 12, text: '收到。' })
  for (const change_number of [16, 17, 7]) {
    await expect(env.run('t1', 'gerrit_reply', { change_number, text: 'x' })).rejects.toThrow(`!${change_number} is not one of this ticket's Gerrit changes`)
    await expect(env.run('t1', 'gerrit_resolve', { change_number, comment_id: 'cmt-1' })).rejects.toThrow(`!${change_number} is not one of this ticket's Gerrit changes`)
    await expect(env.run('t1', 'gerrit_add_reviewer', { change_number, reviewer: 'bob' })).rejects.toThrow(`!${change_number} is not one of this ticket's Gerrit changes`)
    await expect(env.run('t1', 'gerrit_request_attention', { change_number, user: 'bob', reason: 'x' })).rejects.toThrow(`!${change_number} is not one of this ticket's Gerrit changes`)
  }
  // The refusal names the changes in scope.
  await expect(env.run('t1', 'gerrit_reply', { change_number: 99, text: 'x' })).rejects.toThrow("!99 is not one of this ticket's Gerrit changes; this ticket's Gerrit changes are !15, !12")
  // A context ticket may reply on its repository's changes but resolves, reviews, requests attention and uploads nothing.
  env.addChange({ number: 20, project: PROJECT })
  env.addTrigger(env.triggerOf(20, { id: 'tr-20' }))
  env.addTicket(env.ticketOf({ id: 't-ctx', origin: { triggerId: 'tr-20', triggerIds: [] },
    execution: { name: 'fix-gap', directory: env.worktree, assignment: '', role: 'context' } }))
  expect(await env.run('t-ctx', 'gerrit_reply', { text: '只读参考。' })).toMatchObject({ reused: false })
  await expect(env.run('t-ctx', 'gerrit_resolve', { comment_id: 'cmt-1' })).rejects.toThrow('is for context only, so it resolves no comments')
  await expect(env.run('t-ctx', 'gerrit_add_reviewer', { reviewer: 'bob' })).rejects.toThrow('is for context only, so it adds no reviewers')
  await expect(env.run('t-ctx', 'gerrit_request_attention', { user: 'bob', reason: 'x' })).rejects.toThrow('is for context only, so it requests no attention')
  await expect(env.run('t-ctx', 'gerrit_upload', {})).rejects.toThrow('is for context only, so it uploads no change')
  // An answer ticket may reply but uploads nothing; an ended ticket refuses every tool.
  env.addTicket(env.ticketOf({ id: 't-ans', origin: { triggerId: 'tr-12', triggerIds: [] },
    mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'gerrit', id: 'alice' }, scope: '', answer: true } as Ticket['mandate'] }))
  expect(await env.run('t-ans', 'gerrit_reply', { text: '答案如下。' })).toMatchObject({ reused: false })
  await expect(env.run('t-ans', 'gerrit_upload', {})).rejects.toThrow('only answers a question and changes no code')
  env.addTicket(env.ticketOf({ id: 't-end', origin: { triggerId: 'tr-12', triggerIds: [] },
    ended: { at: '2026-09-02T00:00:00Z', by: 'executor', outcome: 'completed' } }))
  for (const [name, args] of [['gerrit_reply', { change_number: 12, text: 'x' }], ['gerrit_resolve', { change_number: 12, comment_id: 'cmt-1' }],
    ['gerrit_add_reviewer', { change_number: 12, reviewer: 'bob' }], ['gerrit_request_attention', { change_number: 12, user: 'bob', reason: 'x' }],
    ['gerrit_upload', {}]] as const) {
    await expect(env.run('t-end', name, args)).rejects.toThrow('Ticket ended; do not write to Gerrit for it')
  }
})

it('refuses an upload when the ticket already follows another change, and uses the group name as topic', async () => {
  {
    // A ticket started by a comment on an existing change comments only; it never opens another change.
    const env = makeEnv()
    sourceSetup(env, 12)
    env.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap')
    await expect(env.run('t1', 'gerrit_upload', {})).rejects.toThrow("This ticket's source is change !12; a source change receives comments only, so reply with gerrit_reply instead of uploading another change")
    expect(env.pushes).toHaveLength(0)
    expect(env.upload('t1')).toBeUndefined()
  }
  {
    // A ticket that already follows a change it did not upload cannot add another one.
    const env = makeEnv()
    env.addTicket(env.ticketOf({ follows: [{ thread: 'gerrit:12', own: false }] }))
    env.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap')
    const before = env.calls.length
    await expect(env.run('t1', 'gerrit_upload', {})).rejects.toThrow('already follows change !12; one change per ticket and repository, so it uploads no other change; reply on it with gerrit_reply instead')
    expect(env.pushes).toHaveLength(0)
    expect(env.upload('t1')).toBeUndefined()
    expect(env.calls.length).toBe(before)
  }
  {
    // A requirement group's changes share its name as topic; the Source context holds the group.
    const env = makeEnv({ group: { id: 'g-1', name: 'gap-fix-abc123def456' } })
    env.addTicket(env.ticketOf({ id: 't-peer', groupId: 'g-1' }))
    env.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap')
    expect(await env.run('t-peer', 'gerrit_upload', {})).toMatchObject({ change_number: 101, reused: false })
    expect(env.pushes[0]!.refspec).toBe('refs/heads/work:refs/for/main%topic=gap-fix-abc123def456')
    expect(env.upload('t-peer')).toMatchObject({ ticketId: 't-peer', change: 101 })
  }
  {
    // A runtime-provided group name takes precedence over the context's.
    const env = makeEnv({ group: { id: 'g-1', name: 'from-context' } })
    env.addTicket(env.ticketOf({ id: 't-peer', groupId: 'g-1' }))
    env.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap')
    await env.run('t-peer', 'gerrit_upload', {}, { groupName: 'passed-in-name' })
    expect(env.pushes[0]!.refspec).toBe('refs/heads/work:refs/for/main%topic=passed-in-name')
  }
})

it('scopes a mixed deployment to the ticket\'s Gerrit repository and refuses a GitLab repository', async () => {
  const env = makeEnv({ mixed: true, project: PROJECT })
  // Projects come from the deployment's catalog, so the test follows the fixture's companion naming.
  const companion = env.deployment.repos.find(repo => repo.id === 'proto')!
  const primaryProject = env.deployment.gerrit!.project
  // A companion Gerrit repository's source change: replies go to its own project and page.
  env.addChange({ number: 7, project: companion.project })
  const trigger = env.triggerOf(7, { repoId: 'proto', project: companion.project })
  env.addTrigger(trigger)
  env.addTicket(env.ticketOf({ id: 't-proto', origin: { triggerId: trigger.id, triggerIds: [] },
    execution: { name: 'fix-gap', directory: env.worktree, assignment: '', repoId: 'proto' } }))
  const reply = await env.run('t-proto', 'gerrit_reply', { text: '协议兼容。' }) as { url: string }
  expect(env.calls.some(call => call.path === `changes/${encodeURIComponent(companion.project)}~7/revisions/current/review`)).toBe(true)
  expect(reply.url).toBe(`${WEB}/c/${companion.project}/+/7#message-${env.changes.get(7)!.messages[0]!.id}`)
  // The Gerrit connection's primary repository on a mixed deployment is `gerrit`.
  env.addChange({ number: 12, project: primaryProject })
  const primaryTrigger = env.triggerOf(12, { repoId: 'gerrit', project: primaryProject })
  env.addTrigger(primaryTrigger)
  env.addTicket(env.ticketOf({ id: 't-gerrit', origin: { triggerId: primaryTrigger.id, triggerIds: [] },
    execution: { name: 'fix-gap', directory: env.worktree, assignment: '', repoId: 'gerrit' } }))
  await env.run('t-gerrit', 'gerrit_reply', { text: '收到。' })
  expect(env.calls.some(call => call.path === `changes/${encodeURIComponent(primaryProject)}~12/revisions/current/review`)).toBe(true)
  // A GitLab ticket of the same deployment has no Gerrit tools to act with.
  env.addTicket(env.ticketOf({ id: 't-gitlab', origin: { triggerId: primaryTrigger.id, triggerIds: [] },
    execution: { name: 'fix-gap', directory: env.worktree, assignment: '', repoId: 'main' } }))
  await expect(env.run('t-gitlab', 'gerrit_reply', { text: 'x' })).rejects.toThrow('is not a Gerrit repository')
})

it('rejects an unrecorded existing Change-Id from a tool call without recording or binding anything', async () => {
  const env = makeEnv()
  env.addTicket(env.ticketOf())
  const existing = `I${'9'.repeat(40)}`
  env.addChange({ number: 77, project: PROJECT, changeId: existing, commit: env.main })
  env.commit({ 'src/gap.ts': 'export const gap = 8\n' }, `Fix the gap\n\nChange-Id: ${existing}`)
  await expect(env.run('t1', 'gerrit_upload', {})).rejects.toThrow(`already belongs to change 77 in ${PROJECT}, which is not recorded as this ticket's upload`)
  expect(env.pushes).toHaveLength(0)
  expect(env.upload('t1')).toBeUndefined()
  expect(env.tickets.get('t1')!.follows ?? []).toEqual([])
})
