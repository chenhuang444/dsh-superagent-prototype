/** The Engine's messages to Channels, each by the rule that allows it. */
import { key } from './ids.ts'
import { UserError } from './errors.ts'
import { latestAssignment, liveTicket, threadKey, ticketOutcome } from './model.ts'
import type { ChannelRef, Ticket, Trigger } from './model.ts'
import type { ReplyStatus } from './ports.ts'
import { EnginePart } from './part.ts'

/**
 * A message for a Channel, by purpose: an Executor's acknowledgement of a person's request it works on, the answer to a
 * person's message once the worker reported it, the result of a ticket that is `ready`, `completed`, `merged`, or `dropped`,
 * or the ticket's current `question` for a person (`attention`). A result goes to the conversation where the ticket started,
 * or to the conversation of a human message its `triggerId` names when the worker reported `reply_to_trigger_id` for it.
 * When `ticketId` is omitted, a result with `triggerId` prefers the ticket whose worker reported replying to it; otherwise
 * the ticket that `triggerId` reached is used.
 */
export type ReplyRequest =
  | { purpose: 'acknowledgement'; ticketId: string; triggerId: string; text: string }
  | { purpose: 'answer' | 'result' | 'attention'; ticketId?: string; triggerId?: string; question?: string; text: string }
/** A queued message: its id, whether it went out, and whether an earlier request had queued it already. */
export interface Reply { id: string; status: ReplyStatus; reused: boolean }

/**
 * Replies writes the Engine's messages to Channels through the Outbox port: an acknowledgement, the answer to a person's
 * message, a ticket's result, and its question for a person, each only when its rule allows it, under a deterministic id
 * that keeps it from going out twice (idempotent). A result reaches the conversation where the ticket started, or the one a
 * human follow-up was written in when the worker reported `reply_to_trigger_id` for it. The Engine routes `reply` here;
 * Tickets asks it for the acknowledgement an accept carries, and Assignments asks it to withdraw a question a report replaced.
 */
export class Replies extends EnginePart {
  /**
   * Queue a message for the Channel its purpose names: an acknowledgement or an answer goes where that person's message was
   * written, attention where the message that raised the question was (or to the ticket's starting conversation), and a
   * result to the conversation where the ticket started unless it names a human follow-up the worker reported
   * `reply_to_trigger_id` for, which receives it where that person wrote (`result` is allowed only for a ticket in `ready`,
   * `completed`, `merged`, or `dropped`). A result that names another conversation without that worker report is refused
   * (`notDestination`). Each message is queued at most once (idempotent). An acknowledgement, even one already queued,
   * records that the ticket's worker took the message up.
   * @throws UserError when the ticket or trigger is unknown or the purpose's rule refuses it, such as a result of a ticket
   * that is not ready, completed, merged, or dropped, or one naming a destination the worker did not report replying to.
   */
  reply(request: ReplyRequest): Reply {
    return request.purpose === 'acknowledgement' ? this.acknowledge(request) : this.answer(request)
  }
  /**
   * Queue the acknowledgement an accept carries where the message that started the ticket was written, if it has a Channel
   * and a person wrote it.
   */
  acknowledgeAccepted(ticketId: string, trigger: Trigger, text: string): void {
    if (trigger.channel && trigger.human) this.options.outbox.send({ id: key('ack', trigger.id), channel: trigger.channel, text, kind: 'acknowledgement', ticketId })
  }
  /** Withdraw a ticket's question for a person from the outbox, unless it went out already. */
  withdrawAttention(attentionId: string): void { this.options.outbox.withdraw(key('attention-reply', attentionId)) }
  private acknowledge(request: Extract<ReplyRequest, { purpose: 'acknowledgement' }>): Reply {
    const ticket = this.require(request.ticketId)
    if (!liveTicket(ticket)) throw new UserError('ackEnded')
    const trigger = this.repo.triggers.get(request.triggerId)
    if (!trigger) throw new UserError('unknownTrigger')
    // Context-only threads are read-only and cannot receive acknowledgements.
    if (!this.reaches(ticket, trigger, false)) throw new UserError('notReached')
    if (!trigger.channel) throw new UserError('ackNoChannel')
    const id = key('ack', trigger.id)
    const existing = this.options.outbox.status(id)
    if (!existing && !trigger.human) throw new UserError('ackNotPerson')
    // Preserve the automatic or first queued acknowledgement.
    if (!existing) this.options.outbox.send({ id, channel: trigger.channel, text: request.text, kind: 'acknowledgement', ticketId: ticket.id })
    this.takeUp(ticket.id, trigger.id)
    return { id, status: this.options.outbox.status(id) ?? 'pending', reused: existing !== undefined }
  }
  private answer(request: Exclude<ReplyRequest, { purpose: 'acknowledgement' }>): Reply {
    const trigger = request.triggerId ? this.repo.triggers.get(request.triggerId) : undefined
    if (request.triggerId && !trigger) throw new UserError('unknownTrigger')
    const reached = request.ticketId || !trigger ? [] : this.repo.tickets.list().filter(item => this.reaches(item, trigger))
    // A result that names a human message goes to the ticket whose worker reported replying to it, when one reached it.
    const answered = request.purpose === 'result' && trigger
      ? reached.find(item => this.reaches(item, trigger, false) && item.answers?.includes(trigger.id)) : undefined
    const requested = request.ticketId ? this.require(request.ticketId)
      : answered ?? reached.find(item => !trigger || this.reaches(item, trigger, false)) ?? reached[0]
    const group = requested ? this.groupOf(requested) : undefined
    const primary = group ? this.repo.tickets.get(group.repos[0]!.ticketId) : undefined
    // A multi-repository group delivers one result, for the whole group, only after every ticket ended; the primary
    // ticket's source conversation receives it and its id deduplicates the message across the group's tickets.
    const grouped = request.purpose === 'result' && !!group && !!primary
    let ticket = requested
    if (grouped) {
      if (!group.ended) throw new UserError('groupNotReady')
      ticket = primary
    }
    if (request.purpose === 'result' && !grouped) {
      const outcome = ticket && ticketOutcome(ticket)
      const reported = !!ticket && liveTicket(ticket) && latestAssignment(ticket)?.report?.state === 'ready'
      const ready = outcome === 'merged' || outcome === 'completed' || outcome === 'dropped' || reported
      if (!ticket || !ready) throw new UserError('notReady')
    }
    const attention = request.purpose === 'attention' ? ticket?.attention : undefined
    // Attention replies must match the ticket's currently open question text.
    if (request.purpose === 'attention' && (!attention || attention.question !== request.question)) throw new UserError('notAttention')
    if (request.purpose === 'answer' && !trigger?.human) throw new UserError('notQuestion')
    const id = attention ? key('attention-reply', attention.id)
      : grouped ? key('reply', 'group', group.id, request.text)
      : key('reply', trigger?.id ?? ticket?.id ?? '', request.text)
    const existing = this.options.outbox.status(id)
    const ready = !ticket || !trigger || ticket.answers?.includes(trigger.id)
    if (request.purpose === 'answer' && !ready && !existing) throw new UserError('noAnswer')
    // A human message the worker reported replying to is a result destination only with that report; the ticket's own source
    // conversation stays the default. Naming another conversation without that report would silently misroute the result.
    const sourceThreads = new Set((ticket ? this.source(ticket)?.threads ?? [] : []).map(threadKey))
    const onSource = !!trigger && (ticket?.origin.triggerId === trigger.id || trigger.threads.some(ref => sourceThreads.has(threadKey(ref))))
    const workerReported = !!trigger?.human && !!trigger.channel && !!ticket && ticket.answers?.includes(trigger.id) === true
      && this.reaches(ticket, trigger, false)
    const destination = request.purpose === 'result' && !grouped && workerReported ? trigger : undefined
    if (request.purpose === 'result' && !grouped && trigger && !destination && !existing && !onSource) throw new UserError('notDestination')
    const asker = attention?.triggerId ? this.repo.triggers.get(attention.triggerId) : undefined
    const channel = destination?.channel ?? (request.purpose === 'answer' ? trigger!.channel : asker?.channel ?? (ticket ? this.sourceChannel(ticket) : undefined))
    if (!channel) throw new UserError('noChannel')
    this.options.outbox.send({ id, channel, text: request.text, kind: 'reply', ...ticket ? { ticketId: ticket.id } : {} })
    if ((request.purpose === 'answer' || destination) && ticket && trigger && ticket.answers?.includes(trigger.id)) {
      ticket.answers = ticket.answers.filter(item => item !== trigger.id)
      this.repo.tickets.save(ticket)
    }
    return { id, status: this.options.outbox.status(id) ?? 'pending', reused: existing !== undefined }
  }
  /** The conversation a ticket started in: its origin Trigger's Channel, else its first Channel. */
  private sourceChannel(ticket: Ticket): ChannelRef | undefined { return this.source(ticket)?.channel ?? ticket.channels[0] }
}
