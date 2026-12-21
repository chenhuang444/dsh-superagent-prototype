/** Merge request binding, lifecycle observation, and terminal IM notification helpers, as `github-pull.ts` has them for PRs. */
import { z } from 'zod'
import { key, liveTicket, ticketRepoId, ticketRepoRole, type OutboundMessage, type ThreadFact, type Ticket } from '../core/index.ts'
import { gitlabForRepo, repoOf, type Deployment } from '../deployment.ts'
import type { ForgeDeployment } from '../forge/types.ts'
import { sameName } from '../infra/text.ts'
import { chinese, marked, signedBody } from './gitlab-identity.ts'
import type { SourceContext } from './host.ts'
import { ticketBranch } from './github-pull.ts'
import { gitlabPage, ItemSchema, parseThreadId, SOURCE, threadId } from './gitlab-trigger.ts'

/** An MR as `merge_requests/<iid>` returns it; only this endpoint carries `head_pipeline`. */
export const MrSchema = ItemSchema.extend({
  source_branch: z.string(), target_branch: z.string(), source_project_id: z.number().nullish(), sha: z.string().nullish(),
  merged_at: z.string().nullish(), closed_at: z.string().nullish(), merge_when_pipeline_succeeds: z.boolean().nullish(),
  draft: z.boolean().nullish(), labels: z.array(z.string()).nullish(),
  head_pipeline: z.looseObject({ id: z.number(), sha: z.string().nullish(), status: z.string().nullish() }).nullish(),
})
export type Mr = z.infer<typeof MrSchema>
/** Reads MR `iid` of repository `repoId`. */
export const readMr = (ctx: Pick<SourceContext, 'commands'>, repoId: string, iid: number, signal?: AbortSignal): Promise<Mr> =>
  ctx.commands.withRepo(repoId).withSignal(signal).gitlab(MrSchema, `merge_requests/${iid}`)
/** The Thread key of MR `iid` in repository `repoId`; the primary repository's carries no repository prefix. */
export const mrThread = (repoId: string, iid: number): string => `${SOURCE}:${threadId(true, iid, repoId)}`
/** One MR a ticket follows: its repository, iid and Thread key. */
export interface MrRef { repoId: string; iid: number; thread: string }
const mrRefOf = (thread: string): MrRef | undefined => {
  if (!thread.startsWith(`${SOURCE}:`)) return undefined
  const parsed = parseThreadId(thread.slice(SOURCE.length + 1))
  return parsed?.isMr ? { repoId: parsed.repoId, iid: parsed.iid, thread } : undefined
}
/** The MRs a ticket follows, by repository and iid (only the open ones with `open`). */
export const mrsOf = (ticket: Pick<Ticket, 'follows'>, open = false): MrRef[] =>
  (ticket.follows ?? []).filter(item => !open || !item.closed).flatMap(item => mrRefOf(item.thread) ?? [])
/** The MR a ticket card names: the open MR it followed last, else the last one. */
export const mrOf = (ticket: Pick<Ticket, 'follows'>): number | undefined => (mrsOf(ticket, true).at(-1) ?? mrsOf(ticket).at(-1))?.iid
/**
 * True when the agent account opened the MR from a branch of repository `repoId` (`main` unless named), not of a fork. Under
 * `personal` the account is a person's own, so the MR must also be the agent's: its description carries the host's marker, or
 * its source branch is the branch of an open ticket of that repository (`tickets`); a marker a push option removed does not
 * make it the person's.
 */
export const agentMr = (mr: Pick<Mr, 'author' | 'source_project_id'> & Partial<Pick<Mr, 'description' | 'source_branch'>>,
  deployment: Pick<Deployment, 'gitlab' | 'repository'> & Partial<Pick<Deployment, 'repos' | 'account' | 'gitlabAccounts'>>,
  tickets: readonly Pick<Ticket, 'execution'>[] = [], repoId = 'main'): boolean => {
  const repo = repoOf(deployment, repoId)
  const { login, identity } = gitlabForRepo(deployment, repo)
  if (!sameName(mr.author.username, login) || mr.source_project_id !== repo.projectId) return false
  return identity !== 'personal' || marked(mr.description)
    || (!!mr.source_branch && tickets.some(ticket => ticketRepoRole(ticket) === 'change' && ticketRepoId(ticket) === repoId && ticketBranch(ticket, mr.source_branch!)))
}
const ended = (mr: Pick<Mr, 'state'>): boolean => mr.state === 'merged' || mr.state === 'closed'
const AUTO_MERGE_ON: ThreadFact = { label: { zh: '自动合并', en: 'Auto-merge' }, value: { zh: '已开启', en: 'on' } }

/**
 * Binds an open MR to a ticket when it is the ticket's source MR, or the agent's MR from the ticket's branch in the ticket's
 * repository; one MR binds to at most one open ticket, and MRs of different repositories never collide even with equal iids.
 * Returns the refusal, or undefined when the MR is bound or not open (which is no refusal).
 */
export function claimMr(ctx: SourceContext, ticketId: string, mr: Mr): string | undefined {
  const ticket = ctx.tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket)) return 'Ticket ended because its MR was closed'
  const repoId = ticketRepoId(ticket)
  // A context ticket only reads its repository: it never owns a review, not even the source MR of the request.
  if (ticketRepoRole(ticket) === 'context') return `A context-repository ticket reads ${repoId} and binds no review`
  const repo = repoOf(ctx.deployment, repoId)
  const source = ctx.triggers.get(ticket.origin.triggerId)
  const sourceRepoId = typeof source?.meta.repoId === 'string' ? source.meta.repoId : 'main'
  const started = source?.source === SOURCE && source.meta.isMr === true && source.meta.iid === mr.iid && sourceRepoId === repoId
  const opened = agentMr(mr, ctx.deployment, [ticket], repoId) && ticketBranch(ticket, mr.source_branch)
  if (!started && !opened) {
    const { login } = gitlabForRepo(ctx.deployment, repo)
    const where = repoId === 'main' ? 'this project' : `repository ${repoId} (${repo.project})`
    return `MR does not belong to this ticket: use the source MR or an MR by ${login} from a branch of ${where} whose last path segment is DSH_SUPERAGENT_NAME; omit mr_number when no MR exists`
  }
  const owner = ctx.tickets.open().find(item => mrsOf(item, true).some(ref => ref.repoId === repoId && ref.iid === mr.iid))
  if (owner && owner.id !== ticketId) return 'MR already belongs to another active ticket'
  const follow = ticket.follows?.find(item => item.thread === mrThread(repoId, mr.iid))
  if (!ended(mr) && (!follow || follow.closed || (opened && !follow.own))) bind(ctx, ticketId, mr, opened, repoId)
  return undefined
}
/**
 * Reconciles a polled MR's state and auto-merge fact with the tickets that follow it or work on its branch, within the MR's
 * repository `repoId`. An open agent MR binds to the single open ticket of that repository on its branch unless that ticket
 * already follows another open MR.
 * @returns whether the MR has ended.
 */
export async function observeMr(ctx: SourceContext, mr: Mr, repoId = 'main'): Promise<boolean> {
  const done = ended(mr)
  if (done) closeMr(ctx, mr, repoId)
  else {
    const open = ctx.tickets.open()
    // Only change tickets bind reviews; a context ticket of the same repository and branch name is never a candidate.
    const candidates = agentMr(mr, ctx.deployment, open, repoId)
      ? open.filter(ticket => ticketRepoRole(ticket) === 'change' && ticketRepoId(ticket) === repoId && ticketBranch(ticket, mr.source_branch)) : []
    if (candidates.length) await guardPersonalMr(ctx, mr, repoId)
    const ticket = candidates.length === 1 ? candidates[0]! : undefined
    // An MR the ticket followed until it closed, and that is open again, is followed again.
    const reopened = ticket?.follows?.some(item => item.thread === mrThread(repoId, mr.iid) && item.closed)
    if (ticket && (reopened || mrsOf(ticket, true).every(ref => ref.repoId === repoId && ref.iid === mr.iid))) claimMr(ctx, ticket.id, mr)
  }
  ctx.threads.describe(mrThread(repoId, mr.iid), { facts: { autoMerge: !done && mr.merge_when_pipeline_succeeds ? AUTO_MERGE_ON : null } })
  return done
}
/**
 * Under `personal`, where the agent works with a person's account, a ticket's MR stays the agent's: auto-merge, such as one a
 * push option enabled, is withdrawn, since a person merges; and a description without the host's marker, such as one a push
 * option opened or rewrote, gets the marker and the signature again. A failure leaves both to the next read.
 */
async function guardPersonalMr(ctx: SourceContext, mr: Mr, repoId: string): Promise<void> {
  const gitlab = gitlabForRepo(ctx.deployment, repoOf(ctx.deployment, repoId))
  if (gitlab.identity !== 'personal') return
  const commands = ctx.commands.withRepo(repoId)
  try {
    if (mr.merge_when_pipeline_succeeds) {
      await commands.gitlab(z.unknown(), `merge_requests/${mr.iid}/cancel_merge_when_pipeline_succeeds`, '-X', 'POST')
      mr.merge_when_pipeline_succeeds = false
    }
    if (!marked(mr.description)) {
      const description = signedBody(gitlab, `mr-${mr.iid}`, mr.description ?? '')
      await commands.gitlab(z.unknown(), `merge_requests/${mr.iid}`, '-X', 'PUT', '-f', `description=${description}`)
      mr.description = description
    }
  } catch { /* GitLab refused or failed; the next poll reads the MR and tries again. */ }
}
function bind(ctx: SourceContext, ticketId: string, mr: Mr, own: boolean, repoId: string): void {
  ctx.atomic(() => {
    ctx.tickets.bindThread(ticketId, { source: SOURCE, id: threadId(true, mr.iid, repoId) }, own)
    ctx.threads.patch(mrThread(repoId, mr.iid), { iid: mr.iid, isMr: true, url: mr.web_url, mrAuthor: mr.author.username,
      ...repoId !== 'main' ? { repoId } : {} })
  })
}
/** Reports a merged or closed MR to the open tickets that follow it; their subscription stays so a later note resumes them. */
function closeMr(ctx: SourceContext, mr: Mr, repoId: string): void {
  if (!ctx.tickets.open().some(ticket => mrsOf(ticket, true).some(ref => ref.repoId === repoId && ref.iid === mr.iid))) return
  const at = mr.merged_at ?? mr.closed_at ?? new Date().toISOString()
  ctx.tickets.threadClosed({ source: SOURCE, id: threadId(true, mr.iid, repoId) }, mr.state === 'merged' ? 'merged' : 'closed', at)
}
/**
 * Builds idempotent notices to a ticket's other conversations once it ended with its MR (the last-closed MR it opened, else the
 * last it followed), in Chinese when the request has Han characters and no kana, otherwise English. GitLab shows the end
 * itself. A companion repository's MR is named `<repo>!<iid>` so a group's notices keep repositories apart.
 */
export function mrEndNotices(ticket: Ticket, request: string, deployment: Pick<ForgeDeployment, 'gitlab' | 'repository'> & Partial<Pick<ForgeDeployment, 'repos' | 'gitlabAccounts'>>): OutboundMessage[] {
  // A context ticket binds no review, so it has no review end to announce.
  if (ticketRepoRole(ticket) === 'context') return []
  const outcome = ticket.ended?.outcome
  const follows = (ticket.follows ?? []).flatMap(item => {
    if (!item.closed) return []
    const ref = mrRefOf(item.thread)
    return ref ? [{ ...ref, closed: item.closed, own: item.own }] : []
  })
  const latest = (items: typeof follows) => items.sort((a, b) => b.closed.at.localeCompare(a.closed.at))[0]
  const follow = latest(follows.filter(item => item.own)) ?? latest(follows)
  if ((outcome !== 'merged' && outcome !== 'closed') || !follow || !deployment.gitlab) return []
  const repo = repoOf(deployment, follow.repoId)
  const url = gitlabPage(gitlabForRepo(deployment, repo).url, repo.project, true, follow.iid)
  const name = follow.repoId === 'main' ? `MR !${follow.iid}` : `${follow.repoId}!${follow.iid}`
  const text = chinese(request)
    ? outcome === 'merged' ? `[${name}](${url}) 已合并。` : `[${name}](${url}) 已关闭，未合并。`
    : outcome === 'merged' ? `[${name}](${url}) has merged.` : `[${name}](${url}) was closed without merging.`
  const idPart = follow.repoId === 'main' ? String(follow.iid) : `${follow.repoId}:${follow.iid}`
  return ticket.channels.filter(channel => channel.source !== SOURCE).map(channel => ({
    id: key('mr-terminal', idPart, channel.source, JSON.stringify(channel.address), outcome), channel, text, kind: 'notice', ticketId: ticket.id }))
}
