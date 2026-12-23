/**
 * Executor tools of a Gerrit deployment. Every write a worker makes on Gerrit goes through the host, in the ticket's own
 * repository and on the changes it may act on only: its source change, the change the host uploaded for it, and the changes
 * it follows (never a change it follows for context only). A worker uploads one commit with `gerrit_upload` (the host
 * checks it, adds a Change-Id, pushes with the ticket's topic and binds the change), replies with `gerrit_reply`, resolves
 * threads with `gerrit_resolve`, adds reviewers and requests attention. No tool casts a vote, submits, abandons or pushes
 * directly; a context ticket may reply on its repository's changes but changes nothing else, and an answer ticket uploads
 * nothing. Every body carries the host tag and, under `personal`, the `[superagent]` prefix and footer; a retried call finds
 * what an earlier attempt posted by its tag instead of posting again.
 */
import { z } from 'zod'
import { key, liveTicket, ticketRepoId, ticketRepoRole, type Ticket } from '../../core/index.ts'
import { gerritOf, repoForTicket, type GerritAccount, type RepoAccount } from '../../deployment.ts'
import { CliError, type Commands } from '../../infra/commands.ts'
import { KV, type GerritUploadRecord } from '../../kv.ts'
import { gerritTag, signedBody } from '../../sources/gerrit-identity.ts'
import { findComment, findTagged, postReview, type CommentTarget } from '../../sources/gerrit-channel.ts'
import { changeOf, changesOf, claimChange, readChange } from '../../sources/gerrit-change.ts'
import { gerritChangeUrl, SOURCE } from '../../sources/gerrit-trigger.ts'
import type { SourceContext } from '../../sources/host.ts'
import { uploadGerritChange, type GerritHttp } from '../../forge/gerrit-upload.ts'
import { gerritMirrorPath, type GitRunner } from '../../forge/gerrit-git.ts'
import { tool, type Tool } from './tool.ts'

/** One change a ticket may act on, and why it is in scope. */
interface InScope { source: boolean; own: boolean; followed: boolean }
/** The ticket's Gerrit repository, account, allowed changes and recorded upload, reread on every call. */
interface Scope {
  ticket: Ticket
  repo: RepoAccount
  account: GerritAccount
  /** Every change the ticket may act on in its repository, by number. */
  changes: Map<number, InScope>
  /** The change that started the ticket, when its origin trigger came from a Gerrit change in its repository. */
  source?: number | undefined
  /** The change the host uploaded for this ticket, when recorded. */
  record?: GerritUploadRecord | undefined
}
const CHANGE_NUMBER = z.number().int().positive()
const COMMENT_ID = z.string().trim().min(1).max(255)
const Text = (limit: number) => z.string().trim().min(1).max(limit)
const Person = z.string().trim().min(1).max(255)
/** `!12` for a change of the primary repository, `web!12` for a companion repository's, as links name them. */
const label = (repoId: string, number: number): string => repoId === 'main' ? `!${number}` : `${repoId}!${number}`
const missing = (error: unknown): boolean => error instanceof CliError && error.code === 404
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)
/**
 * The raw id of an inline comment: a worker may pass the comment's id as `orchestrator_read` and triggers show it, or the
 * `#comment-<id>` anchor it sees in the comment's URL or the change's page; the bare id is what Gerrit's API takes.
 */
const commentIdOf = (value: string): string => {
  const trimmed = value.trim()
  const anchored = /#comment-(.+)$/.exec(trimmed) ?? /#\/c\/[^#]*\/comment\/(.+)$/.exec(trimmed)
  return (anchored?.[1] ?? trimmed).trim()
}

/** The Gerrit REST seam of the host's Commands, scoped to the ticket's repository and the call's signal. */
const httpOf = (commands: Commands): GerritHttp => async (method, path, body) => await commands.gerrit(z.unknown(), method, path, body)

/** True when `thread` is a Thread the ticket follows only for context (its worker may read, not write). */
const contextFollow = (ctx: Pick<SourceContext, 'threads'>, ticketId: string, thread: string): boolean =>
  ctx.threads.get(thread)?.context?.includes(ticketId) === true

/**
 * The ticket's Gerrit repository, account and changes it may act on: its source change (the change its origin trigger came
 * from), its recorded upload and the changes it follows in its repository other than for context. Changes of other
 * repositories and context-only follows are never in scope.
 * @throws Error when the ticket has ended or works in a repository that is not Gerrit.
 */
function scopeOf(ctx: SourceContext, ticketId: string): Scope {
  const ticket = ctx.tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket)) throw new Error('Ticket ended; do not write to Gerrit for it')
  const repo = repoForTicket(ctx.deployment, ticket)
  if (repo.forge !== 'gerrit') throw new Error(`This ticket's repository (${repo.id}) is not a Gerrit repository`)
  const account = gerritOf(ctx.deployment)
  const changes = new Map<number, InScope>()
  const add = (number: number, why: Partial<InScope>): void => {
    const current = changes.get(number) ?? { source: false, own: false, followed: false }
    changes.set(number, { source: current.source || !!why.source, own: current.own || !!why.own, followed: current.followed || !!why.followed })
  }
  const record = ctx.state.get(KV.gerrit.upload(ticketId, repo.id))
  const uploaded = record && record.project === repo.project && record.repoId === repo.id ? record : undefined
  if (uploaded) add(uploaded.change, { own: true })
  for (const ref of changesOf(ticket)) {
    if (ref.repoId !== repo.id || contextFollow(ctx, ticketId, ref.thread)) continue
    add(ref.changeNumber, { followed: true })
  }
  const origin = ctx.triggers.get(ticket.origin.triggerId)
  const originRepo = typeof origin?.meta.repoId === 'string' ? origin.meta.repoId : 'main'
  const originNumber = typeof origin?.meta.changeNumber === 'number' ? origin.meta.changeNumber : undefined
  const source = origin?.source === SOURCE && originNumber != null && originRepo === repo.id ? originNumber : undefined
  if (source != null) add(source, { source: true })
  return { ticket, repo, account, changes, source, record: uploaded }
}
/** Refuses a write a `context` ticket may not make: it reads its repository for reference and changes nothing there. */
function writable(scope: Scope, refusal: string): void {
  if (ticketRepoRole(scope.ticket) === 'context') {
    throw new Error(`This ticket's repository (${scope.repo.id}) is for context only, so it ${refusal}; a change ticket makes the change`)
  }
}
/** The names of the changes in scope, for a refusal. */
const namesOf = (scope: Scope): string => {
  const names = [...scope.changes.keys()].map(number => label(scope.repo.id, number))
  return names.length ? names.join(', ') : 'none yet'
}
function refuse(scope: Scope, what: string): never {
  throw new Error(`${what}; this ticket's Gerrit changes are ${namesOf(scope)}`)
}
/** The change a call acts on when it names none: the change the ticket follows (its card's change), else its source change, else its only change. */
function preferredChange(scope: Scope): number | undefined {
  const followed = changeOf(scope.ticket)
  if (followed != null && scope.changes.has(followed)) return followed
  if (scope.source != null && scope.changes.has(scope.source)) return scope.source
  return [...scope.changes.keys()][0]
}
/**
 * The change a call acts on: `requested` when given (it must be in scope), else the ticket's preferred change; a ticket
 * with no change in scope is refused with the list. `action` completes the refusal's sentence ("reply on a change").
 */
function pickChange(scope: Scope, requested: number | undefined, action: string): number {
  if (requested != null) {
    if (!scope.changes.has(requested)) refuse(scope, `${label(scope.repo.id, requested)} is not one of this ticket's Gerrit changes`)
    return requested
  }
  const change = preferredChange(scope)
  if (change != null) return change
  refuse(scope, `there is no Gerrit change to ${action}`)
}
/**
 * The change and inline comment a call names: `requested` when given (the comment must be on that change), else the
 * ticket's preferred change when the comment is there, else whichever of the ticket's changes holds it. A ticket whose
 * changes hold no such comment is refused.
 */
async function pickComment(scope: Scope, requested: number | undefined, commentId: string, commands: Commands):
  Promise<{ number: number; target: CommentTarget }> {
  if (requested != null) {
    const number = pickChange(scope, requested, 'act on a comment')
    const target = await findComment(commands, scope.repo, number, commentId)
    if (!target) throw new Error(`Comment ${commentId} is not on change ${label(scope.repo.id, number)}`)
    return { number, target }
  }
  const preferred = preferredChange(scope)
  const ordered = [...new Set([...(preferred != null ? [preferred] : []), ...scope.changes.keys()])]
  for (const number of ordered) {
    const target = await findComment(commands, scope.repo, number, commentId)
    if (target) return { number, target }
  }
  throw new Error(`Comment ${commentId} is not on any of this ticket's Gerrit changes (${namesOf(scope)})`)
}
/** A change's web page on the deployment's Gerrit server. */
const pageOf = (scope: Scope, number: number): string => gerritChangeUrl(scope.account.web, scope.repo.project, number)

/** An account as `/accounts/<id>/detail` reports it; `tags` names `SERVICE_USER` for service accounts. */
const AccountInfoSchema = z.looseObject({
  _account_id: z.number().int().nullish(), username: z.string().nullish(), email: z.string().nullish(), name: z.string().nullish(),
  tags: z.array(z.string()).nullish(),
})
/**
 * Resolves a person for a reviewer or attention request: a numeric id, username, email or full name that Gerrit knows.
 * A service account (`SERVICE_USER` tag) is refused, so the host never requests review from, or draws the attention of, a
 * bot; an identifier Gerrit's lookup does not know is passed through, and Gerrit's own answer decides it.
 */
async function resolvePerson(commands: Commands, who: string, action: string): Promise<{ reference: string; serviceUser: boolean }> {
  const info = await commands.gerrit(AccountInfoSchema, 'GET', `accounts/${encodeURIComponent(who)}/detail`)
    .catch((error: unknown) => { if (missing(error) || error instanceof CliError && error.code === 403) return undefined; throw error })
  if (!info) return { reference: who, serviceUser: false }
  if (info.tags?.includes('SERVICE_USER')) {
    throw new Error(`Cannot ${action}: ${who} is a service account; choose a person's Gerrit account`)
  }
  return { reference: info._account_id != null ? String(info._account_id) : who, serviceUser: false }
}

/** The ticket's Gerrit tools; each call rereads the ticket, so a change bound later is in scope at once. */
export interface GerritToolsOptions {
  /** The requirement group's name, for its tickets' shared topic; the ticket's short name is used when absent. */
  groupName?: string
  /** Host git runner, for tests. */
  git?: GitRunner
}
/**
 * Builds the ticket's Gerrit write tools: upload, reply, resolve, add reviewer and request attention. `options.groupName`
 * names a requirement group's shared change topic; a single ticket's topic is its short name.
 */
export function gerritTools(ctx: SourceContext, ticketId: string, options: GerritToolsOptions = {}): Tool[] {
  /** Commands scoped to the ticket's repository and the call's signal. */
  const commandsOf = (signal: AbortSignal, scope: Scope): Commands => ctx.commands.withRepo(scope.repo.id).withSignal(signal)
  /** The tag of one call: the same call made again names the same tag, and finds what it posted. */
  const idOf = (toolName: string, args: unknown): string => key('gerrit-tool', ticketId, toolName, JSON.stringify(args))
  /** The anchor of a posted change message or inline comment on the change's page. */
  const anchor = (kind: 'message' | 'comment', id: string): string => `#${kind}-${id}`
  return [
    tool({
      name: 'gerrit_upload',
      description: 'Upload this ticket\'s change to Gerrit from its ticket branch: the host checks the clean worktree, the branch, the '
        + 'commit email and that the branch adds exactly one non-merge commit on top of the target branch ($DSH_SUPERAGENT_GERRIT_TARGET_BRANCH), '
        + 'adds a Change-Id when the commit has none, pushes the commit for review with the ticket\'s topic and binds the change to the ticket. '
        + 'Never run git push yourself. Keep one commit ahead of the target branch; after amending it (keeping its Change-Id), call again to '
        + 'upload a new patchset of the same change. Calling it again for the commit already uploaded returns the change without pushing. '
        + 'When the target branch advanced since the commit\'s base, the result includes target_moved: true and the host has refreshed the '
        + 'local mirror target, so fetch origin <target>, rebase, and call again to upload a new patchset before reporting ready. A source '
        + 'change receives comments only; comment on it with gerrit_reply instead. Returns change_number, url, patchset, reused and, when '
        + 'the target moved, target_moved.',
      schema: z.object({}).strict(),
      execute: async (_args, signal) => {
        const scope = scopeOf(ctx, ticketId)
        writable(scope, 'uploads no change')
        if (scope.ticket.mandate.answer) throw new Error('This ticket only answers a question and changes no code; it uploads no change')
        // A ticket that a person addressed on an existing change comments on that source change; it never opens a new one.
        if (scope.source !== undefined) throw new Error(`This ticket's source is change ${label(scope.repo.id, scope.source)}; a source change receives comments only, so reply with gerrit_reply instead of uploading another change`)
        // One change per ticket and repository: a ticket that already follows a different change cannot add another one.
        const own = scope.record?.change
        const followed = changesOf(scope.ticket).filter(ref => ref.repoId === scope.repo.id && !contextFollow(ctx, ticketId, ref.thread))
        const other = followed.find(ref => ref.changeNumber !== own)
        if (other) {
          throw new Error(`This ticket already follows change ${label(scope.repo.id, other.changeNumber)}; one change per ticket and repository, so it uploads no other change${scope.record ? '' : '; reply on it with gerrit_reply instead'}`)
        }
        // A requirement group's changes share its name as topic; the runtime may pass it, else the Source context holds the group.
        const groupName = options.groupName ?? (scope.ticket.groupId ? ctx.groups?.get(scope.ticket.groupId)?.name : undefined)
        const result = await uploadGerritChange({ account: scope.account, repo: scope.repo, ticket: scope.ticket, state: ctx.state,
          http: httpOf(commandsOf(signal, scope)), mirror: gerritMirrorPath(ctx.deployment.stateDir, scope.repo.id),
          ...options.git ? { git: options.git } : {}, ...groupName ? { groupName } : {}, signal })
        // Bind the uploaded change (idempotent: an existing binding of this change is accepted); the record is already saved.
        const change = await readChange(ctx, scope.repo, result.change_number, signal)
        const refused = claimChange(ctx, ticketId, change)
        if (refused) throw new Error(refused)
        return result
      },
    }),
    tool({
      name: 'gerrit_reply',
      description: 'Post a comment on a change this ticket may act on: its source change, a change it uploaded, or a change it follows in its '
        + 'repository. With comment_id the host posts an inline reply in that comment\'s thread; without it, a change-level message. The '
        + 'host signs and tags the text; write only the text. Calling again with the same arguments posts nothing new. Returns message_id, '
        + 'url and reused.',
      schema: z.object({
        change_number: CHANGE_NUMBER.optional().describe('The change to reply on; omit when the ticket has one, or to use the change it follows last (else its source change).'),
        comment_id: COMMENT_ID.optional().describe('The inline comment to reply to: its raw id, or the URL/#comment-<id> form a trigger or resource shows; omit for a change-level message.'),
        text: Text(20_000).describe('Markdown.'),
      }).strict(),
      execute: async (args, signal) => {
        const scope = scopeOf(ctx, ticketId)
        const commands = commandsOf(signal, scope)
        const commentId = args.comment_id !== undefined ? commentIdOf(args.comment_id) : undefined
        let number: number
        let target: CommentTarget | undefined
        if (commentId !== undefined) {
          const picked = await pickComment(scope, args.change_number, commentId, commands)
          number = picked.number
          target = picked.target
        } else {
          number = pickChange(scope, args.change_number, 'reply on a change')
        }
        // The tag names the call's arguments, with the comment id in its raw form, so both forms of one call dedupe together.
        const id = idOf('gerrit_reply', { ...args, ...commentId !== undefined ? { comment_id: commentId } : {} })
        const tag = gerritTag(id)
        const found = await findTagged(commands, scope.repo, number, tag)
        if (found) return { message_id: found.id, url: `${pageOf(scope, number)}${anchor(found.kind, found.id)}`, reused: true }
        const body = signedBody(scope.account, id, args.text)
        if (target && commentId !== undefined) {
          await postReview(commands, scope.account, scope.repo, number, { tag, comments: { [target.path]: [{
            path: target.path, in_reply_to: commentId, message: body,
            ...target.line != null ? { line: target.line } : {}, ...target.side ? { side: target.side } : {},
          }] } })
        } else {
          await postReview(commands, scope.account, scope.repo, number, { tag, message: body })
        }
        const posted = await findTagged(commands, scope.repo, number, tag)
        if (!posted) throw new Error(`The reply was posted on change ${label(scope.repo.id, number)} but could not be found again`)
        return { message_id: posted.id, url: `${pageOf(scope, number)}${anchor(posted.kind, posted.id)}`, reused: false }
      },
    }),
    tool({
      name: 'gerrit_resolve',
      description: 'Resolve a comment thread on a change this ticket may act on, with an empty inline reply tagged by the host; unresolved=true '
        + 'reopens it instead. The host casts no vote. Calling again with the same arguments posts nothing new.',
      schema: z.object({
        change_number: CHANGE_NUMBER.optional().describe('The change holding the comment; omit when the ticket has one, or to use the change it follows last (else its source change).'),
        comment_id: COMMENT_ID.describe('The inline comment whose thread to resolve or reopen: its raw id, or the URL/#comment-<id> form.'),
        unresolved: z.boolean().optional().describe('true to reopen the thread; false (the default) resolves it.'),
      }).strict(),
      execute: async (args, signal) => {
        const scope = scopeOf(ctx, ticketId)
        writable(scope, 'resolves no comments')
        const commands = commandsOf(signal, scope)
        const commentId = commentIdOf(args.comment_id)
        const { number, target } = await pickComment(scope, args.change_number, commentId, commands)
        const unresolved = args.unresolved ?? false
        const tag = gerritTag(idOf('gerrit_resolve', { ...args, comment_id: commentId }))
        if (await findTagged(commands, scope.repo, number, tag)) return { change_number: number, comment_id: commentId, unresolved, reused: true }
        await postReview(commands, scope.account, scope.repo, number, { tag, comments: { [target.path]: [{
          path: target.path, in_reply_to: commentId, unresolved,
          ...target.line != null ? { line: target.line } : {}, ...target.side ? { side: target.side } : {},
        }] } })
        return { change_number: number, comment_id: commentId, unresolved, reused: false }
      },
    }),
    tool({
      name: 'gerrit_add_reviewer',
      description: 'Add a person as reviewer to a change this ticket may act on; a service account is refused. The host casts no vote and adds '
        + 'the reviewer only; say someone\'s review was requested only after this tool confirms it.',
      schema: z.object({
        change_number: CHANGE_NUMBER.optional().describe('The change to add the reviewer to; omit when the ticket has one, or to use the change it follows last (else its source change).'),
        reviewer: Person.describe('The reviewer: a Gerrit account id, username, email or full name.'),
      }).strict(),
      execute: async (args, signal) => {
        const scope = scopeOf(ctx, ticketId)
        writable(scope, 'adds no reviewers')
        const number = pickChange(scope, args.change_number, 'add a reviewer to a change')
        const commands = commandsOf(signal, scope)
        const person = await resolvePerson(commands, args.reviewer, `add ${args.reviewer} as reviewer`)
        const path = `changes/${encodeURIComponent(scope.repo.project)}~${number}/reviewers`
        await commands.gerrit(z.unknown(), 'POST', path, { reviewer: person.reference }).catch((error: unknown) => {
          throw new Error(`Could not add ${args.reviewer} as a reviewer of ${label(scope.repo.id, number)}: ${messageOf(error)}`)
        })
        return { reviewer: args.reviewer, change_number: number }
      },
    }),
    tool({
      name: 'gerrit_request_attention',
      description: 'Ask a person for attention on a change this ticket may act on by adding them to its attention set, with one sentence on '
        + 'why. The person must already be a reviewer, CC, uploader or owner of the change; a service account is refused. The host casts no vote.',
      schema: z.object({
        change_number: CHANGE_NUMBER.optional().describe('The change whose attention set to update; omit when the ticket has one, or to use the change it follows last (else its source change).'),
        user: Person.describe('The person: a Gerrit account id, username, email or full name.'),
        reason: Text(500).describe('One sentence on why they are needed.'),
      }).strict(),
      execute: async (args, signal) => {
        const scope = scopeOf(ctx, ticketId)
        writable(scope, 'requests no attention')
        const number = pickChange(scope, args.change_number, 'request attention on a change')
        const commands = commandsOf(signal, scope)
        const person = await resolvePerson(commands, args.user, `add ${args.user} to the attention set`)
        const path = `changes/${encodeURIComponent(scope.repo.project)}~${number}/attention`
        await commands.gerrit(z.unknown(), 'POST', path, { user: person.reference, reason: args.reason }).catch((error: unknown) => {
          throw new Error(`Could not add ${args.user} to the attention set of ${label(scope.repo.id, number)}: ${messageOf(error)}`)
        })
        return { change_number: number, user: args.user, reason: args.reason }
      },
    }),
  ]
}
