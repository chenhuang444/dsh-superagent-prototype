import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { repoOf } from '../src/deployment.ts'
import { gerritForge } from '../src/forge/gerrit.ts'
import { forgeOf } from '../src/forge/index.ts'
import { reviewOf } from '../src/forge/review.ts'
import { KV } from '../src/kv.ts'
import { changeEndNotices, changeOf, changesOf, claimChange, observeChange, readChange, readComments, type ChangeRef } from '../src/sources/gerrit-change.ts'
import { changeMessageTrigger, changeRef, ChangeSchema, gerritThreadKey, type Change } from '../src/sources/gerrit-trigger.ts'
import { AGENT, ALICE, CHANGE_URL, change, commentsOf, comment, execution, gerritApi, gerritHost, GERRIT_URL, message, testGerritDeployment,
  testMixedGerritDeployment, testMultiRepoGerritDeployment, ticket, webChange } from './fixtures/gerrit.ts'

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-09-10T00:00:00Z') }) })
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })
const parsed = (value: unknown): Change => ChangeSchema.parse(value)
const MAIN = { id: 'main', project: 'acme/widgets' }
const WEB = { id: 'web', project: 'acme/web' }
const sourceTrigger = (number: number, repo: { id: string; project: string } = MAIN, fields: Record<string, unknown> = {}) =>
  changeMessageTrigger(message(`m${number}`, ALICE, '@agent-bot please fix', fields), changeRef(repo, number, GERRIT_URL), AGENT)!

it('reads a change with its messages and options, and its inline comments by path, scoping to the ticket repository', async () => {
  const h = gerritHost({}, { deployment: testMultiRepoGerritDeployment() })
  const api = gerritApi({
    'changes/acme%2Fwidgets~12': change(12, { topic: 'fix-margin', messages: [message('m1', ALICE, 'hello')] }),
    'changes/acme%2Fwidgets~12/comments': commentsOf('src/render.ts', [comment('c1', ALICE, 'nit')]),
    'changes/acme%2Fweb~7': webChange(7, { messages: [message('m2', ALICE, 'web')] }),
    'changes/acme%2Fweb~7/comments': {},
  })
  const main = repoOf(h.deployment)
  const read = await readChange(h.ctx, main, 12)
  expect(api.reads()[0]).toBe('changes/acme%2Fwidgets~12?o=MESSAGES&o=DETAILED_ACCOUNTS&o=CURRENT_REVISION&o=DETAILED_LABELS')
  expect(read).toMatchObject({ _number: 12, project: 'acme/widgets', topic: 'fix-margin', messages: [{ id: 'm1', message: 'hello' }] })
  const comments = await readComments(h.ctx, main, 12)
  expect(api.reads()[1]).toBe('changes/acme%2Fwidgets~12/comments')
  expect(comments).toEqual({ 'src/render.ts': [expect.objectContaining({ id: 'c1', message: 'nit', path: 'src/render.ts' })] })
  const web = await readChange(h.ctx, repoOf(h.deployment, 'web'), 7)
  expect(web.project).toBe('acme/web')
  expect(api.reads()[2]).toBe('changes/acme%2Fweb~7?o=MESSAGES&o=DETAILED_ACCOUNTS&o=CURRENT_REVISION&o=DETAILED_LABELS')
  h.store.close()
})

it('lists the changes a ticket follows and names the open one, else the last one', () => {
  const t = ticket('t1', { follows: [{ thread: 'gerrit:12', own: false }, { thread: 'gerrit:web:7', own: true },
    { thread: 'gitlab:mr:3', own: false }, { thread: 'gerrit:9', own: true, closed: { at: '2026-09-02T00:00:00.000Z', outcome: 'closed' } }] })
  expect(changesOf(t)).toEqual([{ repoId: 'main', changeNumber: 12, thread: 'gerrit:12' }, { repoId: 'web', changeNumber: 7, thread: 'gerrit:web:7' },
    { repoId: 'main', changeNumber: 9, thread: 'gerrit:9' }])
  expect(changesOf(t, true)).toEqual([{ repoId: 'main', changeNumber: 12, thread: 'gerrit:12' }, { repoId: 'web', changeNumber: 7, thread: 'gerrit:web:7' }])
  expect(changeOf(t)).toBe(7)
  expect(changeOf(ticket('t2', { follows: [{ thread: 'gerrit:12', own: false }, { thread: 'gerrit:9', own: false, closed: { at: '2026-09-02T00:00:00.000Z', outcome: 'closed' } }] }))).toBe(12)
  expect(changeOf(ticket('t3'))).toBeUndefined()
  expect(changeOf(ticket('t4', { follows: [{ thread: 'gerrit:9', own: false, closed: { at: '2026-09-02T00:00:00.000Z', outcome: 'closed' } }] }))).toBe(9)
})

describe('claimChange', () => {
  it('binds a ticket\'s source change as followed (not owned), writing Thread metadata and keeping one change per ticket', () => {
    const h = gerritHost()
    const source = sourceTrigger(12)
    h.store.triggers.save(source)
    h.store.tickets.save(ticket('t1', { execution: execution('fix-1'), origin: { triggerId: source.id, triggerIds: [source.id] } }))
    expect(claimChange(h.ctx, 't1', parsed(change(12)))).toBeUndefined()
    expect(h.store.tickets.get('t1')!.follows).toEqual([{ thread: 'gerrit:12', own: false }])
    expect(h.store.threads.get('gerrit:12')).toMatchObject({ subscriptions: ['t1'],
      meta: { number: 12, project: 'acme/widgets', repoId: 'main', url: CHANGE_URL, changeId: `I${String(12).padStart(40, '0')}` } })
    // The same change again is fine and changes nothing; another change of the repository is refused.
    expect(claimChange(h.ctx, 't1', parsed(change(12)))).toBeUndefined()
    expect(claimChange(h.ctx, 't1', parsed(change(13)))).toContain('does not belong to this ticket')
    h.store.close()
  })
  it('refuses an unrelated change, a context ticket, an ended ticket and another active ticket\'s change', () => {
    const h = gerritHost()
    const source = sourceTrigger(12)
    h.store.triggers.save(source)
    h.store.tickets.save(ticket('t1', { execution: execution('fix-1'), origin: { triggerId: source.id, triggerIds: [source.id] } }))
    h.store.tickets.save(ticket('ended', { execution: execution('old'), ended: { at: '2026-09-02T00:00:00.000Z', by: 'executor', outcome: 'merged' } }))
    h.store.tickets.save(ticket('ctx', { execution: execution('read', { role: 'context' }) }))
    h.store.tickets.save(ticket('t2', { execution: execution('fix-2') }))
    expect(claimChange(h.ctx, 'ended', parsed(change(12)))).toBe('Ticket ended because its change was merged or abandoned')
    expect(claimChange(h.ctx, 'ctx', parsed(change(12)))).toBe('A context-repository ticket reads main and binds no review')
    expect(claimChange(h.ctx, 't2', parsed(change(12)))).toContain('Change does not belong to this ticket')
    expect(claimChange(h.ctx, 't2', parsed(change(12, { project: 'acme/other' })))).toContain('acme/other')
    expect(claimChange(h.ctx, 't2', parsed(change(12)))).toContain('omit change_number')
    h.store.tickets.save(ticket('t3', { execution: execution('fix-3') }))
    expect(claimChange(h.ctx, 't3', parsed(change(12, { project: 'acme/other' })))).toContain('does not belong')
    // t1 claims 12; then t2 may not.
    expect(claimChange(h.ctx, 't1', parsed(change(12)))).toBeUndefined()
    h.store.triggers.save({ ...source, id: 'other-trigger', meta: { ...source.meta, changeNumber: 12, repoId: 'main' } })
    h.store.tickets.save(ticket('t4', { execution: execution('fix-4'), origin: { triggerId: 'other-trigger', triggerIds: [] } }))
    expect(claimChange(h.ctx, 't4', parsed(change(12)))).toBe('Change already belongs to another active ticket')
    // A ticket already following a change does not take another one, even its own uploaded change.
    h.store.set(KV.gerrit.upload('t1', 'main'), { ticketId: 't1', repoId: 'main', project: 'acme/widgets', change: 40, changeId: `I${'4'.repeat(40)}`, at: '2026-09-09T00:00:00Z', url: `${GERRIT_URL}/c/acme/widgets/+/40` })
    expect(claimChange(h.ctx, 't1', parsed(change(40, { change_id: `I${'4'.repeat(40)}` })))).toContain('already follows change !12')
    h.store.close()
  })
  it('binds a change the host uploaded for the ticket as owned, matching change number, Change-Id and project', () => {
    const h = gerritHost()
    h.store.tickets.save(ticket('t1', { execution: execution('fix-1') }))
    const changeId = `I${'4'.repeat(40)}`
    const record = { ticketId: 't1', repoId: 'main', project: 'acme/widgets', change: 40, changeId, at: '2026-09-09T00:00:00Z', url: `${GERRIT_URL}/c/acme/widgets/+/40` }
    // Without the upload record the change is not the ticket's.
    expect(claimChange(h.ctx, 't1', parsed(change(40, { change_id: changeId })))).toContain('Change does not belong to this ticket')
    h.store.set(KV.gerrit.upload('t1', 'main'), record)
    // A different Change-Id, project or number does not match the record.
    expect(claimChange(h.ctx, 't1', parsed(change(40, { change_id: `I${'5'.repeat(40)}` })))).toContain('does not belong')
    expect(claimChange(h.ctx, 't1', parsed(change(40, { change_id: changeId, project: 'acme/web' })))).toContain('does not belong')
    expect(claimChange(h.ctx, 't1', parsed(change(41, { change_id: changeId })))).toContain('does not belong')
    expect(claimChange(h.ctx, 't1', parsed(change(40, { change_id: changeId })))).toBeUndefined()
    expect(h.store.tickets.get('t1')!.follows).toEqual([{ thread: 'gerrit:40', own: true }])
    expect(h.store.threads.get('gerrit:40')!.meta).toMatchObject({ number: 40, project: 'acme/widgets', changeId })
    h.store.close()
  })
  it('does not bind a change that already merged or was abandoned, but validates it first', () => {
    const h = gerritHost()
    const source = sourceTrigger(12)
    h.store.triggers.save(source)
    h.store.tickets.save(ticket('t1', { execution: execution('fix-1'), origin: { triggerId: source.id, triggerIds: [source.id] } }))
    expect(claimChange(h.ctx, 't1', parsed(change(12, { status: 'MERGED' })))).toBeUndefined()
    expect(h.store.tickets.get('t1')).not.toHaveProperty('follows')
    expect(claimChange(h.ctx, 't1', parsed(change(12, { status: 'ABANDONED' })))).toBeUndefined()
    expect(h.store.tickets.get('t1')).not.toHaveProperty('follows')
    // An unrelated than-change is still refused even if it ended.
    h.store.tickets.save(ticket('t2', { execution: execution('fix-2') }))
    expect(claimChange(h.ctx, 't2', parsed(change(13, { status: 'MERGED' })))).toContain('does not belong')
    h.store.close()
  })
  it('binds by repository: companion changes and a secondary Gerrit connection\'s `gerrit` repository never collide with the main one', () => {
    const h = gerritHost({}, { deployment: testMultiRepoGerritDeployment() })
    const webSource = sourceTrigger(7, WEB)
    h.store.triggers.save(webSource)
    h.store.tickets.save(ticket('w1', { execution: execution('fix-web', { repoId: 'web' }), origin: { triggerId: webSource.id, triggerIds: [webSource.id] } }))
    h.store.tickets.save(ticket('m1', { execution: execution('fix-main'), origin: { triggerId: 'x', triggerIds: [] } }))
    // The main ticket may not claim the companion's change, even though its project is a Gerrit project.
    expect(claimChange(h.ctx, 'm1', parsed(webChange(7)))).toContain('not this project')
    expect(claimChange(h.ctx, 'w1', parsed(change(7)))).toContain('acme/web')
    expect(claimChange(h.ctx, 'w1', parsed(webChange(7)))).toBeUndefined()
    expect(h.store.tickets.get('w1')!.follows).toEqual([{ thread: 'gerrit:web:7', own: false }])
    expect(h.store.threads.get('gerrit:web:7')!.meta).toMatchObject({ number: 7, project: 'acme/web', repoId: 'web', url: 'https://gerrit.example.com/c/acme/web/+/7' })
    h.store.close()

    const mixed = gerritHost({}, { deployment: testMixedGerritDeployment() })
    const gerritSource = changeMessageTrigger(message('m1', ALICE, '@agent-bot fix'), changeRef({ id: 'gerrit', project: 'acme/gerrit-app' }, 12, GERRIT_URL), AGENT)!
    mixed.store.triggers.save(gerritSource)
    mixed.store.tickets.save(ticket('g1', { execution: execution('fix-gerrit', { repoId: 'gerrit' }), origin: { triggerId: gerritSource.id, triggerIds: [gerritSource.id] } }))
    mixed.store.tickets.save(ticket('gl1', { execution: execution('fix-gitlab') }))
    // A GitLab ticket (repo main) is not a Gerrit repository and cannot claim a Gerrit change.
    expect(claimChange(mixed.ctx, 'gl1', parsed(change(12, { project: 'acme/gerrit-app' })))).toContain('is not a Gerrit repository')
    expect(claimChange(mixed.ctx, 'g1', parsed(change(12, { project: 'acme/gerrit-app' })))).toBeUndefined()
    expect(mixed.store.tickets.get('g1')!.follows).toEqual([{ thread: 'gerrit:gerrit:12', own: false }])
    expect(changesOf(mixed.store.tickets.get('g1')!)).toEqual([{ repoId: 'gerrit', changeNumber: 12, thread: 'gerrit:gerrit:12' }])
    expect(mixed.store.threads.get('gerrit:gerrit:12')!.meta).toMatchObject({ number: 12, project: 'acme/gerrit-app', repoId: 'gerrit' })
    mixed.store.close()
  })
  it('accepts an upload record whose repository matches the ticket repository only', () => {
    const h = gerritHost({}, { deployment: testMultiRepoGerritDeployment() })
    h.store.tickets.save(ticket('t1', { execution: execution('fix-web', { repoId: 'web' }) }))
    const changeId = `I${'7'.repeat(40)}`
    // A record stored under the main repository does not make the web ticket own a web change.
    h.store.set(KV.gerrit.upload('t1', 'main'), { ticketId: 't1', repoId: 'main', project: 'acme/web', change: 7, changeId, at: '2026-09-09T00:00:00Z', url: '' })
    expect(claimChange(h.ctx, 't1', parsed(webChange(7, { change_id: changeId })))).toContain('does not belong')
    h.store.set(KV.gerrit.upload('t1', 'web'), { ticketId: 't1', repoId: 'web', project: 'acme/web', change: 7, changeId, at: '2026-09-09T00:00:00Z', url: '' })
    expect(claimChange(h.ctx, 't1', parsed(webChange(7, { change_id: changeId })))).toBeUndefined()
    expect(h.store.tickets.get('t1')!.follows).toEqual([{ thread: 'gerrit:web:7', own: true }])
    h.store.close()
  })
})

describe('observeChange and end notices', () => {
  const channel = { source: 'feishu', thread: 'feishu:oc_1', address: { chatId: 'oc_1' } }
  it('publishes the change label, page and fact, and ends a following ticket when it merges or is abandoned', () => {
    const h = gerritHost()
    h.store.threads.save({ key: 'gerrit:12', ref: { source: 'gerrit', id: '12' }, createdAt: '2026-09-01T00:00:00Z', subscriptions: [], correlated: [], pending: [], meta: {} })
    h.store.tickets.save(ticket('t1', { execution: execution('fix-1'), follows: [{ thread: 'gerrit:12', own: true }] }))
    expect(observeChange(h.ctx, parsed(change(12)), 'main')).toBe(false)
    expect(h.store.threads.get('gerrit:12')!.meta).toMatchObject({ label: '!12 Fix the margin', url: CHANGE_URL,
      number: 12, project: 'acme/widgets', repoId: 'main', title: 'Fix the margin', facts: { change: { value: '!12' } } })
    expect(h.store.tickets.get('t1')).not.toHaveProperty('ended')
    // A merged change closes the follow with Gerrit's submission time and ends the ticket.
    expect(observeChange(h.ctx, parsed(change(12, { status: 'MERGED', submitted: '2026-09-09 01:02:03.000000000' })), 'main')).toBe(true)
    expect(h.store.tickets.get('t1')).toMatchObject({ follows: [{ thread: 'gerrit:12', own: true, closed: { at: '2026-09-09T01:02:03.000Z', outcome: 'merged' } }],
      ended: { outcome: 'merged', at: '2026-09-09T01:02:03.000Z' } })
    h.store.close()
  })
  it('closes an abandoned change as closed, reopens a follow when the change is restored, and ignores other repositories', () => {
    const h = gerritHost({}, { deployment: testMultiRepoGerritDeployment() })
    h.store.tickets.save(ticket('t1', { execution: execution('fix-1'), follows: [{ thread: 'gerrit:12', own: false }] }))
    expect(observeChange(h.ctx, parsed(change(12, { status: 'ABANDONED', updated: '2026-09-09 02:00:00.000000000' })), 'main')).toBe(true)
    expect(h.store.tickets.get('t1')).toMatchObject({ ended: { outcome: 'closed', at: '2026-09-09T02:00:00.000Z' } })
    // A restored change reopens the follow of an open ticket that still follows it.
    h.store.tickets.save(ticket('t2', { execution: execution('fix-2'), follows: [{ thread: 'gerrit:12', own: true, closed: { at: '2026-09-09T02:00:00.000Z', outcome: 'closed' } }] }))
    expect(observeChange(h.ctx, parsed(change(12)), 'main')).toBe(false)
    expect(h.store.tickets.get('t2')!.follows).toEqual([{ thread: 'gerrit:12', own: true }])
    // A change of the companion repository does not touch a main follow with the same number.
    h.store.threads.save({ key: 'gerrit:web:12', ref: { source: 'gerrit', id: 'web:12' }, createdAt: '2026-09-01T00:00:00Z', subscriptions: [], correlated: [], pending: [], meta: {} })
    h.store.tickets.save(ticket('m1', { execution: execution('fix-main'), follows: [{ thread: 'gerrit:12', own: true }] }))
    expect(observeChange(h.ctx, parsed(webChange(12, { status: 'MERGED' })), 'web')).toBe(true)
    expect(h.store.tickets.get('m1')).not.toHaveProperty('ended')
    expect(h.store.threads.get('gerrit:web:12')!.meta).toMatchObject({ label: 'web!12 Fix the margin', facts: { change: { value: 'web!12' } } })
    h.store.close()
  })
  it('announces a merged or abandoned change to the ticket\'s other conversations, never to Gerrit, in the request\'s language', () => {
    const h = gerritHost()
    h.store.tickets.save(ticket('t1', { execution: execution('fix-1'), channels: [channel, { source: 'gerrit', thread: 'gerrit:12', address: { kind: 'change', number: '12', project: 'acme/widgets' } }],
      follows: [{ thread: 'gerrit:12', own: true }] }))
    observeChange(h.ctx, parsed(change(12, { status: 'MERGED', submitted: '2026-09-09 01:02:03.000000000' })), 'main')
    const merged = h.store.tickets.get('t1')!
    const zh = changeEndNotices(merged, '把间距改成 8px', h.deployment)
    expect(zh).toEqual([expect.objectContaining({ kind: 'notice', channel, text: `[!12](${CHANGE_URL}) 已合并。`, ticketId: 't1' })])
    expect(changeEndNotices(merged, '把间距改成 8px', h.deployment).map(notice => notice.id)).toEqual(zh.map(notice => notice.id))
    expect(changeEndNotices(merged, 'set the gap to 8px', h.deployment)).toEqual([expect.objectContaining({ text: `[!12](${CHANGE_URL}) has merged.` })])
    // Abandoned changes read as closed without merging.
    h.store.tickets.save(ticket('t2', { execution: execution('fix-2'), channels: [channel], follows: [{ thread: 'gerrit:12', own: true }] }))
    observeChange(h.ctx, parsed(change(12, { status: 'ABANDONED', updated: '2026-09-09 03:00:00.000000000' })), 'main')
    expect(changeEndNotices(h.store.tickets.get('t2')!, '修一下标题', h.deployment)).toEqual([expect.objectContaining({ text: `[!12](${CHANGE_URL}) 已关闭，未合并。` })])
    expect(changeEndNotices(h.store.tickets.get('t2')!, 'fix it', h.deployment)).toEqual([expect.objectContaining({ text: `[!12](${CHANGE_URL}) was closed without merging.` })])
    // A context ticket binds no review and gets no notice; a deployment without Gerrit sends none.
    expect(changeEndNotices(ticket('ctx', { execution: execution('ctx', { role: 'context' }), ended: { at: '2026-09-02T00:00:00.000Z', by: 'executor', outcome: 'merged' } }), 'x', h.deployment)).toEqual([])
    expect(changeEndNotices(merged, 'x', { repository: 'acme/widgets' })).toEqual([])
    h.store.close()
  })
  it('names a companion repository\'s change with its repository id and page', () => {
    const h = gerritHost({}, { deployment: testMultiRepoGerritDeployment() })
    h.store.tickets.save(ticket('w1', { execution: execution('fix-web', { repoId: 'web' }), channels: [channel], follows: [{ thread: 'gerrit:web:7', own: true }] }))
    observeChange(h.ctx, parsed(webChange(7, { status: 'MERGED', submitted: '2026-09-09 01:00:00.000000000' })), 'web')
    expect(changeEndNotices(h.store.tickets.get('w1')!, 'fix it', h.deployment))
      .toEqual([expect.objectContaining({ text: '[web!7](https://gerrit.example.com/c/acme/web/+/7) has merged.' })])
    h.store.close()
  })
})

it('exposes the change review through the Gerrit forge and the shared review card key', async () => {
  const h = gerritHost()
  const api = gerritApi({ 'changes/acme%2Fwidgets~12': change(12) })
  const source = sourceTrigger(12)
  h.store.triggers.save(source)
  h.store.tickets.save(ticket('t1', { execution: execution('fix-1'), channels: [{ source: 'feishu', thread: 'feishu:oc_1', address: { chatId: 'oc_1' } }],
    origin: { triggerId: source.id, triggerIds: [source.id] } }))
  const forge = forgeOf('gerrit')
  expect(forge).toBe(gerritForge)
  expect(forge.review.param.name).toBe('change_number')
  expect(forge.review.param.describe({ kind: 'gerrit', login: 'agent-bot', email: '', repository: '', web: '' })).toContain('agent-bot')
  const signal = new AbortController().signal
  const changeRead = await forge.review.read(h.ctx, repoOf(h.deployment), 12, signal)
  expect(changeRead).toMatchObject({ _number: 12, project: 'acme/widgets' })
  expect(api.reads()[0]).toBe('changes/acme%2Fwidgets~12?o=MESSAGES&o=DETAILED_ACCOUNTS&o=CURRENT_REVISION&o=DETAILED_LABELS')
  expect(forge.review.claim(h.ctx, 't1', changeRead)).toBeUndefined()
  const bound = h.store.tickets.get('t1')!
  expect(forge.review.of(bound)).toBe(12)
  expect(reviewOf(bound)).toEqual({ change_number: 12 })
  // A ticket that only followed its source change ends when that change merges, and its other conversations get the notice.
  observeChange(h.ctx, parsed(change(12, { status: 'MERGED', submitted: '2026-09-09 01:00:00.000000000' })), 'main')
  const ended = h.store.tickets.get('t1')!
  expect(ended).toMatchObject({ ended: { outcome: 'merged', at: '2026-09-09T01:00:00.000Z' } })
  expect(forge.review.endNotices(ended, 'fix it', h.deployment)).toEqual([expect.objectContaining({ text: `[!12](${CHANGE_URL}) has merged.` })])
  h.store.close()
})

it('keeps the review parameter independent of other forges\' Threads on the same ticket', () => {
  expect(reviewOf(ticket('t', { follows: [{ thread: 'gitlab:mr:4', own: true }] }))).toEqual({ mr_number: 4 })
  expect(reviewOf(ticket('t', { follows: [{ thread: 'gerrit:12', own: true }] }))).toEqual({ change_number: 12 })
  expect(reviewOf(ticket('t'))).toEqual({})
  const refs: ChangeRef[] = changesOf(ticket('t', { follows: [{ thread: 'gerrit:gerrit:3', own: false }] }))
  expect(refs).toEqual([{ repoId: 'gerrit', changeNumber: 3, thread: 'gerrit:gerrit:3' }])
  expect(gerritThreadKey('gerrit', 3)).toBe('gerrit:gerrit:3')
})
