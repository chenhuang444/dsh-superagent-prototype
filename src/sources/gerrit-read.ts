/** Read-only Gerrit change, conversation and repository inspection for assessments and workers. */
import { z } from 'zod'
import { gerritOf, repoOf } from '../deployment.ts'
import type { Commands } from '../infra/commands.ts'
import { authorOf, commentPlace, gerritChangeUrl, isHuman, agentTag, sameGerritAccount, type Change, type Comment, type Comments, type GerritIdentity }
  from './gerrit-trigger.ts'
import { parseGerritTime } from '../forge/gerrit-http.ts'
import type { ContextMessage, ThreadContext } from './kind.ts'
import { readChange, readComments } from './gerrit-change.ts'

const hidden = (part: string): boolean => part === '..' || part.startsWith('.') || part === 'node_modules'
/** URL-encodes a project or branch path segment by segment, keeping `/` separators readable in Gitiles URLs. */
const segments = (path: string): string => path.split('/').map(encodeURIComponent).join('/')
const GitilesTreeSchema = z.looseObject({ entries: z.array(z.looseObject({ name: z.string(), type: z.string().nullish() })).nullish() })

/**
 * Reads a non-hidden file through Gerrit's REST content endpoint (base64) or a non-hidden directory through the Gitiles
 * plugin's JSON listing (`/plugins/gitiles/<project>/+/refs/heads/<branch>/<path>?format=JSON`), from `repo`'s configured
 * target branch when set, else its default branch (`master` when unknown). Hidden parts and `node_modules` are refused, as
 * for GitLab.
 */
export async function readPath(commands: Commands, repo: RepoAccountLike, path: string, kind: 'file' | 'directory'): Promise<string> {
  const scoped = commands.withRepo(repo.id)
  const parts = path.split('/').filter(part => part && part !== '.')
  if (parts.some(hidden)) throw new Error('Only non-hidden repository source paths are available')
  const branch = repo.targetBranch || repo.defaultBranch || 'master'
  if (kind === 'file') {
    const answer = await scoped.gerrit(z.looseObject({ content: z.string() }), 'GET',
      `projects/${encodeURIComponent(repo.project)}/branches/${encodeURIComponent(branch)}/files/${encodeURIComponent(parts.join('/'))}/content`)
    return Buffer.from(answer.content, 'base64').toString('utf8')
  }
  const at = parts.length ? `/${segments(parts.join('/'))}` : ''
  const resource = `plugins/gitiles/${segments(repo.project)}/+/refs/heads/${segments(branch)}${at}?format=JSON`
  const tree = await scoped.gerrit(GitilesTreeSchema, 'GET', resource).catch((error: unknown) => {
    if (error && typeof error === 'object' && 'code' in error && (error as { code?: number }).code === 404) throw new Error(`${path} is not a directory`)
    throw error
  })
  const entries = (tree.entries ?? []).filter(entry => !hidden(entry.name))
  // Git keeps no empty directories, so an empty listing names a file or nothing.
  if (!entries.length) throw new Error(`${path} is not a directory`)
  return entries.map(entry => entry.name).sort().join('\n')
}
/** The fields path reads need of a repository: its routing id, project, configured target branch and default branch. */
type RepoAccountLike = { id: string; project: string; targetBranch?: string | undefined; defaultBranch?: string | undefined }
export { readPath as readGerritPath }

/** The deployment's Gerrit identity, which marks the agent's and the owner's own messages under `personal`. */
const identityOf = (commands: Commands): GerritIdentity => gerritOf(commands.deployment)
/** A display name for an account: its username, else its full name, else its numeric id or email. */
const displayOf = (author: { username?: string | null; name?: string | null; display_name?: string | null; email?: string | null; _account_id?: number | null } | null | undefined): string =>
  author?.username || author?.name || author?.display_name || (author?._account_id != null ? String(author._account_id) : author?.email || 'Gerrit')
/** `agent` and `owner` under `personal`, where the agent and the operator share one account; nothing under `dedicated`. */
function whose(author: Parameters<typeof sameGerritAccount>[0], tag: string | null | undefined, identity: GerritIdentity): Pick<ContextMessage, 'agent' | 'owner'> {
  if (identity.identity !== 'personal' || !isHuman(author, tag)) return {}
  return agentTag(tag) ? { agent: true } : sameGerritAccount(author, identity) ? { owner: true } : {}
}
/** The web page of change `number` in `project` on the deployment's Gerrit server. */
const pageOf = (commands: Commands, project: string, number: number): string => gerritChangeUrl(gerritOf(commands.deployment).url, project, number)
/** A change's messages as model-facing context messages, in their payload order. */
function changeMessages(change: Change, url: string, identity: GerritIdentity): ContextMessage[] {
  return (change.messages ?? []).map(message => {
    const author = authorOf(message)
    const id = `${url}#message-${message.id}`
    return { id, from: displayOf(author), at: parseGerritTime(message.date) ?? message.date ?? '', text: message.message ?? '',
      ...!isHuman(author, message.tag) ? { bot: true as const } : {}, ...whose(author, message.tag, identity), url: id }
  })
}
/** One current vote on a Gerrit label: who cast it, its value and when. */
export interface LabelVote { by: string; value: number; at?: string }
/** The current votes of a change's labels, by label name; labels with no vote are left out. */
export function changeLabels(labels: Record<string, unknown> | null | undefined): Record<string, { votes: LabelVote[]; approved?: string }> | undefined {
  if (!labels) return undefined
  const result: Record<string, { votes: LabelVote[]; approved?: string }> = {}
  for (const [name, raw] of Object.entries(labels)) {
    if (!raw || typeof raw !== 'object') continue
    const info = raw as { all?: unknown; approved?: unknown }
    const votes: LabelVote[] = []
    for (const entry of Array.isArray(info.all) ? info.all : []) {
      if (!entry || typeof entry !== 'object') continue
      const { value, date, ...account } = entry as { value?: unknown; date?: unknown } & Record<string, unknown>
      if (typeof value !== 'number' || value === 0) continue
      const at = typeof date === 'string' ? parseGerritTime(date) : undefined
      votes.push({ by: displayOf(account), value, ...at ? { at } : {} })
    }
    const approved = info.approved && typeof info.approved === 'object'
      ? displayOf(info.approved as { username?: string | null; name?: string | null; email?: string | null; _account_id?: number | null }) : undefined
    if (votes.length || approved) result[name] = { votes, ...approved ? { approved } : {} }
  }
  return Object.keys(result).length ? result : undefined
}

/** Every inline comment of a change flattened, ordered by its update time then id. */
export function flatComments(comments: Comments): { path: string; comment: Comment }[] {
  return Object.entries(comments).flatMap(([path, list]) => list.map(comment => ({ path, comment: { ...comment, path: comment.path ?? path } })))
    .sort((a, b) => (parseGerritTime(a.comment.updated) ?? a.comment.updated ?? '').localeCompare(parseGerritTime(b.comment.updated) ?? b.comment.updated ?? '')
      || a.comment.id.localeCompare(b.comment.id))
}
/** One inline comment as a model-facing context message; a reply names its parent comment as `reply_to`. */
function commentMessage(comment: Comment, path: string, url: string, identity: GerritIdentity): ContextMessage {
  const id = `${url}#comment-${comment.id}`
  const place = commentPlace(comment, path)
  const author = comment.author
  return { id, from: displayOf(author), at: parseGerritTime(comment.updated) ?? comment.updated ?? '', text: comment.message ?? '', url: id,
    path: place.path, ...place.line != null ? { line: place.line } : {},
    ...comment.in_reply_to ? { reply_to: `${url}#comment-${comment.in_reply_to}` } : {},
    ...!isHuman(author, comment.tag) ? { bot: true as const } : {}, ...whose(author, comment.tag, identity) }
}
/** The comments of a change as context messages, ordered by time then id. */
function commentsMessages(comments: Comments, url: string, identity: GerritIdentity): ContextMessage[] {
  return flatComments(comments).map(({ path, comment }) => commentMessage(comment, path, url, identity))
}

/**
 * Splits a `gerrit/…` resource into its repository and the path inside it: a first segment naming a configured Gerrit
 * repository is that repository (`main` for a Gerrit-primary deployment, `gerrit` for a secondary connection, or a
 * companion id), and without one the primary Gerrit repository is addressed. A first segment naming a non-Gerrit repository
 * is refused. Returns undefined for any other prefix.
 */
function resourceOf(resource: string, deployment: Pick<Commands['deployment'], 'repos'>): { repoId: string; inner: string } | undefined {
  const match = /^gerrit\/(.+)$/.exec(resource)
  if (!match) return undefined
  const rest = match[1]!
  const repos = (deployment.repos ?? []).filter(repo => repo.forge === 'gerrit')
  const slash = rest.indexOf('/')
  const first = slash < 0 ? rest : rest.slice(0, slash)
  const named = repos.find(repo => repo.id === first)
  if (named) return { repoId: named.id, inner: slash < 0 ? '' : rest.slice(slash + 1) }
  if ((deployment.repos ?? []).some(repo => repo.id === first && repo.forge !== 'gerrit')) throw new Error(`Repository "${first}" is not a Gerrit repository`)
  const primary = repos.find(repo => repo.id === 'main') ?? repos[0]
  return { repoId: primary?.id ?? 'main', inner: rest }
}
const RESOURCE = /^changes\/([1-9]\d*)(?:\/(messages|comments))?$/
const RESOURCE_HELP = 'Use gerrit/changes/<number>, gerrit/changes/<number>/messages or gerrit/changes/<number>/comments; companion repositories prefix the path with <repoId>/'

/**
 * Reads a Gerrit change, its change messages or its inline comments as model-facing records rather than raw Gerrit payloads:
 * the summary is `{ number, change_id, project, branch, subject, status, topic?, owner?, created?, updated?, submitted?,
 * current_revision?, revision_number?, url, labels? }`, where `labels` summarizes the current votes of each voted label
 * (`{ votes: [{ by, value, at? }], approved? }`) since pure votes and label changes never wake the agent; `/messages` and
 * `/comments` return `{ messages }` whose ids and URLs anchor to the change page. A companion repository is named first in
 * the resource: `gerrit/<repoId>/changes/<number>`.
 */
export async function readGerrit(commands: Commands, resource: string): Promise<unknown> {
  const split = resourceOf(resource, commands.deployment)
  if (!split) throw new Error('Unknown context resource')
  const { repoId, inner } = split
  const match = RESOURCE.exec(inner)
  if (!match) throw new Error(RESOURCE_HELP)
  const repo = repoOf(commands.deployment, repoId)
  if (repo.forge !== 'gerrit') throw new Error(`Repository "${repoId}" is not a Gerrit repository`)
  const scoped = commands.withRepo(repoId)
  const number = Number(match[1])
  const section = match[2]
  const change = await readChange({ commands: scoped }, repo, number)
  const url = pageOf(scoped, change.project || repo.project, number)
  if (section === 'messages') return { messages: changeMessages(change, url, identityOf(scoped)) }
  if (section === 'comments') return { messages: commentsMessages(await readComments({ commands: scoped }, repo, number), url, identityOf(scoped)) }
  return { number: change._number, change_id: change.change_id ?? '', project: change.project, branch: change.branch ?? '',
    subject: change.subject ?? '', status: change.status ?? 'NEW', ...change.topic ? { topic: change.topic } : {},
    ...change.owner ? { owner: displayOf(change.owner) } : {},
    ...change.created ? { created: parseGerritTime(change.created) ?? change.created } : {},
    ...change.updated ? { updated: parseGerritTime(change.updated) ?? change.updated } : {},
    ...change.submitted ? { submitted: parseGerritTime(change.submitted) ?? change.submitted } : {},
    ...change.current_revision ? { current_revision: change.current_revision } : {},
    ...change.current_revision_number != null ? { revision_number: change.current_revision_number } : {},
    ...changeLabels(change.labels) ? { labels: changeLabels(change.labels) } : {}, url }
}

/** The root of an inline comment's thread: the nearest comment without `in_reply_to`, guarding against cycles. */
function rootIdOf(id: string, byId: Map<string, Comment>): string {
  const seen = new Set<string>()
  let current = id
  while (!seen.has(current)) {
    seen.add(current)
    const comment = byId.get(current)
    if (!comment?.in_reply_to || !byId.has(comment.in_reply_to)) return current
    current = comment.in_reply_to
  }
  return id
}
/**
 * Context reader for a Gerrit Trigger. An inline comment's thread is its root comment and every reply chained to it (root is
 * just the root, parent is the comment this one replies to, else the root); a change message's conversation is every change
 * message and inline comment of the change, ordered by time. `messageId` is the Trigger's anchored URL.
 */
export const gerritThreadContext: ThreadContext<unknown> = {
  messageId: trigger => trigger.url ?? '',
  read: async (commands, trigger, part) => {
    const repoId = typeof trigger.meta.repoId === 'string' ? trigger.meta.repoId : 'main'
    const number = Number(trigger.meta.changeNumber)
    if (!Number.isInteger(number) || number <= 0) throw new Error('This Gerrit Trigger names no change number')
    const repo = repoOf(commands.deployment, repoId)
    if (repo.forge !== 'gerrit') throw new Error(`Repository "${repoId}" is not a Gerrit repository`)
    const scoped = commands.withRepo(repoId)
    const identity = identityOf(scoped)
    const change = await readChange({ commands: scoped }, repo, number)
    const url = pageOf(scoped, change.project || repo.project, number)
    if (trigger.meta.kind === 'comment') {
      const raw = await readComments({ commands: scoped }, repo, number)
      const byId = new Map(flatComments(raw).map(({ comment }) => [comment.id, comment]))
      const triggerId = typeof trigger.meta.commentId === 'string' ? trigger.meta.commentId : undefined
      const rootId = triggerId ? rootIdOf(triggerId, byId) : undefined
      const thread = flatComments(raw).filter(({ comment }) => rootId !== undefined && rootIdOf(comment.id, byId) === rootId)
      const ordered = [...thread].sort((a, b) => Number(rootIdOf(a.comment.id, byId) === a.comment.id ? -1 : 0) - Number(rootIdOf(b.comment.id, byId) === b.comment.id ? -1 : 0)
        || (parseGerritTime(a.comment.updated) ?? '').localeCompare(parseGerritTime(b.comment.updated) ?? ''))
      const messages = ordered.map(({ path, comment }) => commentMessage(comment, path, url, identity))
      const root = messages[0]
      if (part === 'root') return { messages: root ? [root] : [], body: { status: 'comment', messages: root ? [root] : [] }, status: 'comment' }
      if (part === 'parent') {
        const parentId = triggerId ? byId.get(triggerId)?.in_reply_to : undefined
        const parent = parentId !== undefined ? messages.filter(message => message.id === `${url}#comment-${parentId}`) : root ? [root] : []
        return { messages: parent, body: { status: 'comment', messages: parent }, status: 'comment' }
      }
      return { messages, body: { status: 'comment', messages }, status: 'comment' }
    }
    const messages = [...changeMessages(change, url, identity), ...commentsMessages(await readComments({ commands: scoped }, repo, number), url, identity)]
      .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))
    return { messages, body: { status: 'change', messages }, status: 'change' }
  },
}
