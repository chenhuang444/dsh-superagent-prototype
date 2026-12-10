/** Executor model tiers: settings, the accept that names one, the worker Session it seeds, and where people see it. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { policySection } from '../src/app/prompts.ts'
import { key } from '../src/core/index.ts'
import { ExecutorConfigSchema } from '../src/policy.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

const UI = { name: 'ui', hint: 'UI-heavy work', model: { provider: 'anthropic', model: 'opus', reasoningEffort: 'high' } }
async function saveTiers(tiers: unknown[]) {
  const executor = h.runtime.store.settings().executor
  await h.runtime.settings.save('executor', { ...executor, tiers }, h.runtime.store.blockRevision('executor'), 'panel')
}
/** The models `sessionId`'s Session was seeded with, which its first request uses. */
const selections = (sessionId: string) => vi.mocked((h.agents.get(sessionId) as unknown as { model: { select: (value: unknown) => void } })
  .model.select).mock.calls.map(([value]) => value)
const accept = (triggerId: string, extra: Record<string, unknown> = {}) => h.route({ kind: 'accept', trigger_id: triggerId, title: 'Redo the page',
  worktree_name: 'redo-page', acknowledgement: '收到，重做页面。', ...extra })

it('rejects duplicate or malformed tier names and defaults to no tiers', () => {
  expect(ExecutorConfigSchema.parse({}).tiers).toEqual([])
  expect(() => ExecutorConfigSchema.parse({ tiers: [UI, UI] })).toThrow('Duplicate tier names')
  expect(() => ExecutorConfigSchema.parse({ tiers: [{ ...UI, name: 'UI Heavy' }] })).toThrow()
  expect(ExecutorConfigSchema.parse({ tiers: [{ name: 'ui', model: UI.model }] }).tiers).toEqual([{ name: 'ui', hint: '', model: UI.model }])
})

it('lists the tiers in the main Session\'s Policy section only when some are configured', async () => {
  expect(policySection(h.runtime.store.settings()).text).not.toContain('Executor model tiers')
  await saveTiers([UI])
  expect(policySection(h.runtime.store.settings()).text).toContain('Executor model tiers.')
  expect(policySection(h.runtime.store.settings()).text).toContain('- ui: anthropic/opus. UI-heavy work')
})

it('refuses a tier model DSH cannot resolve', async () => {
  vi.mocked(h.ctx.llm.resolveCallConfig as never as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('unknown provider nowhere'))
  await expect(saveTiers([{ ...UI, model: { provider: 'nowhere', model: 'x' } }])).rejects.toMatchObject({ code: 'modelUnavailable' })
  expect(h.runtime.store.settings().executor.tiers).toEqual([])
})

it('starts the worker of an accept that names a tier on that tier\'s model, and says so in the acknowledgement and on the ticket', async () => {
  await saveTiers([UI])
  const trigger = feishu('1', '@bot 重做这个页面，用 ui 档')
  h.runtime.receive(trigger); await h.runtime.idle()
  const result = await accept(trigger.id, { executor_tier: 'ui' })
  await h.runtime.idle()
  const ticketId = (result.ticket as { ticket_id: string }).ticket_id
  const ticket = h.runtime.store.tickets.get(ticketId)!
  expect(ticket.execution?.tier).toEqual({ name: 'ui', provider: 'anthropic', model: 'opus', reasoningEffort: 'high' })
  expect(selections(`worker-${ticketId}`)).toEqual([{ provider: 'anthropic', model: 'opus', reasoningEffort: 'high' }])
  expect(h.runtime.store.receipts.get(key('ack', trigger.id))?.text).toBe('收到，重做页面。 [ui · anthropic/opus (high)]')
  expect(result.ticket).toMatchObject({ executor_tier: 'ui · anthropic/opus (high)' })
  // A later edit of the tier leaves the ticket on the model it was accepted with.
  await saveTiers([{ ...UI, model: { provider: 'anthropic', model: 'sonnet' } }])
  expect(h.runtime.store.tickets.get(ticketId)!.execution?.tier?.model).toBe('opus')
})

it('starts the worker of an accept without a tier on the Executor model, and refuses a tier that is not configured', async () => {
  await saveTiers([UI])
  const plain = feishu('1', '@bot 修一下按钮'), unknown = feishu('2', '@bot 用 max 档修')
  h.runtime.receive(plain); h.runtime.receive(unknown); await h.runtime.idle()
  const result = await accept(plain.id)
  await h.runtime.idle()
  const ticket = h.runtime.store.tickets.get((result.ticket as { ticket_id: string }).ticket_id)!
  expect(ticket.execution).not.toHaveProperty('tier')
  expect(selections(`worker-${ticket.id}`)).toEqual([])
  expect(h.runtime.store.receipts.get(key('ack', plain.id))?.text).toBe('收到，重做页面。')
  await expect(accept(unknown.id, { executor_tier: 'max', worktree_name: 'max-fix' })).rejects.toThrow('executor_tier max is not configured; the tiers are ui')
})

it('switches a ticket\'s worker to the tier a person on the list asks for on its thread, and back to the default', async () => {
  await saveTiers([UI])
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 看一下这个问题'))
  expect(h.tools.get(sessionId)!.has('orchestrator_model_switch')).toBe(true)
  const stored = () => h.runtime.store.tickets.get(ticket.id)!
  const ask = feishu('2', '这个比较复杂，换 ui 档深入分析', { mentions: [], root_id: 'om_1' })
  h.runtime.receive(ask); await h.runtime.idle()
  expect(await h.runTool(sessionId, 'orchestrator_model_switch', { trigger_id: ask.id, tier: 'ui' }))
    .toEqual({ switched: true, tier: 'ui · anthropic/opus (high)' })
  expect(stored().execution?.tier).toEqual({ name: 'ui', provider: 'anthropic', model: 'opus', reasoningEffort: 'high' })
  expect(selections(sessionId).at(-1)).toEqual({ provider: 'anthropic', model: 'opus', reasoningEffort: 'high' })
  // The same tier again changes nothing; an unknown tier and a message that did not ask are refused.
  expect(await h.runTool(sessionId, 'orchestrator_model_switch', { trigger_id: ask.id, tier: 'ui' })).toMatchObject({ switched: false })
  await expect(h.runTool(sessionId, 'orchestrator_model_switch', { trigger_id: ask.id, tier: 'max' })).rejects.toThrow('Tier max is not configured; the tiers are ui and default')
  await expect(h.runTool(sessionId, 'orchestrator_model_switch', { trigger_id: 'nope', tier: 'ui' })).rejects.toThrow('allowed list')
  const back = await h.runTool(sessionId, 'orchestrator_model_switch', { trigger_id: ask.id, tier: 'default' })
  expect(back).toMatchObject({ switched: true, tier: 'default' })
  expect(stored().execution).not.toHaveProperty('tier')
})

it('refuses a model switch asked by someone off the allowed list, or by a message that did not reach the ticket', async () => {
  await saveTiers([UI])
  const { sessionId } = await h.acceptedTicket(feishu('1', '@bot 看一下这个问题'))
  const guest = feishu('2', '换 ui 档', { mentions: [], root_id: 'om_1', sender_id: 'ou_guest' })
  const elsewhere = feishu('3', '@bot 换 ui 档')
  h.runtime.receive(guest); h.runtime.receive(elsewhere); await h.runtime.idle()
  await expect(h.runTool(sessionId, 'orchestrator_model_switch', { trigger_id: guest.id, tier: 'ui' })).rejects.toThrow('allowed list')
  await expect(h.runTool(sessionId, 'orchestrator_model_switch', { trigger_id: elsewhere.id, tier: 'ui' })).rejects.toThrow('asked for it')
  expect(selections(sessionId)).toEqual([])
})

it('tells a worker the tiers it may switch to only when some are configured', async () => {
  const { workerTierLines } = await import('../src/app/prompts.ts')
  const ticket = { execution: { name: 'x', directory: '/x', assignment: '' } }
  expect(workerTierLines(h.runtime.store.settings(), ticket)).toBe('')
  await saveTiers([UI])
  const text = workerTierLines(h.runtime.store.settings(), ticket)
  expect(text).toContain('This ticket runs on the default Executor model.')
  expect(text).toContain('orchestrator_model_switch')
  expect(text).toContain('- ui: anthropic/opus. UI-heavy work')
  expect(workerTierLines(h.runtime.store.settings(), { execution: { ...ticket.execution, tier: { name: 'ui', provider: 'anthropic', model: 'opus' } } }))
    .toContain('runs on the ui tier')
})
