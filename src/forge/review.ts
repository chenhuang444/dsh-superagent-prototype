/**
 * The review a ticket follows, as its card names it: a GitHub PR as `pr_number`, a GitLab MR as `mr_number`, a Gerrit change
 * as `change_number`. Read from the Threads the ticket follows, so a card needs no forge: the open review the ticket follows
 * last, else the last one.
 */
import type { Ticket } from '../core/index.ts'
import type { ForgeKind } from './types.ts'

/** The `orchestrator_report` parameter (and ticket card key) that names each forge's review. */
export const REVIEW_KEYS: Readonly<Record<ForgeKind, string>> = { github: 'pr_number', gitlab: 'mr_number', gerrit: 'change_number' }
/**
 * How each forge Source names a review's number in its Thread ids: GitHub's Issues and PRs share one number sequence
 * (`github:<n>`); GitLab's MRs have their own (`gitlab:mr:<iid>`, or `gitlab:<repo>:mr:<iid>` for a companion repository);
 * Gerrit's changes are addressed by change number (`gerrit:<n>`, or `gerrit:<repo>:<n>` for a companion repository, so a
 * secondary Gerrit connection's primary repository is `gerrit:gerrit:<n>`).
 */
const REVIEWS: Readonly<Record<string, { key: string; shape: RegExp }>> = {
  github: { key: REVIEW_KEYS.github, shape: /^([1-9]\d*)$/ },
  gitlab: { key: REVIEW_KEYS.gitlab, shape: /^(?:[a-z][a-z0-9-]{0,31}:)?mr:([1-9]\d*)$/ },
  gerrit: { key: REVIEW_KEYS.gerrit, shape: /^(?:(?!main:)[a-z][a-z0-9-]{0,31}:)?([1-9]\d*)$/ },
}
const numberOf = (thread: string): { key: string; number: number } | undefined => {
  const at = thread.indexOf(':')
  const review = REVIEWS[thread.slice(0, at)]
  const match = review && review.shape.exec(thread.slice(at + 1))
  if (!review || !match) return undefined
  const number = Number(match[1])
  return Number.isInteger(number) && number > 0 ? { key: review.key, number } : undefined
}
/** `{ pr_number }`, `{ mr_number }` or `{ change_number }` of the ticket's review, or nothing when it follows none. */
export function reviewOf(ticket: Pick<Ticket, 'follows'>): Record<string, number> {
  const reviews = (ticket.follows ?? []).flatMap(follow => { const review = numberOf(follow.thread); return review ? [{ ...review, closed: !!follow.closed }] : [] })
  const review = reviews.filter(item => !item.closed).at(-1) ?? reviews.at(-1)
  return review ? { [review.key]: review.number } : {}
}
