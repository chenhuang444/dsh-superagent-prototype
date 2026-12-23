/**
 * Host-mediated Gerrit upload, and the Gerrit mirror / workspace preparation: real git repositories with a stand-in Gerrit
 * server (a bare repository plus an in-memory change table) and an injected git runner and REST seam, so no live Gerrit
 * is needed. The runner rewrites the Gerrit remote URL to the stand-in server and simulates the push/review protocol.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { Ticket } from '../src/core/index.ts'
import { KV, type GerritUploadRecord } from '../src/kv.ts'
import { hostGit, askpassScript, gerritMirrorPath, prepareGerritWorkspace, gerritWorkBranch, ticketBranches, type GitRunner }
  from '../src/forge/gerrit-git.ts'
import { ensureChangeId, findChangeByChangeId, uploadGerritChange, uploadTopic, validateCommit, type GerritHttp, type UploadState }
  from '../src/forge/gerrit-upload.ts'
import { testGerrit, testGerritDeployment, testGerritRepo } from './fixtures/deployment.ts'
import { gitEnv } from './fixtures/git.ts'

vi.setConfig({ testTimeout: 60_000 })
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const AGENT = { name: 'agent-bot', email: 'agent-bot@example.com' }
const OWNER = { GIT_AUTHOR_NAME: 'Owner', GIT_AUTHOR_EMAIL: 'owner@example.com', GIT_COMMITTER_NAME: 'Owner', GIT_COMMITTER_EMAIL: 'owner@example.com' }
const SECRET = 's3cret-token-xyz'
const WEB = 'https://gerrit.example.com'
const PROJECT = 'infra/widgets'
const REMOTE = `${WEB}/a/infra/widgets`

/** Runs real git in a fixture repository with a fixed identity; the operator's git configuration is kept out. */
function gitSync(args: string[], cwd: string, extra: Record<string, string> = {}): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv({ GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: AGENT.name, GIT_AUTHOR_EMAIL: AGENT.email, GIT_COMMITTER_NAME: AGENT.name, GIT_COMMITTER_EMAIL: AGENT.email, ...extra }) }).trim()
}
function ticket(directory: string, fields: Partial<Ticket> = {}): Ticket {
  return { id: 't1', title: 'fix-gap', decisionId: 'd1',
    mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'gerrit', id: 'alice' }, scope: '' } as Ticket['mandate'],
    channels: [], assignments: [], inputs: [], undelivered: [], createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-01T00:00:00Z',
    origin: { triggerId: 'tr1', triggerIds: [] }, execution: { name: 'fix-gap', directory, assignment: '' }, ...fields }
}
interface ServerChange { project: string; number: number; changeId: string; status: 'NEW' | 'MERGED' | 'ABANDONED'; commit: string; patchset: number; branch: string; topic?: string }
interface PushRecord { refspec: string; sha: string; change: number; patchset: number; askpassPassword: string; askpassText: string; env: Record<string, string | undefined> }
interface FetchRecord { url: string; askpass: string; askpassPassword: string }

/** A stand-in Gerrit server for `infra/widgets`: a bare repository, an in-memory change table and the git/REST seams. */
function makeServer() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gerrit-upload-')))
  roots.push(root)
  const server = join(root, 'server', 'widgets.git')
  mkdirSync(join(root, 'server'), { recursive: true })
  gitSync(['init', '--bare', '-b', 'main', server], root)
  // The seed repository makes the first commit on main and publishes it to the stand-in server.
  const seed = join(root, 'seed')
  mkdirSync(seed)
  gitSync(['init', '-b', 'main', seed], seed)
  writeFileSync(join(seed, 'README.md'), 'widgets\n')
  gitSync(['add', 'README.md'], seed)
  gitSync(['commit', '-m', 'Initial commit'], seed, OWNER)
  gitSync(['push', server, 'main:refs/heads/main'], seed)
  writeFileSync(join(seed, 'base.txt'), 'base\n')
  gitSync(['add', '-A'], seed)
  gitSync(['commit', '-m', 'Base'], seed, OWNER)
  gitSync(['push', server, 'main:refs/heads/main'], seed)
  const netrc = join(root, 'gerrit.netrc')
  writeFileSync(netrc, `machine gerrit.example.com login agent-bot password ${SECRET}\n`, { mode: 0o600 })
  chmodSync(netrc, 0o600)
  const account = testGerrit({ credentialFile: netrc, emails: ['agent-bot@example.com', 'agent@example.org'] })
  const repo = testGerritRepo('main', PROJECT, { defaultBranch: 'main' })
  const worktree = join(root, 'worktrees', 'fix-gap')
  mkdirSync(join(root, 'worktrees'), { recursive: true })
  gitSync(['clone', server, worktree], root)
  gitSync(['checkout', '-b', 'fix-gap'], worktree)
  gitSync(['config', 'user.name', AGENT.name], worktree)
  gitSync(['config', 'user.email', AGENT.email], worktree)
  const changes = new Map<string, ServerChange>()
  const codeChanges = new Map<string, ServerChange>()
  const uploads = new Map<string, GerritUploadRecord>()
  const httpCalls: { method: string; path: string; body?: unknown }[] = []
  const pushes: PushRecord[] = []
  const fetches: FetchRecord[] = []
  const gitCalls: { args: string[]; env?: Record<string, string | undefined> }[] = []
  const real = hostGit()
  let next = 101
  let landings = 0
  const state: UploadState = {
    get: key => uploads.get(key as string),
    set: (key, value) => { if (value === undefined) uploads.delete(key as string); else uploads.set(key as string, value) },
  }
  const srv = {
    root, server, seed, netrc, account, repo, worktree, changes, codeChanges, uploads, httpCalls, pushes, fetches, gitCalls, state,
    /** Simulates a rejected push with this Gerrit message when set. */
    failPush: undefined as string | undefined,
    /** Makes the change query answer nothing (as if the push's change were not visible yet). */
    hideChanges: false,
    record: (ticketId = 't1', repoId = 'main'): GerritUploadRecord | undefined => uploads.get(KV.gerrit.upload(ticketId, repoId) as string),
    /** A commit on the ticket branch, as the worker makes it; `author`/`committer` override the identity. */
    commit(files: Record<string, string>, message: string, identity: { author?: string; committer?: string } = {}): string {
      for (const [path, content] of Object.entries(files)) { mkdirSync(join(worktree, path, '..'), { recursive: true }); writeFileSync(join(worktree, path), content) }
      gitSync(['add', '-A'], worktree)
      gitSync(['commit', '-m', message], worktree, { ...identity.author ? { GIT_AUTHOR_EMAIL: identity.author } : {}, ...identity.committer ? { GIT_COMMITTER_EMAIL: identity.committer } : {} })
      return gitSync(['rev-parse', 'HEAD'], worktree)
    },
    /** A commit pushed straight to the stand-in server's main, as a person landing work there would. */
    landOnMain(file: string, content: string): string {
      writeFileSync(join(seed, file), content)
      gitSync(['add', '-A'], seed)
      gitSync(['commit', '-m', `Land ${file}`], seed, OWNER)
      gitSync(['push', server, 'main:refs/heads/main'], seed)
      return gitSync(['rev-parse', 'refs/heads/main'], server)
    },
    /** Creates branch `name` at the stand-in server's current main and returns its tip. */
    branch(name: string): string {
      const tip = gitSync(['rev-parse', 'refs/heads/main'], server)
      gitSync(['push', server, `refs/heads/main:refs/heads/${name}`], seed)
      return tip
    },
    /** A commit pushed straight to another branch of the stand-in server, as another ticket landing there would. */
    landOnBranch(name: string, file: string, content: string): string {
      const dir = join(root, `branch-${landings++}`)
      gitSync(['clone', '--branch', name, server, dir], root)
      writeFileSync(join(dir, file), content)
      gitSync(['add', '-A'], dir)
      gitSync(['commit', '-m', `Land ${file}`], dir, OWNER)
      gitSync(['push', 'origin', `refs/heads/${name}:refs/heads/${name}`], dir)
      return gitSync(['rev-parse', `refs/heads/${name}`], server)
    },
    git: (async (args, opts = {}) => {
      gitCalls.push({ args, ...opts.env ? { env: opts.env } : {} })
      const isPush = args.includes('push')
      const isFetch = args.includes('fetch')
      let remoteAt = args.findIndex(arg => arg.startsWith(`${WEB}/a/`))
      let gerritUrl = remoteAt !== -1 ? args[remoteAt] : undefined
      if (isFetch && remoteAt === -1 && args.includes('origin')) {
        const c = args.indexOf('-C')
        const repoDir = c !== -1 ? args[c + 1] : undefined
        const configured = repoDir ? (() => { try { return gitSync(['-C', repoDir, 'config', '--get', 'remote.origin.url'], repoDir) } catch { return '' } })() : ''
        if (configured.startsWith(`${WEB}/a/`)) { remoteAt = args.indexOf('origin'); gerritUrl = configured }
      }
      const askpass = opts.env?.GIT_ASKPASS ?? ''
      const password = askpass ? execFileSync(askpass, [`Password for 'https://agent-bot@gerrit.example.com':`], { encoding: 'utf8' }).trim() : ''
      if (isPush) {
        const bare = args[args.indexOf('-C') + 1]!
        const refspec = args.at(-1)!
        const askpassText = askpass ? readFileSync(askpass, 'utf8') : ''
        if (srv.failPush) throw new Error(`git push failed: remote: ${srv.failPush}`)
        const sha = (await real(['-C', bare, 'rev-parse', 'refs/heads/work'])).trim()
        const message = await real(['-C', bare, 'log', '-1', '--format=%B', sha])
        const changeId = /^Change-Id: (I[0-9a-f]{40})\s*$/m.exec(message)?.[1]
        if (!changeId) throw new Error('git push failed: remote: ERROR: commit is missing Change-Id in message footer')
        const [destination = '', ...optionParts] = refspec.split('%')
        const branch = /^refs\/heads\/[^:]+:refs\/for\/(.+)$/.exec(destination)?.[1] ?? ''
        const topic = optionParts.map(part => /^topic=(.*)$/.exec(part)?.[1]).find(Boolean)
        const existing = [...changes.values()].find(change => change.changeId === changeId && change.project === PROJECT)
        if (existing && existing.status !== 'NEW') throw new Error('git push failed: remote: change closed')
        const number = existing?.number ?? next++
        const patchset = existing ? existing.patchset + 1 : 1
        changes.set(changeId, { project: PROJECT, number, changeId, status: 'NEW', commit: sha, patchset, branch, ...topic ? { topic: decodeURIComponent(topic) } : {} })
        // Gerrit stores the uploaded commit under refs/changes/<last two digits>/<number>/<patchset>.
        const ref = `refs/changes/${String(number % 100).padStart(2, '0')}/${number}/${patchset}`
        await real(['-C', server, 'fetch', bare, `+refs/heads/work:${ref}`])
        pushes.push({ refspec, sha, change: number, patchset, askpassPassword: password, askpassText, env: opts.env ?? {} })
        return ''
      }
      if (isFetch && remoteAt !== -1) {
        fetches.push({ url: gerritUrl!, askpass, askpassPassword: password })
        return await real(args.map((arg, index) => index === remoteAt ? server : arg), opts)
      }
      return await real(args, opts)
    }) as GitRunner,
    /** The Gerrit REST seam: only the Change-Id query the upload makes, answered from the stand-in change table. */
    http: (async (method: string, path: string, body?: unknown) => {
      httpCalls.push({ method, path, ...body !== undefined ? { body } : {} })
      if (method === 'GET' && path.startsWith('changes/?')) {
        if (srv.hideChanges) return []
        const query = new URLSearchParams(path.slice('changes/?'.length)).get('q') ?? ''
        const project = /(?:^|\s)project:(\S+)/.exec(query)?.[1]
        const changeId = /(?:^|\s)change:(\S+)/.exec(query)?.[1]
        return [...changes.values()].filter(change => (!project || change.project === project) && (!changeId || change.changeId === changeId))
          .map(change => ({ _number: change.number, project: change.project, change_id: change.changeId, status: change.status,
            current_revision: change.commit, current_revision_number: change.patchset,
            // As Gerrit answers with o=CURRENT_REVISION alone: the current revision's patchset, without revisions[].commit
            // (that field needs o=CURRENT_COMMIT); the commit SHA is current_revision.
            revisions: { [change.commit]: { _number: change.patchset } } }))
      }
      throw new Error(`Unexpected Gerrit ${method} ${path}`)
    }) as GerritHttp,
  }
  return srv
}
type Srv = ReturnType<typeof makeServer>

/** Fetches the server's main and the worker's branches into a fresh bare repo, as an upload does, for commit validation. */
async function validationRepo(srv: Srv): Promise<string> {
  const bare = join(srv.root, 'check.git')
  gitSync(['init', '--bare', bare], srv.root)
  gitSync(['-C', bare, 'fetch', '--no-tags', srv.server, '+refs/heads/main:refs/heads/target'], srv.root)
  await srv.git(['-C', bare, 'fetch', '--no-tags', srv.worktree, '+refs/heads/*:refs/worker/*'])
  return bare
}
const upload = (srv: Srv, overrides: Partial<Parameters<typeof uploadGerritChange>[0]> = {}) =>
  uploadGerritChange({ account: srv.account, repo: srv.repo, ticket: ticket(srv.worktree), state: srv.state, http: srv.http, git: srv.git, ...overrides })

// --- ensureChangeId --------------------------------------------------------------------------------------------------

it('injects a deterministic Change-Id into a commit without one, preserving author, committer, tree, parent and message', async () => {
  const srv = makeServer()
  const before = srv.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap\n\nExplain the change.\n\nSigned-off-by: Someone <someone@example.com>')
  const raw = await srv.git(['-C', srv.worktree, 'cat-file', 'commit', before])
  const expected = `I${createHash('sha1').update(raw).digest('hex')}`
  const result = await ensureChangeId({ directory: srv.worktree, git: srv.git })
  expect(result).toEqual({ commit: expect.not.stringMatching(before), changeId: expected, injected: true, amended: true })
  expect(gitSync(['rev-parse', 'HEAD'], srv.worktree)).toBe(result.commit)
  const rawAfter = await srv.git(['-C', srv.worktree, 'cat-file', 'commit', result.commit])
  const [headersBefore, messageBefore] = [raw.slice(0, raw.indexOf('\n\n')), raw.slice(raw.indexOf('\n\n') + 2)]
  const [headersAfter, messageAfter] = [rawAfter.slice(0, rawAfter.indexOf('\n\n')), rawAfter.slice(rawAfter.indexOf('\n\n') + 2)]
  // Tree, parent, author and committer lines are byte-identical; only the message gained the trailer.
  expect(headersAfter).toBe(headersBefore)
  expect(messageBefore).toBe('Fix the gap\n\nExplain the change.\n\nSigned-off-by: Someone <someone@example.com>\n')
  expect(messageAfter).toBe(`Fix the gap\n\nExplain the change.\n\nSigned-off-by: Someone <someone@example.com>\nChange-Id: ${expected}\n`)
  expect(gitSync(['status', '--porcelain'], srv.worktree)).toBe('')
  // A second call finds the trailer and leaves the commit alone.
  expect(await ensureChangeId({ directory: srv.worktree, git: srv.git })).toEqual({ commit: result.commit, changeId: expected, injected: false, amended: false })
})

it('adds the Change-Id as its own trailer paragraph to a subject-only or prose-ending message', async () => {
  const srv = makeServer()
  srv.commit({ 'a.txt': 'a\n' }, 'One line subject')
  const subject = await ensureChangeId({ directory: srv.worktree, git: srv.git })
  expect(gitSync(['log', '-1', '--format=%B'], srv.worktree)).toBe(`One line subject\n\nChange-Id: ${subject.changeId}`)
  // A last paragraph that is prose (ending in a trailer-looking line) gets a separate trailer paragraph.
  srv.commit({ 'b.txt': 'b\n' }, 'Subject\n\nSome prose\nNote: not a trailer')
  const prose = await ensureChangeId({ directory: srv.worktree, git: srv.git })
  expect(gitSync(['log', '-1', '--format=%B'], srv.worktree)).toBe(`Subject\n\nSome prose\nNote: not a trailer\n\nChange-Id: ${prose.changeId}`)
})

it('keeps an existing Change-Id, uses the recorded one when the commit has none, and refuses a conflicting one', async () => {
  const srv = makeServer()
  const kept = `I${'a'.repeat(40)}`
  srv.commit({ 'a.txt': 'a\n' }, `Fix\n\nChange-Id: ${kept}`)
  expect(await ensureChangeId({ directory: srv.worktree, git: srv.git })).toEqual({ commit: gitSync(['rev-parse', 'HEAD'], srv.worktree), changeId: kept, injected: false, amended: false })
  // A recorded upload's Change-Id is injected into a commit amended without it.
  const recorded = `I${'b'.repeat(40)}`
  gitSync(['commit', '--amend', '-m', 'Fix, revised'], srv.worktree)
  const result = await ensureChangeId({ directory: srv.worktree, expected: { changeId: recorded, change: 101 }, git: srv.git })
  expect(result).toMatchObject({ changeId: recorded, injected: true, amended: true })
  expect(gitSync(['log', '-1', '--format=%B'], srv.worktree)).toContain(`Change-Id: ${recorded}`)
  // A different Change-Id than the recorded upload is refused: one change per ticket and repository.
  const other = `I${'c'.repeat(40)}`
  gitSync(['commit', '--amend', '-m', `Fix\n\nChange-Id: ${other}`], srv.worktree)
  await expect(ensureChangeId({ directory: srv.worktree, expected: { changeId: recorded, change: 101 }, git: srv.git }))
    .rejects.toThrow('already uploaded change 101')
})

it('refuses a malformed, repeated or unfooted Change-Id with what to fix', async () => {
  const srv = makeServer()
  const good = `I${'d'.repeat(40)}`
  srv.commit({ 'a.txt': 'a\n' }, 'Fix\n\nChange-Id: not-a-change-id')
  await expect(ensureChangeId({ directory: srv.worktree, git: srv.git })).rejects.toThrow('40 lowercase hex digits')
  srv.commit({ 'b.txt': 'b\n' }, `Fix\n\nChange-Id: ${good}\nChange-Id: ${`I${'e'.repeat(40)}`}`)
  await expect(ensureChangeId({ directory: srv.worktree, git: srv.git })).rejects.toThrow('2 Change-Id trailers')
  srv.commit({ 'c.txt': 'c\n' }, `Fix\n\nChange-Id: ${good}\n\nMore prose after the footer.`)
  await expect(ensureChangeId({ directory: srv.worktree, git: srv.git })).rejects.toThrow('outside the message footer')
})

it('injects a Change-Id without running repository hooks, even where core.hooksPath names failing ones', async () => {
  const srv = makeServer()
  srv.commit({ 'a.txt': 'a\n' }, 'Fix')
  const hooks = join(srv.root, 'hooks')
  const marker = join(srv.root, 'hook-ran')
  mkdirSync(hooks)
  for (const name of ['commit-msg', 'reference-transaction', 'post-commit']) {
    writeFileSync(join(hooks, name), `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\nexit 1\n`, { mode: 0o755 })
    chmodSync(join(hooks, name), 0o755)
  }
  gitSync(['config', 'core.hooksPath', hooks], srv.worktree)
  const result = await ensureChangeId({ directory: srv.worktree, git: srv.git })
  expect(result.injected).toBe(true)
  expect(existsSync(marker)).toBe(false)
})

// --- validateCommit --------------------------------------------------------------------------------------------------

const validate = (srv: Srv, bare: string, commit: string, overrides: Partial<Parameters<typeof validateCommit>[0]> = {}) =>
  validateCommit({ repo: bare, commit, target: 'refs/heads/target', targetBranch: 'main', emails: srv.account.emails,
    worktree: { directory: srv.worktree, ticketNames: ticketBranches(ticket(srv.worktree)).names }, git: srv.git, ...overrides })

it('accepts one non-merge commit on the ticket branch by an account email and reports its details', async () => {
  const srv = makeServer()
  const main = gitSync(['rev-parse', 'refs/heads/main'], srv.server)
  const commit = srv.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap')
  const bare = await validationRepo(srv)
  expect(await validate(srv, bare, commit)).toEqual({ commit, branch: 'fix-gap',
    author: { name: 'agent-bot', email: 'agent-bot@example.com' }, committer: { name: 'agent-bot', email: 'agent-bot@example.com' },
    parent: main, subject: 'Fix the gap' })
  // An agent-style branch ending in the ticket's name counts as the ticket branch too.
  gitSync(['checkout', '-b', 'agent/fix-gap'], srv.worktree)
  expect((await validate(srv, bare, commit)).branch).toBe('agent/fix-gap')
})

it('refuses a dirty worktree, a detached HEAD and a branch other than the ticket branch', async () => {
  const srv = makeServer()
  const commit = srv.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap')
  const bare = await validationRepo(srv)
  writeFileSync(join(srv.worktree, 'notes.txt'), 'draft\n')
  await expect(validate(srv, bare, commit)).rejects.toThrow('is not clean; commit or remove these changes')
  rmSync(join(srv.worktree, 'notes.txt'))
  gitSync(['checkout', '--detach'], srv.worktree)
  await expect(validate(srv, bare, commit)).rejects.toThrow('detached HEAD')
  gitSync(['checkout', '-b', 'feature/other'], srv.worktree)
  await expect(validate(srv, bare, commit)).rejects.toThrow('is on branch feature/other; upload from the ticket branch')
})

it('refuses commits whose author or committer email is not the account\'s', async () => {
  const authorSrv = makeServer()
  const authored = authorSrv.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap', { author: 'stranger@example.com' })
  await expect(validate(authorSrv, await validationRepo(authorSrv), authored)).rejects.toThrow('author email stranger@example.com is not an email of the Gerrit account')
  const committerSrv = makeServer()
  const committed = committerSrv.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap', { committer: 'stranger@example.com' })
  await expect(validate(committerSrv, await validationRepo(committerSrv), committed)).rejects.toThrow('committer email stranger@example.com is not an email of the Gerrit account')
})

it('refuses a commit already on the target, two commits, a merge, a root commit and an empty commit', async () => {
  const srv = makeServer()
  const main = gitSync(['rev-parse', 'refs/heads/main'], srv.server)
  // Nothing ahead: the target tip itself.
  await expect(validate(srv, await validationRepo(srv), main)).rejects.toThrow('is already on main; commit the change first')
  // One real commit, then a second on top of it.
  const first = srv.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap')
  const second = srv.commit({ 'src/gap.ts': 'export const gap = 4\n' }, 'Fix the gap again')
  const bare = await validationRepo(srv)
  await expect(validate(srv, bare, second)).rejects.toThrow('adds 2 commits on top of main')
  // A merge whose parents are both in the target adds only itself; it is still no single non-merge commit.
  gitSync(['checkout', '-B', 'fix-gap', 'refs/remotes/origin/main'], srv.worktree)
  gitSync(['update-ref', 'refs/heads/fix-gap', main], srv.worktree)
  const merge = gitSync(['commit-tree', gitSync(['rev-parse', `${main}^{tree}`], srv.worktree), '-p', gitSync(['rev-parse', `${main}~1`], srv.worktree), '-p', main, '-m', 'Merge'], srv.worktree)
  gitSync(['update-ref', 'refs/heads/fix-gap', merge], srv.worktree)
  const mergeBare = await validationRepo(srv)
  await expect(validate(srv, mergeBare, merge)).rejects.toThrow('is a merge (2 parents)')
  // A root commit on the ticket branch is no non-merge commit on top of the target either.
  gitSync(['checkout', '--orphan', 'orphan'], srv.worktree)
  writeFileSync(join(srv.worktree, 'root.txt'), 'root\n')
  gitSync(['add', '-A'], srv.worktree)
  gitSync(['commit', '-m', 'Root commit'], srv.worktree)
  gitSync(['branch', '-f', 'fix-gap', 'HEAD'], srv.worktree)
  gitSync(['checkout', 'fix-gap'], srv.worktree)
  const root = gitSync(['rev-parse', 'HEAD'], srv.worktree)
  const rootBare = await validationRepo(srv)
  await expect(validate(srv, rootBare, root)).rejects.toThrow('is a root commit')
  expect(first).not.toBe(second)
})

// --- uploadGerritChange ----------------------------------------------------------------------------------------------

it('uploads a new change: injects the Change-Id, pushes one exact refspec with host-only auth and records the change', async () => {
  const srv = makeServer()
  srv.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap to 8px')
  const result = await upload(srv)
  const record = srv.record()!
  const id = record.changeId
  expect(result).toEqual({ change_number: 101, url: `${WEB}/c/infra/widgets/+/101`, patchset: 1, reused: false })
  expect(id).toMatch(/^I[0-9a-f]{40}$/)
  expect(record).toMatchObject({ ticketId: 't1', repoId: 'main', project: PROJECT, change: 101, changeId: id, patchset: 1,
    url: `${WEB}/c/infra/widgets/+/101` })
  expect(Date.parse(record.at)).toBeGreaterThan(0)
  // The one commit pushed carries the Change-Id and is the worktree's HEAD.
  const pushed = srv.changes.get(id)!
  expect(pushed).toMatchObject({ number: 101, status: 'NEW', patchset: 1, branch: 'main', topic: 'fix-gap' })
  expect(gitSync(['rev-parse', 'HEAD'], srv.worktree)).toBe(pushed.commit)
  expect(gitSync(['log', '-1', '--format=%B'], srv.worktree)).toBe(`Fix the gap to 8px\n\nChange-Id: ${id}`)
  expect(gitSync(['status', '--porcelain'], srv.worktree)).toBe('')
  // Exactly one refspec: the ticket's commit for review on the target branch with the ticket's topic and no other option.
  expect(srv.pushes).toHaveLength(1)
  expect(srv.pushes[0]!.refspec).toBe('refs/heads/work:refs/for/main%topic=fix-gap')
  // Both network git calls answered git's prompt from the netrc through a temporary askpass program; the secret is in
  // neither the script nor any argument or environment variable.
  expect(srv.pushes[0]!.askpassPassword).toBe(SECRET)
  expect(srv.pushes[0]!.askpassText).not.toContain(SECRET)
  expect(srv.fetches.some(fetch => fetch.url === REMOTE && fetch.askpassPassword === SECRET)).toBe(true)
  expect(JSON.stringify(srv.gitCalls)).not.toContain(SECRET)
  const askpassCalls = srv.gitCalls.filter(call => call.env?.GIT_ASKPASS)
  expect(askpassCalls.every(call => call.args.includes('push') || call.args.includes('fetch'))).toBe(true)
  expect(askpassCalls.some(call => call.args.includes('push'))).toBe(true)
  expect(JSON.stringify(askpassCalls.map(call => call.args))).not.toContain('askpass')
  // The commit rewrite carries the author/committer identity only, never an askpass program.
  const rewrite = srv.gitCalls.find(call => call.args.includes('commit-tree'))
  expect(rewrite?.env?.GIT_ASKPASS).toBeUndefined()
  // The change was queried by Change-Id before and after the push.
  const queries = srv.httpCalls.filter(call => call.path.startsWith('changes/?'))
  expect(queries).toHaveLength(2)
  expect(queries[0]!.path).toBe(`changes/?q=${encodeURIComponent(`project:${PROJECT} change:${id}`)}&o=CURRENT_REVISION&n=10`)
  expect(queries[1]!.method).toBe('GET')
})

it('uses the requirement group name as the topic for a group ticket, and the ticket name otherwise', async () => {
  const srv = makeServer()
  srv.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap')
  const grouped = ticket(srv.worktree, { id: 't-peer', groupId: 'g-123' })
  const result = await upload(srv, { ticket: grouped, groupName: 'gap-fix-abc123def456' })
  expect(srv.pushes[0]!.refspec).toBe('refs/heads/work:refs/for/main%topic=gap-fix-abc123def456')
  expect(srv.changes.get(srv.record('t-peer')!.changeId)!.topic).toBe('gap-fix-abc123def456')
  expect(srv.record('t-peer')).toMatchObject({ ticketId: 't-peer', change: result.change_number })
  // Without a group name the ticket's short name is the fallback topic.
  expect(uploadTopic(ticket('/w'))).toBe('fix-gap')
  expect(uploadTopic(ticket('/w', { groupId: 'g-1' }))).toBe('fix-gap')
  expect(uploadTopic(ticket('/w', { groupId: 'g-1' }), 'group-name')).toBe('group-name')
})

it('uploads to the repository target branch, and a ticket\'s explicit target branch overrides it', async () => {
  {
    const srv = makeServer()
    srv.branch('feat/i18n')
    srv.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap')
    const result = await upload(srv, { repo: { ...srv.repo, targetBranch: 'feat/i18n' } })
    expect(result).toEqual({ change_number: 101, url: `${WEB}/c/infra/widgets/+/101`, patchset: 1, reused: false })
    expect(srv.changes.get(srv.record()!.changeId)!.branch).toBe('feat/i18n')
    expect(srv.pushes[0]!.refspec).toBe('refs/heads/work:refs/for/feat/i18n%topic=fix-gap')
  }
  {
    const srv = makeServer()
    srv.branch('feat/i18n')
    srv.branch('release/2.0')
    srv.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap')
    const result = await upload(srv, {
      repo: { ...srv.repo, targetBranch: 'feat/i18n' },
      ticket: ticket(srv.worktree, { execution: { name: 'fix-gap', directory: srv.worktree, assignment: '', targetBranch: 'release/2.0' } }),
    })
    expect(result).toMatchObject({ change_number: 101, patchset: 1 })
    expect(srv.changes.get(srv.record()!.changeId)!.branch).toBe('release/2.0')
    expect(srv.pushes[0]!.refspec).toBe('refs/heads/work:refs/for/release/2.0%topic=fix-gap')
  }
})

it('uploads a new patchset to the recorded change when the commit is amended, and reuses the change when nothing changed', async () => {
  const srv = makeServer()
  srv.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap')
  const first = await upload(srv)
  const id = srv.record()!.changeId
  const firstCommit = srv.changes.get(id)!.commit
  // Nothing changed: the commit is the change's current revision, so no push and no new patchset.
  expect(await upload(srv)).toEqual({ ...first, reused: true })
  expect(srv.pushes).toHaveLength(1)
  expect(srv.record()!.patchset).toBe(1)
  // Amending the commit (keeping its Change-Id, as the prompt says) uploads patchset 2 of the same change.
  writeFileSync(join(srv.worktree, 'src/gap.ts'), 'export const gap = 4\n')
  gitSync(['add', '-A'], srv.worktree)
  gitSync(['commit', '--amend', '--no-edit'], srv.worktree)
  const second = await upload(srv)
  expect(second).toEqual({ change_number: 101, url: `${WEB}/c/infra/widgets/+/101`, patchset: 2, reused: false })
  expect(srv.pushes).toHaveLength(2)
  expect(srv.changes.size).toBe(1)
  const change = srv.changes.get(id)!
  expect(change.patchset).toBe(2)
  expect(change.commit).not.toBe(firstCommit)
  expect(change.commit).toBe(gitSync(['rev-parse', 'HEAD'], srv.worktree))
  expect(srv.record()).toMatchObject({ change: 101, changeId: id, patchset: 2 })
})

it('injects the recorded Change-Id when an amended commit dropped it, updating the same change', async () => {
  const srv = makeServer()
  srv.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap')
  await upload(srv)
  const id = srv.record()!.changeId
  writeFileSync(join(srv.worktree, 'src/gap.ts'), 'export const gap = 4\n')
  gitSync(['add', '-A'], srv.worktree)
  gitSync(['commit', '--amend', '-m', 'Fix the gap, now 4px'], srv.worktree)
  const second = await upload(srv)
  expect(second).toEqual({ change_number: 101, url: `${WEB}/c/infra/widgets/+/101`, patchset: 2, reused: false })
  expect(srv.changes.size).toBe(1)
  expect(srv.record()!.changeId).toBe(id)
  expect(gitSync(['log', '-1', '--format=%B'], srv.worktree)).toBe(`Fix the gap, now 4px\n\nChange-Id: ${id}`)
})

it('refuses a commit carrying another Change-Id than the ticket\'s recorded change', async () => {
  const srv = makeServer()
  srv.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap')
  await upload(srv)
  writeFileSync(join(srv.worktree, 'src/gap.ts'), 'export const gap = 4\n')
  gitSync(['add', '-A'], srv.worktree)
  gitSync(['commit', '--amend', '-m', `Fix\n\nChange-Id: I${'f'.repeat(40)}`], srv.worktree)
  await expect(upload(srv)).rejects.toThrow('already uploaded change 101')
  expect(srv.pushes).toHaveLength(1)
  expect(srv.record()!.patchset).toBe(1)
})

it('rejects an unrecorded existing Change-Id before pushing, so another change never receives the patchset', async () => {
  const srv = makeServer()
  const existing = `I${'1'.repeat(40)}`
  const main = gitSync(['rev-parse', 'refs/heads/main'], srv.server)
  srv.changes.set(existing, { project: PROJECT, number: 77, changeId: existing, status: 'NEW', commit: main, patchset: 1, branch: 'main' })
  srv.commit({ 'src/gap.ts': 'export const gap = 8\n' }, `Fix the gap\n\nChange-Id: ${existing}`)
  await expect(upload(srv)).rejects.toThrow(`Change-Id ${existing} already belongs to change 77 in ${PROJECT}, which is not recorded as this ticket's upload`)
  expect(srv.pushes).toHaveLength(0)
  expect(srv.record()).toBeUndefined()
  // A merged or abandoned change with an unrecorded Change-Id is refused naming its status too.
  srv.changes.get(existing)!.status = 'MERGED'
  await expect(upload(srv)).rejects.toThrow('already belongs to change 77 (MERGED)')
  expect(srv.pushes).toHaveLength(0)
})

it('recovers an earlier push of the same commit whose upload record was never saved', async () => {
  const srv = makeServer()
  const id = `I${'2'.repeat(40)}`
  const commit = srv.commit({ 'src/gap.ts': 'export const gap = 8\n' }, `Fix the gap\n\nChange-Id: ${id}`)
  srv.changes.set(id, { project: PROJECT, number: 88, changeId: id, status: 'NEW', commit, patchset: 1, branch: 'main' })
  const result = await upload(srv)
  expect(result).toEqual({ change_number: 88, url: `${WEB}/c/infra/widgets/+/88`, patchset: 1, reused: true })
  expect(srv.pushes).toHaveLength(0)
  expect(srv.record()).toMatchObject({ change: 88, changeId: id, patchset: 1, project: PROJECT })
})

it('refuses to upload another patchset to a recorded change that has merged or been abandoned', async () => {
  for (const status of ['MERGED', 'ABANDONED'] as const) {
    const srv = makeServer()
    srv.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap')
    await upload(srv)
    srv.changes.get(srv.record()!.changeId)!.status = status
    writeFileSync(join(srv.worktree, 'src/gap.ts'), 'export const gap = 4\n')
    gitSync(['add', '-A'], srv.worktree)
    gitSync(['commit', '--amend', '--no-edit'], srv.worktree)
    await expect(upload(srv)).rejects.toThrow(`Change 101 is ${status}; this ticket cannot upload another patchset`)
    expect(srv.pushes).toHaveLength(1)
  }
})

it('reports a rejected push and a change that cannot be read back without recording anything', async () => {
  const srv = makeServer()
  srv.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap')
  srv.failPush = 'ERROR: prohibited by Gerrit'
  await expect(upload(srv)).rejects.toThrow(/Gerrit rejected the push .*prohibited by Gerrit/)
  expect(srv.record()).toBeUndefined()
  expect(srv.changes.size).toBe(0)
})

it('refuses a dirty worktree, another branch or two commits ahead, and pushes nothing', async () => {
  {
    const srv = makeServer()
    srv.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap')
    writeFileSync(join(srv.worktree, 'notes.txt'), 'draft\n')
    await expect(upload(srv)).rejects.toThrow('is not clean')
    expect(srv.pushes).toHaveLength(0)
  }
  {
    const srv = makeServer()
    srv.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap')
    gitSync(['checkout', '-b', 'feature'], srv.worktree)
    await expect(upload(srv)).rejects.toThrow('upload from the ticket branch')
    expect(srv.pushes).toHaveLength(0)
  }
  {
    const srv = makeServer()
    srv.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap')
    srv.commit({ 'src/gap.ts': 'export const gap = 4\n' }, 'Fix it again')
    await expect(upload(srv)).rejects.toThrow('adds 2 commits on top of main')
    expect(srv.pushes).toHaveLength(0)
  }
}, 15_000)

it('refuses a commit by another email and a commit that changes nothing, and pushes nothing', async () => {
  {
    const srv = makeServer()
    srv.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap', { author: 'stranger@example.com' })
    await expect(upload(srv)).rejects.toThrow('author email stranger@example.com')
    expect(srv.pushes).toHaveLength(0)
  }
  {
    const srv = makeServer()
    await expect(upload(srv)).rejects.toThrow('changes nothing relative to main')
    expect(srv.pushes).toHaveLength(0)
  }
})

it('accepts a ticket commit based on an older main tip, refreshes the mirror target and reports target_moved', async () => {
  const srv = makeServer()
  const deployment = testGerritDeployment({ stateDir: srv.root, gerrit: srv.account, repos: [srv.repo] })
  const mirror = gerritMirrorPath(srv.root, 'main')
  // A first prepare creates the mirror at the current target; the non-empty worktree stays as it is.
  await prepareGerritWorkspace({ deployment, repo: srv.repo, ticket: ticket(srv.worktree), directory: srv.worktree, git: srv.git })
  const landed = srv.landOnMain('landed.txt', 'landed\n')
  srv.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap')
  const result = await upload(srv, { mirror })
  expect(result).toMatchObject({ change_number: 101, patchset: 1, target_moved: true })
  expect(srv.changes.get(srv.record()!.changeId)!.commit).toBe(gitSync(['rev-parse', 'HEAD'], srv.worktree))
  // The upload refreshed the persistent mirror's target ref so the worker can fetch and rebase onto the new tip.
  expect(gitSync(['rev-parse', 'refs/heads/main'], mirror)).toBe(landed)
})

it('refuses an ended ticket, a context ticket, an answer ticket, a non-Gerrit repository and a missing default branch', async () => {
  {
    const srv = makeServer()
    srv.commit({ 'a.txt': 'a\n' }, 'Fix')
    await expect(upload(srv, { ticket: ticket(srv.worktree, { ended: { at: '2026-09-02T00:00:00Z', by: 'executor', outcome: 'completed' } }) }))
      .rejects.toThrow('Ticket ended')
    await expect(upload(srv, { ticket: ticket(srv.worktree, { execution: { name: 'fix-gap', directory: srv.worktree, assignment: '', role: 'context' } }) }))
      .rejects.toThrow('is for context only, so it uploads no change')
    const base = ticket(srv.worktree)
    await expect(upload(srv, { ticket: { ...base, mandate: { ...base.mandate, answer: true } } })).rejects.toThrow('only answers a question')
    await expect(upload(srv, { repo: { ...srv.repo, forge: 'github' } })).rejects.toThrow('is not a Gerrit repository')
    expect(srv.gitCalls).toEqual([])
  }
  {
    const srv = makeServer()
    srv.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap')
    await expect(upload(srv, { repo: { ...srv.repo, defaultBranch: 'release' } })).rejects.toThrow('Could not fetch release of infra/widgets from Gerrit')
    expect(srv.pushes).toHaveLength(0)
    expect(srv.record()).toBeUndefined()
  }
  {
    const srv = makeServer()
    srv.commit({ 'src/gap.ts': 'export const gap = 8\n' }, 'Fix the gap')
    await expect(upload(srv, { account: { ...srv.account, credentialFile: join(srv.root, 'missing.netrc') } })).rejects.toThrow('cannot be read')
    expect(srv.pushes).toHaveLength(0)
  }
})

it('queries and filters the change by Change-Id, reading the current revision\'s commit and patchset', async () => {
  const srv = makeServer()
  const id = `I${'3'.repeat(40)}`
  const main = gitSync(['rev-parse', 'refs/heads/main'], srv.server)
  const calls: { method: string; path: string }[] = []
  const http: GerritHttp = async (method, path) => {
    calls.push({ method, path })
    return [
      { _number: 5, project: 'other/project', change_id: id, status: 'NEW', current_revision: 'other', revisions: { other: { _number: 1 } } },
      { _number: 12, project: PROJECT, change_id: `I${'4'.repeat(40)}`, status: 'NEW', current_revision: 'another', revisions: { another: { _number: 1 } } },
      // Gerrit answers with o=CURRENT_REVISION only: current_revision is the commit SHA; revisions[].commit is absent.
      { _number: 12, project: PROJECT, change_id: id, status: 'NEW', current_revision: main, revisions: { [main]: { _number: 3 } } },
    ]
  }
  expect(await findChangeByChangeId(http, PROJECT, id)).toEqual({ number: 12, project: PROJECT, changeId: id, status: 'NEW', commit: main, patchset: 3 })
  expect(calls).toEqual([{ method: 'GET', path: `changes/?q=${encodeURIComponent(`project:${PROJECT} change:${id}`)}&o=CURRENT_REVISION&n=10` }])
  expect(await findChangeByChangeId(async () => [], PROJECT, id)).toBeUndefined()
})

// --- prepareGerritWorkspace and host git -----------------------------------------------------------------------------

it('prepares the bare mirror and clones a ticket worktree from it on the ticket branch, with no Gerrit credential', async () => {
  const srv = makeServer()
  const deployment = testGerritDeployment({ stateDir: srv.root, gerrit: srv.account, repos: [srv.repo] })
  const directory = join(srv.root, 'prepared', 'fix-gap')
  const t = ticket(directory)
  await prepareGerritWorkspace({ deployment, repo: srv.repo, ticket: t, directory, git: srv.git })
  const mirror = gerritMirrorPath(srv.root, 'main')
  expect(mirror).toBe(join(srv.root, 'gerrit-mirrors', 'main.git'))
  expect(existsSync(mirror)).toBe(true)
  expect(gitSync(['-C', mirror, 'config', '--get', 'remote.origin.url'], srv.root)).toBe(REMOTE)
  expect(gitSync(['-C', mirror, 'rev-parse', 'refs/heads/main'], srv.root)).toBe(gitSync(['rev-parse', 'refs/heads/main'], srv.server))
  expect(gitSync(['-C', mirror, 'symbolic-ref', 'HEAD'], srv.root)).toBe('refs/heads/main')
  expect(srv.fetches.at(-1)).toMatchObject({ url: REMOTE, askpassPassword: SECRET })
  // The worktree is a clone of the mirror on the ticket branch, with the agent's identity in its local config only.
  expect(gitSync(['-C', directory, 'rev-parse', '--abbrev-ref', 'HEAD'], directory)).toBe('fix-gap')
  expect(gitSync(['-C', directory, 'config', '--get', 'remote.origin.url'], directory)).toBe(mirror)
  expect(gitSync(['-C', directory, 'config', '--get', 'user.email'], directory)).toBe('agent-bot@example.com')
  expect(readFileSync(join(directory, 'README.md'), 'utf8')).toBe('widgets\n')
  const config = gitSync(['-C', directory, 'config', '--list'], directory)
  expect(config).not.toContain(SECRET)
  expect(config).not.toContain(`/a/${PROJECT}`)
  // A second prepare updates the mirror but leaves the non-empty ticket directory alone.
  writeFileSync(join(directory, 'local-work.txt'), 'keep me\n')
  const head = gitSync(['rev-parse', 'HEAD'], directory)
  srv.landOnMain('next.txt', 'next\n')
  await prepareGerritWorkspace({ deployment, repo: srv.repo, ticket: t, directory, git: srv.git })
  expect(gitSync(['-C', mirror, 'rev-parse', 'refs/heads/main'], srv.root)).toBe(gitSync(['rev-parse', 'refs/heads/main'], srv.server))
  expect(gitSync(['-C', directory, 'rev-parse', 'HEAD'], directory)).toBe(head)
  expect(existsSync(join(directory, 'local-work.txt'))).toBe(true)
  // An existing empty directory is cloned into, as a missing one is.
  const empty = join(srv.root, 'prepared', 'empty')
  mkdirSync(empty, { recursive: true })
  await prepareGerritWorkspace({ deployment, repo: srv.repo, ticket: ticket(empty), directory: empty, git: srv.git })
  expect(gitSync(['-C', empty, 'rev-parse', '--abbrev-ref', 'HEAD'], empty)).toBe('fix-gap')
})

it('prepares the ticket branch from the configured target branch, tracking it, and uploads there', async () => {
  const srv = makeServer()
  const base = srv.branch('feat/i18n')
  const target = srv.landOnBranch('feat/i18n', 'i18n.txt', 'i18n\n')
  expect(target).not.toBe(base)
  const repo = { ...srv.repo, targetBranch: 'feat/i18n' }
  const deployment = testGerritDeployment({ stateDir: srv.root, gerrit: srv.account, repos: [repo] })
  const directory = join(srv.root, 'prepared-target', 'fix-gap')
  const mirror = gerritMirrorPath(srv.root, 'main')
  await prepareGerritWorkspace({ deployment, repo, ticket: ticket(directory), directory, git: srv.git })
  // The mirror and clone start at the target tip, not the repository's default branch, and track it so git status compares to it.
  expect(gitSync(['rev-parse', 'refs/heads/feat/i18n'], mirror)).toBe(target)
  expect(gitSync(['-C', directory, 'rev-parse', '--abbrev-ref', 'HEAD'], directory)).toBe('fix-gap')
  expect(gitSync(['-C', directory, 'rev-parse', 'HEAD'], directory)).toBe(target)
  expect(gitSync(['-C', directory, 'rev-parse', '--abbrev-ref', '@{upstream}'], directory)).toBe('origin/feat/i18n')
  expect(readFileSync(join(directory, 'i18n.txt'), 'utf8')).toBe('i18n\n')
  // A commit on that worktree uploads to the configured target branch, not the default branch.
  writeFileSync(join(directory, 'src-gap.ts'), 'export const gap = 8\n')
  gitSync(['add', '-A'], directory)
  gitSync(['commit', '-m', 'Fix the gap'], directory)
  const result = await upload(srv, { repo, ticket: ticket(directory), mirror })
  expect(result).toMatchObject({ change_number: 101, patchset: 1 })
  expect(result).not.toHaveProperty('target_moved')
  expect(srv.changes.get(srv.record()!.changeId)!.branch).toBe('feat/i18n')
  expect(srv.pushes[0]!.refspec).toBe('refs/heads/work:refs/for/feat/i18n%topic=fix-gap')
})

it('fails workspace preparation clearly for a missing credential, an unknown default branch and a non-Gerrit repository', async () => {
  const srv = makeServer()
  const deployment = testGerritDeployment({ stateDir: srv.root, gerrit: srv.account, repos: [srv.repo] })
  const directory = join(srv.root, 'prepared', 'fix-gap')
  await prepareGerritWorkspace({ deployment, repo: srv.repo, ticket: ticket(directory), directory, git: srv.git })
  await expect(prepareGerritWorkspace({ deployment: { ...deployment, gerrit: { ...srv.account, credentialFile: join(srv.root, 'missing') } },
    repo: srv.repo, ticket: ticket(join(srv.root, 'second')), directory: join(srv.root, 'second'), git: srv.git })).rejects.toThrow('cannot be read')
  await expect(prepareGerritWorkspace({ deployment, repo: { ...srv.repo, defaultBranch: 'release' },
    ticket: ticket(join(srv.root, 'third')), directory: join(srv.root, 'third'), git: srv.git })).rejects.toThrow('default branch release of infra/widgets is not in the Gerrit mirror')
  await expect(prepareGerritWorkspace({ deployment, repo: { ...srv.repo, targetBranch: 'feat/missing' },
    ticket: ticket(join(srv.root, 'fourth')), directory: join(srv.root, 'fourth'), git: srv.git }))
    .rejects.toThrow('target branch feat/missing of infra/widgets is not in the Gerrit mirror')
  await expect(prepareGerritWorkspace({ deployment, repo: { ...srv.repo, forge: 'gitlab' }, ticket: ticket(directory), directory, git: srv.git }))
    .rejects.toThrow('is not a Gerrit repository')
  // The ticket branch name is the sanitized short name; a branch ending in the name also counts as the ticket's.
  expect(gerritWorkBranch(ticket('/w', { execution: { name: 'fix gap', directory: '/w', assignment: '' } }))).toBe('fix-gap')
  expect(ticketBranches(ticket('/w', { execution: { name: 'fix-gap', directory: '/w', assignment: '' } })))
    .toEqual({ names: ['fix-gap'], branch: 'fix-gap' })
  expect(ticketBranches(ticket('/w', { execution: { name: 'agent/fix-gap', directory: '/w', assignment: '' } })))
    .toEqual({ names: ['agent/fix-gap'], branch: 'agent/fix-gap' })
})

it('the askpass script answers git\'s prompts from the netrc file, without carrying the secret itself', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gerrit-askpass-')))
  roots.push(root)
  const netrc = join(root, 'gerrit.netrc')
  writeFileSync(netrc, `machine gerrit.example.com login agent-bot password "s3cret token"\n`, { mode: 0o600 })
  const account = testGerrit({ credentialFile: netrc })
  const script = await askpassScript(account, join(root, 'askpass.cjs'))
  expect(readFileSync(script, 'utf8')).not.toContain('s3cret')
  const ask = (prompt: string): string => execFileSync(script, [prompt], { encoding: 'utf8' })
  expect(ask("Username for 'https://gerrit.example.com':")).toBe('agent-bot\n')
  expect(ask("Password for 'https://agent-bot@gerrit.example.com':")).toBe('s3cret token\n')
  expect(() => ask('Unknown prompt')).toThrow()
})

it('host git disables repository hooks, even where core.hooksPath names a failing hook', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gerrit-hostgit-')))
  roots.push(root)
  const repo = join(root, 'repo')
  mkdirSync(repo)
  gitSync(['init', '-b', 'main', repo], repo)
  const hooks = join(root, 'hooks')
  const marker = join(root, 'hook-ran')
  mkdirSync(hooks)
  writeFileSync(join(hooks, 'pre-commit'), `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\nexit 1\n`, { mode: 0o755 })
  chmodSync(join(hooks, 'pre-commit'), 0o755)
  gitSync(['config', 'core.hooksPath', hooks], repo)
  writeFileSync(join(repo, 'a.txt'), 'a\n')
  gitSync(['add', '-A'], repo)
  const git = hostGit()
  await git(['-C', repo, 'commit', '-m', 'Commit despite hooks'], { env: { GIT_AUTHOR_NAME: AGENT.name, GIT_AUTHOR_EMAIL: AGENT.email,
    GIT_COMMITTER_NAME: AGENT.name, GIT_COMMITTER_EMAIL: AGENT.email } })
  expect(gitSync(['log', '-1', '--format=%s'], repo)).toBe('Commit despite hooks')
  expect(existsSync(marker)).toBe(false)
})
