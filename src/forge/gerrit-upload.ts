/**
 * Host-mediated Gerrit upload: the worker commits on its ticket branch and calls `gerrit_upload`; the host validates the
 * worktree, branch, commit identity and commit count, makes sure the commit carries a Change-Id (injecting one through
 * `commit-tree` and `update-ref` without hooks when it has none), fetches the target branch and the worker's commit into a
 * private temporary bare repository and pushes exactly one ref, `refs/heads/work:refs/for/<branch>%topic=<topic>`, with
 * host-only netrc authentication through a temporary askpass program. The change is then read back by Change-Id and
 * verified, and its number, URL and patchset are recorded in `KV.gerrit.upload`.
 *
 * One change per ticket and repository: a commit that carries another change's Change-Id is refused, and a ticket with a
 * recorded upload only ever uploads new patchsets to that recorded change (its commit must carry the recorded Change-Id, or
 * no Change-Id at all, in which case the recorded one is injected).
 */
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import type { Ticket } from '../core/index.ts'
import type { GerritAccount, RepoAccount } from '../deployment.ts'
import { KV, type GerritUploadRecord } from '../kv.ts'
import { hostGit, gerritRemoteUrl, ticketBranches, withAskpass, gerritTargetBranch, assertGerritTargetBranch, refreshGerritMirrorBranch,
  type GitRunner } from './gerrit-git.ts'
import { gerritChangePage } from '../sources/gerrit-channel.ts'

export { gerritMirrorPath, prepareGerritWorkspace, gerritWorkBranch } from './gerrit-git.ts'

/** One Gerrit REST request the upload makes: method, path relative to `/a/`, optional JSON body. */
export type GerritHttp = (method: 'GET' | 'POST', path: string, body?: unknown) => Promise<unknown>
/** The upload state it reads and writes: `KV.gerrit.upload(ticketId, repoId)`; `SourceContext.state` satisfies it. */
export interface UploadState {
  get(record: string & { readonly __value?: GerritUploadRecord }): GerritUploadRecord | undefined
  set(record: string & { readonly __value?: GerritUploadRecord }, value: GerritUploadRecord | undefined): void
}
/** A change as the upload reads it back: number, project, Change-Id, status, current revision commit and patchset. */
export interface FoundChange { number: number; project: string; changeId: string; status: string; commit?: string; patchset?: number }

const ChangeInfoSchema = z.looseObject({
  _number: z.number().int().positive(), project: z.string(), change_id: z.string(), status: z.string().nullish(),
  current_revision: z.string().nullish(), current_revision_number: z.number().int().nullish(),
  revisions: z.record(z.string(), z.looseObject({ _number: z.number().int().nullish(), commit: z.string().nullish() })).nullish(),
})
const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
const short = (commit: string): string => commit.slice(0, 12)
const unique = (values: readonly string[]): string[] => [...new Set(values.map(value => value.trim()).filter(Boolean))]

/**
 * Finds the change that carries `changeId` in `project`, if any: queries `changes/?q=project:<project> change:<Change-Id>`
 * with `o=CURRENT_REVISION` so the result names the current commit and patchset. Gerrit's `current_revision` is the commit
 * SHA of the current patch set; `revisions[].commit` needs `o=CURRENT_COMMIT`, so the commit is read from
 * `current_revision` and `revisions` only supplies the patchset number. `undefined` when there is none.
 */
export async function findChangeByChangeId(http: GerritHttp, project: string, changeId: string): Promise<FoundChange | undefined> {
  const query = `project:${project} change:${changeId}`
  const raw = await http('GET', `changes/?q=${encodeURIComponent(query)}&o=CURRENT_REVISION&n=10`)
  const changes = z.array(ChangeInfoSchema).parse(raw ?? [])
  for (const change of changes) {
    if (change.project !== project || change.change_id !== changeId) continue
    const revision = change.current_revision ? change.revisions?.[change.current_revision] : undefined
    const patchset = revision?._number ?? change.current_revision_number ?? undefined
    const commit = change.current_revision?.trim() || revision?.commit?.trim()
    return { number: change._number, project: change.project, changeId: change.change_id, status: change.status ?? 'NEW',
      ...commit ? { commit } : {}, ...patchset != null ? { patchset } : {} }
  }
  return undefined
}

/** One identity line of a raw commit object: `Name <email> <unix seconds> <+hhmm>`. */
interface IdentityLine { name: string; email: string; date: string }
interface RawCommit { tree: string; parents: string[]; author: IdentityLine; committer: IdentityLine; message: string }
const IDENTITY = /^(.*) <([^<>]*)> (\d+ [+-]\d{4})$/
function parseIdentity(line: string, what: string): IdentityLine {
  const match = IDENTITY.exec(line)
  if (!match) throw new Error(`The commit's ${what} line is not in the form Name <email> <timestamp> <zone>`)
  return { name: match[1]!, email: match[2]!, date: match[3]! }
}
/** Parses a raw commit object's tree, parents, author and committer lines and message; extra headers (such as `gpgsig`) are ignored. */
function parseRawCommit(raw: string): RawCommit {
  const text = raw.replace(/\r\n/g, '\n')
  const at = text.indexOf('\n\n')
  const headers = (at === -1 ? text : text.slice(0, at)).split('\n')
  const message = at === -1 ? '' : text.slice(at + 2)
  let tree = '', author: IdentityLine | undefined, committer: IdentityLine | undefined
  const parents: string[] = []
  for (const line of headers) {
    if (line.startsWith('tree ')) tree = line.slice('tree '.length).trim()
    else if (line.startsWith('parent ')) parents.push(line.slice('parent '.length).trim())
    else if (line.startsWith('author ')) author = parseIdentity(line.slice('author '.length), 'author')
    else if (line.startsWith('committer ')) committer = parseIdentity(line.slice('committer '.length), 'committer')
  }
  if (!tree || !author || !committer) throw new Error('The commit object lacks a tree, author or committer')
  return { tree, parents, author, committer, message }
}

const TRAILER = /^[A-Za-z0-9-]+:\s/
/**
 * The message's last paragraph when it is a trailer block (every line a `Key: value` trailer or a continuation), and the
 * indices where it starts; `trailer` is false for a last paragraph that is prose. `lines` excludes trailing blank lines.
 */
function footerOf(message: string): { lines: string[]; start: number; trailer: boolean } {
  const lines = message.replace(/\r\n/g, '\n').replace(/\s+$/, '').split('\n')
  let start = lines.length
  while (start > 0) {
    const line = lines[start - 1]!
    if (TRAILER.test(line) || /^[ \t]/.test(line)) { start -= 1; continue }
    break
  }
  // The walked-back lines are a trailer block only when they are the whole last paragraph: at the message's start or
  // right after a blank line. Elsewhere they are prose that happens to end in `Key: value` lines.
  const trailer = start < lines.length && (start === 0 || lines[start - 1]!.trim() === '')
  return { lines, start: trailer ? start : lines.length, trailer }
}
/** The Change-Id trailers in the message's footer, plus whether a Change-Id line appears outside the footer. */
function changeIdTrailers(message: string): { footer: string[]; outside: string[] } {
  const { lines, start, trailer } = footerOf(message)
  const footer = trailer ? lines.slice(start) : []
  const outside = lines.flatMap((line, index) => (/^Change-Id:/.test(line) && (index < start || !trailer) ? [line] : []))
  return { footer: footer.filter(line => /^Change-Id:/.test(line)), outside }
}
const CHANGE_ID = /^I[0-9a-f]{40}$/

/**
 * Makes sure `HEAD` of the ticket worktree carries a Change-Id and returns the commit to upload:
 * - A commit whose footer carries a valid Change-Id keeps it. With a recorded upload, that Change-Id must be the recorded
 *   one; a different one is refused, since a ticket owns one change per repository.
 * - A commit without a Change-Id gets one added by rewriting the commit object with `commit-tree` (preserving author,
 *   committer, dates, parents, tree and the message's trailers) and moving `HEAD` with `update-ref`. With a recorded
 *   upload the recorded Change-Id is used; otherwise one is derived from the commit object, so the same commit always gets
 *   the same Change-Id (a retry after a push whose record was lost finds that change again).
 * - A Change-Id that is malformed, appears outside the footer, or repeats is refused with what to fix.
 * @throws Error for a malformed or conflicting Change-Id or a git failure.
 */
export interface EnsureChangeIdInput {
  /** The ticket worktree (a git repository with a branch checked out). */
  directory: string
  /** The ticket's recorded upload, whose Change-Id an update patchset must carry. */
  expected?: { changeId: string; change: number }
  git?: GitRunner
  signal?: AbortSignal
}
export interface ChangeIdResult { commit: string; changeId: string; injected: boolean; amended: boolean }
export async function ensureChangeId(input: EnsureChangeIdInput): Promise<ChangeIdResult> {
  const git = input.git ?? hostGit()
  const { directory, expected, signal } = input
  const commit = (await git(['-C', directory, 'rev-parse', '--verify', 'HEAD^{commit}'], { signal })).trim()
  const raw = await git(['-C', directory, 'cat-file', 'commit', commit], { signal })
  const parsed = parseRawCommit(raw)
  const message = parsed.message
  const { footer, outside } = changeIdTrailers(message)
  if (outside.length) {
    throw new Error(`Commit ${short(commit)} has a Change-Id outside the message footer; put "Change-Id: I…" in the last paragraph of the commit message`)
  }
  if (footer.length > 1) {
    throw new Error(`Commit ${short(commit)} has ${footer.length} Change-Id trailers; keep exactly one in the message footer`)
  }
  let existing: string | undefined
  if (footer.length === 1) {
    const value = /^Change-Id:\s*(.*?)\s*$/.exec(footer[0]!)?.[1] ?? ''
    if (!CHANGE_ID.test(value)) {
      throw new Error(`Commit ${short(commit)} has Change-Id "${value}"; a Change-Id is I followed by 40 lowercase hex digits`)
    }
    existing = value
  }
  if (existing !== undefined) {
    if (expected && existing !== expected.changeId) {
      throw new Error(`Commit ${short(commit)} carries Change-Id ${existing}, but this ticket already uploaded change ${expected.change} with Change-Id ${expected.changeId}; amend the commit to use ${expected.changeId} to update that change, or drop its Change-Id trailer`)
    }
    return { commit, changeId: existing, injected: false, amended: false }
  }
  const changeId = expected?.changeId ?? `I${createHash('sha1').update(raw).digest('hex')}`
  if (!CHANGE_ID.test(changeId)) {
    throw new Error(`The ticket's recorded Change-Id "${changeId}" is not valid; it must be I followed by 40 lowercase hex digits`)
  }
  const trailerLine = `Change-Id: ${changeId}`
  const trimmed = message.replace(/\s+$/, '')
  const next = footerOf(message).trailer ? `${trimmed}\n${trailerLine}\n` : `${trimmed}\n\n${trailerLine}\n`
  const scratch = await mkdtemp(join(tmpdir(), 'dsh-gerrit-commit-'))
  try {
    const messageFile = join(scratch, 'message')
    await writeFile(messageFile, next, 'utf8')
    const env = {
      GIT_AUTHOR_NAME: parsed.author.name, GIT_AUTHOR_EMAIL: parsed.author.email, GIT_AUTHOR_DATE: parsed.author.date,
      GIT_COMMITTER_NAME: parsed.committer.name, GIT_COMMITTER_EMAIL: parsed.committer.email, GIT_COMMITTER_DATE: parsed.committer.date,
    }
    const args = ['-C', directory, 'commit-tree', parsed.tree, ...parsed.parents.flatMap(parent => ['-p', parent]), '-F', messageFile]
    const amended = (await git(args, { env, signal })).trim()
    await git(['-C', directory, 'update-ref', 'HEAD', amended, commit], { signal })
    return { commit: amended, changeId, injected: true, amended: true }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

/** The worktree and branch checks of an upload, besides the commit's own checks. */
export interface CommitWorktree {
  directory: string
  /** Names a ticket branch may carry: the ticket's short name as written and as sanitized. */
  ticketNames: readonly string[]
}
export interface ValidateCommitInput {
  /** Repository where the commit and the target branch tip exist: the host's temporary bare repo or the worktree. */
  repo: string
  /** The commit to upload. */
  commit: string
  /** The target branch's tip in `repo`: the commit must add exactly one non-merge commit on top of it. */
  target: string
  targetBranch: string
  /** Emails the author and committer may use: the Gerrit account's. */
  emails: readonly string[]
  /** The ticket worktree: its status must be clean, its branch the ticket's, and HEAD the commit. */
  worktree?: CommitWorktree
  git?: GitRunner
  signal?: AbortSignal
}
export interface CommitDetails {
  commit: string; branch: string
  author: { name: string; email: string }; committer: { name: string; email: string }
  parent: string; subject: string
}
/**
 * Validates the commit to upload and returns its details:
 * - The ticket worktree is clean (tracked and untracked changes committed or removed), on the ticket's branch (not detached,
 *   not the target branch or another branch), and its HEAD is the commit.
 * - The author and committer emails are among the Gerrit account's emails.
 * - The commit is the one non-merge commit the ticket adds on top of `target`: its parent is reachable from the target and
 *   `target..commit` holds exactly that commit. A commit already in the target, more than one commit, a root commit or a
 *   merge is refused with what to fix.
 * @throws Error naming the failed check.
 */
export async function validateCommit(input: ValidateCommitInput): Promise<CommitDetails> {
  const git = input.git ?? hostGit()
  const { repo, commit, target, signal } = input
  const worktree = input.worktree
  let branch = ''
  if (worktree) {
    const dirty = (await git(['-C', worktree.directory, 'status', '--porcelain', '--untracked-files=normal'], { signal })).trim()
    if (dirty) {
      const lines = dirty.split('\n')
      throw new Error(`The ticket worktree ${worktree.directory} is not clean; commit or remove these changes before uploading: ${lines.slice(0, 5).join('; ')}${lines.length > 5 ? '; …' : ''}`)
    }
    branch = await git(['-C', worktree.directory, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { signal }).then(value => value.trim(), () => '')
    if (!branch) {
      throw new Error(`The ticket worktree ${worktree.directory} is on a detached HEAD; check out the ticket branch (${worktree.ticketNames.join(' or ')}) before uploading`)
    }
    const own = worktree.ticketNames.some(name => branch === name || branch.endsWith(`/${name}`))
    if (!own) {
      throw new Error(`The ticket worktree ${worktree.directory} is on branch ${branch}; upload from the ticket branch (${worktree.ticketNames.join(' or ')}, or a branch ending in /<name>)`)
    }
    const head = (await git(['-C', worktree.directory, 'rev-parse', '--verify', 'HEAD^{commit}'], { signal })).trim()
    if (head !== commit) throw new Error(`The ticket branch moved from ${short(commit)} to ${short(head)} while uploading; run gerrit_upload again`)
  }
  const details = (await git(['-C', repo, 'log', '-1', '--format=%H%x00%an%x00%ae%x00%cn%x00%ce%x00%P%x00%s', commit], { signal })).replace(/\n$/, '')
  const [sha, authorName = '', authorEmail = '', committerName = '', committerEmail = '', parents = '', subject = ''] = details.split('\0')
  if (sha !== commit) throw new Error(`The commit ${short(commit)} could not be read from ${repo}`)
  const parentList = parents.split(' ').filter(Boolean)
  if (parentList.length === 0) throw new Error(`The commit ${short(commit)} is a root commit; upload one non-merge commit on top of ${input.targetBranch}`)
  if (parentList.length > 1) throw new Error(`The commit ${short(commit)} is a merge (${parentList.length} parents); upload exactly one non-merge commit`)
  // A commit that changes nothing (such as the target tip with only a Change-Id added) is no change to review.
  const treeOf = async (rev: string): Promise<string> => (await git(['-C', repo, 'rev-parse', '--verify', `${rev}^{tree}`], { signal })).trim()
  if (await treeOf(commit) === await treeOf(parentList[0]!)) {
    throw new Error(`Commit ${short(commit)} changes no files relative to its parent ${short(parentList[0]!)}; commit the ticket's change before uploading`)
  }
  const count = Number((await git(['-C', repo, 'rev-list', '--count', `${target}..${commit}`], { signal })).trim())
  if (!Number.isFinite(count) || count < 0) throw new Error(`Could not count the commits of ${short(commit)} on top of ${input.targetBranch}`)
  if (count === 0) throw new Error(`Commit ${short(commit)} is already on ${input.targetBranch}; commit the change first`)
  if (count > 1) throw new Error(`The ticket adds ${count} commits on top of ${input.targetBranch}; upload exactly one non-merge commit`)
  // A commit whose tree is the target's tree adds nothing to review, such as the target tip with only a Change-Id added.
  if (await treeOf(commit) === await treeOf(target)) {
    throw new Error(`Commit ${short(commit)} changes nothing relative to ${input.targetBranch}; commit the ticket's change before uploading`)
  }
  // Identity is checked after the commit's shape: a worktree with no commit of the agent's own is no upload, whatever its
  // base commit's author.
  const allowed = unique(input.emails).map(email => email.toLowerCase())
  if (!allowed.length) throw new Error('The Gerrit account has no email to match commit identities against; set up the account again')
  const emailIn = (email: string) => allowed.includes(email.trim().toLowerCase())
  if (!emailIn(authorEmail)) {
    throw new Error(`The commit's author email ${authorEmail || '(none)'} is not an email of the Gerrit account (${allowed.join(', ')}); author the commit as one of them`)
  }
  if (!emailIn(committerEmail)) {
    throw new Error(`The commit's committer email ${committerEmail || '(none)'} is not an email of the Gerrit account (${allowed.join(', ')}); commit as one of them`)
  }
  return { commit, branch, author: { name: authorName, email: authorEmail }, committer: { name: committerName, email: committerEmail },
    parent: parentList[0]!, subject }
}

/** Everything the push and read-back need: the account and project, the commit and its Change-Id, and the ticket's record. */
export interface PushFindInput {
  account: GerritAccount
  repo: Pick<RepoAccount, 'id' | 'project'>
  targetBranch: string
  /** The change topic: a requirement group's name, or the ticket's short name. */
  topic: string
  commit: string
  changeId: string
  worktree: CommitWorktree
  emails: readonly string[]
  /** The ticket's recorded upload for this repository, when it has one: an update patchset to that change. */
  record?: GerritUploadRecord | undefined
  /** The Gerrit REST request seam. */
  http: GerritHttp
  git?: GitRunner
  signal?: AbortSignal
  fetchTimeoutMs?: number
  /** The ticket repository's persistent mirror: its target ref is refreshed from the fresh fetch so the worker can rebase. */
  mirror?: string
}
export interface PushResult { change: number; url: string; patchset: number; reused: boolean; pushed: boolean; target_moved?: true }

/**
 * Pushes the ticket's commit to Gerrit and reads the change back:
 * 1. Reads any change with `changeId` in the project first. A recorded ticket must find its recorded change (open); its
 *    commit updates it, or is reused when it already is the change's current revision. A ticket with no record refuses a
 *    Change-Id that already belongs to another change (a copied Change-Id would add a patchset to it), except when the
 *    change's current revision is exactly this commit, which means an earlier push succeeded before its record was saved.
 * 2. Validates the commit against the target branch fetched fresh from Gerrit and against the worker's branch and clean
 *    worktree ({@link validateCommit}). The fresh target tip also refreshes the persistent mirror's target branch, so the
 *    ticket worktree can fetch and rebase onto it; when the commit is based on an older target tip, the result carries
 *    `target_moved` so the worker knows to rebase and upload again.
 * 3. Unless reused, creates the temporary bare repo, fetches the target branch from Gerrit and the worker's branches from
 *    the ticket worktree, updates `refs/heads/work`, and pushes exactly `refs/heads/work:refs/for/<branch>%topic=<topic>`
 *    with host-only netrc authentication. No push option but the topic is passed.
 * 4. Reads the change back by Change-Id and verifies its number (the recorded one when updating), status `NEW`, current
 *    revision commit and patchset.
 * @throws Error naming what failed, never carrying the netrc secret.
 */
export async function pushAndFindChange(input: PushFindInput): Promise<PushResult> {
  const git = input.git ?? hostGit()
  const { account, repo, targetBranch, topic, commit, changeId, record, http, signal, mirror } = input
  const project = repo.project
  if (!project) throw new Error('The repository has no Gerrit project')
  if (!topic) throw new Error('The change topic is empty; the ticket has no short name or group name to use')
  assertGerritTargetBranch(targetBranch, project)
  // Step 1: what Gerrit already knows about this Change-Id, before anything is pushed.
  const existing = await findChangeByChangeId(http, project, changeId)
  if (existing && existing.status !== 'NEW') {
    if (record && record.change === existing.number) {
      throw new Error(`Change ${existing.number} is ${existing.status}; this ticket cannot upload another patchset to it`)
    }
    throw new Error(`Change-Id ${changeId} already belongs to change ${existing.number} (${existing.status}) in ${project}, which is not recorded as this ticket's upload; use a new Change-Id`)
  }
  let reused = false
  if (record) {
    if (record.project !== project) throw new Error(`The uploaded change of this ticket is in ${record.project}, not ${project}`)
    if (record.changeId !== changeId) {
      throw new Error(`This ticket already uploaded change ${record.change} with Change-Id ${record.changeId}; the commit's Change-Id is ${changeId}`)
    }
    if (!existing) throw new Error(`The ticket's recorded change ${record.change} (Change-Id ${changeId}) was not found in ${project}; it may have been deleted`)
    if (existing.number !== record.change) throw new Error(`Change-Id ${changeId} is change ${existing.number} on Gerrit, not the recorded change ${record.change}`)
    reused = existing.commit === commit
  } else if (existing) {
    // An earlier push of exactly this commit succeeded before its upload record was saved: adopt it rather than push again.
    if (existing.commit === commit) reused = true
    else throw new Error(`Change-Id ${changeId} already belongs to change ${existing.number} in ${project}, which is not recorded as this ticket's upload; a commit reusing another change's Change-Id would add a patchset to it`)
  }
  // Step 2-4: fetch, validate, push and verify, all with a private temporary bare repo and an askpass program.
  const scratch = await mkdtemp(join(tmpdir(), 'dsh-gerrit-upload-'))
  const bare = join(scratch, 'work.git')
  let targetMoved = false
  try {
    await git(['init', '--bare', bare], { signal })
    await withAskpass(account, async (_askpass, authEnv) => {
      const remote = gerritRemoteUrl(account, project)
      try {
        await git(['-C', bare, 'fetch', '--no-tags', remote, `+refs/heads/${targetBranch}:refs/heads/target`],
          { env: authEnv, signal, timeoutMs: input.fetchTimeoutMs ?? 300_000 })
      } catch (error) {
        throw new Error(`Could not fetch ${targetBranch} of ${project} from Gerrit: ${reason(error)}`)
      }
      const targetTip = (await git(['-C', bare, 'rev-parse', '--verify', 'refs/heads/target'], { signal })).trim()
      // Refresh the mirror's target ref first, even if validation or the push fails, so the worker can rebase on it.
      if (mirror) await refreshGerritMirrorBranch({ mirror, branch: targetBranch, source: bare, git, signal })
      try {
        await git(['-C', bare, 'fetch', '--no-tags', input.worktree.directory, '+refs/heads/*:refs/worker/*'], { signal })
      } catch (error) {
        throw new Error(`Could not read the ticket worktree ${input.worktree.directory}: ${reason(error)}`)
      }
      const reachable = await git(['-C', bare, 'cat-file', '-e', `${commit}^{commit}`], { signal }).then(() => true, () => false)
      if (!reachable) throw new Error(`Commit ${short(commit)} is not on a branch of the ticket worktree; commit it on the ticket branch first`)
      const details = await validateCommit({ repo: bare, commit, target: 'refs/heads/target', targetBranch, emails: input.emails, worktree: input.worktree, git, signal })
      targetMoved = details.parent !== targetTip
      if (reused) return
      await git(['-C', bare, 'update-ref', 'refs/heads/work', commit], { signal })
      const refspec = `refs/heads/work:refs/for/${targetBranch}%topic=${encodeURIComponent(topic)}`
      try {
        await git(['-C', bare, 'push', remote, refspec], { env: authEnv, signal, timeoutMs: input.fetchTimeoutMs ?? 300_000 })
      } catch (error) {
        throw new Error(`Gerrit rejected the push of ${short(commit)} to refs/for/${targetBranch}: ${reason(error)}`)
      }
    })
    if (reused) {
      const patchset = existing?.patchset
      if (patchset == null) throw new Error(`Gerrit did not report the current patchset of change ${existing!.number}`)
      return { change: existing!.number, url: pageOf(account, project, existing!.number), patchset, reused: true, pushed: false,
        ...targetMoved ? { target_moved: true as const } : {} }
    }
    const found = await findChangeByChangeId(http, project, changeId)
    if (!found) throw new Error(`Gerrit accepted the push of ${short(commit)} but no change with Change-Id ${changeId} was found in ${project}`)
    const expected = record?.change
    if (expected != null && found.number !== expected) {
      throw new Error(`The push landed in change ${found.number}, not the recorded change ${expected}`)
    }
    if (found.status !== 'NEW') throw new Error(`Change ${found.number} is ${found.status} after the push; a person reviews and submits open changes`)
    if (!found.commit || found.commit !== commit) {
      throw new Error(`Change ${found.number} now points at ${found.commit ? short(found.commit) : 'no commit'}, not the pushed commit ${short(commit)}; a later push may have replaced it`)
    }
    if (found.patchset == null) throw new Error(`Gerrit did not report the patchset of change ${found.number}`)
    return { change: found.number, url: pageOf(account, project, found.number), patchset: found.patchset, reused: false, pushed: true,
      ...targetMoved ? { target_moved: true as const } : {} }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

/** The change's web page on the account's server. */
const pageOf = (account: Pick<GerritAccount, 'web' | 'url'>, project: string, change: number): string => gerritChangePage(account.web || account.url, project, change)

/** The change topic of a ticket: a requirement group's name (pass `groupName` when known), else its short name. */
export const uploadTopic = (ticket: Pick<Ticket, 'groupId' | 'execution'>, groupName?: string): string =>
  ticket.groupId ? (groupName?.trim() || ticket.execution?.name || '') : (ticket.execution?.name ?? '')

/** One ticket's upload request: the ticket, its repository, the recorded state and the seams for HTTP and git. */
export interface UploadChangeInput {
  account: GerritAccount
  repo: RepoAccount
  ticket: Pick<Ticket, 'id' | 'execution' | 'groupId' | 'ended' | 'mandate'>
  state: UploadState
  http: GerritHttp
  git?: GitRunner
  signal?: AbortSignal
  fetchTimeoutMs?: number
  /** The requirement group's name, for the shared topic of its tickets; the ticket's short name when absent. */
  groupName?: string
  /** The ticket repository's persistent mirror: its target ref is refreshed so the worker can rebase. */
  mirror?: string
}
export interface UploadChangeOutput { change_number: number; url: string; patchset: number; reused: boolean; target_moved?: true }

/**
 * Uploads the ticket's single commit to Gerrit and records the change in `KV.gerrit.upload(ticketId, repoId)`, returning its
 * number, URL and patchset. Refuses an ended ticket, a context ticket, an answer ticket and a non-Gerrit repository; the
 * target branch is the ticket's `execution.targetBranch`, else the repository's configured `targetBranch`, else its
 * default branch. The topic is the requirement group's name when the ticket belongs to one, else the ticket's short name.
 * A recorded ticket uploads a new patchset to its recorded change; a new ticket creates one change. An upload of the
 * commit already at the change's current revision is reused without pushing. When the target branch advanced since the
 * commit's base, the result also carries `target_moved: true` and the host has refreshed the mirror's target branch so
 * the worker can fetch, rebase and upload a new patchset.
 * @throws Error with a clear message; the Gerrit change is verified before it is recorded.
 */
export async function uploadGerritChange(input: UploadChangeInput): Promise<UploadChangeOutput> {
  const { account, repo, ticket, state, http, git, signal } = input
  if (ticket.ended) throw new Error('Ticket ended; do not upload to Gerrit for it')
  if (ticket.execution?.role === 'context') {
    throw new Error(`This ticket's repository (${repo.id}) is for context only, so it uploads no change; a change ticket uploads the change`)
  }
  if (ticket.mandate?.answer) throw new Error('This ticket only answers a question and changes no code; it uploads no change')
  if (repo.forge !== 'gerrit') throw new Error(`Repository ${repo.id} is not a Gerrit repository`)
  const directory = ticket.execution?.directory
  if (!directory) throw new Error('This ticket has no execution directory yet')
  const targetBranch = assertGerritTargetBranch(gerritTargetBranch(repo, ticket.execution?.targetBranch), repo.project)
  const topic = uploadTopic(ticket, input.groupName)
  if (!topic) throw new Error('This ticket has no short name to set the change topic')
  const emails = unique([account.email, ...account.emails])
  const record = state.get(KV.gerrit.upload(ticket.id, repo.id))
  const changed = await ensureChangeId({ directory, ...record ? { expected: { changeId: record.changeId, change: record.change } } : {}, git, signal })
  const pushed = await pushAndFindChange({ account, repo, targetBranch, topic, commit: changed.commit, changeId: changed.changeId,
    worktree: { directory, ticketNames: ticketBranches(ticket).names }, emails, record, http, git, signal,
    ...input.mirror ? { mirror: input.mirror } : {}, ...input.fetchTimeoutMs ? { fetchTimeoutMs: input.fetchTimeoutMs } : {} })
  const next: GerritUploadRecord = { ticketId: ticket.id, repoId: repo.id, project: repo.project, change: pushed.change,
    changeId: changed.changeId, patchset: pushed.patchset, at: new Date().toISOString(), url: pushed.url }
  state.set(KV.gerrit.upload(ticket.id, repo.id), next)
  return { change_number: pushed.change, url: pushed.url, patchset: pushed.patchset, reused: pushed.reused,
    ...pushed.target_moved ? { target_moved: true as const } : {} }
}
