/** The Executor tools of a GitLab deployment: the host writes to GitLab for a worker, on the ticket's own threads, signed and marked. */
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
// The Executor tools first: they load the resources the shared tool primitives read.
import { executorTools, type ExecutorToolsHost } from '../src/app/tools/executor.ts'
import { draftTitle, gitlabTools } from '../src/app/tools/gitlab.ts'
import { githubForge } from '../src/forge/github.ts'
import { gitlabForge } from '../src/forge/gitlab.ts'
import type { Ticket } from '../src/core/index.ts'
import type { SourceContext } from '../src/sources/host.ts'
import type { Tool } from '../src/app/tools/tool.ts'
import { testDeployment, testGitlab, testGitlabDeployment, testLegacyGitlab, testMultiGitlabDeployment, testMultiRepoDeployment } from './fixtures/deployment.ts'
import { agentMr, agentWebMr, execution, gitlabHost, glab, glabServers, note, refused, ticket, WEB, WEB_REPO } from './fixtures/gitlab.ts'

afterEach(() => vi.restoreAllMocks())
const signal = new AbortController().signal
const setup = (fields: Partial<Ticket> = {}, options: { personal?: boolean; deployment?: ReturnType<typeof testGitlabDeployment> } = {}) => {
  const deployment = options.deployment ?? (options.personal ? testGitlabDeployment({ gitlab: testGitlab({ identity: 'personal' }) }) : testGitlabDeployment())
  const h = gitlabHost({}, { deployment })
  h.store.tickets.save(ticket('t1', { execution: execution('fix-1'),
    channels: [{ source: 'gitlab', thread: 'gitlab:issue:3', address: { kind: 'issue', iid: '3' } }],
    follows: [{ thread: 'gitlab:mr:9', own: true }, { thread: 'gitlab:mr:12', own: false }], ...fields }))
  const tools = new Map(gitlabTools(h.ctx, 't1').map(item => [item.name, item]))
  const run = (name: string, args: unknown) => {
    const found: Tool = tools.get(name)!
    return found.execute(found.schema.parse(args), signal)
  }
  return { ...h, run }
}
const bodyOf = (flags: string[], field: string) => flags.find(flag => flag.startsWith(`${field}=`))?.slice(field.length + 1)

it('registers the GitLab tools for a GitLab deployment only', () => {
  const host = (forge: typeof githubForge, deployment = testDeployment()) => ({ forge, forgeContext: { deployment } as unknown as SourceContext,
    resources: { forge: forge.kind } }) as unknown as ExecutorToolsHost
  const names = (tools: Tool[]) => tools.map(item => item.name)
  expect(names(executorTools(host(githubForge), { id: 't' } as Ticket)).filter(item => item.startsWith('gitlab_'))).toEqual([])
  expect(names(executorTools(host(gitlabForge, testGitlabDeployment()), { id: 't' } as Ticket)).filter(item => item.startsWith('gitlab_')))
    .toEqual(['gitlab_reply', 'gitlab_resolve', 'gitlab_mr_create', 'gitlab_mr_update', 'gitlab_mr_close', 'gitlab_upload', 'gitlab_job_retry'])
  const follow = executorTools(host(gitlabForge, testGitlabDeployment()), { id: 't' } as Ticket).find(item => item.name === 'orchestrator_thread_follow')!
  expect(JSON.stringify(z.toJSONSchema(follow.schema))).toContain('such as gitlab:mr:<iid>')
})

it('writes only to the ticket\'s own Issues and MRs, never one it follows for context, nor for an ended ticket', async () => {
  const h = setup({ follows: [{ thread: 'gitlab:mr:9', own: true }, { thread: 'gitlab:issue:20', own: false }] })
  h.store.threads.save({ key: 'gitlab:issue:20', ref: { source: 'gitlab', id: 'issue:20' }, createdAt: '2026-09-01T00:00:00Z',
    subscriptions: ['t1'], context: ['t1'], correlated: [], pending: [], meta: {} })
  const calls = glab(h.commands, { 'issues/3/notes': (flags: string[]) => flags.includes('POST') ? { id: 77 } : [] })
  await expect(h.run('gitlab_reply', { kind: 'issue', iid: 4, text: 'hi' })).rejects.toThrow('#4 is not one of this ticket\'s GitLab threads; this ticket\'s GitLab threads are !9, #3')
  await expect(h.run('gitlab_reply', { kind: 'issue', iid: 20, text: 'hi' })).rejects.toThrow('#20 is not one of')
  // An MR's iid is no Issue's.
  await expect(h.run('gitlab_reply', { kind: 'issue', iid: 9, text: 'hi' })).rejects.toThrow('#9 is not one of')
  await expect(h.run('gitlab_resolve', { mr_iid: 3, discussion_id: 'abcdef12', resolved: true })).rejects.toThrow('!3 is not one of')
  expect(calls.reads).toEqual([])
  expect(await h.run('gitlab_reply', { kind: 'issue', iid: 3, text: 'hi' })).toEqual({ note_id: 77, url: `${WEB}/-/issues/3#note_77`, reused: false })
  h.store.tickets.save({ ...h.store.tickets.get('t1')!, ended: { at: '2026-09-02T00:00:00Z', by: 'executor', outcome: 'completed' } })
  await expect(h.run('gitlab_reply', { kind: 'issue', iid: 3, text: 'hi' })).rejects.toThrow('Ticket ended')
  h.store.close()
})

it('signs and marks a reply, posts it into its discussion, and posts nothing again when retried', async () => {
  for (const personal of [false, true]) {
    const h = setup({}, { personal })
    const posted: string[] = []
    const calls = glab(h.commands, {
      'merge_requests/9/notes': () => posted.map((body, index) => note(80 + index, 'agent-bot', body)),
      'merge_requests/9/discussions/abcdef12/notes': (flags: string[]) => { posted.push(bodyOf(flags, 'body')!); return { id: 80 } },
    })
    const args = { kind: 'mr', iid: 9, discussion_id: 'abcdef12', text: '没有改，因为它已经是默认值。' }
    expect(await h.run('gitlab_reply', args)).toMatchObject({ note_id: 80, reused: false })
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatch(personal
      ? /^\*\*\[superagent\]\*\*\n\n没有改，因为它已经是默认值。\n\n<sub>—— 由 DSH superagent 代 agent-bot 发出。👉 找 agent-bot 的 agent 请写 `@\u200bagent-bot agent:`；直接 @\u200bagent-bot 是找本人。<\/sub>\n\n<!-- dsh-superagent:[0-9a-f]{32} -->$/
      : /^没有改，因为它已经是默认值。\n\n<!-- dsh-superagent:[0-9a-f]{32} -->$/)
    // The same call finds its note by the marker; another text is another note.
    expect(await h.run('gitlab_reply', args)).toMatchObject({ note_id: 80, reused: true })
    expect(posted).toHaveLength(1)
    expect(calls.bare().filter(path => path?.endsWith('/discussions/abcdef12/notes'))).toHaveLength(1)
    h.store.close()
  }
})

it('opens an MR only from the ticket\'s branch, signs its description, and returns an open one of the account', async () => {
  const h = setup({}, { personal: true })
  let created: string[] = []
  const open: unknown[] = []
  glab(h.commands, {
    '': { default_branch: 'main' },
    merge_requests: (flags: string[]) => {
      if (!flags.includes('POST')) return open
      created = flags
      return agentMr(15, 'agent/fix-1')
    },
  })
  await expect(h.run('gitlab_mr_create', { source_branch: 'agent/other', title: 'Fix', description: 'Fixes the margin.' }))
    .rejects.toThrow('last path segment is fix-1')
  expect(await h.run('gitlab_mr_create', { source_branch: 'agent/fix-1', title: 'Fix', description: 'Fixes the margin.', draft: true, labels: ['agent'] }))
    .toEqual({ mr_number: 15, url: `${WEB}/-/merge_requests/15`, reused: false })
  expect(created).toEqual(expect.arrayContaining(['source_branch=agent/fix-1', 'target_branch=main', 'title=Draft: Fix', 'labels=agent']))
  expect(bodyOf(created, 'description')).toMatch(/^\*\*\[superagent\]\*\*\n\nFixes the margin\.\n\n<sub>— Posted by DSH superagent on behalf of agent-bot\. 👉 To reach agent-bot's agent, write `@\u200bagent-bot agent:`; mentioning @\u200bagent-bot reaches the person\.<\/sub>\n\n<!-- dsh-superagent:\w+ -->$/)
  // An MR the account already opened from the branch, such as one an earlier attempt opened, is returned as it is.
  open.push(agentMr(15, 'agent/fix-1'))
  expect(await h.run('gitlab_mr_create', { source_branch: 'agent/fix-1', title: 'Fix', description: 'Fixes the margin.' }))
    .toEqual({ mr_number: 15, url: `${WEB}/-/merge_requests/15`, reused: true })
  h.store.close()
})

it('opens no MR for a ticket that only answers a question', async () => {
  const h = setup()
  const base = h.store.tickets.get('t1')!
  h.store.tickets.save({ ...base, mandate: { ...base.mandate, answer: true } })
  const calls = glab(h.commands, {})
  await expect(h.run('gitlab_mr_create', { source_branch: 'agent/fix-1', title: 'Fix', description: 'Fixes the margin.' })).rejects.toThrow('opens no MR')
  expect(calls.reads).toEqual([])
  h.store.close()
})

it('updates an MR the ticket follows, re-signing its description and naming reviewers by id, and closes only one it opened', async () => {
  const h = setup()
  const calls = glab(h.commands, {
    'merge_requests/12': (flags: string[]) => flags.includes('PUT') ? agentMr(12, 'fix') : agentMr(12, 'fix', { title: 'Draft: Fix it' }),
    'members/all': [{ id: 5, username: 'Dana' }, { id: 6, username: 'danae' }],
    'merge_requests/9': (flags: string[]) => agentMr(9, 'agent/fix-1', flags.includes('state_event=close') ? { state: 'closed' } : {}),
    'merge_requests/9/notes': (flags: string[]) => flags.includes('POST') ? { id: 90 } : [],
  })
  await expect(h.run('gitlab_mr_update', { iid: 13, title: 'x' })).rejects.toThrow('!13 is not an MR this ticket follows')
  await expect(h.run('gitlab_mr_update', { iid: 12 })).rejects.toThrow('Name at least one change')
  await h.run('gitlab_mr_update', { iid: 12, draft: false, description: 'Now with tests.', reviewer_usernames: ['dana'], add_labels: ['ui'] })
  const put = calls.calls.find(call => call.path === 'merge_requests/12' && call.flags.includes('PUT'))!.flags
  expect(put).toEqual(expect.arrayContaining(['title=Fix it', 'add_labels=ui', 'reviewer_ids=[5]']))
  expect(bodyOf(put, 'description')).toMatch(/^Now with tests\.\n\n<!-- dsh-superagent:\w+ -->$/)
  // A new title keeps the draft state the MR has.
  await h.run('gitlab_mr_update', { iid: 12, title: 'Fix the margin' })
  expect(calls.calls.filter(call => call.path === 'merge_requests/12' && call.flags.includes('PUT')).at(-1)!.flags).toContain('title=Draft: Fix the margin')
  await expect(h.run('gitlab_mr_update', { iid: 12, reviewer_usernames: ['nobody'] })).rejects.toThrow('nobody is no member')
  await expect(h.run('gitlab_mr_close', { iid: 12, note: 'Carried by !20.' })).rejects.toThrow('!12 is not an MR this ticket opened')
  expect(await h.run('gitlab_mr_close', { iid: 9, note: 'Carried by !20.' })).toEqual({ mr_number: 9, state: 'closed', note_id: 90 })
  const order = calls.calls.filter(call => call.flags.includes('POST') || call.flags.includes('PUT')).map(call => call.path)
  expect(order.slice(-2)).toEqual(['merge_requests/9/notes', 'merge_requests/9'])
  h.store.close()
})

it('signs an updated description and a close note under personal, and leaves dedicated ones as they were', async () => {
  for (const personal of [false, true]) {
    const h = setup({}, { personal })
    const calls = glab(h.commands, {
      'merge_requests/12': (flags: string[]) => flags.includes('PUT') ? agentMr(12, 'fix') : agentMr(12, 'fix'),
      'merge_requests/9': (flags: string[]) => agentMr(9, 'agent/fix-1', flags.includes('state_event=close') ? { state: 'closed' } : {}),
      'merge_requests/9/notes': (flags: string[]) => flags.includes('POST') ? { id: 90 } : [],
    })
    await h.run('gitlab_mr_update', { iid: 12, description: 'Now with tests.' })
    const description = bodyOf(calls.calls.find(call => call.path === 'merge_requests/12' && call.flags.includes('PUT'))!.flags, 'description')
    expect(description).toMatch(personal
      ? /^\*\*\[superagent\]\*\*\n\nNow with tests\.\n\n<sub>— Posted by DSH superagent on behalf of agent-bot\. 👉 To reach agent-bot's agent, write `@\u200bagent-bot agent:`; mentioning @\u200bagent-bot reaches the person\.<\/sub>\n\n<!-- dsh-superagent:\w+ -->$/
      : /^Now with tests\.\n\n<!-- dsh-superagent:\w+ -->$/)
    expect(await h.run('gitlab_mr_close', { iid: 9, note: 'Carried by !20.' })).toEqual({ mr_number: 9, state: 'closed', note_id: 90 })
    const note = bodyOf(calls.calls.find(call => call.path === 'merge_requests/9/notes' && call.flags.includes('POST'))!.flags, 'body')
    expect(note).toMatch(personal
      ? /^\*\*\[superagent\]\*\*\n\nCarried by !20\.\n\n<sub>— Posted by DSH superagent on behalf of agent-bot\. 👉 To reach agent-bot's agent, write `@\u200bagent-bot agent:`; mentioning @\u200bagent-bot reaches the person\.<\/sub>\n\n<!-- dsh-superagent:\w+ -->$/
      : /^Carried by !20\.\n\n<!-- dsh-superagent:\w+ -->$/)
    h.store.close()
  }
})

it('uploads only a file inside the ticket directory, and retries only a job of the ticket\'s MRs', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ticket-')))
  mkdirSync(join(root, 'shots'))
  writeFileSync(join(root, 'shots', 'after.png'), 'png')
  writeFileSync(join(tmpdir(), 'outside.png'), 'png')
  const h = setup({ execution: { name: 'fix-1', directory: root, assignment: '' } })
  const calls = glab(h.commands, {
    uploads: { markdown: '![after](/uploads/a/after.png)', url: '/uploads/a/after.png' },
    'jobs/1': { id: 1, ref: 'agent/fix-1' },
    'jobs/2': { id: 2, ref: 'refs/merge-requests/12/head' },
    'jobs/3': { id: 3, ref: 'main' },
    'jobs/1/retry': { id: 101, status: 'pending', web_url: `${WEB}/-/jobs/101` },
    'jobs/2/retry': { id: 102, status: 'pending' },
    'merge_requests/9': agentMr(9, 'agent/fix-1'),
    'merge_requests/12': agentMr(12, 'fix'),
  })
  expect(await h.run('gitlab_upload', { path: 'shots/after.png' })).toEqual({ markdown: '![after](/uploads/a/after.png)', url: '/uploads/a/after.png' })
  expect(calls.calls.at(-1)!.flags).toEqual(['-X', 'POST', '--form', `file=@${join(root, 'shots', 'after.png')}`])
  await expect(h.run('gitlab_upload', { path: '../outside.png' })).rejects.toThrow(/inside the ticket directory|does not exist/)
  await expect(h.run('gitlab_upload', { path: 'shots' })).rejects.toThrow('is not a file')
  expect(await h.run('gitlab_job_retry', { job_id: 1 })).toEqual({ job_id: 101, status: 'pending', url: `${WEB}/-/jobs/101` })
  expect(await h.run('gitlab_job_retry', { job_id: 2 })).toMatchObject({ job_id: 102 })
  await expect(h.run('gitlab_job_retry', { job_id: 3 })).rejects.toThrow('Job 3 runs for main, which is no MR of this ticket')
  glab(h.commands, { 'jobs/4': refused(404, '404 Not Found') })
  await expect(h.run('gitlab_job_retry', { job_id: 4 })).rejects.toThrow('Job 4 is not in the project')
  h.store.close()
})

it('writes GitLab\'s draft prefix once', () => {
  expect(draftTitle('Draft: Fix', true)).toBe('Draft: Fix')
  expect(draftTitle('[Draft] Fix', false)).toBe('Fix')
  expect(draftTitle('Fix', true)).toBe('Draft: Fix')
  expect(z.string().parse(draftTitle('Fix', false))).toBe('Fix')
})

it('scopes every tool to the ticket\'s companion repository and refuses its other repositories\' threads', async () => {
  const deployment = testMultiRepoDeployment()
  const h = setup({ execution: execution('fix-web', { repoId: 'web' }),
    channels: [{ source: 'gitlab', thread: 'gitlab:web:issue:5', address: { kind: 'issue', iid: '5', repo: 'web', project: 'acme/web' } }],
    follows: [{ thread: 'gitlab:web:mr:7', own: true }, { thread: 'gitlab:web:mr:8', own: false }, { thread: 'gitlab:mr:9', own: true }] }, { deployment })
  const calls = glab(h.commands, {
    '43 ': { default_branch: 'main' },
    '43 issues/5/notes': (flags: string[]) => flags.includes('POST') ? { id: 77 } : [],
    '43 merge_requests': (flags: string[]) => flags.includes('POST') ? agentWebMr(15, 'agent/fix-web') : [],
    '43 merge_requests/8': (flags: string[]) => flags.includes('POST') ? {} : agentWebMr(8, 'agent/fix-web', { description: 'Now with tests.' }),
    '43 merge_requests/7': (flags: string[]) => flags.includes('PUT') ? agentWebMr(7, 'agent/fix-web', { state: 'closed' }) : agentWebMr(7, 'agent/fix-web'),
    '43 merge_requests/7/notes': (flags: string[]) => flags.includes('POST') ? { id: 90 } : [],
    '43 members/all': [{ id: 5, username: 'dana' }],
    '43 jobs/1': { id: 1, ref: 'agent/fix-web' },
    '43 jobs/1/retry': { id: 101, status: 'pending' },
  })
  // Main repository threads are outside the web ticket's scope: #3 is not listed and !9 is not followed.
  await expect(h.run('gitlab_reply', { kind: 'issue', iid: 3, text: 'hi' }))
    .rejects.toThrow('#3 is not one of this ticket\'s GitLab threads; this ticket\'s GitLab threads are !7, !8, #5')
  await expect(h.run('gitlab_reply', { kind: 'issue', iid: 9, text: 'hi' })).rejects.toThrow('#9 is not one of')
  await expect(h.run('gitlab_mr_close', { iid: 8, note: 'x' })).rejects.toThrow('!8 is not an MR this ticket opened')
  expect(calls.calls).toEqual([])
  // A reply on the web Issue goes to acme/web (project 43) and its page is on acme/web.
  expect(await h.run('gitlab_reply', { kind: 'issue', iid: 5, text: 'hi' })).toEqual({ note_id: 77, url: `${WEB_REPO}/-/issues/5#note_77`, reused: false })
  // The MR is opened in the ticket's repository, from the ticket's branch, and the already-open lookup checks project 43.
  expect(await h.run('gitlab_mr_create', { source_branch: 'agent/fix-web', title: 'Fix', description: 'Fixes the margin.', draft: true }))
    .toEqual({ mr_number: 15, url: `${WEB_REPO}/-/merge_requests/15`, reused: false })
  const create = calls.calls.filter(call => call.path === 'merge_requests' || call.path === '')
  expect(create.every(call => call.project === 43)).toBe(true)
  expect(create.at(-1)!.flags).toEqual(expect.arrayContaining(['source_branch=agent/fix-web', 'target_branch=main', 'title=Draft: Fix']))
  // Updating a followed web MR names reviewers from the web project and signs the description there.
  expect(await h.run('gitlab_mr_update', { iid: 8, description: 'Now with tests.', reviewer_usernames: ['dana'] }))
    .toEqual({ mr_number: 8, url: `${WEB_REPO}/-/merge_requests/8`, title: 'Fix the margin' })
  expect(calls.calls.find(call => call.path.startsWith('members/all'))?.project).toBe(43)
  const update = calls.calls.find(call => call.path === 'merge_requests/8' && call.flags.includes('PUT'))!
  expect(update.project).toBe(43)
  expect(update.flags.find(flag => flag.startsWith('description='))).toMatch(/^description=Now with tests\.\n\n(?:<sub>.*<\/sub>\n\n)?<!-- dsh-superagent:/s)
  expect(update.flags).toEqual(expect.arrayContaining(['reviewer_ids=[5]']))
  // Closing the web MR posts its note and closes it in project 43.
  expect(await h.run('gitlab_mr_close', { iid: 7, note: 'Carried by !20.' })).toEqual({ mr_number: 7, state: 'closed', note_id: 90 })
  // A job of the ticket's branch is retried in project 43.
  expect(await h.run('gitlab_job_retry', { job_id: 1 })).toEqual({ job_id: 101, status: 'pending', url: null })
  expect(calls.calls.every(call => call.project === 43)).toBe(true)
  // The main repository's threads and project are never addressed.
  expect(calls.calls.some(call => call.project === 42)).toBe(false)
  h.store.close()
})

it('lets a context ticket reply in its own repository\'s discussions but refuses every other GitLab write', async () => {
  const deployment = testMultiRepoDeployment()
  const h = setup({ execution: execution('ctx-web', { repoId: 'web', role: 'context' }),
    channels: [{ source: 'gitlab', thread: 'gitlab:web:issue:5', address: { kind: 'issue', iid: '5', repo: 'web', project: 'acme/web' } }],
    follows: [{ thread: 'gitlab:web:mr:7', own: true }] }, { deployment })
  const calls = glab(h.commands, { '43 issues/5/notes': (flags: string[]) => flags.includes('POST') ? { id: 71 } : [] })
  expect(await h.run('gitlab_reply', { kind: 'issue', iid: 5, text: 'Read and reported to the change ticket.' }))
    .toEqual({ note_id: 71, url: `${WEB_REPO}/-/issues/5#note_71`, reused: false })
  await expect(h.run('gitlab_resolve', { mr_iid: 7, discussion_id: 'abcdef12', resolved: true })).rejects.toThrow('context only')
  await expect(h.run('gitlab_mr_create', { source_branch: 'agent/ctx-web', title: 'Fix', description: 'Fixes.' })).rejects.toThrow('context only')
  await expect(h.run('gitlab_mr_update', { iid: 7, title: 'Fix' })).rejects.toThrow('context only')
  await expect(h.run('gitlab_mr_close', { iid: 7, note: 'done' })).rejects.toThrow('context only')
  await expect(h.run('gitlab_upload', { path: 'a.png' })).rejects.toThrow('context only')
  await expect(h.run('gitlab_job_retry', { job_id: 1 })).rejects.toThrow('context only')
  // Only the reply touched GitLab: its notes lookup and its note in project 43.
  expect(calls.calls.map(call => call.project)).toEqual([43, 43])
  expect(calls.bare()).toEqual(['issues/5/notes', 'issues/5/notes'])
  h.store.close()
})

it('keeps a primary ticket\'s scope to the primary repository even when it records a companion thread', async () => {
  const h = setup({ follows: [{ thread: 'gitlab:mr:9', own: true }, { thread: 'gitlab:web:mr:7', own: true }] })
  const calls = glab(h.commands, {})
  await expect(h.run('gitlab_mr_close', { iid: 7, note: 'x' })).rejects.toThrow('!7 is not an MR this ticket opened')
  await expect(h.run('gitlab_mr_update', { iid: 7, title: 'x' })).rejects.toThrow('!7 is not an MR this ticket follows')
  await expect(h.run('gitlab_reply', { kind: 'issue', iid: 7, text: 'x' })).rejects.toThrow('#7 is not one of this ticket\'s GitLab threads')
  expect(calls.calls).toEqual([])
  h.store.close()
})


it('writes on an additional GitLab server through that server\'s account, glab and project, and links there', async () => {
  const multi = testMultiGitlabDeployment({ gitlab: testGitlab({ cli: '/path/agent-glab' }), legacy: testLegacyGitlab({ cli: '/path/legacy-glab' }) })
  const h = gitlabHost({}, { deployment: multi })
  h.store.tickets.save(ticket('t1', { execution: execution('legacy-fix', { repoId: 'legacy' }),
    channels: [{ source: 'gitlab', thread: 'gitlab:legacy:issue:3', address: { kind: 'issue', iid: '3', repo: 'legacy', project: 'legacy/app' } }],
    follows: [{ thread: 'gitlab:legacy:mr:9', own: true }] }))
  const tools = new Map(gitlabTools(h.ctx, 't1').map(item => [item.name, item]))
  const run = (name: string, args: unknown) => { const found: Tool = tools.get(name)!; return found.execute(found.schema.parse(args), signal) }
  const legacy = 'gitlab.legacy.example.com'
  const posted: string[] = []
  const api = glabServers(h.commands, {
    [`${legacy} 101 issues/3/notes`]: (flags: string[]) => flags.includes('POST') ? { id: 77 } : [],
    [`${legacy} 101 merge_requests`]: (flags: string[]) => flags.includes('POST')
      ? { iid: 12, title: 'Legacy fix', web_url: 'https://gitlab.legacy.example.com/legacy/app/-/merge_requests/12' } : [],
    [`${legacy} 101`]: { default_branch: 'main' },
  })
  expect(await run('gitlab_reply', { kind: 'issue', iid: 3, text: 'On it.' })).toEqual({
    note_id: 77, url: 'https://gitlab.legacy.example.com/legacy/app/-/issues/3#note_77', reused: false })
  expect(posted).toEqual([])
  expect(api.calls.every(call => call.host === legacy && call.program === '/path/legacy-glab' && call.project === 101)).toBe(true)
  const post = api.calls.find(call => call.flags.includes('POST'))!
  expect(post.flags.find(flag => flag.startsWith('body='))).toMatch(/^body=On it\.\n\n<!-- dsh-superagent:[0-9a-f]{32} -->$/)
  expect(await run('gitlab_mr_create', { source_branch: 'agent/legacy-fix', title: 'Legacy fix', description: 'Fixes the legacy login.' })).toEqual({
    mr_number: 12, url: 'https://gitlab.legacy.example.com/legacy/app/-/merge_requests/12', reused: false })
  expect(api.calls.filter(call => call.host !== legacy || call.program !== '/path/legacy-glab' || call.project !== 101)).toEqual([])
  // The old server's MR is written with its own project id and account; no call reaches the primary server.
  expect(api.calls.filter(call => call.flags.includes('POST')).map(call => call.path)).toEqual(['issues/3/notes', 'merge_requests'])
  h.store.close()
})
