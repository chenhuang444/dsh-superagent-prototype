/**
 * Gerrit outbound channel: change messages, inline replies and the reviews the host posts on a change, under the account
 * the deployment resolved. Every write goes through `postReview` (ReviewInput), carries a host tag (`dsh-superagent:<id>`)
 * used to find an earlier attempt before posting again, and asks Gerrit to notify the change's owner and reviewers; the
 * host never casts a vote, submits or abandons a change. A caller's visible body is signed for a `personal` deployment
 * (see `gerrit-identity.ts`).
 */
import { z } from 'zod'
import type { OutboundMessage } from '../core/index.ts'
import { CliError, type Commands } from '../infra/commands.ts'
import { gerritOf, type Deployment, type GerritAccount, type RepoAccount } from '../deployment.ts'
import type { SourceContext } from './host.ts'
import { authedByTag, gerritTag, signedBody } from './gerrit-identity.ts'
import type { ChannelLink, ChannelLinks } from './kind.ts'

/** The `/changes/` path of one change, qualified by its URL-encoded project so a change number never resolves in another project. */
export const gerritChangePath = (project: string, change: number): string => `changes/${encodeURIComponent(project)}~${change}`
/** The `/projects/` path of one project. */
export const gerritProjectPath = (project: string): string => `projects/${encodeURIComponent(project)}`
/** The review path that sets a message, inline comments and labels on a change's current revision. */
export const gerritReviewPath = (project: string, change: number): string => `${gerritChangePath(project, change)}/revisions/current/review`
/** The web page of a change: `https://host/c/<project>/+/<number>`. */
export const gerritChangePage = (url: string, project: string, change: number): string =>
  `${url}/c/${project.split('/').map(segment => encodeURIComponent(segment)).join('/')}/+/${change}`

/** An inline comment as `ReviewInput.comments` carries it; `in_reply_to` replies to an existing comment and `unresolved` resolves or reopens its thread. */
export interface GerritCommentInput {
  path?: string
  line?: number
  side?: 'REVISION' | 'PARENT'
  in_reply_to?: string
  message?: string
  unresolved?: boolean
}
/** Who Gerrit notifies of a review; the host names the change's owner and reviewers. */
export type GerritNotify = 'NONE' | 'OWNER' | 'OWNER_REVIEWERS' | 'ALL'
/**
 * The fields of `ReviewInput` the host uses: a message, inline comments, the host tag and the notification and dedupe flags.
 * Votes (`labels`), submit and abandon are deliberately absent, so no host write can cast or land a vote.
 */
export interface GerritReviewInput {
  message?: string
  tag?: string
  comments?: Record<string, GerritCommentInput[]>
  notify?: GerritNotify
  omit_duplicate_comments?: boolean
}
/** What `Set Review` answers; only the labels Gerrit reports after applying the review, empty for a message or comment only. */
export const ReviewResultSchema = z.looseObject({ labels: z.record(z.string(), z.number()).nullish() })
export type ReviewResult = z.infer<typeof ReviewResultSchema>
/** A change message as `/changes/<id>/messages` returns it. */
export const ChangeMessageSchema = z.looseObject({
  id: z.string(), tag: z.string().nullish(), message: z.string().nullish(),
  author: z.looseObject({ _account_id: z.number().nullish(), username: z.string().nullish(), email: z.string().nullish(), name: z.string().nullish() }).nullish(),
})
export type GerritChangeMessage = z.infer<typeof ChangeMessageSchema>
/** An inline comment as `/changes/<id>/comments` returns it; `path` is absent from map values, so callers use the map key. */
export const CommentSchema = z.looseObject({
  id: z.string(), path: z.string().nullish(), line: z.number().int().nullish(), side: z.string().nullish(),
  range: z.looseObject({ start_line: z.number().int(), start_character: z.number().int().nullish(),
    end_line: z.number().int(), end_character: z.number().int().nullish() }).nullish(),
  patch_set: z.number().int().nullish(), in_reply_to: z.string().nullish(), message: z.string().nullish(),
  unresolved: z.boolean().nullish(), tag: z.string().nullish(),
  author: z.looseObject({ _account_id: z.number().nullish(), username: z.string().nullish(), email: z.string().nullish(), name: z.string().nullish() }).nullish(),
})
export type GerritComment = z.infer<typeof CommentSchema>
/** All published inline comments of a change, keyed by file path. */
export const CommentsSchema = z.record(z.string(), z.array(CommentSchema))

/** The comment target of an inline reply: its file path, the line (absent for a file comment) and the side Gerrit reports. */
export interface CommentTarget { path: string; line?: number; side?: 'REVISION' | 'PARENT' }
/** Where a host tag was found: a change message or an inline comment (with its path). */
export type TaggedReview = { kind: 'message'; id: string } | { kind: 'comment'; id: string; path: string }

/** One page's worth of change messages, read from `/changes/<id>/messages`. */
export async function readMessages(commands: Commands, repo: Pick<RepoAccount, 'project'>, change: number): Promise<GerritChangeMessage[]> {
  return await commands.gerrit(z.array(ChangeMessageSchema), 'GET', `${gerritChangePath(repo.project, change)}/messages`)
}
/** All published inline comments of a change, keyed by file path. */
export async function readComments(commands: Commands, repo: Pick<RepoAccount, 'project'>, change: number): Promise<Record<string, GerritComment[]>> {
  return await commands.gerrit(CommentsSchema, 'GET', `${gerritChangePath(repo.project, change)}/comments`)
}
/** Finds an inline comment by id across the files of a change; undefined when the comment is not published on it. */
export async function findComment(commands: Commands, repo: Pick<RepoAccount, 'project'>, change: number, id: string): Promise<CommentTarget | undefined> {
  const comments = await readComments(commands, repo, change)
  for (const [path, list] of Object.entries(comments)) {
    const found = list.find(comment => comment.id === id)
    if (found) return targetOf(found, path)
  }
  return undefined
}
/** The file path, line and side of a published comment; `path` is the map key because Gerrit omits it from map values. */
export function targetOf(comment: GerritComment, path: string): CommentTarget {
  const line = comment.line ?? comment.range?.end_line
  return { path: comment.path || path, ...line != null ? { line } : {}, ...comment.side === 'PARENT' ? { side: 'PARENT' as const } : {} }
}

/**
 * Finds the review the host tagged `tag`, as a change message or an inline comment, so a retried call posts nothing new.
 * A reply that fell back to a change-level message is found there too. Returns undefined when neither carries the tag.
 */
export async function findTagged(commands: Commands, repo: Pick<RepoAccount, 'project'>, change: number, tag: string): Promise<TaggedReview | undefined> {
  const messages = await readMessages(commands, repo, change)
  const message = messages.find(item => item.tag === tag)
  if (message) return { kind: 'message', id: message.id }
  const comments = await readComments(commands, repo, change)
  for (const [path, list] of Object.entries(comments)) {
    const comment = list.find(item => item.tag === tag)
    if (comment) return { kind: 'comment', id: comment.id, path: comment.path || path }
  }
  return undefined
}

/**
 * Posts one review on a change's current revision through `Set Review`: the input's message and/or inline comments, its
 * host tag, `notify` (the owner and reviewers by default) and `omit_duplicate_comments` (on by default). Only the fields
 * listed in {@link GerritReviewInput} are sent, so a review can carry neither a vote nor a submit; the tag, when given,
 * must be a host tag. `account` names the Gerrit account the host acts as (the transport authenticates it).
 */
export async function postReview(commands: Commands, account: Pick<GerritAccount, 'login'>, repo: Pick<RepoAccount, 'project'>, change: number,
  input: GerritReviewInput): Promise<ReviewResult> {
  if (!account.login) throw new Error('The Gerrit account has no username')
  if (!Number.isInteger(change) || change <= 0) throw new Error('A Gerrit review targets a positive change number')
  if (!repo.project) throw new Error('A Gerrit review targets a project')
  // Every write the host makes carries a host tag: it is how a retry finds what an earlier attempt posted, and under
  // `personal` how the agent's messages are told apart from the operator's own (Gerrit has no hidden marker).
  if (input.tag === undefined || !authedByTag(input.tag)) throw new Error('A review the host posts must carry a dsh-superagent tag')
  const comments = input.comments
  if (input.message === undefined && (!comments || !Object.values(comments).some(list => list.length))) {
    throw new Error('A Gerrit review carries a message or at least one inline comment')
  }
  const body: Record<string, unknown> = { notify: input.notify ?? 'OWNER_REVIEWERS', omit_duplicate_comments: input.omit_duplicate_comments ?? true }
  if (input.message !== undefined) body.message = input.message
  if (input.tag !== undefined) body.tag = input.tag
  if (comments !== undefined) body.comments = comments
  const raw = await commands.gerrit(z.unknown(), 'POST', gerritReviewPath(repo.project, change), body)
  return (raw ?? {}) as ReviewResult
}

/** The Gerrit change a reply address names: its project, repository and number; @throws Error for a malformed or foreign address. */
function replyTarget(deployment: Pick<Deployment, 'repos' | 'gerrit'>, address: Record<string, string>): { repo: Pick<RepoAccount, 'id' | 'project'>; number: number; project: string } {
  const number = /^[1-9]\d*$/.test(address.number ?? '') ? Number(address.number) : NaN
  const project = (address.project ?? '').trim()
  if (!Number.isInteger(number) || !project) throw new Error('Missing Gerrit reply target')
  if (address.kind !== undefined && address.kind !== 'change') throw new Error('Missing Gerrit reply target')
  const repos = (deployment.repos ?? []).filter(repo => repo.forge === 'gerrit')
  const matched = repos.find(repo => repo.project === project && (!address.repo || repo.id === address.repo))
  if (matched) return { repo: matched, number, project }
  // A deployment without a repository catalog still names its primary Gerrit project; companions always come from `repos`.
  if (deployment.gerrit?.project === project && repos.length === 0) {
    return { repo: { id: address.repo || 'main', project }, number, project }
  }
  throw new Error(`The Gerrit reply target ${project} is not a project of this deployment`)
}

/** True when `error` says the comment a reply targets is no longer there, so the reply may go to the change itself. */
const parentGone = (error: unknown): boolean => error instanceof CliError
  && (error.code === 404 || (error.code === 400 && /comment|in_reply_to|parent|reply/i.test(error.message)))
/** True when Gerrit reports the change itself gone (404). */
const missing = (error: unknown): boolean => error instanceof CliError && error.code === 404

/**
 * Posts a message once per id: a change-level message, or an inline reply into the comment `address.commentId` names (with
 * the address's `path`, `line` and `side`, or the comment's own when they are missing). Under `personal` the body carries
 * the `[superagent]` prefix and footer; every write carries a host tag so a retry finds the earlier attempt before posting
 * again. When the comment it replies to is gone, the text goes out as a change-level message instead. `gone` when the
 * change no longer exists (404); any other failure throws so the outbox retries.
 */
export async function sendGerrit(host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const deployment = host.commands.deployment
  const account = gerritOf(deployment)
  const { repo, number, project } = replyTarget(deployment, message.channel.address)
  const commands = host.commands.withRepo(repo.id)
  const address = message.channel.address
  const tag = gerritTag(message.id)
  const body = signedBody(account, message.id, message.text)
  const commentId = address.commentId
  try {
    if (await findTagged(commands, repo, number, tag)) return 'sent'
    if (commentId) {
      // The address carries the parent's file and line from the trigger; only when one is missing is the comment read.
      let target: CommentTarget | undefined = address.path
        ? { path: address.path, ...address.line != null && /^\d+$/.test(address.line) ? { line: Number(address.line) } : {}, ...address.side === 'PARENT' ? { side: 'PARENT' as const } : {} }
        : await findComment(commands, repo, number, commentId)
      if (target) {
        const comment: GerritCommentInput = { path: target.path, in_reply_to: commentId, message: body,
          ...target.line != null ? { line: target.line } : {}, ...target.side ? { side: target.side } : {} }
        try {
          await postReview(commands, account, { project: repo.project || project }, number, { tag, comments: { [target.path]: [comment] } })
          return 'sent'
        } catch (error) {
          if (!parentGone(error)) throw error
          target = undefined
        }
      }
    }
    await postReview(commands, account, { project: repo.project || project }, number, { tag, message: body })
    return 'sent'
  } catch (error) {
    if (missing(error)) return 'gone'
    throw error
  }
}

/**
 * The page of the change an address names: the address's own URL when the trigger kept it, else the change's page on the
 * deployment's Gerrit server. A companion repository's change is named `<repo>!<n>`; a reply to an inline comment is its
 * discussion. Without a server address or project the URL is empty, as the GitLab link does.
 */
export function gerritLink(address: Record<string, string>, links: ChannelLinks): ChannelLink {
  const number = address.number ?? ''
  const repo = address.repo
  const project = address.project || links.repository || ''
  const page = address.url || (links.gerrit?.url && project && /^[1-9]\d*$/.test(number)
    ? gerritChangePage(links.gerrit.url, project, Number(number)) : '')
  const name = `${repo ? `${repo}` : ''}!${number}`
  return address.commentId || address.path
    ? { url: page, label: { zh: `Gerrit ${name} 的讨论`, en: `Discussion on Gerrit ${name}` } }
    : { url: page, label: { zh: `Gerrit ${name}`, en: `Gerrit ${name}` } }
}
