/**
 * Gerrit change reading, review binding, lifecycle observation and terminal notices, as `gitlab-mr.ts` has them for merge
 * requests. A ticket binds at most one change per Gerrit repository: the source change that started it, or a change the host
 * uploaded for it (`KV.gerrit.upload`). Under Gerrit's shared-account modes a change is never adopted by branch or topic.
 */
import { key, liveTicket, ticketRepoId, ticketRepoRole, type OutboundMessage, type Ticket } from '../core/index.ts'
import { gerritOf, repoOf, type Deployment, type RepoAccount } from '../deployment.ts'
import type { ForgeDeployment } from '../forge/types.ts'
import { parseGerritTime } from '../forge/gerrit-http.ts'
import { sameName } from '../infra/text.ts'
import { KV, type GerritUploadRecord } from '../kv.ts'
import { ChangeSchema, CommentsSchema, gerritChangeUrl, gerritThread, gerritThreadKey, parseGerritThread, SOURCE, type Change, type Comments }
  from './gerrit-trigger.ts'
import type { SourceContext } from './host.ts'
import { chinese } from './personal-identity.ts'

/** The change-detail query options: messages, account details, the current revision and label approvals. */
export const CHANGE_OPTIONS = 'o=MESSAGES&o=DETAILED_ACCOUNTS&o=CURRENT_REVISION&o=DETAILED_LABELS'
/** The REST path of change `number` in `project`: `changes/<encoded project>~<number>`. */
export const changePath = (project: string, number: number): string => `changes/${encodeURIComponent(project)}~${number}`
/** Reads change `number` of `repo` with its messages, current revision and labels. */
export const readChange = (ctx: Pick<SourceContext, 'commands'>, repo: RepoAccount, number: number, signal?: AbortSignal): Promise<Change> =>
  ctx.commands.withRepo(repo.id).withSignal(signal).gerrit(ChangeSchema, 'GET', `${changePath(repo.project, number)}?${CHANGE_OPTIONS}`)
/** Reads the inline comments of change `number` of `repo`, by path. */
export const readComments = (ctx: Pick<SourceContext, 'commands'>, repo: RepoAccount, number: number, signal?: AbortSignal): Promise<Comments> =>
  ctx.commands.withRepo(repo.id).withSignal(signal).gerrit(CommentsSchema, 'GET', `${changePath(repo.project, number)}/comments`)

/** The change a ticket follows: its repository, change number and Thread key. */
export interface ChangeRef { repoId: string; changeNumber: number; thread: string }
/** The change a follow names, or undefined for a follow of another forge. */
const changeRefOf = (thread: string): Omit<ChangeRef, 'thread'> | undefined => {
  if (!thread.startsWith(`${SOURCE}:`)) return undefined
  const parsed = parseGerritThread(thread.slice(SOURCE.length + 1))
  return parsed ? { repoId: parsed.repoId, changeNumber: parsed.number } : undefined
}
/** The changes a ticket follows, by repository and number (only the open ones with `open`). */
export const changesOf = (ticket: Pick<Ticket, 'follows'>, open = false): ChangeRef[] =>
  (ticket.follows ?? []).filter(item => !open || !item.closed).flatMap(item => {
    const ref = changeRefOf(item.thread)
    return ref ? [{ ...ref, thread: item.thread }] : []
  })
/** The change a ticket card names (`change_number`): the open change it followed last, else the last one. */
export const changeOf = (ticket: Pick<Ticket, 'follows'>): number | undefined => (changesOf(ticket, true).at(-1) ?? changesOf(ticket).at(-1))?.changeNumber

/** How a change ended: `merged` or `closed` (abandoned), or undefined while it is still open. */
export const changeOutcome = (change: Pick<Change, 'status'>): 'merged' | 'closed' | undefined =>
  change.status === 'MERGED' ? 'merged' : change.status === 'ABANDONED' ? 'closed' : undefined
/** `#12` for a change of the primary repository, `web#12` for a companion repository's. */
export const changeName = (repoId: string, number: number): string => repoId === 'main' ? `!${number}` : `${repoId}!${number}`
/** The web page of change `number` in `project` on the deployment's Gerrit server. */
const pageOf = (deployment: Pick<Deployment, 'gerrit'>, project: string, number: number): string =>
  gerritChangeUrl(gerritOf(deployment).url, project, number)

/**
 * Binds an open change to a ticket when it is the ticket's source change (the change its origin trigger came from), or a
 * change the host uploaded for this ticket (`KV.gerrit.upload` matching number, Change-Id and project). One change binds to at
 * most one open ticket, a ticket follows at most one change per repository, and a context ticket binds none. A change that
 * already ended is validated but not bound. Returns the refusal, or undefined when the change is bound or acceptable.
 */
export function claimChange(ctx: SourceContext, ticketId: string, change: Change): string | undefined {
  const ticket = ctx.tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket)) return 'Ticket ended because its change was merged or abandoned'
  const repoId = ticketRepoId(ticket)
  // A context ticket only reads its repository: it never owns a change, not even the source change of the request.
  if (ticketRepoRole(ticket) === 'context') return `A context-repository ticket reads ${repoId} and binds no review`
  const repo = repoOf(ctx.deployment, repoId)
  if (repo.forge !== 'gerrit') return `Change does not belong to this ticket: repository ${repoId} is not a Gerrit repository`
  if (!sameName(change.project, repo.project)) {
    const where = repoId === 'main' ? `this project (${repo.project})` : `repository ${repoId} (${repo.project})`
    return `Change does not belong to this ticket: change ${change._number} is in ${change.project}, not ${where}; omit change_number when no change exists`
  }
  const source = ctx.triggers.get(ticket.origin.triggerId)
  const sourceRepoId = typeof source?.meta.repoId === 'string' ? source.meta.repoId : 'main'
  const started = source?.source === SOURCE && source.meta.changeNumber === change._number && sourceRepoId === repoId
  const upload: GerritUploadRecord | undefined = ctx.state.get(KV.gerrit.upload(ticketId, repoId))
  const uploaded = !!upload && upload.change === change._number && upload.repoId === repoId && sameName(upload.project, change.project)
    && !!change.change_id && upload.changeId === change.change_id
  if (!started && !uploaded) {
    const where = repoId === 'main' ? 'this project' : `repository ${repoId} (${repo.project})`
    return `Change does not belong to this ticket: use the source change or a change dsh-superagent uploaded for this ticket in ${where}; omit change_number when no change exists`
  }
  const owner = ctx.tickets.open().find(item => item.id !== ticketId && changesOf(item, true).some(ref => ref.repoId === repoId && ref.changeNumber === change._number))
  if (owner) return 'Change already belongs to another active ticket'
  const other = changesOf(ticket).find(ref => ref.repoId === repoId && ref.changeNumber !== change._number)
  if (other) return `This ticket already follows change ${changeName(repoId, other.changeNumber)}; one change per ticket and repository`
  const own = uploaded
  // A change that already merged or was abandoned is not bound; the next poll reports its end instead.
  if (!changeOutcome(change)) {
    ctx.atomic(() => {
      ctx.tickets.bindThread(ticketId, { source: SOURCE, id: gerritThread(repoId, change._number) }, own)
      patchChange(ctx, change, repoId, repo)
    })
  }
  return undefined
}

/** Writes the change's Thread metadata (number, project, repository, page, topic and Change-Id) after rereading the Thread. */
function patchChange(ctx: Pick<SourceContext, 'threads' | 'deployment'>, change: Change, repoId: string, repo: Pick<RepoAccount, 'project'>): void {
  const thread = gerritThreadKey(repoId, change._number)
  const project = change.project || repo.project
  ctx.threads.patch(thread, { number: change._number, project, repoId, url: pageOf(ctx.deployment, project, change._number),
    ...change.change_id ? { changeId: change.change_id } : {}, ...change.topic ? { topic: change.topic } : {} })
}

/** Publishes the change's display label, page and change-number fact on its Thread. */
function nameChange(ctx: Pick<SourceContext, 'threads' | 'deployment'>, change: Change, repoId: string, repo: Pick<RepoAccount, 'project'>): void {
  const thread = gerritThreadKey(repoId, change._number)
  const project = change.project || repo.project
  const name = changeName(repoId, change._number)
  const url = pageOf(ctx.deployment, project, change._number)
  ctx.threads.patch(thread, { number: change._number, project, repoId, url, title: change.subject ?? '',
    ...change.change_id ? { changeId: change.change_id } : {}, ...change.topic ? { topic: change.topic } : {} })
  ctx.threads.describe(thread, { label: `${name} ${change.subject ?? ''}`.trim(), url, facts: { change: { value: name } } })
}

/**
 * Reconciles a polled change's state with the tickets that follow it: a merged or abandoned change closes its follow (and
 * ends the tickets done with their work), and a change open again (restored after abandonment) reopens the follow of any
 * open ticket that still follows it.
 * @returns whether the change has ended.
 */
export function observeChange(ctx: SourceContext, change: Change, repoId = 'main'): boolean {
  const repo = repoOf(ctx.deployment, repoId)
  const outcome = changeOutcome(change)
  const thread = { source: SOURCE, id: gerritThread(repoId, change._number) }
  if (outcome) {
    const open = ctx.tickets.open().some(ticket => changesOf(ticket, true).some(ref => ref.repoId === repoId && ref.changeNumber === change._number))
    if (open) {
      const at = parseGerritTime(change.submitted ?? change.updated) ?? new Date().toISOString()
      ctx.tickets.threadClosed(thread, outcome, at)
    }
  } else {
    for (const ticket of ctx.tickets.open()) {
      const follow = ticket.follows?.find(item => item.thread === gerritThreadKey(repoId, change._number) && item.closed)
      if (!follow) continue
      try { ctx.tickets.bindThread(ticket.id, thread, follow.own) } catch { /* Best effort: a ticket that ended meanwhile needs no reopen. */ }
    }
  }
  nameChange(ctx, change, repoId, repo)
  return !!outcome
}

/**
 * Builds idempotent notices to a ticket's other conversations once it ended with its change (the last-closed change it
 * owned, else the last it followed), in Chinese when the request has Han characters and no kana, otherwise English. Gerrit's
 * own channel gets none: the change page shows the merge or abandonment itself. A companion repository's change is named
 * `<repo>#<number>` so a group's notices keep repositories apart.
 */
export function changeEndNotices(ticket: Ticket, request: string,
  deployment: Pick<ForgeDeployment, 'gerrit' | 'repository'> & Partial<Pick<ForgeDeployment, 'repos'>>): OutboundMessage[] {
  // A context ticket binds no review, so it has no review end to announce.
  if (ticketRepoRole(ticket) === 'context') return []
  const outcome = ticket.ended?.outcome
  const follows = (ticket.follows ?? []).flatMap(item => {
    if (!item.closed) return []
    const ref = changeRefOf(item.thread)
    return ref ? [{ ...ref, closed: item.closed, own: item.own }] : []
  })
  const latest = (items: typeof follows) => [...items].sort((a, b) => b.closed.at.localeCompare(a.closed.at))[0]
  const follow = latest(follows.filter(item => item.own)) ?? latest(follows)
  if ((outcome !== 'merged' && outcome !== 'closed') || !follow || !deployment.gerrit) return []
  const repo = repoOf(deployment as ForgeDeployment, follow.repoId)
  const url = gerritChangeUrl(deployment.gerrit.url, repo.project, follow.changeNumber)
  const name = changeName(follow.repoId, follow.changeNumber)
  const text = chinese(request)
    ? outcome === 'merged' ? `[${name}](${url}) 已合并。` : `[${name}](${url}) 已关闭，未合并。`
    : outcome === 'merged' ? `[${name}](${url}) has merged.` : `[${name}](${url}) was closed without merging.`
  const idPart = follow.repoId === 'main' ? String(follow.changeNumber) : `${follow.repoId}:${follow.changeNumber}`
  return ticket.channels.filter(channel => channel.source !== SOURCE).map(channel => ({
    id: key('change-terminal', idPart, channel.source, JSON.stringify(channel.address), outcome), channel, text, kind: 'notice', ticketId: ticket.id }))
}
