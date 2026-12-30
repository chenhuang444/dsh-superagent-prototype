/** Requirement groups: one accept over several repositories creates one ticket per repository, with peer messages and a group-level end. */
import { describe, expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories, UserError, groupOutcome, key, runningAssignment, ticketRepoId, waitsForPerson, type Assessor,
  type Assignment, type Candidate, type EngineOptions, type Executor, type OutboundMessage, type Policy, type RepoRole, type RepoTarget, type Ticket,
  type Trigger } from '../src/core/index.ts'
import { ticketStage } from '../src/core/stage.ts'

const member = { source: 'chat', id: 'alice' }
const target = (id: string, role: RepoRole = 'change'): RepoTarget => ({ id, role })
/** The two ticket ids of a two-repository group, as an accept Decision records them. */
function idsOf(decision: { ticketIds?: string[] }): [string, string] {
  const ids = decision.ticketIds
  if (!ids || ids.length !== 2) throw new Error('expected a two-ticket group')
  return [ids[0]!, ids[1]!]
}

function trigger(id: string, overrides: Partial<Trigger> = {}): Trigger {
  return { id, source: 'chat', threads: [{ source: 'chat', id: 't1' }], actor: member, human: true, at: `2026-09-23T00:00:${id.padStart(2, '0')}Z`,
    text: `message ${id}`, channel: { source: 'chat', thread: 't1', address: { message: id } }, meta: {}, ...overrides }
}

function harness() {
  const repo = new MemoryRepositories()
  const outbox: OutboundMessage[] = []
  const requests: Candidate[] = []
  const launches: [Ticket, Assignment][] = []
  const deliveries = new Set<string>()
  const delivered: [string, string][] = []
  const events: { type: string; data: Record<string, unknown> }[] = []
  const prepared: { ticketId: string; repo: string; role: RepoRole; primary: boolean; group?: string }[] = []
  const assessor: Assessor = { request: vi.fn(candidate => { requests.push(candidate) }), release: vi.fn() }
  const executor: Executor = {
    start: vi.fn((ticket, assignment) => { launches.push([ticket, assignment]) }),
    deliver: vi.fn(ticket => { deliveries.add(ticket.id) }),
    stop: vi.fn(),
  }
  const policy: Policy = {
    version: 'v1', paused: false, evalTimeoutMs: 60_000,
    gate: (t, thread) => !t.human ? { admissible: false, reason: 'not human' } : { admissible: true, strength: 'explicit', basis: { via: 'listed' } },
    revalidate: () => true, admitsInferred: () => true,
  }
  const scope = { scope: () => ({ listened: true as const, observed: false }) }
  const queued: EngineOptions['outbox'] = {
    send: message => { if (!outbox.some(item => item.id === message.id)) outbox.push(message) },
    status: id => outbox.some(item => item.id === id) ? 'pending' : undefined,
    withdraw: () => {},
  }
  let clock = 0
  const engine = new Engine({ repo, scope, policy: () => policy, assessor, executor, outbox: queued,
    emit: event => { events.push({ type: event.type, data: event.data as Record<string, unknown> }) },
    prepareGroup: (group, outcome) => ({ ...group, name: `${outcome.name ?? 'group'}-${group.repos[0]!.ticketId.slice(0, 12)}`,
      directory: `/groups/${outcome.name ?? 'group'}` }),
    prepareTicket: (ticket, outcome, context) => {
      const name = context?.group && context.primary ? context.group.name : `${outcome.name ?? 'group'}-${ticket.id.slice(0, 12)}`
      prepared.push({ ticketId: ticket.id, repo: context?.repo.id ?? 'main', role: context?.repo.role ?? 'change',
        primary: context?.primary ?? true, ...context?.group ? { group: context.group.id } : {} })
      return { ...ticket, execution: { name, directory: `/work/${name}`, assignment: '', repoId: context?.repo.id, role: context?.repo.role } }
    },
    now: () => new Date(Date.UTC(2026, 8, 23, 0, 0, clock)).toISOString() })
  function settle({ launch = true } = {}) {
    for (;;) {
      const next = launch ? launches.shift() : undefined
      if (next) { engine.assignmentStarted(next[0].id, next[1].id); continue }
      const [ticketId] = deliveries
      if (ticketId === undefined) return
      deliveries.delete(ticketId)
      const ticket = repo.tickets.get(ticketId)!
      const assignment = runningAssignment(ticket)
      if (ticket.ended || !assignment) continue
      for (const inputId of ticket.undelivered) { delivered.push([ticketId, inputId]); engine.inputsDelivered(ticketId, assignment.id, [inputId]) }
    }
  }
  const pump = () => { engine.evaluateDue(); settle() }
  const decide = (candidate: Candidate, outcome: Parameters<Engine['decide']>[1]) => engine.decide(candidate.triggers[0]!.id, { ...outcome, evalId: candidate.evalId })
  return { repo, engine, outbox, requests, assessor, executor, launches, deliveries, delivered, events, prepared, settle, pump, decide,
    reportReady: (ticketId: string, summary = 'done') => engine.report(ticketId, { state: 'ready', summary }),
    tick: (seconds: number) => { clock += seconds } }
}
type Harness = ReturnType<typeof harness>

function accept(h: Harness, repos?: RepoTarget[], id = '1', overrides: Partial<Trigger> = {}) {
  h.engine.receive(trigger(id, overrides))
  h.pump()
  const decision = h.decide(h.requests.at(-1)!, { kind: 'accept', title: 'Fix login', scope: 'small', reason: 'requested', acknowledgement: 'On it',
    name: 'fix-login', ...repos ? { repos } : {} })
  h.settle()
  return decision
}

describe('single-repository accepts stay as they were', () => {
  it('creates one ticket with the historical id, no group and no group event', () => {
    const h = harness()
    const decision = accept(h, [target('web')])
    const ticketId = key('ticket', decision.evalId!)
    expect(decision).toMatchObject({ kind: 'accept', ticketId })
    expect(decision.ticketIds).toBeUndefined()
    expect(decision.groupId).toBeUndefined()
    expect(h.repo.groups.list()).toEqual([])
    expect(h.repo.tickets.get(ticketId)).toMatchObject({ execution: { repoId: 'web', role: 'change' }, title: 'Fix login' })
    expect(ticketRepoId(h.repo.tickets.get(ticketId)!)).toBe('web')
    expect(h.events.map(event => event.type)).toEqual(['trigger.received', 'eval.started', 'decision.recorded', 'thread.subscribed', 'ticket.created',
      'assignment.started'])
    expect(h.outbox).toEqual([{ id: key('ack', '1'), channel: trigger('1').channel, text: 'On it', kind: 'acknowledgement', ticketId }])
  })
  it('defaults to the primary repository when no repositories are declared', () => {
    const h = harness()
    const decision = accept(h)
    expect(h.repo.tickets.get(decision.ticketId!)).toMatchObject({ execution: { repoId: 'main', role: 'change' } })
    expect(h.repo.groups.list()).toEqual([])
  })
})

describe('a multi-repository accept creates a requirement group', () => {
  it('creates one ticket per repository, one group, one ack, and primary/context source-thread subscriptions', () => {
    const h = harness()
    const decision = accept(h, [target('web', 'change'), target('proto', 'context')])
    const [webId, protoId] = [key('ticket', decision.evalId!, 'web'), key('ticket', decision.evalId!, 'proto')]
    const groupId = key('group', decision.evalId!)
    expect(decision).toMatchObject({ kind: 'accept', ticketId: webId, ticketIds: [webId, protoId], groupId })
    expect(h.repo.groups.list()).toEqual([expect.objectContaining({ id: groupId, name: `fix-login-${webId.slice(0, 12)}`, directory: '/groups/fix-login',
      repos: [{ ticketId: webId, repoId: 'web', role: 'change' }, { ticketId: protoId, repoId: 'proto', role: 'context' }] })])
    expect(h.repo.tickets.get(webId)).toMatchObject({ groupId, execution: { repoId: 'web', role: 'change', name: `fix-login-${webId.slice(0, 12)}` } })
    expect(h.repo.tickets.get(protoId)).toMatchObject({ groupId, execution: { repoId: 'proto', role: 'context', name: `fix-login-${protoId.slice(0, 12)}` } })
    // One acknowledgement, from the primary ticket, naming the primary's tier if any.
    expect(h.outbox).toEqual([{ id: key('ack', '1'), channel: trigger('1').channel, text: 'On it', kind: 'acknowledgement', ticketId: webId }])
    // Both tickets subscribe to the source thread, but only the primary owns follow-ups there.
    expect(h.repo.threads.get('chat:t1')!.subscriptions).toEqual([webId, protoId])
    expect(h.repo.threads.get('chat:t1')!.context).toEqual([protoId])
    // Preparation knew each repository and which ticket was primary.
    expect(h.prepared).toEqual([
      { ticketId: webId, repo: 'web', role: 'change', primary: true, group: groupId },
      { ticketId: protoId, repo: 'proto', role: 'context', primary: false, group: groupId },
    ])
    expect(h.events.filter(event => event.type === 'group.created')).toEqual([{ type: 'group.created', data: { groupId, ticketIds: [webId, protoId] } }])
    expect(h.events.filter(event => event.type === 'ticket.created')).toHaveLength(2)
    expect(h.events.filter(event => event.type === 'assignment.started').map(event => event.data.ticketId)).toEqual([webId, protoId])
  })

  it('delivers a human follow-up on the source thread to the primary worker as its own, and to peers only as context', () => {
    const h = harness()
    const decision = accept(h, [target('web'), target('proto', 'context')])
    const [webId, protoId] = idsOf(decision)
    h.engine.receive(trigger('2', { text: 'also update the label' }))
    h.pump()
    expect(h.repo.tickets.get(webId)!.inputs).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'trigger', triggerId: '2', human: true })]))
    const peerInput = h.repo.tickets.get(protoId)!.inputs.find(input => input.kind === 'trigger' && input.triggerId === '2')
    expect(peerInput).toMatchObject({ context: true })
    // The peer's input carries no ownership: only the primary's worker decides the follow-up.
    const disposition = h.repo.triggers.disposition('2')!
    expect(disposition.fanout).toEqual([webId, protoId])
    expect(disposition.context).toEqual([protoId])
    // The primary worker can acknowledge; the peer, on a context-only thread, cannot.
    expect(h.engine.reply({ purpose: 'acknowledgement', ticketId: webId, triggerId: '2', text: 'On it too' }).status).toBe('pending')
    expect(() => h.engine.reply({ purpose: 'acknowledgement', ticketId: protoId, triggerId: '2', text: 'On it too' })).toThrow(UserError)
  })
})

describe('peer messages', () => {
  it('deliver a message to a peer as a persistent Input that wakes it, and expose invalid targets', () => {
    const h = harness()
    const decision = accept(h, [target('web'), target('proto', 'context')])
    const [webId, protoId] = idsOf(decision)
    const text = 'The API contract is in /groups/fix-login/contract.md'
    const sent = h.engine.messagePeer(webId, protoId, text)
    expect(sent).toEqual({ ticketId: protoId, inputId: key('input', protoId, 'peer', webId, '2026-09-23T00:00:00.000Z', text) })
    const input = h.repo.tickets.get(protoId)!.inputs.find(item => item.id === sent.inputId)!
    expect(input).toMatchObject({ kind: 'peer', from: webId, repoId: 'web', text: 'The API contract is in /groups/fix-login/contract.md' })
    expect(h.repo.tickets.get(protoId)!.undelivered).toContain(sent.inputId)
    h.settle()
    expect(h.delivered).toContainEqual([protoId, sent.inputId])
    expect(() => h.engine.messagePeer(webId, webId, 'self')).toThrowError(/another ticket of the group/)
    expect(() => h.engine.messagePeer('unknown', protoId, 'x')).toThrow(UserError)
    expect(() => h.engine.messagePeer(webId, 'unknown', 'x')).toThrow(UserError)
  })

  it('refuses messages for tickets outside a group or already ended', () => {
    const h = harness()
    const single = accept(h, undefined, '1')
    expect(() => h.engine.messagePeer(single.ticketId!, single.ticketId!, 'x')).toThrowError(/not part of a multi-repository requirement group/)
    const other = accept(h, [target('web'), target('proto')], '2', { threads: [{ source: 'chat', id: 't2' }] })
    const third = accept(h, [target('web'), target('proto')], '3', { threads: [{ source: 'chat', id: 't3' }] })
    const [webId, protoId] = idsOf(other)
    expect(() => h.engine.messagePeer(single.ticketId!, webId, 'x')).toThrowError(/not part of a multi-repository requirement group/)
    expect(() => h.engine.messagePeer(webId, idsOf(third)[0], 'x')).toThrowError(/not a member of this ticket's requirement group/)
    h.engine.report(protoId, { state: 'ready', summary: 'done' })
    expect(() => h.engine.messagePeer(webId, protoId, 'late')).toThrowError(/has ended/)
  })

  it('reaches a worker that waits for a person without lifting the person hold', () => {
    const h = harness()
    const decision = accept(h, [target('web'), target('proto', 'context')])
    const [webId, protoId] = idsOf(decision)
    // The proto worker waits for a person; a peer fact still reaches it.
    h.engine.report(protoId, { state: 'blocked', summary: 'Need the proto version' })
    expect(waitsForPerson(h.repo.tickets.get(protoId)!)).toBe(true)
    const sent = h.engine.messagePeer(webId, protoId, 'The version is 1.4.0')
    expect(h.repo.tickets.get(protoId)!.undelivered).toContain(sent.inputId)
    expect(waitsForPerson(h.repo.tickets.get(protoId)!)).toBe(true)
    expect(ticketStage(h.repo.tickets.get(protoId)!)).toEqual({ stage: 'person', action: 'blocked' })
    h.settle()
    expect(h.delivered).toContainEqual([protoId, sent.inputId])
  })

  it('keeps a peer input already waiting when its worker reports blocked', () => {
    const h = harness()
    const decision = accept(h, [target('web'), target('proto', 'context')])
    const [webId, protoId] = idsOf(decision)
    const sent = h.engine.messagePeer(webId, protoId, 'before blocked')
    h.engine.report(protoId, { state: 'blocked', summary: 'Need a person' })
    expect(h.repo.tickets.get(protoId)!.undelivered).toContain(sent.inputId)
    expect(h.repo.tickets.get(protoId)!.inputs.some(input => input.id === sent.inputId)).toBe(true)
  })
})

describe('group ending', () => {
  it('ends only when every ticket ended, sends peers the ending fact, and emits group.ended once', () => {
    const h = harness()
    const decision = accept(h, [target('web'), target('proto', 'change')])
    const [webId, protoId] = idsOf(decision)
    h.engine.report(webId, { state: 'ready', summary: 'Web ready' })
    expect(h.repo.groups.get(decision.groupId!)!.ended).toBeUndefined()
    expect(h.events.some(event => event.type === 'group.ended')).toBe(false)
    // The still-live peer is told that the other ticket ended, with its outcome and last report.
    const peerEvent = h.repo.tickets.get(protoId)!.inputs.find(input => input.kind === 'peer')
    expect(peerEvent).toMatchObject({ kind: 'peer', from: webId, repoId: 'web', event: 'ended' })
    expect((peerEvent as { text: string }).text).toContain('ended with outcome completed')
    expect((peerEvent as { text: string }).text).toContain('Web ready')
    expect(h.repo.tickets.get(protoId)!.undelivered).toContain(peerEvent!.id)
    h.settle()
    expect(h.delivered).toContainEqual([protoId, peerEvent!.id])
    const ended = h.engine.report(protoId, { state: 'ready', summary: 'Proto ready' })
    expect(ended.ended).toMatchObject({ outcome: 'completed' })
    const group = h.repo.groups.get(decision.groupId!)!
    expect(group.ended).toEqual({ at: expect.any(String), outcome: 'completed' })
    expect(h.events.filter(event => event.type === 'group.ended')).toEqual([{ type: 'group.ended',
      data: { groupId: decision.groupId, ticketIds: [webId, protoId], outcome: 'completed' } }])
  })

  it('derives a mixed outcome and reopens the group when a person resumes one of its tickets', () => {
    const h = harness()
    const decision = accept(h, [target('web'), target('proto')])
    const [webId, protoId] = idsOf(decision)
    h.engine.report(webId, { state: 'dropped', summary: 'Nothing to change' })
    h.engine.report(protoId, { state: 'ready', summary: 'Done' })
    expect(h.repo.groups.get(decision.groupId!)!.ended).toMatchObject({ outcome: 'mixed' })
    // A person's message on the source thread resumes the primary ticket and reopens the group.
    h.engine.receive(trigger('2', { text: 'please also tweak the label' }))
    h.pump()
    expect(h.repo.tickets.get(webId)!.ended).toBeUndefined()
    expect(h.repo.groups.get(decision.groupId!)!.ended).toBeUndefined()
    expect(h.repo.tickets.get(protoId)!.ended).toBeDefined()
    // The group ends again once the resumed ticket ends.
    h.engine.report(webId, { state: 'ready', summary: 'Tweaked' })
    expect(h.repo.groups.get(decision.groupId!)!.ended).toMatchObject({ outcome: 'completed' })
  })

  it('reopens a group on an addressed message after its reviews merged, not on an unaddressed one', () => {
    const h = harness()
    const decision = accept(h, [target('web'), target('proto')])
    const [webId, protoId] = idsOf(decision)
    for (const [id, thread] of [[webId, 'web:mr:1'], [protoId, 'proto:mr:2']] as const) {
      h.engine.bindThread(id, { source: 'gitlab', id: thread }, true)
      h.reportReady(id)
    }
    h.engine.threadClosed({ source: 'gitlab', id: 'web:mr:1' }, 'merged', '2026-09-23T00:05:00.000Z')
    h.engine.threadClosed({ source: 'gitlab', id: 'proto:mr:2' }, 'merged', '2026-09-23T00:10:00.000Z')
    expect(h.repo.groups.get(decision.groupId!)!.ended).toMatchObject({ outcome: 'merged' })
    // An unaddressed message on the source thread neither reaches the primary ticket nor reopens the group; it waits for Eval.
    h.engine.receive(trigger('2', { text: 'one more thing' }))
    expect(h.repo.tickets.get(webId)!.ended).toMatchObject({ outcome: 'merged' })
    expect(h.repo.groups.get(decision.groupId!)!.ended).toBeDefined()
    expect(h.repo.threads.get('chat:t1')!.pending).toEqual(['2'])
    // An addressed message resumes the primary ticket and reopens the group.
    h.tick(1); h.engine.receive(trigger('3', { text: 'agent: one more thing', addressed: 'mention' }))
    expect(h.repo.tickets.get(webId)!.ended).toBeUndefined()
    expect(h.repo.groups.get(decision.groupId!)!.ended).toBeUndefined()
    expect(h.repo.tickets.get(protoId)!.ended).toBeDefined()
  })
  it('ends a ready ticket whose review closes even when a peer ending event arrived after its report', () => {
    const h = harness()
    const decision = accept(h, [target('web'), target('proto')])
    const [webId, protoId] = idsOf(decision)
    for (const [id, thread] of [[webId, 'web:mr:1'], [protoId, 'proto:mr:2']] as const) {
      h.engine.bindThread(id, { source: 'gitlab', id: thread }, true)
      h.reportReady(id)
    }
    expect(h.repo.tickets.get(webId)!.ended).toBeUndefined()
    // The web MR merges first: its ticket ends and the still-ready proto ticket gets a peer ending event.
    h.engine.threadClosed({ source: 'gitlab', id: 'web:mr:1' }, 'merged', '2026-09-23T00:05:00.000Z')
    expect(h.repo.tickets.get(webId)!.ended).toMatchObject({ outcome: 'merged' })
    expect(h.repo.tickets.get(protoId)!.ended).toBeUndefined()
    expect(h.repo.tickets.get(protoId)!.inputs.some(input => input.kind === 'peer' && input.event === 'ended')).toBe(true)
    // The proto MR's close still ends the ready ticket, and the group ends at that merge's time.
    h.engine.threadClosed({ source: 'gitlab', id: 'proto:mr:2' }, 'merged', '2026-09-23T00:10:00.000Z')
    expect(h.repo.tickets.get(protoId)!.ended).toMatchObject({ outcome: 'merged' })
    expect(h.repo.groups.get(decision.groupId!)!.ended).toEqual({ at: '2026-09-23T00:10:00.000Z', outcome: 'merged' })
  })

  it('uses the common outcome when all tickets agree, and derives completed or mixed otherwise', () => {
    const h = harness()
    const first = accept(h, [target('web'), target('proto')], '1')
    h.engine.report(first.ticketIds![0]!, { state: 'dropped', summary: 'nothing' })
    h.engine.report(first.ticketIds![1]!, { state: 'dropped', summary: 'nothing' })
    expect(h.repo.groups.get(first.groupId!)!.ended).toMatchObject({ outcome: 'dropped' })
    const ended = (outcome: 'completed' | 'merged' | 'closed' | 'dropped' | 'stopped') => ({ ended: { at: '', by: 'executor' as const, outcome } })
    expect(groupOutcome([ended('merged'), ended('completed')])).toBe('completed')
    expect(groupOutcome([ended('stopped'), ended('merged')])).toBe('mixed')
    expect(groupOutcome([ended('merged'), ended('merged')])).toBe('merged')
  })
})

describe('the group result reply', () => {
  it('is refused before the group ends, then queued once for the whole group on the primary source channel', () => {
    const h = harness()
    const decision = accept(h, [target('web'), target('proto')])
    const [webId, protoId] = idsOf(decision)
    expect(() => h.engine.reply({ purpose: 'result', ticketId: webId, text: 'All done' })).toThrowError(/requirement group has not ended/)
    h.engine.report(webId, { state: 'ready', summary: 'Web ready' })
    expect(() => h.engine.reply({ purpose: 'result', ticketId: webId, text: 'All done' })).toThrowError(/requirement group has not ended/)
    h.engine.report(protoId, { state: 'ready', summary: 'Proto ready' })
    const first = h.engine.reply({ purpose: 'result', ticketId: protoId, text: 'All done' })
    const again = h.engine.reply({ purpose: 'result', ticketId: webId, text: 'All done' })
    expect(first).toMatchObject({ status: 'pending', reused: false })
    expect(again).toMatchObject({ id: first.id, status: 'pending', reused: true })
    const result = h.outbox.filter(message => message.kind === 'reply')
    expect(result).toEqual([{ id: key('reply', 'group', decision.groupId!, 'All done'), channel: trigger('1').channel, text: 'All done',
      kind: 'reply', ticketId: webId }])
  })

  it('keeps a single ticket\'s result behavior unchanged', () => {
    const h = harness()
    const decision = accept(h, undefined)
    expect(() => h.engine.reply({ purpose: 'result', ticketId: decision.ticketId!, text: 'Done' })).toThrowError(/not ready/)
    h.engine.report(decision.ticketId!, { state: 'ready', summary: 'ready' })
    expect(h.engine.reply({ purpose: 'result', ticketId: decision.ticketId!, text: 'Done' })).toMatchObject({ status: 'pending' })
    expect(h.outbox.filter(message => message.kind === 'reply')).toEqual([{ id: key('reply', decision.ticketId!, 'Done'),
      channel: trigger('1').channel, text: 'Done', kind: 'reply', ticketId: decision.ticketId }])
  })

  it('keeps a group result on the primary source conversation even when it names an authorized follow-up trigger', () => {
    const h = harness()
    const decision = accept(h, [target('web'), target('proto')])
    const [webId, protoId] = idsOf(decision)
    const followUp = trigger('2', { threads: [{ source: 'chat', id: 't2' }], channel: { source: 'chat', thread: 't2', address: { message: '2' } } })
    h.engine.receive(followUp); h.pump(); h.engine.attach(webId, '2'); h.settle()
    h.engine.report(webId, { state: 'ready', summary: 'Web ready', answers: '2' })
    h.engine.report(protoId, { state: 'ready', summary: 'Proto ready' })
    expect(h.engine.reply({ purpose: 'result', ticketId: webId, triggerId: '2', text: 'All done' })).toMatchObject({ status: 'pending' })
    expect(h.outbox.filter(message => message.kind === 'reply').at(-1)).toMatchObject({ channel: trigger('1').channel, text: 'All done' })
    // A group result never redirects or consumes a worker's follow-up permission.
    expect(h.repo.tickets.get(webId)!.answers).toEqual(['2'])
  })
})
