import { AGENT } from './fixtures/gitlab-identity.ts'
import { afterEach, expect, it, vi } from 'vitest'
import { Commands } from '../src/infra/commands.ts'
import { repoOf } from '../src/deployment.ts'
import { gitlabForge } from '../src/forge/gitlab.ts'
import { forgeOf } from '../src/forge/index.ts'
import { gitlabThreadContext, jobCheck, readGitlab, readGitlabPath } from '../src/sources/gitlab-read.ts'
import { ciCounts, ciFailures, ciSummary } from '../src/sources/github-read.ts'
import { noteTrigger, NoteSchema } from '../src/sources/gitlab-trigger.ts'
import { testGitlabDeployment, testMultiGitlabDeployment, testMultiRepoDeployment } from './fixtures/deployment.ts'
import { diffNote, discussion, gitlabHost, glab, glabServers, issue, mr, note, WEB, WEB_REPO, webIssue, webMr } from './fixtures/gitlab.ts'

const deployment = testMultiRepoDeployment()
const commands = new Commands(() => deployment, {}, new AbortController().signal)
const REPO = repoOf(deployment)
const WEB_REPO_ACCOUNT = repoOf(deployment, 'web')
afterEach(() => vi.restoreAllMocks())

it('registers the GitLab forge with its review parameter, resources and repository reads', () => {
  expect(forgeOf('gitlab')).toBe(gitlabForge)
  expect(gitlabForge).toMatchObject({ kind: 'gitlab', source: 'gitlab', setupFields: ['url', 'project', 'cli', 'identity', 'workerCli', 'trigger', 'repos', 'servers', 'extraRepos'], skill: 'gitlab',
    resource: { prefix: 'gitlab/' }, review: { param: { name: 'mr_number' } } })
  expect(gitlabForge.review.param.describe({ kind: 'gitlab', login: 'agent-bot', email: '', repository: '', web: '' })).toContain('agent-bot')
})

it('reads an Issue or MR as its author, time, title, state, description and an MR\'s branches', async () => {
  glab(commands, { 'merge_requests/34': mr(34, { draft: true, labels: ['ui'], description: 'Details' }) })
  expect(await readGitlab(commands, 'gitlab/merge_requests/34')).toEqual({ iid: 34, title: 'Fix the margin', state: 'opened', draft: true,
    source_branch: 'fix', target_branch: 'main', labels: ['ui'], id: '34', from: 'carol', at: '2026-09-09T00:00:00Z', text: 'Details',
    url: `${WEB}/-/merge_requests/34` })
})

it('reads a page of notes as messages, without system notes other than review decisions, and names the next page', async () => {
  const notes = [note(1, 'alice', 'first'), note(2, 'alice', 'added 1 commit', { system: true }), note(3, 'carol', 'approved this merge request', { system: true }),
    diffNote(4, 'review_bot', 'nit'), ...Array.from({ length: 16 }, (_, index) => note(10 + index, 'alice', 'more'))]
  const api = glab(commands, { 'issues/12': issue(12), 'issues/12/notes': notes })
  const page = await readGitlab(commands, 'gitlab/issues/12/notes/2') as { messages: Record<string, unknown>[]; next_resource: string }
  expect(api.reads.at(-1)).toBe('issues/12/notes?sort=asc&order_by=created_at&per_page=20&page=2')
  expect(page.next_resource).toBe('gitlab/issues/12/notes/3')
  expect(page.messages.slice(0, 3)).toEqual([
    { id: '1', from: 'alice', at: '2026-09-09T00:00:01Z', text: 'first', url: `${WEB}/-/issues/12#note_1` },
    { id: '3', from: 'carol', at: '2026-09-09T00:00:03Z', text: 'approved this merge request', url: `${WEB}/-/issues/12#note_3` },
    { id: '4', from: 'review_bot', at: '2026-09-09T00:00:04Z', text: 'nit', bot: true, url: `${WEB}/-/issues/12#note_4`, path: 'src/render.ts', line: 43 }])
})

it('reads one discussion, each later note replying to its first', async () => {
  glab(commands, { 'merge_requests/34': mr(34), 'merge_requests/34/discussions/abcdef12': discussion('abcdef12', [diffNote(1, 'carol', 'why?'), note(2, 'alice', 'because')]) })
  const read = await readGitlab(commands, 'gitlab/merge_requests/34/discussion/abcdef12') as { messages: { id: string; reply_to?: string }[] }
  expect(read.messages.map(message => [message.id, message.reply_to])).toEqual([['1', undefined], ['2', '1']])
})

it('rejects unsupported or escaping resources without a request', async () => {
  const api = glab(commands, {})
  for (const resource of ['gitlab/../x', 'gitlab/issues/1/pipelines', 'gitlab/merge_requests/1/pipelines/2', 'gitlab/issues/1?x=1',
    'gitlab/issues/1/discussion/12', 'gitlab/issues/1/notes/abc', 'gitlab/pulls/1', 'github/issues/1']) {
    await expect(readGitlab(commands, resource), resource).rejects.toThrow()
  }
  expect(api.run).not.toHaveBeenCalled()
})

it('maps pipeline jobs onto CI checks: failures that may not fail, cancels, skips and running jobs', () => {
  const jobs = [{ name: 'lint', status: 'failed', allow_failure: false }, { name: 'flaky', status: 'failed', allow_failure: true },
    { name: 'e2e', status: 'canceled' }, { name: 'unit', status: 'success' }, { name: 'deploy', status: 'manual' },
    { name: 'docs', status: 'skipped' }, { name: 'build', status: 'running' }, { name: 'pack', status: 'pending' }]
  const snapshot = { head: 'abc1234def', checks: jobs.map(jobCheck), statuses: [] }
  expect(ciCounts(snapshot)).toEqual({ failed: 2, running: 2 })
  expect(ciFailures(snapshot)).toEqual(['e2e', 'lint'])
  expect(ciSummary(snapshot, 'MR !34', 'gitlab/merge_requests/34/pipelines')).toBe(
    'CI failed 2/8 on MR !34 at abc1234: lint, e2e; 2 still running\nRead gitlab/merge_requests/34/pipelines for every check.')
})

it('reads an MR\'s head pipeline and a commit\'s newest pipeline as CI snapshots', async () => {
  const api = glab(commands, { 'merge_requests/34': mr(34, { head_pipeline: { id: 9, sha: 'abc1234def', status: 'failed' } }),
    'pipelines/9/jobs': [{ name: 'unit', status: 'success' }, { name: 'lint', status: 'failed', allow_failure: false }],
    pipelines: [{ id: 9, sha: 'abc1234def' }] })
  const mrChecks = { head: 'abc1234def', checks: [{ name: 'lint', status: 'completed', conclusion: 'failure' },
    { name: 'unit', status: 'completed', conclusion: 'success' }], statuses: [] }
  expect(await readGitlab(commands, 'gitlab/merge_requests/34/pipelines')).toEqual(mrChecks)
  expect(await readGitlab(commands, 'gitlab/commits/abc1234def/pipelines')).toEqual(mrChecks)
  expect(api.reads).toContain('pipelines?sha=abc1234def&order_by=id&sort=desc&per_page=1')
  glab(commands, { 'merge_requests/35': mr(35) })
  expect(await readGitlab(commands, 'gitlab/merge_requests/35/pipelines')).toEqual({ head: 'abc1234def', checks: [], statuses: [] })
})

it('reads files and directories of the default branch, and refuses hidden paths', async () => {
  const api = glab(commands, { '': { default_branch: 'main' }, 'repository/files/src%2Findex.ts/raw': 'export {}\n',
    'repository/tree': [{ name: 'b.ts' }, { name: '.env' }, { name: 'a.ts' }, { name: 'node_modules' }] })
  expect(await readGitlabPath(commands, REPO, 'src/index.ts', 'file')).toBe('export {}\n')
  expect(await readGitlabPath(commands, REPO, 'src', 'directory')).toBe('a.ts\nb.ts')
  expect(api.reads).toEqual(['', 'repository/files/src%2Findex.ts/raw?ref=main', '', 'repository/tree?path=src&ref=main&per_page=100'])
  for (const path of ['.git/config', 'src/../x', 'node_modules/a']) await expect(readGitlabPath(commands, REPO, path, 'file')).rejects.toThrow('non-hidden')
})

it('gives an assessment of a threaded note its discussion, and of another note the conversation by page', async () => {
  const thread = [note(1, 'carol', 'why?'), note(2, 'alice', '@agent-bot see above')]
  glab(commands, { 'merge_requests/34': mr(34), 'merge_requests/34/discussions/abcdef12': discussion('abcdef12', thread),
    'merge_requests/34/notes': thread })
  const trigger = noteTrigger(NoteSchema.parse(thread[1]), { id: 'abcdef12', individual_note: false },
    { iid: 34, isMr: true, url: `${WEB}/-/merge_requests/34` }, AGENT)!
  const context = gitlabThreadContext
  const read = await context.read(commands, trigger, 'thread', undefined, {})
  expect(read).toMatchObject({ status: 'discussion' })
  expect(read.messages.map(message => message.id)).toEqual([`${WEB}/-/merge_requests/34#note_1`, `${WEB}/-/merge_requests/34#note_2`])
  expect(context.messageId(trigger)).toBe(read.messages[1]!.id)
  expect((await context.read(commands, trigger, 'parent', undefined, {})).messages.map(message => message.id)).toEqual([read.messages[0]!.id])
  const plain = { ...trigger, channel: { ...trigger.channel!, address: { kind: 'mr', iid: '34' } } }
  const page = await context.read(commands, plain, 'thread', undefined, {})
  expect(page.messages.map(message => message.id)).toEqual([`${WEB}/-/merge_requests/34`, ...read.messages.map(message => message.id)])
  expect(page.next).toBeUndefined()
})

it('reads companion repository originals under gitlab/<repoId>/…, keeping the primary repository\'s paths', async () => {
  const api = glab(commands, {
    '43 merge_requests/7': webMr(7, { description: 'Web details' }),
    '43 issues/12': webIssue(12),
    '43 issues/12/notes': Array.from({ length: 20 }, (_, index) => note(10 + index, 'alice', `web ${index}`)),
  })
  expect(await readGitlab(commands, 'gitlab/web/merge_requests/7')).toMatchObject({ iid: 7, title: 'Fix the margin', text: 'Web details',
    url: `${WEB_REPO}/-/merge_requests/7` })
  const page = await readGitlab(commands, 'gitlab/web/issues/12/notes/1') as { next_resource: string; messages: unknown[] }
  expect(page.next_resource).toBe('gitlab/web/issues/12/notes/2')
  expect(page.messages).toHaveLength(20)
  expect(api.calls.map(call => call.project)).toEqual([43, 43, 43])
  // `gitlab/main/…` names the primary repository explicitly, while `gitlab/…` keeps its old paths.
  vi.restoreAllMocks()
  const primary = glab(commands, { merge_requests: undefined, '42 merge_requests/34': mr(34) })
  expect(await readGitlab(commands, 'gitlab/main/merge_requests/34')).toMatchObject({ iid: 34 })
  expect(primary.calls.map(call => call.project)).toEqual([42])
  // An unconfigured repository id is refused as unknown, without any request.
  await expect(readGitlab(commands, 'gitlab/ghost/merge_requests/1')).rejects.toThrow('Unknown repository "ghost"; this deployment\'s repositories are main, web')
  expect(primary.calls).toHaveLength(1)
})

it('reads a companion repository\'s files from its own default branch', async () => {
  const api = glab(commands, { '43 ': { default_branch: 'develop' }, '43 repository/files/README.md/raw': 'web readme\n',
    '43 repository/tree': [{ name: 'b.ts' }, { name: 'a.ts' }] })
  expect(await readGitlabPath(commands, WEB_REPO_ACCOUNT, 'README.md', 'file')).toBe('web readme\n')
  expect(await readGitlabPath(commands, WEB_REPO_ACCOUNT, '', 'directory')).toBe('a.ts\nb.ts')
  expect(api.calls.every(call => call.project === 43)).toBe(true)
  expect(api.reads).toEqual(['', 'repository/files/README.md/raw?ref=develop', '', 'repository/tree?ref=develop&per_page=100'])
})

it('reads a companion review and path through the forge with its repository', async () => {
  const h = gitlabHost({}, { deployment: testMultiRepoDeployment() })
  const api = glab(h.commands, { '43 merge_requests/7': webMr(7), '42 merge_requests/7': mr(7) })
  const signal = new AbortController().signal
  expect(await gitlabForge.review.read(h.ctx, repoOf(h.deployment, 'web'), 7, signal)).toMatchObject({ iid: 7, web_url: `${WEB_REPO}/-/merge_requests/7` })
  expect(api.calls.map(call => call.project)).toEqual([43])
  // The same iid of the primary repository is read through its own repository.
  expect(await gitlabForge.review.read(h.ctx, repoOf(h.deployment), 7, signal)).toMatchObject({ iid: 7, web_url: `${WEB}/-/merge_requests/7` })
  expect(api.calls.map(call => call.project)).toEqual([43, 42])
  // The forge's readPath takes the repository to read; its resource reader takes the repository prefix.
  vi.restoreAllMocks()
  const paths = glab(h.commands, { '43 ': { default_branch: 'main' }, '43 repository/files/src%2Findex.ts/raw': 'web export\n',
    '43 merge_requests/7': webMr(7) })
  expect(await gitlabForge.readPath(h.commands, repoOf(h.deployment, 'web'), 'src/index.ts', 'file')).toBe('web export\n')
  expect(paths.calls.every(call => call.project === 43)).toBe(true)
  expect(await gitlabForge.resource.read(h.commands, 'gitlab/web/merge_requests/7')).toMatchObject({ iid: 7 })
  h.store.close()
})

it('reads a companion Trigger\'s thread context from its own repository, and the primary Trigger\'s from the primary one', async () => {
  const thread = [note(1, 'carol', 'why?'), note(2, 'alice', '@agent-bot see above')]
  const api = glab(commands, { '43 merge_requests/7': webMr(7), '43 merge_requests/7/discussions/abcdef12': discussion('abcdef12', thread),
    '43 merge_requests/7/notes': thread })
  const trigger = noteTrigger(NoteSchema.parse(thread[1]), { id: 'abcdef12', individual_note: false },
    { iid: 7, isMr: true, url: `${WEB_REPO}/-/merge_requests/7`, repo: { id: 'web', project: 'acme/web' } }, AGENT)!
  expect(trigger.meta.repoId).toBe('web')
  const read = await gitlabThreadContext.read(commands, trigger, 'thread', undefined, {})
  expect(read.messages.map(message => message.id)).toEqual([`${WEB_REPO}/-/merge_requests/7#note_1`, `${WEB_REPO}/-/merge_requests/7#note_2`])
  expect(api.calls.every(call => call.project === 43)).toBe(true)
  vi.restoreAllMocks()
  const main = glab(commands, { 'merge_requests/34': mr(34), 'merge_requests/34/discussions/abcdef12': discussion('abcdef12', thread) })
  const plain = noteTrigger(NoteSchema.parse(thread[1]), { id: 'abcdef12', individual_note: false },
    { iid: 34, isMr: true, url: `${WEB}/-/merge_requests/34` }, AGENT)!
  await gitlabThreadContext.read(commands, plain, 'thread', undefined, {})
  expect(main.calls.every(call => call.project === 42)).toBe(true)
})


it('reads an additional GitLab server\'s originals and files through that server', async () => {
  const multi = testMultiGitlabDeployment()
  const h = gitlabHost({}, { deployment: multi })
  const old = 'gitlab.legacy.example.com'
  const oldWeb = 'https://gitlab.legacy.example.com/legacy/app'
  const legacyMr = mr(7, { project_id: 101, source_project_id: 101, target_project_id: 101, web_url: `${oldWeb}/-/merge_requests/7` })
  const api = glabServers(h.commands, {
    [`${old} 101 merge_requests/7`]: legacyMr,
    [`${old} 101`]: { default_branch: 'main' },
    [`${old} 101 repository/files/src%2Flegacy.ts/raw`]: 'legacy export\n',
  })
  expect(await readGitlab(h.commands, 'gitlab/legacy/merge_requests/7')).toMatchObject({ iid: 7, url: `${oldWeb}/-/merge_requests/7` })
  expect(await gitlabForge.readPath(h.commands, repoOf(h.deployment, 'legacy'), 'src/legacy.ts', 'file')).toBe('legacy export\n')
  expect(await gitlabForge.resource.read(h.commands, 'gitlab/legacy/merge_requests/7')).toMatchObject({ iid: 7 })
  expect(api.calls.every(call => call.host === old && call.project === 101)).toBe(true)
  h.store.close()
})
