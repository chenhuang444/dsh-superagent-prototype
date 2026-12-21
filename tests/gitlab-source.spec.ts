import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { key, type Trigger } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { apply, gitlabKind, pollRound, pollThreads } from '../src/sources/gitlab.ts'
import { apply as applyGithub } from '../src/sources/github.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { SettingsSchema } from '../src/policy.ts'
import { testDeployment, testGitlab, testGitlabDeployment, testLegacyGitlab, testMixedDeployment, testMultiGitlabDeployment, testMultiRepoDeployment } from './fixtures/deployment.ts'
import { markerOf } from '../src/sources/gitlab-identity.ts'
import { agentMr, agentWebMr, diffNote, discussion, execution, gitlabHost, glab, glabServers, issue, mr, note, refused, ticket, WEB_REPO, webIssue, webMr, type GitlabHost } from './fixtures/gitlab.ts'

// The payloads are of 2026-09-09; the rounds run the next day, within the polling horizon.
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-09-10T00:00:00Z') }) })
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })
const SINCE = '2026-09-08T00:00:00.000Z'
/** Both lists read from `SINCE`, as after an earlier round. */
const started = (h: GitlabHost) => { for (const stream of ['issues', 'merge_requests'] as const) h.store.set(KV.gitlab.stream(stream), { since: SINCE }) }
const taken = (h: GitlabHost): Trigger[] => h.receive.mock.calls.map(([trigger]) => trigger)

it('receives ordinary project comments by default, with the other observe switches off', () => {
  expect(gitlabKind.schema.parse({})).toMatchObject({ observeIssues: false, observeMergeRequests: false, observeComments: true, observeCi: false })
})

it('starts each list at its first round, so nothing older is read', async () => {
  const h = gitlabHost()
  const api = glab(h.commands, { issues: [issue(12, { description: '@agent-bot old' })] })
  await pollRound(h.ctx)
  expect(api.reads).toEqual([])
  expect(Date.parse(h.store.get(KV.gitlab.stream('issues'))!.since)).toBeGreaterThan(Date.parse(SINCE))
  expect(h.board.all.gitlab).toMatchObject({ state: 'ready' })
  h.store.close()
})

it('takes in new Issues and notes that mention the agent, once, skips its own and other notes, and moves the cursors', async () => {
  // Ordinary notes are observed by default; this test turns them off to cover mention-only intake.
  const h = gitlabHost({ observeComments: false })
  started(h)
  const notes = [note(1, 'alice', '@agent-bot can you take this?'), note(2, 'agent-bot', 'On it @agent-bot'), note(3, 'bob', 'unrelated'),
    note(4, 'alice', 'changed the description', { system: true })]
  const api = glab(h.commands, { issues: [issue(12, { description: '@agent-bot please fix the login' }), issue(13, { description: 'no mention' }),
    issue(14, { created_at: '2026-08-01T00:00:00Z', description: '@agent-bot edited later' })],
    'issues/12/discussions': notes.map((item, index) => discussion(`d${index}abcdef`, [item])) })
  await pollRound(h.ctx)
  expect(taken(h).map(trigger => trigger.id)).toEqual([key('gitlab-issue', '12'), key('gitlab-note', 'issue:12', '1')])
  expect(await h.receive.mock.results[0]!.value).toBe('stored')
  // An allowed sender's mention is an explicit request.
  expect(h.engine.candidate(key('gitlab-issue', '12'))?.strength).toBe('explicit')
  expect(api.reads[0]).toBe(`issues?updated_after=${encodeURIComponent(SINCE)}&order_by=updated_at&sort=asc&per_page=100`)
  expect(Date.parse(h.store.get(KV.gitlab.stream('issues'))!.since)).toBeGreaterThan(Date.parse(SINCE))
  expect(h.store.get(KV.gitlab.cursor('issue:12'))).toBeDefined()
  expect(h.store.threads.get('gitlab:issue:12')!.meta).toMatchObject({ title: 'Login fails', label: '#12 Login fails', facts: { iid: { value: '#12' } } })
  // The next round reads the same items again; their Triggers are duplicates.
  h.store.set(KV.gitlab.stream('issues'), { since: SINCE })
  h.store.set(KV.gitlab.cursor('issue:12'), SINCE)
  await pollRound(h.ctx)
  expect(await h.receive.mock.results[2]!.value).toBe('duplicate')
  expect(h.store.read.threadTriggers('gitlab:issue:12', 10).map(trigger => trigger.id).sort())
    .toEqual([key('gitlab-issue', '12'), key('gitlab-note', 'issue:12', '1')].sort())
  h.store.close()
})

it('takes in every new Issue, MR and note while the observe switches are on, as observed Triggers', async () => {
  const h = gitlabHost({ observeIssues: true, observeMergeRequests: true, observeComments: true })
  started(h)
  glab(h.commands, { issues: [issue(13, { description: 'no mention' })], merge_requests: [mr(13)], 'merge_requests/13': mr(13),
    'merge_requests/13/discussions': [discussion('abcdef12', [diffNote(5, 'bob', 'nit'), note(6, 'carol', 'agreed')])] })
  await pollRound(h.ctx)
  expect(taken(h).map(trigger => [trigger.id, trigger.meta.kind])).toEqual([[key('gitlab-issue', '13'), 'issue'], [key('gitlab-mr', '13'), 'mr'],
    [key('gitlab-note', 'mr:13', '5'), 'diff'], [key('gitlab-note', 'mr:13', '6'), 'note']])
  expect(taken(h)[3]!.channel!.address).toMatchObject({ kind: 'mr', iid: '13', discussion: 'abcdef12' })
  expect(taken(h).every(trigger => !trigger.addressed)).toBe(true)
  h.store.close()
})

it('takes in a review decision on the agent\'s MR as a review Trigger, and skips other system notes', async () => {
  const h = gitlabHost()
  started(h)
  glab(h.commands, { merge_requests: [agentMr(34, 'agent/fix')], 'merge_requests/34': agentMr(34, 'agent/fix'),
    'merge_requests/34/discussions': [discussion('a1111111', [note(7, 'carol', 'approved this merge request', { system: true })]),
      discussion('a2222222', [note(8, 'carol', 'added 1 commit', { system: true })]),
      discussion('a3333333', [note(9, 'carol', 'requested changes', { system: true })])] })
  await pollRound(h.ctx)
  expect(taken(h).map(trigger => [trigger.text, trigger.meta.kind, trigger.addressed])).toEqual([['approved this merge request', 'review', undefined],
    ['requested changes', 'review', undefined]])
  h.store.close()
})

it('keeps every read position when the Source stops during a read', async () => {
  const h = gitlabHost()
  started(h)
  const controller = new AbortController()
  glab(h.commands, { issues: [issue(12, { created_at: '2026-08-01T00:00:00Z' })],
    'issues/12/discussions': () => { controller.abort(); return [discussion('d1abcdef', [note(1, 'alice', '@agent-bot more')])] } })
  await pollRound(h.ctx, controller.signal)
  expect(h.receive).not.toHaveBeenCalled()
  expect(h.store.get(KV.gitlab.stream('issues'))).toEqual({ since: SINCE })
  expect(h.store.get(KV.gitlab.cursor('issue:12'))).toBeUndefined()
  h.store.close()
})

it('keeps a list\'s cursor before an item whose read failed, reads the other items, and fails the round', async () => {
  const h = gitlabHost()
  started(h)
  glab(h.commands, { issues: [issue(12, { updated_at: '2026-09-09T00:00:00Z' }), issue(13, { updated_at: '2026-09-09T01:00:00Z', description: '@agent-bot hi' })],
    'issues/12/discussions': refused(502, '502 Bad Gateway') })
  await expect(pollRound(h.ctx)).rejects.toThrow('1 GitLab reads failed: #12: Error: glab: 502 Bad Gateway (HTTP 502)')
  expect(taken(h).map(trigger => trigger.id)).toEqual([key('gitlab-issue', '13')])
  expect(h.store.get(KV.gitlab.stream('issues'))).toEqual({ since: '2026-09-08T23:59:59.000Z' })
  expect(h.store.get(KV.gitlab.cursor('issue:12'))).toBeUndefined()
  h.store.close()
})

it('polls a subscribed Thread for every note since its cursor, and the pipeline of a ticket\'s MR after a first look', async () => {
  const h = gitlabHost()
  h.store.tickets.save(ticket('t1', { execution: execution('fix'), follows: [{ thread: 'gitlab:mr:34', own: true }] }))
  h.store.threads.save({ key: 'gitlab:mr:34', ref: { source: 'gitlab', id: 'mr:34' }, createdAt: '2026-09-01T00:00:00Z', lastAt: new Date().toISOString(),
    subscriptions: ['t1'], correlated: [], pending: [], meta: {} })
  let status = 'running'
  const api = glab(h.commands, { 'merge_requests/34': agentMr(34, 'agent/fix', { head_pipeline: { id: 9, sha: 'abc1234def', status: 'running' } }),
    'pipelines/9/jobs': () => [{ name: 'unit', status }],
    'merge_requests/34/discussions': [discussion('a1111111', [note(1, 'agent-bot', 'mine'), note(2, 'bob', 'no mention')], true)] })
  await pollRound(h.ctx)
  expect(taken(h).map(trigger => [trigger.actor.id, trigger.text])).toEqual([['bob', 'no mention']])
  expect(h.store.get(KV.gitlab.cursor('mr:34'))).toBeDefined()
  expect(api.bare().filter(path => path === 'merge_requests/34')).toEqual(['merge_requests/34'])
  expect(h.store.threads.get('gitlab:mr:34')!.meta.facts).toMatchObject({ ci: { label: { en: 'CI running' } } })
  status = 'failed'
  await pollRound(h.ctx)
  expect(taken(h).at(-1)).toMatchObject({ id: key('gitlab-ci', 'mr:34', '1'), human: false, meta: { ci: true, iid: 34 },
    text: 'CI failed 1/1 on MR !34 at abc1234: unit\nRead gitlab/merge_requests/34/pipelines for every check.' })
  h.store.close()
})

it('tells of the default branch\'s pipeline when its failed jobs change and once it passes again, after a first look', async () => {
  const h = gitlabHost({ observeCi: true })
  started(h)
  let jobs = [{ name: 'unit', status: 'failed' }]
  glab(h.commands, { '': { default_branch: 'main' }, pipelines: [{ id: 9, sha: 'abc1234def' }], 'pipelines/9/jobs': () => jobs })
  await pollRound(h.ctx)
  expect(h.receive).not.toHaveBeenCalled()
  jobs = [{ name: 'unit', status: 'running' }]
  await pollRound(h.ctx)
  expect(h.receive).not.toHaveBeenCalled()
  jobs = [{ name: 'unit', status: 'success' }]
  await pollRound(h.ctx)
  expect(taken(h)).toEqual([expect.objectContaining({ id: key('gitlab-ci', 'branch:main', '1'), threads: [{ source: 'gitlab', id: 'ci:main' }],
    url: 'https://gitlab.example.com/acme/widgets/-/pipelines/9', text: expect.stringMatching(/^CI passed 1\/1 on main at abc1234/) })])
  // A subscribed default-branch Thread has no Issue to read.
  h.store.threads.save({ key: 'gitlab:ci:main', ref: { source: 'gitlab', id: 'ci:main' }, createdAt: new Date().toISOString(), lastAt: new Date().toISOString(),
    subscriptions: ['t'], correlated: [], pending: [], meta: {} })
  await pollThreads(h.ctx)
  expect(h.store.threads.get('gitlab:ci:main')!.meta.pollError).toBeUndefined()
  h.store.close()
})

it('keeps a subscribed Thread that names no Issue or MR on its Thread only, and the round ready', async () => {
  const h = gitlabHost()
  started(h)
  glab(h.commands, {})
  const now = new Date().toISOString()
  h.store.threads.save({ key: 'gitlab:100', ref: { source: 'gitlab', id: '100' }, createdAt: now, lastAt: now,
    subscriptions: ['t'], correlated: [], pending: [], meta: {} })
  await pollRound(h.ctx)
  expect(h.store.threads.get('gitlab:100')!.meta.pollError).toMatch(/gitlab:mr:100/)
  expect(h.board.all.gitlab).toMatchObject({ state: 'ready', detail: expect.stringContaining('name no Issue or MR: gitlab:100') })
  expect(gitlabKind.threadProblem!('mr:100')).toBeUndefined()
  expect(gitlabKind.threadProblem!('issue:3')).toBeUndefined()
  expect(gitlabKind.threadProblem!('ci:main')).toBeUndefined()
  expect(gitlabKind.threadProblem!('mr:x')).toMatch(/gitlab:mr:<iid>/)
  h.store.close()
})

it('waits for setup, stays off on another forge, pauses while off, and reports a failure escaping the loop as its health', async () => {
  const start = async (overrides: Parameters<typeof gitlabHost>[1], enabled = true) => {
    const board = new HealthBoard()
    const settings = SettingsSchema.parse({ sources: { gitlab: { enabled, config: {} } } })
    const sources = new SourceRegistry(() => settings, board)
    const h = gitlabHost({}, { sources, ...overrides })
    const disposers: (() => unknown)[] = []
    apply({ orchestrator: h, effect: (effect: () => () => unknown) => { disposers.push(effect()) } } as never)
    await vi.waitFor(() => expect(board.all.gitlab?.state).not.toBe('starting'))
    const health = { ...board.all.gitlab }
    expect(sources.kind('gitlab')).toBe(gitlabKind)
    for (const dispose of disposers) await dispose()
    expect(sources.kind('gitlab')).toBeUndefined()
    h.store.close()
    return health
  }
  expect(await start({ configured: () => false })).toMatchObject({ state: 'paused', code: 'setupPending' })
  expect(await start({ deployment: testDeployment() })).toMatchObject({ state: 'paused', code: 'notForge', detail: 'Off: not this deployment\'s code host' })
  expect(await start({}, false)).toMatchObject({ state: 'paused', code: 'sourceOff' })
  expect(await start({ ready: Promise.reject(new Error('lock held')) })).toMatchObject({ state: 'error', detail: expect.stringContaining('lock held') })
})

it('keeps the GitHub Source off on a GitLab deployment', async () => {
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => SettingsSchema.parse({}), board)
  const h = gitlabHost({}, { sources })
  const disposers: (() => unknown)[] = []
  applyGithub({ orchestrator: h, effect: (effect: () => () => unknown) => { disposers.push(effect()) } } as never)
  await vi.waitFor(() => expect(board.all.github).toMatchObject({ state: 'paused', code: 'notForge' }))
  for (const dispose of disposers) await dispose()
  h.store.close()
})

describe('personal identity', () => {
  const personal = testGitlabDeployment({ gitlab: testGitlab({ identity: 'personal', login: 'alice', workerCli: '/bin/false' }) })
  const host = (config: Record<string, unknown> = {}) => {
    const h = gitlabHost(config, { deployment: personal })
    vi.spyOn(h.commands, 'deployment', 'get').mockReturnValue(personal)
    return h
  }

  it('takes the person\'s own notes and summons, skips the agent\'s marked notes and notes only for the person', async () => {
    // Ordinary notes are observed by default; this test turns them off to cover summons and owner-only notes.
    const h = host({ observeComments: false })
    started(h)
    const notes = [note(1, 'alice', 'agent: please fix the login'), note(2, 'alice', `On it.\n\n${markerOf('m1')}`),
      note(3, 'bob', '@alice can you look?'), note(4, 'bob', '@alice agent: change the label'), note(5, 'alice', '@agent-bot old style')]
    glab(h.commands, { issues: [issue(12, { description: 'details' })],
      'issues/12/discussions': notes.map((item, index) => discussion(`d${index}abcdef`, [item])) })
    await pollRound(h.ctx)
    expect(taken(h).map(trigger => trigger.id)).toEqual([key('gitlab-note', 'issue:12', '1'), key('gitlab-note', 'issue:12', '4')])
    expect(taken(h)[0]).toMatchObject({ human: true, addressed: 'mention', actor: { id: 'alice' } })
    h.store.close()
  })

  it('keeps a colleague\'s bare trigger on their own MR for their own agent, and takes only triggers that name the account', async () => {
    // MR !317: shoucaizheng's own `agent:` comments were for his own agent; only `@alice agent:` or alice's own trigger is ours.
    const h = host()
    started(h)
    const opened = mr(317, { author: { id: 35, username: 'shoucaizheng' }, source_branch: 'perf/DragWithReplay', description: '' })
    glab(h.commands, {
      merge_requests: [opened],
      'merge_requests/317': opened,
      'merge_requests/317/discussions': [
        discussion('d1', [note(1, 'shoucaizheng', 'agent: 把 input、textarea 等可输入节点排除 user-select: none')]),
        discussion('d2', [note(2, 'shoucaizheng', '@alice agent: 把 input、textarea 等可输入节点排除 user-select: none')]),
        discussion('d3', [note(3, 'alice', 'agent: 我也看下')]),
        discussion('d4', [note(4, 'carol', 'agent: 我也改一处')]),
        discussion('d5', [note(5, 'shoucaizheng', '@alice 你看下')]),
      ],
    })
    await pollRound(h.ctx)
    // Note 1 is shoucaizheng's own agent, note 4 carol's; note 5 only mentions the person; notes 2 and 3 address this agent.
    expect(taken(h).map(trigger => trigger.meta.noteId)).toEqual([2, 3])
    expect(taken(h).every(trigger => trigger.addressed === 'mention')).toBe(true)
    h.store.close()
  })

  it('skips a new Issue that addresses another agent, and takes one that names the account or is the account\'s own', async () => {
    const h = host({ observeIssues: true })
    started(h)
    const bob = { id: 2, username: 'bob' }
    glab(h.commands, { issues: [
      issue(20, { author: bob, description: 'agent: fix the login' }),
      issue(21, { author: bob, description: '@alice agent: fix the login' }),
      issue(22, { author: { id: 1, username: 'alice' }, description: 'agent: fix the login' }),
    ] })
    await pollRound(h.ctx)
    expect(taken(h).map(trigger => trigger.id)).toEqual([key('gitlab-issue', '21'), key('gitlab-issue', '22')])
    h.store.close()
  })

  it('reads every note of a subscribed Thread but drops one only for the person outside the agent\'s discussions', async () => {
    const h = host()
    h.store.tickets.save(ticket('t1', { execution: execution('t1') }))
    h.store.threads.save({ key: 'gitlab:issue:12', ref: { source: 'gitlab', id: 'issue:12' }, createdAt: SINCE, lastAt: new Date().toISOString(),
      subscriptions: ['t1'], correlated: [], pending: [], meta: {} })
    const agentReply = note(2, 'alice', `Which one?\n\n${markerOf('m2')}`)
    glab(h.commands, { 'issues/12': issue(12), 'issues/12/discussions': [
      discussion('aaaa1111', [note(1, 'bob', '@alice you around?')]),
      discussion('bbbb2222', [note(3, 'carol', 'the button'), agentReply, note(4, 'bob', '@alice this one')], true)] })
    await pollThreads(h.ctx)
    expect(taken(h).map(trigger => trigger.meta.noteId)).toEqual([3, 4])
    h.store.close()
  })

  it('treats an MR of the person\'s account on a ticket branch as the agent\'s, signs it and withdraws auto-merge', async () => {
    const h = host({ observeMergeRequests: true })
    started(h)
    h.store.tickets.save(ticket('t1', { execution: execution('t1') }))
    const opened = mr(30, { author: { id: 1, username: 'alice' }, source_branch: 'agent/t1', description: 'pushed with -o', merge_when_pipeline_succeeds: true })
    const api = glab(h.commands, { merge_requests: [opened], 'merge_requests/30': (flags: string[]) => flags.includes('PUT') ? {} : opened,
      'merge_requests/30/cancel_merge_when_pipeline_succeeds': {} })
    await pollRound(h.ctx)
    expect(taken(h).map(trigger => trigger.id)).not.toContain(key('gitlab-mr', '30'))
    expect(api.calls.some(call => call.path === 'merge_requests/30/cancel_merge_when_pipeline_succeeds')).toBe(true)
    const put = api.calls.find(call => call.path === 'merge_requests/30' && call.flags.includes('PUT'))!
    expect(put.flags.find(flag => flag.startsWith('description='))).toContain(markerOf('mr-30'))
    h.store.close()
  })
})

it('warns under personal of a Maintainer role, unreported scopes and tokens about to expire', () => {
  const soon = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10)
  const facts = gitlabKind.facts!(testGitlabDeployment({ gitlab: testGitlab({ identity: 'personal', workerCli: '/bin/false', accessLevel: 40,
    tokenUnchecked: true, expiresAt: '2027-12-31', workerExpiresAt: soon }) }))
  expect(facts.identity).toMatchObject({ en: expect.stringContaining('Maintainer') })
  expect((facts.identity as { en: string }).en).toContain('15.5')
  expect(facts.workerCli).toMatchObject({ en: expect.stringContaining(`workerCli ${soon}`) })
  expect(gitlabKind.facts!(testGitlabDeployment({ gitlab: testGitlab({ accessLevel: 40 }) })).identity).toBeUndefined()
})
it('warns when a dedicated account that is no bot is on the allowed list, which drops every request it makes', () => {
  const allowed = { allowed: [{ id: 'Agent-Bot' }] }
  expect(gitlabKind.facts!(testGitlabDeployment(), allowed).identity).toMatchObject({ en: expect.stringContaining('set Identity to personal') })
  // A project access token's bot user, someone else on the list, or personal identity need no warning.
  expect(gitlabKind.facts!(testGitlabDeployment({ gitlab: testGitlab({ bot: true }) }), allowed).identity).toBeUndefined()
  expect(gitlabKind.facts!(testGitlabDeployment(), { allowed: [{ id: 'alice' }] }).identity).toBeUndefined()
  expect(gitlabKind.facts!(testGitlabDeployment(), undefined).identity).toBeUndefined()
  expect(gitlabKind.facts!(testGitlabDeployment({ gitlab: testGitlab({ identity: 'personal', workerCli: '/bin/false' }) }), allowed).identity).toBeUndefined()
})
it('warns under dedicated of a token about to expire, on the address', () => {
  const soon = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10)
  expect(gitlabKind.facts!(testGitlabDeployment({ gitlab: testGitlab({ expiresAt: soon }) })).url).toMatchObject({ en: expect.stringContaining(`cli ${soon}`) })
  expect(gitlabKind.facts!(testGitlabDeployment({ gitlab: testGitlab({ expiresAt: '2099-01-01' }) }))).not.toHaveProperty('url')
})

describe('multiple repositories', () => {
  const multi = testMultiRepoDeployment()
  const multiHost = (config: Record<string, unknown> = {}) => gitlabHost(config, { deployment: multi })
  /** Both lists of the given repositories read from `SINCE`, as after an earlier round. */
  const startedRepos = (h: GitlabHost, repoIds: string[] = ['main', 'web']) => {
    for (const repoId of repoIds) for (const stream of ['issues', 'merge_requests'] as const) {
      if (repoId === 'main') h.store.set(KV.gitlab.stream(stream), { since: SINCE })
      else h.store.set(KV.gitlab.repoStream(repoId, stream), { since: SINCE })
    }
  }

  it('starts each repository\'s list cursors on its first round, so nothing older is read', async () => {
    const h = multiHost()
    const api = glab(h.commands, { issues: [issue(12, { description: '@agent-bot old' })], '43 issues': [webIssue(7, { description: '@agent-bot old' })] })
    await pollRound(h.ctx)
    expect(api.reads).toEqual([])
    expect(h.store.get(KV.gitlab.stream('issues'))).toBeDefined()
    expect(h.store.get(KV.gitlab.repoStream('web', 'issues'))).toBeDefined()
    expect(h.store.get(KV.gitlab.repoStream('web', 'merge_requests'))).toBeDefined()
    h.store.close()
  })

  it('polls every configured repository, keeping cursors, Threads, Triggers and projects apart', async () => {
    const h = multiHost()
    startedRepos(h)
    const api = glab(h.commands, {
      issues: [issue(12, { description: '@agent-bot main bug' })],
      'issues/12/discussions': [],
      '43 issues': [webIssue(7, { description: '@agent-bot web bug' })],
      '43 issues/7/discussions': [],
    })
    await pollRound(h.ctx)
    expect(taken(h).map(trigger => trigger.id)).toEqual([key('gitlab-issue', '12'), key('gitlab-issue', 'web:7')])
    expect(taken(h)[1]).toMatchObject({ threads: [{ source: 'gitlab', id: 'web:issue:7' }], meta: { iid: 7, isMr: false, kind: 'issue', repoId: 'web' },
      channel: { thread: 'gitlab:web:issue:7', address: { kind: 'issue', iid: '7', description: 'true', repo: 'web', project: 'acme/web' } } })
    // Each request addresses its own repository's project; the primary's paths are unchanged.
    expect(api.bare()).toEqual(['issues', 'issues/12/discussions', 'merge_requests', 'issues', 'issues/7/discussions', 'merge_requests'])
    expect(api.calls.map(call => call.project)).toEqual([42, 42, 42, 43, 43, 43])
    // Each repository has its own list and Thread cursors; the primary keeps its old keys.
    expect(h.store.get(KV.gitlab.stream('issues'))).toBeDefined()
    expect(h.store.get(KV.gitlab.repoStream('web', 'issues'))).toBeDefined()
    expect(h.store.get(KV.gitlab.cursor('issue:12'))).toBeDefined()
    expect(h.store.get(KV.gitlab.cursor('web:issue:7'))).toBeDefined()
    expect(h.store.threads.get('gitlab:issue:12')!.meta).toMatchObject({ title: 'Login fails', label: '#12 Login fails' })
    expect(h.store.threads.get('gitlab:web:issue:7')!.meta).toMatchObject({ title: 'Login fails', label: 'web#7 Login fails', repoId: 'web',
      facts: { iid: { value: 'web#7' } } })
    expect(h.board.all.gitlab).toMatchObject({ state: 'ready', detail: expect.stringContaining('2 updated Issues and merge requests in 2 repositories') })
    h.store.close()
  })

  it('isolates a failing companion repository: the primary still reads and advances, and the round names the companion', async () => {
    const h = multiHost()
    startedRepos(h)
    glab(h.commands, {
      issues: [issue(12, { description: '@agent-bot main bug' })],
      'issues/12/discussions': [],
      '43 issues': refused(502, '502 Bad Gateway'),
    })
    await expect(pollRound(h.ctx)).rejects.toThrow('1 GitLab reads failed: web issues: Error: glab: 502 Bad Gateway (HTTP 502)')
    expect(taken(h).map(trigger => trigger.id)).toEqual([key('gitlab-issue', '12')])
    // The primary's cursor moved; the companion's stays where it was so the next round reads it again.
    expect(Date.parse(h.store.get(KV.gitlab.stream('issues'))!.since)).toBeGreaterThan(Date.parse(SINCE))
    expect(h.store.get(KV.gitlab.repoStream('web', 'issues'))).toEqual({ since: SINCE })
    expect(h.store.get(KV.gitlab.cursor('issue:12'))).toBeDefined()
    h.store.close()
  })

  it('records a deleted companion item as dropped, named with its repository, instead of failing the round', async () => {
    const h = multiHost()
    startedRepos(h)
    glab(h.commands, { '43 issues': [webIssue(7, { description: '@agent-bot web bug' })], '43 issues/7/discussions': refused(404, '404 Not Found') })
    await pollRound(h.ctx)
    expect(h.board.all.gitlab).toMatchObject({ state: 'ready', detail: expect.stringContaining('gone from GitLab: web#7') })
    // The Thread's own cursor did not move (its notes were not read), while the list cursor moved past the gone item.
    expect(h.store.get(KV.gitlab.cursor('web:issue:7'))).toBeUndefined()
    expect(Date.parse(h.store.get(KV.gitlab.repoStream('web', 'issues'))!.since)).toBeGreaterThan(Date.parse(SINCE))
    h.store.close()
  })

  it('polls a subscribed companion Thread for its notes, scoping every read to that repository', async () => {
    const h = multiHost()
    const now = new Date().toISOString()
    h.store.threads.save({ key: 'gitlab:web:issue:7', ref: { source: 'gitlab', id: 'web:issue:7' }, createdAt: SINCE, lastAt: now,
      subscriptions: ['t1'], correlated: [], pending: [], meta: {} })
    // A primary Issue with the same iid is a different Thread and is never read for this subscription.
    const api = glab(h.commands, {
      '43 issues/7': webIssue(7),
      '43 issues/7/discussions': [discussion('abcdef12', [note(1, 'alice', '@agent-bot please fix')])],
      'issues/7': refused(404, '404 Not Found'),
    })
    await pollThreads(h.ctx)
    expect(taken(h).map(trigger => [trigger.id, trigger.threads[0]!.id, trigger.channel!.address])).toEqual([
      [key('gitlab-note', 'web:issue:7', '1'), 'web:issue:7',
        { kind: 'issue', iid: '7', discussion: 'abcdef12', url: `${WEB_REPO}/-/issues/7#note_1`, note: '1', repo: 'web', project: 'acme/web' }]])
    expect(api.calls.every(call => call.project === 43)).toBe(true)
    expect(h.store.get(KV.gitlab.cursor('web:issue:7'))).toBeDefined()
    expect(h.store.threads.get('gitlab:web:issue:7')!.meta).toMatchObject({ title: 'Login fails', label: 'web#7 Login fails', repoId: 'web' })
    h.store.close()
  })

  it('fails a subscribed Thread that names an unknown repository on its Thread only', async () => {
    const h = multiHost()
    startedRepos(h)
    glab(h.commands, {})
    const now = new Date().toISOString()
    h.store.threads.save({ key: 'gitlab:ghost:mr:1', ref: { source: 'gitlab', id: 'ghost:mr:1' }, createdAt: now, lastAt: now,
      subscriptions: ['t'], correlated: [], pending: [], meta: {} })
    await expect(pollRound(h.ctx)).rejects.toThrow('1 GitLab reads failed: ghost!1: Error: Unknown repository "ghost"; this deployment\'s repositories are main, web')
    expect(h.store.threads.get('gitlab:ghost:mr:1')!.meta.pollError).toContain('Unknown repository "ghost"')
    h.store.close()
  })

  it('polls a ticket\'s companion MR and its pipeline in the companion project, keeping CI state and Triggers per repository', async () => {
    const h = multiHost()
    h.store.tickets.save(ticket('t1', { execution: execution('fix-web', { repoId: 'web' }), follows: [{ thread: 'gitlab:web:mr:9', own: true }] }))
    h.store.threads.save({ key: 'gitlab:web:mr:9', ref: { source: 'gitlab', id: 'web:mr:9' }, createdAt: SINCE, lastAt: new Date().toISOString(),
      subscriptions: ['t1'], correlated: [], pending: [], meta: {} })
    let status = 'running'
    const api = glab(h.commands, {
      '43 merge_requests/9': agentWebMr(9, 'agent/fix-web', { head_pipeline: { id: 90, sha: 'abc1234def', status: 'running' } }),
      '43 pipelines/90/jobs': () => [{ name: 'unit', status }],
      '43 merge_requests/9/discussions': [discussion('a1111111', [note(1, 'agent-bot', 'mine'), note(2, 'bob', 'no mention')], true)],
    })
    await pollRound(h.ctx)
    expect(taken(h).map(trigger => [trigger.actor.id, trigger.text])).toEqual([['bob', 'no mention']])
    expect(h.store.get(KV.gitlab.cursor('web:mr:9'))).toBeDefined()
    expect(api.calls.every(call => call.project === 43)).toBe(true)
    expect(api.bare().filter(path => path === 'merge_requests/9')).toEqual(['merge_requests/9'])
    expect(h.store.threads.get('gitlab:web:mr:9')!.meta.facts).toMatchObject({ ci: { label: { en: 'CI running' } } })
    expect(h.store.get(KV.gitlab.repoCi('web', 9))).toBeDefined()
    expect(h.store.get(KV.gitlab.ci(9))).toBeUndefined()
    status = 'failed'
    await pollRound(h.ctx)
    expect(taken(h).at(-1)).toMatchObject({ id: key('gitlab-ci', 'web:mr:9', '1'), human: false, threads: [{ source: 'gitlab', id: 'web:mr:9' }],
      channel: { thread: 'gitlab:web:mr:9', address: { kind: 'mr', iid: '9', repo: 'web', project: 'acme/web' } },
      meta: { ci: true, iid: 9, isMr: true, repoId: 'web', revision: 1 },
      text: 'CI failed 1/1 on MR web!9 at abc1234: unit\nRead gitlab/web/merge_requests/9/pipelines for every check.' })
    expect(h.store.get(KV.gitlab.repoCi('web', 9))).toMatchObject({ revision: 1 })
    h.store.close()
  })

  it('watches each repository\'s default branch pipeline separately, keeping the primary\'s state and Trigger forms', async () => {
    const h = multiHost({ observeCi: true })
    startedRepos(h)
    let mainJobs = [{ name: 'unit', status: 'failed' }]
    let webJobs = [{ name: 'web-e2e', status: 'failed' }]
    const api = glab(h.commands, {
      '': { default_branch: 'main' },
      '43 ': { default_branch: 'main' },
      pipelines: [{ id: 9, sha: 'abc1234def' }],
      '43 pipelines': [{ id: 90, sha: 'def5678abc' }],
      'pipelines/9/jobs': () => mainJobs,
      '43 pipelines/90/jobs': () => webJobs,
    })
    // The first look is each repository's baseline, so neither failure is reported.
    await pollRound(h.ctx)
    expect(taken(h)).toEqual([])
    mainJobs = [{ name: 'unit', status: 'success' }]
    await pollRound(h.ctx)
    expect(taken(h)).toEqual([expect.objectContaining({ id: key('gitlab-ci', 'branch:main', '1'), threads: [{ source: 'gitlab', id: 'ci:main' }],
      url: 'https://gitlab.example.com/acme/widgets/-/pipelines/9', text: expect.stringMatching(/^CI passed 1\/1 on main at abc1234/) })])
    webJobs = [{ name: 'web-e2e', status: 'success' }]
    await pollRound(h.ctx)
    const last = taken(h).at(-1)!
    expect(last).toMatchObject({ id: key('gitlab-ci', 'branch:web:main', '1'), threads: [{ source: 'gitlab', id: 'ci:web:main' }],
      url: 'https://gitlab.example.com/acme/web/-/pipelines/90',
      text: 'CI passed 1/1 on web:main at def5678\nRead gitlab/web/commits/def5678abc/pipelines for every check.',
      meta: { ci: true, branch: 'main', revision: 1, repoId: 'web' } })
    expect(last).not.toHaveProperty('channel')
    expect(h.store.get(KV.gitlab.branchCi)).toMatchObject({ branch: 'main', failures: [], revision: 1 })
    expect(h.store.get(KV.gitlab.repoBranchCi('web'))).toMatchObject({ branch: 'main', failures: [], revision: 1 })
    expect(h.store.threads.get('gitlab:ci:web:main')!.meta).toMatchObject({ label: 'CI on web:main' })
    expect(api.calls.every(call => call.project === 42 || call.project === 43)).toBe(true)
    h.store.close()
  })

  it('treats the person\'s companion MR on a web ticket\'s branch as the agent\'s and guards it in that project', async () => {
    const personal = testMultiRepoDeployment({ gitlab: testGitlab({ identity: 'personal', login: 'alice', workerCli: '/bin/false' }) })
    const h = gitlabHost({ observeMergeRequests: true }, { deployment: personal })
    startedRepos(h)
    h.store.tickets.save(ticket('t1', { execution: execution('fix-web', { repoId: 'web' }) }))
    const opened = webMr(30, { author: { id: 1, username: 'alice' }, source_branch: 'agent/fix-web', description: 'pushed with -o' })
    const api = glab(h.commands, { '43 merge_requests': [opened], '43 merge_requests/30': (flags: string[]) => flags.includes('PUT') ? {} : opened })
    await pollRound(h.ctx)
    expect(taken(h).map(trigger => trigger.id)).not.toContain(key('gitlab-mr', 'web:30'))
    expect(api.calls.filter(call => call.path.startsWith('merge_requests/30')).every(call => call.project === 43)).toBe(true)
    expect(api.calls.some(call => call.path === 'merge_requests/30' && call.flags.includes('PUT'))).toBe(true)
    expect(h.store.tickets.get('t1')!.follows).toEqual([{ thread: 'gitlab:web:mr:30', own: true }])
    h.store.close()
  })
})

it('does not poll followed MRs or pipelines recorded on a context ticket', async () => {
  const h = gitlabHost({}, { deployment: testMultiRepoDeployment() })
  for (const stream of ['issues', 'merge_requests'] as const) {
    h.store.set(KV.gitlab.stream(stream), { since: SINCE })
    h.store.set(KV.gitlab.repoStream('web', stream), { since: SINCE })
  }
  h.store.tickets.save(ticket('c1', { execution: execution('ctx-web', { repoId: 'web', role: 'context' }), follows: [{ thread: 'gitlab:web:mr:9', own: true }] }))
  const api = glab(h.commands, {})
  await pollRound(h.ctx)
  // Only the four list reads happen; the context ticket's followed MR and pipeline are never read.
  expect(api.bare()).toEqual(['issues', 'merge_requests', 'issues', 'merge_requests'])
  expect(h.store.get(KV.gitlab.cursor('web:mr:9'))).toBeUndefined()
  h.store.close()
})

describe('a mixed deployment with an added Gerrit connection', () => {
  it('polls only the GitLab connection\'s repositories, never the added Gerrit ones', async () => {
    const h = gitlabHost({}, { deployment: testMixedDeployment() })
    // Cursors exist as after an earlier round; the Gerrit repositories' cursors are there too, as an earlier round that
    // wrongly seeded them would leave them.
    for (const stream of ['issues', 'merge_requests'] as const) {
      for (const repoId of ['main', 'web', 'gerrit', 'proto']) {
        if (repoId === 'main') h.store.set(KV.gitlab.stream(stream), { since: SINCE })
        else h.store.set(KV.gitlab.repoStream(repoId, stream), { since: SINCE })
      }
    }
    const api = glab(h.commands, {})
    await pollRound(h.ctx)
    // Only main and web are read; the Gerrit repositories belong to the Gerrit Source.
    expect(api.bare()).toEqual(['issues', 'merge_requests', 'issues', 'merge_requests'])
    expect(api.calls.map(call => call.project)).toEqual([42, 42, 43, 43])
    expect(h.board.all.gitlab).toMatchObject({ state: 'ready', detail: expect.stringContaining('in 2 repositories') })
    h.store.close()
  })
})


describe('two GitLab servers', () => {
  const multi = testMultiGitlabDeployment({ gitlab: testGitlab({ cli: '/path/agent-glab' }), legacy: testLegacyGitlab({ cli: '/path/legacy-glab' }) })
  const OLD_WEB = 'https://gitlab.legacy.example.com/legacy/app'
  const multiHost = (config: Record<string, unknown> = {}) => gitlabHost(config, { deployment: multi })
  const startedAll = (h: GitlabHost) => {
    for (const repoId of ['main', 'web', 'legacy', 'legacy-web']) for (const stream of ['issues', 'merge_requests'] as const) {
      if (repoId === 'main') h.store.set(KV.gitlab.stream(stream), { since: SINCE })
      else h.store.set(KV.gitlab.repoStream(repoId, stream), { since: SINCE })
    }
  }
  const legacyIssue = (iid: number, fields: Record<string, unknown> = {}) =>
    issue(iid, { project_id: 101, web_url: `${OLD_WEB}/-/issues/${iid}`, ...fields })

  it('polls both servers, each through its own glab and host, and keeps the servers\' Triggers, Threads and cursors apart', async () => {
    const h = multiHost()
    startedAll(h)
    const api = glabServers(h.commands, {
      // Both mentions exist, but only `legacy-bot` is the account of this server; `@agent-bot` belongs to the primary server.
      'gitlab.legacy.example.com 101 issues': [
        legacyIssue(5, { description: '@agent-bot not for the legacy server' }),
        legacyIssue(6, { title: 'Legacy bug', description: '@legacy-bot please fix the legacy login' }),
      ],
      'gitlab.legacy.example.com 101 issues/6/discussions': [],
    })
    await pollRound(h.ctx)
    expect(taken(h).map(trigger => trigger.id)).toEqual([key('gitlab-issue', 'legacy:6')])
    expect(taken(h)[0]).toMatchObject({ source: 'gitlab', threads: [{ source: 'gitlab', id: 'legacy:issue:6' }],
      meta: { iid: 6, isMr: false, kind: 'issue', repoId: 'legacy' },
      channel: { source: 'gitlab', thread: 'gitlab:legacy:issue:6', address: { kind: 'issue', iid: '6', description: 'true', repo: 'legacy', project: 'legacy/app' } },
      url: `${OLD_WEB}/-/issues/6` })
    // Calls to the legacy server use its glab and project ids; calls to the primary server keep the primary's.
    const legacyCalls = api.calls.filter(call => call.host === 'gitlab.legacy.example.com')
    const primaryCalls = api.calls.filter(call => call.host === 'gitlab.example.com')
    expect(legacyCalls.length).toBeGreaterThan(0)
    expect(legacyCalls.every(call => call.program === '/path/legacy-glab' && [101, 102].includes(call.project))).toBe(true)
    expect(primaryCalls.length).toBeGreaterThan(0)
    expect(primaryCalls.every(call => call.program === '/path/agent-glab' && [42, 43].includes(call.project))).toBe(true)
    // The legacy server's list cursor and Thread live under its repository id; its primary repository is `legacy`.
    expect(Date.parse(h.store.get(KV.gitlab.repoStream('legacy', 'issues'))!.since)).toBeGreaterThan(Date.parse(SINCE))
    expect(h.store.get(KV.gitlab.cursor('legacy:issue:6'))).toBeDefined()
    expect(h.store.threads.get('gitlab:legacy:issue:6')!.meta).toMatchObject({ title: 'Legacy bug', label: 'legacy#6 Legacy bug', repoId: 'legacy' })
    h.store.close()
  })

  it('finds a page link on an additional server only in its own repository, and a link naming the wrong server in none', () => {
    const find = (query: string) => gitlabKind.find!(query, multi.repos)
    expect(find(`${OLD_WEB}/-/issues/6`)).toEqual({ threads: ['gitlab:legacy:issue:6'], terms: [] })
    expect(find(`${OLD_WEB}/-/merge_requests/7`)).toEqual({ threads: ['gitlab:legacy:mr:7'], terms: [] })
    expect(find(`${WEB_REPO}/-/merge_requests/7`)).toEqual({ threads: ['gitlab:web:mr:7'], terms: [] })
    // A project on the primary server is not found when the link names the legacy server, and the reverse.
    expect(find('https://gitlab.legacy.example.com/acme/widgets/-/merge_requests/7')).toEqual({ threads: [], terms: [] })
    expect(find('https://gitlab.example.com/legacy/app/-/issues/6')).toEqual({ threads: [], terms: [] })
  })

  it('gives a ticket on an additional server that server\'s execution environment', () => {
    const values = gitlabKind.environment!.values({ deployment: multi, config: gitlabKind.schema.parse({}), repo: multi.repos.find(repo => repo.id === 'legacy')!,
      ticket: { repoId: 'legacy', role: 'change' } })
    expect(values).toMatchObject({ DSH_SUPERAGENT_GITLAB_URL: 'https://gitlab.legacy.example.com', DSH_SUPERAGENT_GITLAB_PROJECT: 'legacy/app',
      DSH_SUPERAGENT_GITLAB_PROJECT_ID: '101', DSH_SUPERAGENT_GITLAB_ACCOUNT: 'legacy-bot', DSH_SUPERAGENT_GITLAB_IDENTITY: 'dedicated',
      DSH_SUPERAGENT_GITLAB_COMMIT_EMAIL: 'legacy-bot@example.com' })
    // The deployment-wide environment names the primary server.
    expect(gitlabKind.environment!.values({ deployment: multi, config: gitlabKind.schema.parse({}) })).toMatchObject({ DSH_SUPERAGENT_GITLAB_URL: 'https://gitlab.example.com',
      DSH_SUPERAGENT_GITLAB_ACCOUNT: 'agent-bot', DSH_SUPERAGENT_GITLAB_PROJECT: 'acme/widgets' })
  })

  it('summarises the additional servers and their warnings in the Source facts', () => {
    const facts = gitlabKind.facts!(multi, { allowed: [{ id: 'legacy-bot' }] })
    expect(facts.servers).toMatchObject({ en: expect.stringContaining('gitlab.legacy.example.com: dedicated @legacy-bot') })
    expect(facts.servers).toMatchObject({ en: expect.stringContaining('set Identity to personal') })
  })
})
