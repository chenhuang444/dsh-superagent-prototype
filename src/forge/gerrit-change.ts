/** The Gerrit forge's review unit: a change as the Executor report, cards and end notices see it. */
import type { Ticket } from '../core/index.ts'
import { changeEndNotices, changeOf, claimChange, readChange } from '../sources/gerrit-change.ts'
import type { Change } from '../sources/gerrit-trigger.ts'
import type { ForgeReview } from './types.ts'

/**
 * A Gerrit change is the ticket's review: `change_number` in `orchestrator_report` names its source change or the change
 * the host uploaded for it. Claims follow the source trigger and host upload records only, never a branch or topic.
 */
export const gerritReview: ForgeReview<Change> = {
  param: {
    name: 'change_number',
    describe: account => `The ticket's Gerrit change: its source change, or a change dsh-superagent uploaded for this ticket as ${account.login}; omit change_number when no change exists.`,
  },
  read: (ctx, repo, number, signal) => readChange(ctx, repo, number, signal),
  claim: (ctx, ticketId, change) => claimChange(ctx, ticketId, change),
  of: (ticket: Pick<Ticket, 'follows'>) => changeOf(ticket),
  endNotices: (ticket, request, deployment) => changeEndNotices(ticket, request, deployment),
}
