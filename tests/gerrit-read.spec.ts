import { afterEach, expect, it, vi } from 'vitest'
import { repoOf } from '../src/deployment.ts'
import { gerritForge } from '../src/forge/gerrit.ts'
import { forgeOf } from '../src/forge/index.ts'
import { gerritThreadContext, readGerrit, readPath, flatComments } from '../src/sources/gerrit-read.ts'
import { changeMessageTrigger, changeRef, commentTrigger, ChangeSchema, type Change, type Comments } from '../src/sources/gerrit-trigger.ts'
import { AGENT, ALICE, CHANGE_URL, change, commentsOf, comment, gerritApi, gerritHost, GERRIT_URL, message, testGerritRepo, testMixedGerritDeployment,
  testMultiRepoGerritDeployment, user, webChange } from './fixtures/gerrit.ts'

afterEach(() => { vi.restoreAllMocks() })
const parsed = (value: unknown): Change => ChangeSchema.parse(value)
const MAIN = { id: 'main', project: 'acme/widgets' }
const WEB = { id: 'web', project: 'acme/web' }
const base64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64')
/** A change of `acme/gerrit-app` in the mixed deployment's Gerrit connection (repository id `gerrit`). */
const mixedChange = (number: number, fields: Record<string, unknown> = {}) => change(number, { project: 'acme/gerrit-app', ...fields })

it('reads a file through the REST content endpoint and a directory through Gitiles, encoding project, branch and path', async () => {
  const h = gerritHost({}, { deployment: testMultiRepoGerritDeployment() })
  const api = gerritApi({
    'projects/acme%2Fwidgets/branches/main/files/src%2Findex.ts/content': { content: base64('export {}\n') },
    'plugins/gitiles/acme/widgets/+/refs/heads/main?format=JSON': { entries: [{ name: 'b.ts', type: 'blob' }, { name: '.env' }, { name: 'a.ts' }, { name: 'node_modules' }] },
    'plugins/gitiles/acme/widgets/+/refs/heads/main/src?format=JSON': { entries: [{ name: 'z.ts', type: 'blob' }, { name: 'a.ts' }] },
    'projects/acme%2Fweb/branches/main/files/README.md/content': { content: base64('web readme\n') },
    'projects/acme%2Fweb/branches/release%2F1.0/files/doc%2Fguide.md/content': { content: base64('release\n') },
    'plugins/gitiles/acme/web/+/refs/heads/release/1.0?format=JSON': { entries: [{ name: 'doc', type: 'tree' }] },
  })
  const main = repoOf(h.deployment)
  expect(await readPath(h.commands, main, 'src/index.ts', 'file')).toBe('export {}\n')
  expect(await readPath(h.commands, main, '', 'directory')).toBe('a.ts\nb.ts')
  expect(await readPath(h.commands, main, 'src', 'directory')).toBe('a.ts\nz.ts')
  expect(api.reads()[0]).toBe('projects/acme%2Fwidgets/branches/main/files/src%2Findex.ts/content')
  expect(api.reads()[1]).toBe('plugins/gitiles/acme/widgets/+/refs/heads/main?format=JSON')
  expect(api.reads()[2]).toBe('plugins/gitiles/acme/widgets/+/refs/heads/main/src?format=JSON')
  // The companion repository reads from its own default branch, and a branch with a slash is encoded per endpoint.
  expect(await readPath(h.commands, repoOf(h.deployment, 'web'), 'README.md', 'file')).toBe('web readme\n')
  const release = { ...repoOf(h.deployment, 'web'), defaultBranch: 'release/1.0' }
  expect(await readPath(h.commands, release, 'doc/guide.md', 'file')).toBe('release\n')
  expect(await readPath(h.commands, release, '', 'directory')).toBe('doc')
  expect(api.reads().at(-2)).toBe('projects/acme%2Fweb/branches/release%2F1.0/files/doc%2Fguide.md/content')
  expect(api.reads().at(-1)).toBe('plugins/gitiles/acme/web/+/refs/heads/release/1.0?format=JSON')
  h.store.close()
})

it('falls back to master when the repository has no default branch, and refuses hidden or escaping paths without a request', async () => {
  const h = gerritHost()
  const api = gerritApi({ 'projects/acme%2Fwidgets/branches/master/files/README.md/content': { content: base64('hi\n') },
    'plugins/gitiles/acme/widgets/+/refs/heads/master?format=JSON': { entries: [{ name: 'x.ts' }] } })
  const repo = { ...repoOf(h.deployment), defaultBranch: undefined }
  expect(await readPath(h.commands, repo, 'README.md', 'file')).toBe('hi\n')
  expect(await readPath(h.commands, repo, '', 'directory')).toBe('x.ts')
  expect(api.reads()).toEqual(['projects/acme%2Fwidgets/branches/master/files/README.md/content', 'plugins/gitiles/acme/widgets/+/refs/heads/master?format=JSON'])
  for (const path of ['.git/config', 'src/../x', 'node_modules/a', 'src/.env']) {
    await expect(readPath(h.commands, repoOf(h.deployment), path, 'file'), path).rejects.toThrow('non-hidden')
    await expect(readPath(h.commands, repoOf(h.deployment), path, 'directory'), path).rejects.toThrow('non-hidden')
  }
  expect(api.calls).toHaveLength(2)
  // An empty listing or a 404 is not a directory; a 500 is reported as is.
  gerritApi({ 'plugins/gitiles/acme/widgets/+/refs/heads/main?format=JSON': { entries: [] } })
  await expect(readPath(h.commands, repoOf(h.deployment), '', 'directory')).rejects.toThrow(' is not a directory')
  gerritApi({})
  await expect(readPath(h.commands, repoOf(h.deployment), 'missing', 'directory')).rejects.toThrow('missing is not a directory')
  h.store.close()
})

it('reads a change summary, its messages and its inline comments as model-facing records', async () => {
  const h = gerritHost()
  const api = gerritApi({
    'changes/acme%2Fwidgets~12': change(12, { topic: 'fix-margin', submitted: null,
      messages: [message('m1', ALICE, 'Uploaded patch set 1.', { tag: 'autogenerated:gerrit:newPatchSet', date: '2026-09-09 00:00:00.000000000' }),
        message('m2', user('bob'), 'looks fine', { date: '2026-09-09 01:00:00.000000000' })],
      labels: { 'Code-Review': {} } }),
    'changes/acme%2Fwidgets~12/comments': {
      'src/a.ts': [comment('c1', ALICE, 'root', { line: 10, updated: '2026-09-09 00:30:00.000000000' }),
        comment('c2', user('bob'), 'reply', { line: undefined, in_reply_to: 'c1', range: { start_line: 9, end_line: 12 }, updated: '2026-09-09 02:00:00.000000000' })],
      '/COMMIT_MSG': [comment('c3', ALICE, 'commit message nit', { line: undefined, updated: '2026-09-09 03:00:00.000000000' })],
    },
  })
  expect(await readGerrit(h.commands, 'gerrit/changes/12')).toEqual({ number: 12, change_id: `I${String(12).padStart(40, '0')}`, project: 'acme/widgets',
    branch: 'main', subject: 'Fix the margin', status: 'NEW', topic: 'fix-margin', owner: 'alice', created: '2026-09-09T00:00:00.000Z',
    updated: '2026-09-09T00:00:00.000Z', current_revision: 'abc1234def5678', revision_number: 1, url: CHANGE_URL })
  expect(api.reads()[0]).toBe('changes/acme%2Fwidgets~12?o=MESSAGES&o=DETAILED_ACCOUNTS&o=CURRENT_REVISION&o=DETAILED_LABELS')
  const messages = await readGerrit(h.commands, 'gerrit/changes/12/messages') as { messages: Record<string, unknown>[] }
  expect(messages).toEqual({ messages: [
    { id: `${CHANGE_URL}#message-m1`, from: 'alice', at: '2026-09-09T00:00:00.000Z', text: 'Uploaded patch set 1.', bot: true, url: `${CHANGE_URL}#message-m1` },
    { id: `${CHANGE_URL}#message-m2`, from: 'bob', at: '2026-09-09T01:00:00.000Z', text: 'looks fine', url: `${CHANGE_URL}#message-m2` }] })
  const comments = await readGerrit(h.commands, 'gerrit/changes/12/comments') as { messages: Record<string, unknown>[] }
  expect(api.reads()[3]).toBe('changes/acme%2Fwidgets~12/comments')
  expect(comments.messages).toEqual([
    { id: `${CHANGE_URL}#comment-c1`, from: 'alice', at: '2026-09-09T00:30:00.000Z', text: 'root', url: `${CHANGE_URL}#comment-c1`, path: 'src/a.ts', line: 10 },
    { id: `${CHANGE_URL}#comment-c2`, from: 'bob', at: '2026-09-09T02:00:00.000Z', text: 'reply', url: `${CHANGE_URL}#comment-c2`, path: 'src/a.ts', line: 12,
      reply_to: `${CHANGE_URL}#comment-c1` },
    { id: `${CHANGE_URL}#comment-c3`, from: 'alice', at: '2026-09-09T03:00:00.000Z', text: 'commit message nit', url: `${CHANGE_URL}#comment-c3`, path: '/COMMIT_MSG' }])
  expect(flatComments(commentsOf('src/b.ts', [comment('c4', ALICE, 'x', { updated: '2026-09-09 04:00:00.000000000' })]) as unknown as Comments)).toEqual([
    { path: 'src/b.ts', comment: expect.objectContaining({ id: 'c4', path: 'src/b.ts' }) }])
  h.store.close()
})

it('summarizes the current label votes in the change summary, since pure votes and label changes never wake the agent', async () => {
  const h = gerritHost()
  gerritApi({ 'changes/acme%2Fwidgets~12': change(12, { labels: {
    'Code-Review': { approved: { _account_id: ALICE._account_id, username: 'alice', email: 'alice@example.com' },
      all: [{ value: 2, date: '2026-09-09 00:10:00.000000000', _account_id: ALICE._account_id, username: 'alice', email: 'alice@example.com' },
        { value: 0, date: '2026-09-09 00:11:00.000000000', _account_id: 1000002 }, { value: -1, date: '2026-09-09 00:12:00.000000000', _account_id: 1000003, username: 'bob' }] },
    'Verified': { all: [{ value: 0, date: '2026-09-09 00:13:00.000000000', _account_id: 1000002 }] },
    'Unused-Label': { value: 0 },
  } }) })
  const summary = await readGerrit(h.commands, 'gerrit/changes/12') as Record<string, unknown>
  expect(summary.labels).toEqual({ 'Code-Review': { votes: [{ by: 'alice', value: 2, at: '2026-09-09T00:10:00.000Z' },
    { by: 'bob', value: -1, at: '2026-09-09T00:12:00.000Z' }], approved: 'alice' } })
  // A change with no votes carries no `labels` field at all.
  gerritApi({ 'changes/acme%2Fwidgets~12': change(12, { labels: { 'Code-Review': { all: [] } } }) })
  expect(await readGerrit(h.commands, 'gerrit/changes/12')).not.toHaveProperty('labels')
  h.store.close()
})

it('marks agent and owner messages under personal identity, and treats service accounts and system messages as bots', async () => {
  const personal = gerritHost({}, { deployment: { ...testMultiRepoGerritDeployment(),
    gerrit: { ...testMultiRepoGerritDeployment().gerrit!, identity: 'personal', login: 'alice', trigger: 'agent' } } })
  gerritApi({
    'changes/acme%2Fwidgets~12': change(12, { messages: [
      message('m1', ALICE, 'agent: host reply', { tag: 'dsh-superagent:outbox-1', date: '2026-09-09 00:00:00.000000000' }),
      message('m2', ALICE, 'my own note', { date: '2026-09-09 00:01:00.000000000' }),
      message('m3', user('bob'), 'bob writes', { date: '2026-09-09 00:02:00.000000000' }),
      message('m4', ALICE, 'Change merged', { tag: 'autogenerated:gerrit:merged', date: '2026-09-09 00:03:00.000000000' })] }),
    'changes/acme%2Fwidgets~12/comments': commentsOf('src/a.ts', [
      comment('c1', ALICE, 'agent: inline reply', { tag: 'dsh-superagent:outbox-2', updated: '2026-09-09 00:04:00.000000000' }),
      comment('c2', ALICE, 'owner inline note', { updated: '2026-09-09 00:05:00.000000000' }),
      comment('c3', { _account_id: 7, username: 'svc', tags: ['SERVICE_USER'] }, 'service inline', { updated: '2026-09-09 00:06:00.000000000' })]),
  })
  const messages = await readGerrit(personal.commands, 'gerrit/changes/12/messages') as { messages: Record<string, unknown>[] }
  expect(messages.messages.map(message => [message.from, message.agent, message.owner, message.bot])).toEqual([
    ['alice', true, undefined, undefined], ['alice', undefined, true, undefined], ['bob', undefined, undefined, undefined], ['alice', undefined, undefined, true]])
  const comments = await readGerrit(personal.commands, 'gerrit/changes/12/comments') as { messages: Record<string, unknown>[] }
  expect(comments.messages.map(item => [item.from, item.agent, item.owner, item.bot])).toEqual([
    ['alice', true, undefined, undefined], ['alice', undefined, true, undefined], ['svc', undefined, undefined, true]])
  personal.store.close()
})

it('reads companion and mixed-connection originals under gerrit/<repoId>/…, defaulting to the first Gerrit repository', async () => {
  const multi = gerritHost({}, { deployment: testMultiRepoGerritDeployment() })
  const multiApi = gerritApi({ 'changes/acme%2Fweb~7': webChange(7), 'changes/acme%2Fwidgets~12': change(12) })
  expect(await readGerrit(multi.commands, 'gerrit/web/changes/7')).toMatchObject({ number: 7, project: 'acme/web',
    url: 'https://gerrit.example.com/c/acme/web/+/7' })
  // An explicit `main` names the primary Gerrit repository, as on GitLab.
  expect(await readGerrit(multi.commands, 'gerrit/main/changes/12')).toMatchObject({ number: 12 })
  expect(multiApi.bare()).toEqual(['changes/acme%2Fweb~7', 'changes/acme%2Fwidgets~12'])
  await expect(readGerrit(multi.commands, 'gerrit/ghost/changes/1')).rejects.toThrow('gerrit/changes/<number>')
  await expect(readGerrit(multi.commands, 'gitlab/changes/1')).rejects.toThrow('Unknown context resource')
  multi.store.close()

  const mixed = gerritHost({}, { deployment: testMixedGerritDeployment() })
  const mixedApi = gerritApi({ 'changes/acme%2Fgerrit-app~12': mixedChange(12), 'changes/acme%2Fproto~3': change(3, { project: 'acme/proto' }) })
  // `gerrit/changes/12` addresses the Gerrit connection's primary repository, whose id is `gerrit` in a mixed deployment.
  expect(await readGerrit(mixed.commands, 'gerrit/changes/12')).toMatchObject({ number: 12, project: 'acme/gerrit-app' })
  expect(await readGerrit(mixed.commands, 'gerrit/proto/changes/3')).toMatchObject({ number: 3, project: 'acme/proto' })
  expect(await readGerrit(mixed.commands, 'gerrit/gerrit/changes/12')).toMatchObject({ number: 12, project: 'acme/gerrit-app' })
  expect(mixedApi.calls.map(call => call.path)).toEqual(expect.arrayContaining(['changes/acme%2Fgerrit-app~12?o=MESSAGES&o=DETAILED_ACCOUNTS&o=CURRENT_REVISION&o=DETAILED_LABELS',
    'changes/acme%2Fproto~3?o=MESSAGES&o=DETAILED_ACCOUNTS&o=CURRENT_REVISION&o=DETAILED_LABELS']))
  // `main` is the primary GitLab repository here, not a Gerrit one.
  await expect(readGerrit(mixed.commands, 'gerrit/main/changes/12')).rejects.toThrow('Repository "main" is not a Gerrit repository')
  mixed.store.close()
})

it('rejects unsupported resources without any request', async () => {
  const h = gerritHost({}, { deployment: testMultiRepoGerritDeployment() })
  const api = gerritApi({})
  for (const resource of ['gerrit/changes', 'gerrit/changes/0', 'gerrit/changes/12/other', 'gerrit/../x', 'gerrit/changes/12?x=1', 'gerrit/web/changes/7/messages/1']) {
    await expect(readGerrit(h.commands, resource), resource).rejects.toThrow()
  }
  expect(api.calls).toEqual([])
  h.store.close()
})

it('gives a change-message Trigger its whole change conversation, ordered by time, with every message and inline comment', async () => {
  const h = gerritHost()
  gerritApi({
    'changes/acme%2Fwidgets~12': change(12, { messages: [
      message('m1', ALICE, '@agent-bot first', { date: '2026-09-09 00:00:00.000000000' }),
      message('m2', user('bob'), 'a later reply', { date: '2026-09-09 01:00:00.000000000' })] }),
    'changes/acme%2Fwidgets~12/comments': commentsOf('src/a.ts', [
      comment('c1', user('bob'), 'inline root', { updated: '2026-09-09 00:30:00.000000000' }),
      comment('c2', ALICE, '@agent-bot inline reply', { in_reply_to: 'c1', updated: '2026-09-09 02:00:00.000000000' })]),
  })
  const trigger = changeMessageTrigger(message('m1', ALICE, '@agent-bot first'), changeRef(MAIN, 12, GERRIT_URL), AGENT)!
  const context = gerritThreadContext
  expect(context.messageId(trigger)).toBe(`${CHANGE_URL}#message-m1`)
  const read = await context.read(h.commands, trigger, 'thread', undefined, {})
  expect(read.status).toBe('change')
  expect(read.messages.map(item => item.id)).toEqual([`${CHANGE_URL}#message-m1`, `${CHANGE_URL}#comment-c1`, `${CHANGE_URL}#message-m2`,
    `${CHANGE_URL}#comment-c2`])
  expect(read.body).toMatchObject({ status: 'change' })
  // A change-level Trigger has no distinct root or parent message: all three parts read the conversation.
  expect((await context.read(h.commands, trigger, 'root', undefined, {})).messages.map(item => item.id)).toEqual(read.messages.map(item => item.id))
  expect((await context.read(h.commands, trigger, 'parent', undefined, {})).messages.map(item => item.id)).toEqual(read.messages.map(item => item.id))
  h.store.close()
})

it('gives an inline comment Trigger its reply thread, with root and parent parts', async () => {
  const h = gerritHost()
  gerritApi({
    'changes/acme%2Fwidgets~12': change(12, { messages: [message('m1', ALICE, 'general', { date: '2026-09-09 00:00:00.000000000' })] }),
    'changes/acme%2Fwidgets~12/comments': commentsOf('src/a.ts', [
      comment('c1', ALICE, 'root', { updated: '2026-09-09 00:10:00.000000000' }),
      comment('c2', user('bob'), 'first reply', { in_reply_to: 'c1', updated: '2026-09-09 00:20:00.000000000' }),
      comment('c3', ALICE, '@agent-bot nested reply', { in_reply_to: 'c2', updated: '2026-09-09 00:30:00.000000000' }),
      comment('c4', ALICE, 'other thread', { line: 99, updated: '2026-09-09 00:25:00.000000000' })]),
  })
  const ref = changeRef(MAIN, 12, GERRIT_URL)
  const nested = commentTrigger(comment('c3', ALICE, '@agent-bot nested reply', { in_reply_to: 'c2', updated: '2026-09-09 00:30:00.000000000' }), 'src/a.ts', ref, AGENT)!
  const context = gerritThreadContext
  expect(context.messageId(nested)).toBe(`${CHANGE_URL}#comment-c3`)
  const thread = await context.read(h.commands, nested, 'thread', undefined, {})
  expect(thread.status).toBe('comment')
  expect(thread.messages.map(item => item.id)).toEqual([`${CHANGE_URL}#comment-c1`, `${CHANGE_URL}#comment-c2`, `${CHANGE_URL}#comment-c3`])
  // The root is the comment without a parent; the parent is the comment this one replies to.
  expect((await context.read(h.commands, nested, 'root', undefined, {})).messages.map(item => item.id)).toEqual([`${CHANGE_URL}#comment-c1`])
  expect((await context.read(h.commands, nested, 'parent', undefined, {})).messages.map(item => item.id)).toEqual([`${CHANGE_URL}#comment-c2`])
  // A root comment's parent is itself, as GitLab's threaded notes.
  const root = commentTrigger(comment('c1', ALICE, '@agent-bot root trigger'), 'src/a.ts', ref, AGENT)!
  expect((await context.read(h.commands, root, 'parent', undefined, {})).messages.map(item => item.id)).toEqual([`${CHANGE_URL}#comment-c1`])
  expect((await context.read(h.commands, root, 'thread', undefined, {})).messages.map(item => item.id)).toEqual([`${CHANGE_URL}#comment-c1`, `${CHANGE_URL}#comment-c2`, `${CHANGE_URL}#comment-c3`])
  h.store.close()
})

it('reads a companion Trigger\'s context from its own repository and refuses a Trigger with no change number', async () => {
  const h = gerritHost({}, { deployment: testMultiRepoGerritDeployment() })
  const api = gerritApi({
    'changes/acme%2Fweb~7': webChange(7, { messages: [message('m1', ALICE, '@agent-bot web', { date: '2026-09-09 00:00:00.000000000' })] }),
    'changes/acme%2Fweb~7/comments': commentsOf('web.ts', [comment('c1', ALICE, '@agent-bot web inline', { updated: '2026-09-09 00:05:00.000000000' })]),
  })
  const web = commentTrigger(comment('c1', ALICE, '@agent-bot web inline'), 'web.ts', changeRef(WEB, 7, GERRIT_URL), AGENT)!
  const read = await gerritThreadContext.read(h.commands, web, 'thread', undefined, {})
  expect(read.messages.map(item => item.url)).toEqual(['https://gerrit.example.com/c/acme/web/+/7#comment-c1'])
  expect(api.calls.every(call => call.path.startsWith('changes/acme%2Fweb~7'))).toBe(true)
  expect(api.reads().every(path => path.startsWith('changes/acme%2Fweb~7'))).toBe(true)
  await expect(gerritThreadContext.read(h.commands, { ...web, meta: { repoId: 'web' } }, 'thread', undefined, {})).rejects.toThrow('names no change number')
  await expect(gerritThreadContext.read(h.commands, { ...web, meta: { repoId: 'ghost', changeNumber: 7 } }, 'thread', undefined, {})).rejects.toThrow('Unknown repository "ghost"')
  h.store.close()
})

it('serves repository reads and resources through the Gerrit forge', async () => {
  const h = gerritHost({}, { deployment: testMultiRepoGerritDeployment() })
  const api = gerritApi({
    'projects/acme%2Fweb/branches/main/files/src%2Findex.ts/content': { content: base64('web export\n') },
    'changes/acme%2Fweb~7': webChange(7),
  })
  expect(forgeOf('gerrit')).toBe(gerritForge)
  expect(gerritForge.resource.prefix).toBe('gerrit/')
  expect(await gerritForge.readPath(h.commands, repoOf(h.deployment, 'web'), 'src/index.ts', 'file')).toBe('web export\n')
  expect(api.calls.every(call => call.path.includes('acme%2Fweb'))).toBe(true)
  expect(await gerritForge.resource.read(h.commands, 'gerrit/web/changes/7')).toMatchObject({ number: 7, project: 'acme/web' })
  h.store.close()
  // A repository configured with a target branch reads files from that branch instead of its default branch.
  const target = testMultiRepoGerritDeployment({ repos: [testGerritRepo('main', 'acme/widgets', { targetBranch: 'feat/i18n' }),
    testGerritRepo('web', 'acme/web')] })
  const targeted = gerritHost({}, { deployment: target })
  const targetApi = gerritApi({
    'projects/acme%2Fwidgets/branches/feat%2Fi18n/files/README.md/content': { content: base64('i18n readme\n') },
    'projects/acme%2Fweb/branches/main/files/README.md/content': { content: base64('web readme\n') },
  })
  expect(await gerritForge.readPath(targeted.commands, repoOf(targeted.deployment, 'main'), 'README.md', 'file')).toBe('i18n readme\n')
  // A repository without a configured target branch keeps reading its default branch.
  expect(await gerritForge.readPath(targeted.commands, repoOf(targeted.deployment, 'web'), 'README.md', 'file')).toBe('web readme\n')
  expect(targetApi.calls.map(call => call.path)).toEqual([
    'projects/acme%2Fwidgets/branches/feat%2Fi18n/files/README.md/content', 'projects/acme%2Fweb/branches/main/files/README.md/content'])
  targeted.store.close()
})
