import { AGENT } from './fixtures/gitlab-identity.ts'
import { afterEach, expect, it, vi } from 'vitest'
import { reviewOf } from '../src/forge/review.ts'
import { feishuTrigger } from '../src/sources/feishu.ts'
import { agentMr as isAgentMr, claimMr, mrEndNotices, mrOf, MrSchema, observeMr, type Mr } from '../src/sources/gitlab-mr.ts'
import { markerOf } from '../src/sources/gitlab-identity.ts'
import { itemTrigger } from '../src/sources/gitlab-trigger.ts'
import { testGitlab, testLegacyGitlab, testMultiGitlabDeployment, testMultiRepoDeployment } from './fixtures/deployment.ts'
import { agentMr, agentWebMr, execution, gitlabHost, glab, mr, ticket, WEB, WEB_REPO, webMr } from './fixtures/gitlab.ts'

afterEach(() => vi.restoreAllMocks())
const parsed = (value: unknown): Mr => MrSchema.parse(value)
const ended = (iid: number, at: string, merged = true) => parsed(agentMr(iid, 'agent/x', merged ? { state: 'merged', merged_at: at } : { state: 'closed', closed_at: at }))

it('lets a ticket follow its source MR or the agent\'s MR of the project from its branch, and refuses others', () => {
  const h = gitlabHost()
  const source = itemTrigger(parsed(mr(30)), true, AGENT)
  h.store.triggers.save(source)
  h.store.tickets.save(ticket('t1', { execution: execution('fix-1'), origin: { triggerId: source.id, triggerIds: [source.id] } }))
  h.store.tickets.save(ticket('t2', { execution: execution('other-2'), follows: [{ thread: 'gitlab:mr:41', own: true }] }))
  expect(claimMr(h.ctx, 't1', parsed(agentMr(40, 'agent/fix-1', { source_project_id: 99 })))).toContain('MR does not belong to this ticket')
  expect(claimMr(h.ctx, 't1', parsed(mr(31, { source_branch: 'agent/fix-1' })))).toContain('MR does not belong to this ticket')
  // An Issue with the source MR's iid is no MR.
  h.store.tickets.save(ticket('t3', { origin: { triggerId: 'x', triggerIds: [] } }))
  expect(claimMr(h.ctx, 't3', parsed(mr(30)))).toContain('omit mr_number')
  expect(claimMr(h.ctx, 't1', parsed(agentMr(41, 'agent/fix-1')))).toBe('MR already belongs to another active ticket')
  // An MR that is not open is not bound, and that is no refusal.
  expect(claimMr(h.ctx, 't1', parsed(agentMr(42, 'agent/fix-1', { state: 'merged' })))).toBeUndefined()
  expect(mrOf(h.store.tickets.get('t1')!)).toBeUndefined()
  expect(claimMr(h.ctx, 't1', parsed(mr(30)))).toBeUndefined()
  expect(claimMr(h.ctx, 't1', parsed(agentMr(43, 'agent/fix-1')))).toBeUndefined()
  expect(h.store.tickets.get('t1')!.follows).toEqual([{ thread: 'gitlab:mr:30', own: false }, { thread: 'gitlab:mr:43', own: true }])
  expect(mrOf(h.store.tickets.get('t1')!)).toBe(43)
  expect(h.store.threads.get('gitlab:mr:43')).toMatchObject({ subscriptions: ['t1'], meta: { iid: 43, isMr: true, mrAuthor: 'agent-bot' } })
  h.store.close()
})

it('binds the agent\'s open MR to the unique live ticket on its branch, notes auto-merge, and ends the ticket when it merges', async () => {
  const h = gitlabHost()
  const request = feishuTrigger({ message_id: 'om_1', chat_id: 'oc_1', chat_type: 'group', sender_id: 'ou_alice', sender_type: 'user',
    content: '@bot 修一下标题', create_time: '1', mentions: [{ id: 'ou_bot' }] }, 'ou_bot', 'cli_bot')!
  h.store.triggers.save(request)
  h.store.tickets.save(ticket('t1', { execution: execution('one'), origin: { triggerId: request.id, triggerIds: [request.id] },
    channels: [{ source: 'feishu', thread: 'feishu:oc_1', address: { chatId: 'oc_1', messageId: 'om_1' } },
      { source: 'gitlab', thread: 'gitlab:issue:3', address: { kind: 'issue', iid: '3' } }] }))
  expect(await observeMr(h.ctx, parsed(agentMr(9, 'agent/one', { merge_when_pipeline_succeeds: true })))).toBe(false)
  expect(mrOf(h.store.tickets.get('t1')!)).toBe(9)
  expect(h.store.threads.get('gitlab:mr:9')!.meta.facts).toMatchObject({ autoMerge: { value: { en: 'on' } } })
  // A ticket that follows an MR moves to another only by its Executor's report.
  await observeMr(h.ctx, parsed(agentMr(10, 'agent/one')))
  expect(mrOf(h.store.tickets.get('t1')!)).toBe(9)
  expect(await observeMr(h.ctx, ended(9, '2026-09-02T00:00:00Z'))).toBe(true)
  expect(h.store.tickets.get('t1')).toMatchObject({ ended: { outcome: 'merged', at: '2026-09-02T00:00:00.000Z' } })
  expect(h.store.threads.get('gitlab:mr:9')!.meta.facts).not.toHaveProperty('autoMerge')
  const deployment = h.deployment
  // The notice goes to the other conversations, in the request's language; GitLab shows the merge itself.
  const notices = mrEndNotices(h.store.tickets.get('t1')!, request.text, deployment)
  expect(notices).toEqual([expect.objectContaining({ kind: 'notice', channel: expect.objectContaining({ source: 'feishu' }),
    text: `[MR !9](${WEB}/-/merge_requests/9) 已合并。` })])
  expect(mrEndNotices(h.store.tickets.get('t1')!, request.text, deployment).map(notice => notice.id)).toEqual(notices.map(notice => notice.id))
  h.store.close()
})

it('keeps a ticket on its other open MR when one closes, and writes an English notice for a request without Han characters', async () => {
  const h = gitlabHost()
  h.store.tickets.save(ticket('t3', { execution: execution('fix-3'), channels: [{ source: 'feishu', thread: 'feishu:oc_1', address: { chatId: 'oc_1' } }] }))
  expect(claimMr(h.ctx, 't3', parsed(agentMr(21, 'agent/fix-3')))).toBeUndefined()
  expect(claimMr(h.ctx, 't3', parsed(agentMr(22, 'agent/fix-3')))).toBeUndefined()
  expect(await observeMr(h.ctx, ended(22, '2026-09-02T00:00:00Z', false))).toBe(true)
  expect(h.store.tickets.get('t3')).not.toHaveProperty('ended')
  expect(mrOf(h.store.tickets.get('t3')!)).toBe(21)
  expect(h.executor.stop).not.toHaveBeenCalled()
  expect(await observeMr(h.ctx, ended(21, '2026-09-03T00:00:00Z', false))).toBe(true)
  expect(h.store.tickets.get('t3')).toMatchObject({ ended: { outcome: 'closed' } })
  expect(mrEndNotices(h.store.tickets.get('t3')!, 'fix the title', h.deployment))
    .toEqual([expect.objectContaining({ text: `[MR !21](${WEB}/-/merge_requests/21) was closed without merging.` })])
  // An MR's end is kept on the tickets that follow it, so binding and closing write no key-value record.
  expect(h.store.keys('gitlab-')).toEqual([])
  expect(mrEndNotices(h.store.tickets.get('t3')!, 'x', { repository: 'acme/widgets' })).toEqual([])
  h.store.close()
})

it('follows an MR it opened again when it reopens', async () => {
  const h = gitlabHost()
  h.store.tickets.save(ticket('t5', { execution: execution('fix-5'),
    follows: [{ thread: 'gitlab:mr:21', own: true }, { thread: 'gitlab:mr:22', own: true, closed: { at: '2026-09-02T00:00:00.000Z', outcome: 'closed' } }] }))
  await observeMr(h.ctx, parsed(agentMr(22, 'agent/fix-5')))
  expect(h.store.tickets.get('t5')!.follows).toEqual([{ thread: 'gitlab:mr:21', own: true }, { thread: 'gitlab:mr:22', own: true }])
  h.store.close()
})

it('binds MRs by repository: a companion source MR, its agent MR and same iids or branch names never collide with the primary', async () => {
  const deployment = testMultiRepoDeployment()
  const h = gitlabHost({}, { deployment })
  const web = { id: 'web', project: 'acme/web' }
  const source = itemTrigger(parsed(webMr(7)), true, AGENT, web)
  h.store.triggers.save(source)
  h.store.tickets.save(ticket('w1', { execution: execution('fix-1', { repoId: 'web' }), origin: { triggerId: source.id, triggerIds: [source.id] } }))
  h.store.tickets.save(ticket('m1', { execution: execution('fix-1'), origin: { triggerId: 'x', triggerIds: [] } }))
  // A main ticket cannot claim the companion's source MR, even with the same iid and branch name.
  expect(claimMr(h.ctx, 'm1', parsed(webMr(7)))).toContain('MR does not belong to this ticket')
  // The web ticket claims its source MR in its own Thread; the same iid in the primary repository is another MR.
  h.store.tickets.save(ticket('m2', { execution: execution('other'), follows: [{ thread: 'gitlab:mr:7', own: true }] }))
  expect(claimMr(h.ctx, 'w1', parsed(webMr(7)))).toBeUndefined()
  expect(h.store.tickets.get('w1')!.follows).toEqual([{ thread: 'gitlab:web:mr:7', own: false }])
  // An agent web MR binds to the web ticket on its branch; the main ticket with the same branch name is no candidate.
  h.store.tickets.save(ticket('w2', { execution: execution('fix-2', { repoId: 'web' }) }))
  expect(await observeMr(h.ctx, parsed(agentWebMr(8, 'agent/fix-2')), 'web')).toBe(false)
  expect(h.store.tickets.get('w2')!.follows).toEqual([{ thread: 'gitlab:web:mr:8', own: true }])
  expect(mrOf(h.store.tickets.get('w2')!)).toBe(8)
  expect(h.store.tickets.get('m1')).not.toHaveProperty('follows')
  // The agent MR of the primary repository, even with the same iid and branch name, is neither the web ticket's nor bound to it.
  expect(claimMr(h.ctx, 'w2', parsed(agentMr(8, 'agent/fix-2')))).toContain('MR does not belong to this ticket')
  expect(await observeMr(h.ctx, parsed(agentMr(8, 'agent/fix-main')))).toBe(false)
  h.store.tickets.save(ticket('m4', { execution: execution('fix-main'), follows: [] }))
  expect(await observeMr(h.ctx, parsed(agentMr(8, 'agent/fix-main')))).toBe(false)
  expect(h.store.tickets.get('m4')!.follows).toEqual([{ thread: 'gitlab:mr:8', own: true }])
  expect(h.store.tickets.get('w2')!.follows).toEqual([{ thread: 'gitlab:web:mr:8', own: true }])
  expect(h.store.threads.get('gitlab:mr:8')!.subscriptions).toEqual(['m4'])
  expect(h.store.threads.get('gitlab:web:mr:8')!.subscriptions).toEqual(['w2'])
  // A web ticket that already follows one open MR is no candidate for another, and a web MR owned by one ticket is refused to another.
  expect(await observeMr(h.ctx, parsed(agentWebMr(10, 'agent/fix-2')), 'web')).toBe(false)
  expect(h.store.tickets.get('w2')!.follows).toEqual([{ thread: 'gitlab:web:mr:8', own: true }])
  h.store.tickets.save(ticket('w5', { execution: execution('fix-3', { repoId: 'web' }), origin: { triggerId: 'x', triggerIds: [] } }))
  expect(claimMr(h.ctx, 'w5', parsed(agentWebMr(8, 'agent/fix-3')))).toBe('MR already belongs to another active ticket')
  h.store.close()
})

it('ends a companion ticket when its MR closes, keeps other repositories untouched, and names <repo>!<iid> in its notice', async () => {
  const deployment = testMultiRepoDeployment()
  const h = gitlabHost({}, { deployment })
  const request = feishuTrigger({ message_id: 'om_1', chat_id: 'oc_1', chat_type: 'group', sender_id: 'ou_alice', sender_type: 'user',
    content: '@bot 修一下标题', create_time: '1', mentions: [{ id: 'ou_bot' }] }, 'ou_bot', 'cli_bot')!
  h.store.triggers.save(request)
  h.store.tickets.save(ticket('w1', { execution: execution('one', { repoId: 'web' }), origin: { triggerId: request.id, triggerIds: [request.id] },
    channels: [{ source: 'feishu', thread: 'feishu:oc_1', address: { chatId: 'oc_1', messageId: 'om_1' } },
      { source: 'gitlab', thread: 'gitlab:web:issue:3', address: { kind: 'issue', iid: '3', repo: 'web', project: 'acme/web' } }] }))
  // The primary ticket with the same branch, and a main MR with the same iid, stay untouched.
  h.store.tickets.save(ticket('m1', { execution: execution('one'), follows: [{ thread: 'gitlab:mr:9', own: true }] }))
  expect(await observeMr(h.ctx, parsed(agentWebMr(9, 'agent/one')), 'web')).toBe(false)
  expect(h.store.tickets.get('w1')!.follows).toEqual([{ thread: 'gitlab:web:mr:9', own: true }])
  expect(h.store.tickets.get('m1')!.follows).toEqual([{ thread: 'gitlab:mr:9', own: true }])
  expect(h.store.threads.get('gitlab:web:mr:9')).toMatchObject({ subscriptions: ['w1'], meta: { iid: 9, isMr: true, repoId: 'web', mrAuthor: 'agent-bot' } })
  expect(await observeMr(h.ctx, parsed(agentWebMr(9, 'agent/one', { state: 'merged', merged_at: '2026-09-02T00:00:00Z' })), 'web')).toBe(true)
  expect(h.store.tickets.get('w1')).toMatchObject({ ended: { outcome: 'merged', at: '2026-09-02T00:00:00.000Z' } })
  expect(h.store.tickets.get('m1')).not.toHaveProperty('ended')
  // The notice goes to the other conversations, names the companion repository and points at its project.
  const notices = mrEndNotices(h.store.tickets.get('w1')!, request.text, deployment)
  expect(notices).toEqual([expect.objectContaining({ kind: 'notice', channel: expect.objectContaining({ source: 'feishu' }),
    text: `[web!9](${WEB_REPO}/-/merge_requests/9) 已合并。` })])
  const english = mrEndNotices(h.store.tickets.get('w1')!, 'fix the margin', deployment)
  expect(english).toEqual([expect.objectContaining({ text: `[web!9](${WEB_REPO}/-/merge_requests/9) has merged.` })])
  // The notice id stays the same on retry, and differs from the primary repository's notice for the same iid and channel.
  expect(english.map(notice => notice.id)).toEqual(notices.map(notice => notice.id))
  const mainTicket = ticket('m9', { ended: { at: '2026-09-02T00:00:00.000Z', by: 'executor', outcome: 'merged' }, follows: [{ thread: 'gitlab:mr:9', own: true, closed: { at: '2026-09-02T00:00:00.000Z', outcome: 'merged' } }],
    channels: [{ source: 'feishu', thread: 'feishu:oc_1', address: { chatId: 'oc_1', messageId: 'om_1' } }] })
  const mainNotice = mrEndNotices(mainTicket, request.text, deployment)[0]!
  expect(mainNotice.text).toBe(`[MR !9](${WEB}/-/merge_requests/9) 已合并。`)
  expect(english[0]!.id).not.toBe(mainNotice.id)
  h.store.close()
})

it('parses companion MR threads for the ticket card and the review parameter', () => {
  const webTicket = ticket('w9', { execution: execution('fix', { repoId: 'web' }), follows: [{ thread: 'gitlab:web:mr:12', own: true }, { thread: 'gitlab:web:issue:4', own: false }] })
  expect(mrOf(webTicket)).toBe(12)
  expect(reviewOf(webTicket)).toEqual({ mr_number: 12 })
  // The primary repository's forms parse as before, and an Issue is no review.
  expect(reviewOf(ticket('t', { follows: [{ thread: 'gitlab:mr:30', own: true }] }))).toEqual({ mr_number: 30 })
  expect(reviewOf(ticket('t', { follows: [{ thread: 'gitlab:web:issue:4', own: false }] }))).toEqual({})
})

it('guards a personal companion MR in its own repository', async () => {
  const personal = testMultiRepoDeployment({ gitlab: testGitlab({ identity: 'personal', login: 'alice', workerCli: '/bin/false' }) })
  const h = gitlabHost({}, { deployment: personal })
  h.store.tickets.save(ticket('w1', { execution: execution('one', { repoId: 'web' }) }))
  const opened = webMr(30, { author: { id: 1, username: 'alice' }, source_branch: 'agent/one', description: 'pushed with -o', merge_when_pipeline_succeeds: true })
  const api = glab(h.commands, { '43 merge_requests/30': (flags: string[]) => flags.includes('PUT') ? {} : opened,
    '43 merge_requests/30/cancel_merge_when_pipeline_succeeds': {} })
  await observeMr(h.ctx, parsed(opened), 'web')
  expect(api.calls.map(call => call.project)).toEqual([43, 43])
  expect(api.calls.some(call => call.path === 'merge_requests/30/cancel_merge_when_pipeline_succeeds')).toBe(true)
  const put = api.calls.find(call => call.path === 'merge_requests/30' && call.flags.includes('PUT'))!
  expect(put.flags.find(flag => flag.startsWith('description='))).toBe(`description=**[superagent]**\n\npushed with -o\n\n<sub>— Posted by DSH superagent on behalf of alice. 👉 To reach alice's agent, write \`@${'\u200b'}alice agent:\`; mentioning @${'\u200b'}alice reaches the person.</sub>\n\n${markerOf('mr-30')}`)
  // The guard's re-signed description also uses the companion's project.
  expect(api.calls.every(call => call.project === 43)).toBe(true)
  h.store.close()
})

it('never binds a review to a context ticket: claim refuses it and auto-claim skips it', async () => {
  const deployment = testMultiRepoDeployment()
  const h = gitlabHost({}, { deployment })
  const web = { id: 'web', project: 'acme/web' }
  const source = itemTrigger(parsed(webMr(7)), true, AGENT, web)
  h.store.triggers.save(source)
  // Even the source MR of the request binds no context ticket.
  h.store.tickets.save(ticket('c1', { execution: execution('ctx-web', { repoId: 'web', role: 'context' }), origin: { triggerId: source.id, triggerIds: [source.id] } }))
  expect(claimMr(h.ctx, 'c1', parsed(webMr(7)))).toBe('A context-repository ticket reads web and binds no review')
  expect(h.store.tickets.get('c1')).not.toHaveProperty('follows')
  // Auto-claim skips context tickets even when repository and branch name match; a change ticket of the same branch still claims.
  h.store.tickets.save(ticket('c2', { execution: execution('fix-ctx', { repoId: 'web', role: 'context' }) }))
  expect(await observeMr(h.ctx, parsed(agentWebMr(31, 'agent/fix-ctx')), 'web')).toBe(false)
  expect(h.store.tickets.get('c2')).not.toHaveProperty('follows')
  expect(h.store.threads.get('gitlab:web:mr:31')).toBeUndefined()
  h.store.tickets.save(ticket('w3', { execution: execution('fix-ctx', { repoId: 'web' }) }))
  expect(await observeMr(h.ctx, parsed(agentWebMr(31, 'agent/fix-ctx')), 'web')).toBe(false)
  expect(h.store.tickets.get('w3')!.follows).toEqual([{ thread: 'gitlab:web:mr:31', own: true }])
  expect(h.store.tickets.get('c2')).not.toHaveProperty('follows')
  // A context ticket with an inconsistent closed follow produces no end notice.
  const stray = ticket('c3', { execution: execution('x', { repoId: 'web', role: 'context' }),
    ended: { at: '2026-09-02T00:00:00.000Z', by: 'executor', outcome: 'merged' },
    follows: [{ thread: 'gitlab:web:mr:7', own: true, closed: { at: '2026-09-02T00:00:00.000Z', outcome: 'merged' } }],
    channels: [{ source: 'feishu', thread: 'feishu:oc_1', address: { chatId: 'oc_1' } }] })
  expect(mrEndNotices(stray, 'fix', deployment)).toEqual([])
  h.store.close()
})


it('binds, guards and ends a ticket\'s MR on an additional GitLab server through that server\'s account and address', async () => {
  const multi = testMultiGitlabDeployment({ gitlab: testGitlab({ identity: 'personal', login: 'alice', workerCli: '/bin/false' }),
    legacy: testLegacyGitlab({ identity: 'dedicated', login: 'legacy-bot' }) })
  const h = gitlabHost({}, { deployment: multi })
  const old = 'https://gitlab.legacy.example.com/legacy/app'
  const legacyMr = (iid: number, fields: Record<string, unknown> = {}) =>
    mr(iid, { project_id: 101, source_project_id: 101, target_project_id: 101, web_url: `${old}/-/merge_requests/${iid}`, ...fields })
  const byLegacy = (iid: number, branch: string, fields: Record<string, unknown> = {}) =>
    legacyMr(iid, { author: { id: 9, username: 'legacy-bot' }, source_branch: branch, ...fields })
  h.store.tickets.save(ticket('t1', { execution: execution('legacy-one', { repoId: 'legacy' }),
    channels: [{ source: 'feishu', thread: 'feishu:oc_1', address: { chatId: 'oc_1' } }] }))
  // Only the legacy server's account owns an MR there; the primary server's `agent-bot` does not.
  expect(isAgentMr(parsed(legacyMr(9, { author: { id: 7, username: 'agent-bot' }, source_branch: 'agent/legacy-one' })), multi, [], 'legacy')).toBe(false)
  expect(await observeMr(h.ctx, parsed(byLegacy(9, 'agent/legacy-one')), 'legacy')).toBe(false)
  expect(h.store.tickets.get('t1')!.follows).toEqual([{ thread: 'gitlab:legacy:mr:9', own: true }])
  expect(await observeMr(h.ctx, parsed(byLegacy(9, 'agent/legacy-one', { state: 'merged', merged_at: '2026-09-02T00:00:00Z' })), 'legacy')).toBe(true)
  expect(h.store.tickets.get('t1')).toMatchObject({ ended: { outcome: 'merged', at: '2026-09-02T00:00:00.000Z' } })
  const notices = mrEndNotices(h.store.tickets.get('t1')!, '修一下老登录', multi)
  expect(notices).toEqual([expect.objectContaining({ kind: 'notice', text: `[legacy!9](${old}/-/merge_requests/9) 已合并。` })])
  h.store.close()
})
