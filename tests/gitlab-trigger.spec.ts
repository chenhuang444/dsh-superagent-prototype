import { AGENT, PERSONAL } from './fixtures/gitlab-identity.ts'
import { expect, it } from 'vitest'
import { key } from '../src/core/index.ts'
import { repoOf } from '../src/deployment.ts'
import { gitlabKind } from '../src/sources/gitlab.ts'
import { branchCiTrigger, ciTrigger, gitlabChannel, isHumanUser, itemTrigger, ItemSchema, mentions, noteKind, NoteSchema, noteTrigger, threadId }
  from '../src/sources/gitlab-trigger.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { SettingsSchema } from '../src/policy.ts'
import { testGitlabDeployment, testGitlabRepo, testMultiRepoDeployment } from './fixtures/deployment.ts'
import { diffNote, issue, mr, note, WEB, WEB_REPO, webIssue, webMr } from './fixtures/gitlab.ts'

const ref = (iid: number, isMr = false) => ({ iid, isMr, url: `${WEB}/-/${isMr ? 'merge_requests' : 'issues'}/${iid}` })
const individual = { id: 'aaaa1111', individual_note: true }
const threaded = { id: 'bbbb2222', individual_note: false }

it('translates a note into a Trigger on its Issue or MR, with a reply address in its discussion', () => {
  const trigger = noteTrigger(NoteSchema.parse(note(5, 'alice', '@agent-bot please fix')), individual, ref(12), AGENT)!
  expect(trigger).toEqual({ id: key('gitlab-note', 'issue:12', '5'), source: 'gitlab', threads: [{ source: 'gitlab', id: 'issue:12' }],
    actor: { source: 'gitlab', id: 'alice' }, human: true, at: '2026-09-09T00:00:05Z', text: '@agent-bot please fix', addressed: 'mention',
    channel: gitlabChannel(false, 12, 'aaaa1111', `${WEB}/-/issues/12#note_5`, { note: '5' }), url: `${WEB}/-/issues/12#note_5`,
    meta: { iid: 12, isMr: false, kind: 'note', noteId: 5, discussionId: 'aaaa1111', individual: true } })
  // A standard comment is answered in its own discussion, which GitLab turns into a thread, and an acknowledgement reacts to it.
  expect(trigger.channel!.address).toEqual({ kind: 'issue', iid: '12', discussion: 'aaaa1111', url: `${WEB}/-/issues/12#note_5`, note: '5' })
  // A note in a threaded discussion is answered in that discussion.
  const reply = noteTrigger(NoteSchema.parse(note(6, 'alice', 'more')), threaded, ref(34, true), AGENT)!
  expect(reply).toMatchObject({ threads: [{ id: 'mr:34' }], channel: { thread: 'gitlab:mr:34', address: { kind: 'mr', iid: '34', discussion: 'bbbb2222', note: '6' } } })
  expect(reply).not.toHaveProperty('addressed')
  expect(reply.meta).not.toHaveProperty('individual')
  // A new Issue's or MR's acknowledgement reacts to its description; a review decision takes no reply in a discussion.
  expect(itemTrigger(ItemSchema.parse(issue(12)), false, AGENT).channel!.address).toMatchObject({ description: 'true' })
  const decided = noteTrigger(NoteSchema.parse(note(8, 'carol', 'approved this merge request', { system: true })), individual, ref(34, true), AGENT)!
  expect(decided.channel!.address).toEqual({ kind: 'mr', iid: '34', url: `${WEB}/-/merge_requests/34#note_8` })
})

it('keeps Issue and MR ids apart, as their iids are separate sequences', () => {
  const opened = itemTrigger(ItemSchema.parse(issue(12, { description: 'Ping @agent-bot' })), false, AGENT)
  const merge = itemTrigger(ItemSchema.parse(mr(12)), true, AGENT)
  expect(opened).toMatchObject({ id: key('gitlab-issue', '12'), threads: [{ id: 'issue:12' }], text: 'Login fails\n\nPing @agent-bot',
    addressed: 'mention', meta: { iid: 12, isMr: false, kind: 'issue' } })
  expect(merge).toMatchObject({ id: key('gitlab-mr', '12'), threads: [{ id: 'mr:12' }], meta: { iid: 12, isMr: true, kind: 'mr', mrAuthor: 'carol' } })
  expect(opened.id).not.toBe(merge.id)
  expect(noteTrigger(NoteSchema.parse(note(5, 'a', 'x')), individual, ref(12), AGENT)!.id)
    .not.toBe(noteTrigger(NoteSchema.parse(note(5, 'a', 'x')), individual, ref(12, true), AGENT)!.id)
})

it('under personal, addresses a trigger line that names the account or is the account\'s own, and marks one for another agent', () => {
  const trigger = (author: string, body: string, mrAuthor?: string) =>
    noteTrigger(NoteSchema.parse(note(7, author, body)), individual, { ...ref(34, true), ...mrAuthor ? { mrAuthor } : {} }, PERSONAL)!
  const other = trigger('bob', 'agent: fix the margin')
  expect(other).not.toHaveProperty('addressed')
  expect(other.meta).toMatchObject({ otherAgent: true })
  const named = trigger('bob', '@agent-bot agent: fix the margin')
  expect(named).toMatchObject({ addressed: 'mention' })
  expect(named.meta).not.toHaveProperty('otherAgent')
  expect(trigger('agent-bot', 'agent: fix the margin')).toMatchObject({ addressed: 'mention' })
  const person = trigger('bob', '@agent-bot have a look')
  expect(person).not.toHaveProperty('addressed')
  expect(person.meta).toMatchObject({ ownerOnly: true })
  // Even on the account's MR, another person's bare trigger is for their own agent; naming the account is what reaches ours.
  expect(trigger('carol', 'agent: fix the margin', 'agent-bot').meta).toMatchObject({ otherAgent: true })
  expect(trigger('carol', '@agent-bot agent: fix the margin', 'agent-bot')).toMatchObject({ addressed: 'mention' })
})

it('under personal, marks a new item description for another agent and addresses one that names the account', () => {
  const bob = { id: 2, username: 'bob' }
  const other = itemTrigger(ItemSchema.parse(issue(12, { author: bob, description: 'agent: fix the margin' })), false, PERSONAL)
  expect(other).not.toHaveProperty('addressed')
  expect(other.meta).toMatchObject({ otherAgent: true })
  const named = itemTrigger(ItemSchema.parse(issue(13, { author: bob, description: '@agent-bot agent: fix the margin' })), false, PERSONAL)
  expect(named).toMatchObject({ addressed: 'mention' })
  expect(named.meta).not.toHaveProperty('otherAgent')
  const own = itemTrigger(ItemSchema.parse(issue(14, { author: { id: 1, username: 'agent-bot' }, description: 'agent: fix the margin' })), false, PERSONAL)
  expect(own).toMatchObject({ addressed: 'mention' })
})

it('starts a diff note with its file and line, and keeps both in meta', () => {
  const trigger = noteTrigger(NoteSchema.parse(diffNote(7, 'carol', 'Use the theme token')), threaded, ref(34, true), AGENT)!
  expect(trigger.text).toBe('src/render.ts:43\n\nUse the theme token')
  expect(trigger.meta).toMatchObject({ kind: 'diff', path: 'src/render.ts', line: 43, discussionId: 'bbbb2222' })
})

it('makes review decisions of system notes Triggers, and no Trigger of other system notes or the agent\'s own notes', () => {
  const system = (body: string) => NoteSchema.parse(note(8, 'carol', body, { system: true }))
  expect(noteTrigger(system('approved this merge request'), individual, ref(34, true), AGENT)).toMatchObject({ text: 'approved this merge request',
    meta: { kind: 'review' } })
  expect(noteKind(system('requested changes'))).toBe('review')
  expect(noteKind(system('unapproved this merge request'))).toBe('review')
  expect(noteTrigger(system('added 1 commit'), individual, ref(34, true), AGENT)).toBeUndefined()
  expect(noteTrigger(NoteSchema.parse(note(9, 'Agent-Bot', 'pushed')), individual, ref(34, true), AGENT)).toBeUndefined()
  expect(noteTrigger(NoteSchema.parse(note(10, 'alice', '')), individual, ref(34, true), AGENT)).toBeUndefined()
})

it('marks bots, project access tokens and the Ghost User apart from people', () => {
  expect(isHumanUser({ username: 'alice' })).toBe(true)
  expect(isHumanUser({ username: 'renovate', bot: true })).toBe(false)
  expect(isHumanUser({ username: 'ci_bot' })).toBe(false)
  expect(isHumanUser({ username: 'project_42_bot_0123abcd' })).toBe(false)
  expect(isHumanUser({ username: 'group_7_bot' })).toBe(false)
  expect(noteTrigger(NoteSchema.parse({ ...note(11, 'x', 'hi'), author: null }), individual, ref(1), AGENT)!.actor.id).toBe('ghost')
})

it('reads a mention of the agent in any case, and not inside an address or a longer name', () => {
  for (const text of ['@agent-bot fix', 'cc @Agent-Bot.', '(@agent-bot)', 'ping @agent-bot, please']) expect(mentions(text, 'agent-bot'), text).toBe(true)
  for (const text of ['mail@agent-bot', '@agent-bot-2', '@agent-bot_x', 'x.@agent-bot', '@agent-bot.example', '@@agent-bot']) {
    expect(mentions(text, 'agent-bot'), text).toBe(false)
  }
})

it('gives the default branch\'s pipeline a Thread of its own and no reply address', () => {
  expect(branchCiTrigger('main', 2, 'CI failed', `${WEB}/-/pipelines/9`)).toMatchObject({ id: key('gitlab-ci', 'branch:main', '2'),
    threads: [{ source: 'gitlab', id: 'ci:main' }], human: false, actor: { id: '' }, meta: { ci: true, branch: 'main' } })
  expect(branchCiTrigger('main', 2, 'x', '')).not.toHaveProperty('channel')
})

it('finds !12, #12 and the pages of Issues and MRs on any server', () => {
  const find = gitlabKind.find!
  expect(find('!12').threads).toEqual(['gitlab:mr:12'])
  expect(find(' #12 ').threads).toEqual(['gitlab:issue:12'])
  expect(find(`${WEB}/-/merge_requests/34#note_5`).threads).toEqual(['gitlab:mr:34'])
  expect(find('https://code.example.org:8443/group/sub/name/-/issues/7').threads).toEqual(['gitlab:issue:7'])
  expect(find('12').threads).toEqual([])
  expect(find('https://github.com/acme/widgets/pull/3').threads).toEqual([])
})

it('resolves page links against the repository catalog and never misreads a companion link as the primary repository', () => {
  const find = gitlabKind.find!
  const repos = [testGitlabRepo('main', 'acme/widgets'), testGitlabRepo('web', 'acme/web')]
  // Without the catalog a page link keeps the old primary-repository reading.
  expect(find(`${WEB_REPO}/-/merge_requests/12`).threads).toEqual(['gitlab:mr:12'])
  // With it, a companion link names the companion repository and a primary link stays the primary repository.
  expect(find(`${WEB_REPO}/-/merge_requests/12`, repos).threads).toEqual(['gitlab:web:mr:12'])
  expect(find(`${WEB_REPO}/-/issues/7#note_2`, repos).threads).toEqual(['gitlab:web:issue:7'])
  expect(find(`${WEB}/-/merge_requests/34`, repos).threads).toEqual(['gitlab:mr:34'])
  // Project paths compare without case; an unconfigured project resolves to nothing rather than to the primary repository.
  expect(find('https://gitlab.example.com/ACME/Web/-/merge_requests/12', repos).threads).toEqual(['gitlab:web:mr:12'])
  expect(find('https://gitlab.example.com/acme/other/-/merge_requests/12', repos).threads).toEqual([])
  // A link pasted with surrounding words or punctuation still resolves.
  expect(find('see https://gitlab.example.com/acme/web/-/merge_requests/12, thanks', repos).threads).toEqual(['gitlab:web:mr:12'])
  // Short references name the primary repository, and a `<repo>!<iid>` reference resolves no companion thread.
  expect(find('!12', repos).threads).toEqual(['gitlab:mr:12'])
  expect(find('#12', repos).threads).toEqual(['gitlab:issue:12'])
  expect(find('web!12', repos).threads).toEqual([])
  expect(find('web#12', repos).threads).toEqual([])
  // The registry passes the catalog through to the kind: a companion link resolves to its own Thread, nothing else.
  const sources = new SourceRegistry(() => SettingsSchema.parse({}))
  sources.register(gitlabKind)
  expect(sources.find(`${WEB_REPO}/-/merge_requests/12`, repos)).toEqual({ threads: ['gitlab:web:mr:12'], terms: [] })
  expect(sources.find('https://gitlab.example.com/acme/other/-/issues/3', repos)).toEqual({ threads: [], terms: [] })
  expect(sources.find('!12', repos)).toEqual({ threads: ['gitlab:mr:12'], terms: [] })
  expect(sources.find(`${WEB_REPO}/-/merge_requests/12`)).toEqual({ threads: ['gitlab:mr:12'], terms: [] })
})

it('names a companion repository in its Thread, Trigger, channel address and meta, leaving the primary repository\'s forms unchanged', () => {
  const web = { id: 'web', project: 'acme/web' }
  expect(threadId(true, 7, 'web')).toBe('web:mr:7')
  expect(threadId(false, 7, 'main')).toBe('issue:7')
  const webRef = { iid: 7, isMr: true, url: `${WEB_REPO}/-/merge_requests/7`, repo: web }
  const noted = noteTrigger(NoteSchema.parse(note(5, 'alice', '@agent-bot please fix')), individual, webRef, AGENT)!
  expect(noted).toMatchObject({ id: key('gitlab-note', 'web:mr:7', '5'), threads: [{ source: 'gitlab', id: 'web:mr:7' }],
    channel: { thread: 'gitlab:web:mr:7', address: { kind: 'mr', iid: '7', discussion: 'aaaa1111', note: '5', repo: 'web', project: 'acme/web' } },
    meta: { iid: 7, isMr: true, kind: 'note', noteId: 5, discussionId: 'aaaa1111', individual: true, repoId: 'web' } })
  const opened = itemTrigger(ItemSchema.parse(webMr(12, { description: 'Ping @agent-bot' })), true, AGENT, web)
  expect(opened).toMatchObject({ id: key('gitlab-mr', 'web:12'), threads: [{ source: 'gitlab', id: 'web:mr:12' }],
    channel: { thread: 'gitlab:web:mr:12', address: { kind: 'mr', iid: '12', description: 'true', repo: 'web', project: 'acme/web' } },
    meta: { iid: 12, isMr: true, kind: 'mr', repoId: 'web', mrAuthor: 'carol' } })
  const filed = itemTrigger(ItemSchema.parse(webIssue(9)), false, AGENT, web)
  expect(filed).toMatchObject({ id: key('gitlab-issue', 'web:9'), threads: [{ source: 'gitlab', id: 'web:issue:9' }],
    channel: { thread: 'gitlab:web:issue:9', address: { kind: 'issue', iid: '9', description: 'true', repo: 'web', project: 'acme/web' } },
    meta: { iid: 9, isMr: false, kind: 'issue', repoId: 'web' } })
  const pipeline = ciTrigger(webMr(12), 2, 'CI failed', web)
  expect(pipeline).toMatchObject({ id: key('gitlab-ci', 'web:mr:12', '2'), threads: [{ source: 'gitlab', id: 'web:mr:12' }],
    channel: { thread: 'gitlab:web:mr:12', address: { kind: 'mr', iid: '12', repo: 'web', project: 'acme/web' } },
    meta: { iid: 12, isMr: true, repoId: 'web', ci: true, revision: 2 } })
  const branch = branchCiTrigger('main', 1, 'CI failed', `${WEB_REPO}/-/pipelines/9`, web)
  expect(branch).toMatchObject({ id: key('gitlab-ci', 'branch:web:main', '1'), threads: [{ source: 'gitlab', id: 'ci:web:main' }],
    url: `${WEB_REPO}/-/pipelines/9`, meta: { ci: true, branch: 'main', revision: 1, repoId: 'web' } })
  // A primary repository passed as `main` keeps the old forms with no repository fields.
  expect(ciTrigger(mr(12), 1, 'x', { id: 'main', project: 'acme/widgets' })).toMatchObject({ id: key('gitlab-ci', 'mr:12', '1'), meta: { iid: 12, isMr: true, ci: true, revision: 1 } })
  expect(ciTrigger(mr(12), 1, 'x', { id: 'main', project: 'acme/widgets' }).meta).not.toHaveProperty('repoId')
  // Companion thread ids are accepted; a primary prefix is not, and malformed ids still name the form.
  for (const id of ['mr:7', 'issue:7', 'web:mr:7', 'web:issue:7', 'ci:main', 'ci:web:main']) expect(gitlabKind.threadProblem!(id), id).toBeUndefined()
  expect(gitlabKind.threadProblem!('main:mr:7')).toMatch(/gitlab:mr:<iid>/)
  expect(gitlabKind.threadProblem!('web:topic:1')).toMatch(/gitlab:mr:<iid>/)
})

it('scopes Triggers onto the admission rows the observe switches open', () => {
  const config = gitlabKind.schema.parse({ observeComments: true })
  const scope = (meta: Record<string, unknown>) => gitlabKind.scope!({ meta }, config)
  expect(scope({ kind: 'issue' })).toEqual({ listened: true, observed: false, row: 'issues' })
  expect(scope({ kind: 'mr' })).toEqual({ listened: true, observed: false, row: 'merge_requests' })
  expect(scope({ kind: 'diff' })).toEqual({ listened: true, observed: true, row: 'comments' })
  expect(scope({ kind: 'review' })).toEqual({ listened: true, observed: true, row: 'comments' })
  expect(scope({ ci: true, branch: 'main' })).toEqual({ listened: true, observed: false, row: 'ci' })
  expect(scope({ ci: true, iid: 3 })).toEqual({ listened: true, observed: false })
  expect(gitlabKind.policy!.rows!({}).map(row => row.id)).toEqual(['issues', 'merge_requests', 'comments', 'ci'])
  expect(() => gitlabKind.policy!.schema.parse({ allowed: [{ id: 'alice.smith_2' }], bots: [{ id: 'project_42_bot_x' }] })).not.toThrow()
  expect(() => gitlabKind.policy!.schema.parse({ allowed: [{ id: 'alice smith' }] })).toThrow()
  // A bot entry may use * for any characters, but needs a letter or digit, so no entry lists every bot; people's entries take no *.
  const bots = (id: string) => () => gitlabKind.policy!.schema.parse({ bots: [{ id }] })
  for (const id of ['project_61_bot_*', '*_bot', 'project_*_bot_*']) expect(bots(id)).not.toThrow()
  for (const id of ['*', '**', '*_*', '*.-*', 'bot *']) expect(bots(id)).toThrow()
  expect(() => gitlabKind.policy!.schema.parse({ allowed: [{ id: 'alice*' }] })).toThrow()
  const column = gitlabKind.policy!.fields.find(field => field.key === 'bots')!
  const pattern = column.type === 'rows' && column.columns[0]!.type === 'text' ? column.columns[0]!.pattern! : ''
  // The panel checks the field with the same pattern, compiled as a browser compiles an input's pattern attribute.
  expect(['project_61_bot_*', '*'].map(id => new RegExp(`^(?:${pattern})$`, 'v').test(id))).toEqual([true, false])
})

it('gives a ticket from an MR its iid and head ref, and leaves the Issue variable empty', () => {
  const deployment = testGitlabDeployment()
  const config = gitlabKind.schema.parse({})
  const fromMr = itemTrigger(ItemSchema.parse(mr(34)), true, AGENT)
  expect(gitlabKind.environment!.values({ deployment, config, trigger: fromMr })).toEqual({
    DSH_SUPERAGENT_GITLAB_URL: 'https://gitlab.example.com', DSH_SUPERAGENT_GITLAB_PROJECT: 'acme/widgets', DSH_SUPERAGENT_GITLAB_PROJECT_ID: '42',
    DSH_SUPERAGENT_GITLAB_ACCOUNT: 'agent-bot', DSH_SUPERAGENT_GITLAB_IDENTITY: 'dedicated', DSH_SUPERAGENT_GITLAB_TRIGGER: '',
    DSH_SUPERAGENT_GITLAB_COMMIT_EMAIL: 'agent-bot@example.com', DSH_SUPERAGENT_GITLAB_ISSUE_IID: '',
    DSH_SUPERAGENT_GITLAB_MR_IID: '34', DSH_SUPERAGENT_GITLAB_MR_HEAD: 'refs/merge-requests/34/head' })
  const fromIssue = gitlabKind.environment!.values({ deployment, config, trigger: itemTrigger(ItemSchema.parse(issue(12)), false, AGENT) })
  expect(fromIssue).toMatchObject({ DSH_SUPERAGENT_GITLAB_ISSUE_IID: '12', DSH_SUPERAGENT_GITLAB_MR_IID: '', DSH_SUPERAGENT_GITLAB_MR_HEAD: '' })
  expect(Object.values(gitlabKind.environment!.values({ deployment: { ...deployment, gitlab: undefined }, config })).every(value => value === '')).toBe(true)
  expect(gitlabKind.facts!(deployment)).toMatchObject({ cli: { en: 'Current account @agent-bot' } })
})

it('names the ticket\'s repository in the project variables, defaulting to the primary repository', () => {
  const deployment = testMultiRepoDeployment()
  const config = gitlabKind.schema.parse({ repos: [{ id: 'web', project: 'acme/web' }] })
  const trigger = itemTrigger(ItemSchema.parse(webMr(7)), true, AGENT, { id: 'web', project: 'acme/web' })
  const values = (input: { ticket?: { repoId?: string }; repo?: ReturnType<typeof repoOf> }) => gitlabKind.environment!.values({ deployment, config, trigger, ...input })
  expect(values({ ticket: { repoId: 'web' } })).toMatchObject({ DSH_SUPERAGENT_GITLAB_PROJECT: 'acme/web', DSH_SUPERAGENT_GITLAB_PROJECT_ID: '43',
    DSH_SUPERAGENT_GITLAB_MR_IID: '7', DSH_SUPERAGENT_GITLAB_MR_HEAD: 'refs/merge-requests/7/head' })
  expect(values({ repo: repoOf(deployment, 'web') })).toMatchObject({ DSH_SUPERAGENT_GITLAB_PROJECT: 'acme/web', DSH_SUPERAGENT_GITLAB_PROJECT_ID: '43' })
  // A primary ticket and a deployment-wide environment name the primary repository.
  expect(values({ ticket: { repoId: 'main' } })).toMatchObject({ DSH_SUPERAGENT_GITLAB_PROJECT: 'acme/widgets', DSH_SUPERAGENT_GITLAB_PROJECT_ID: '42' })
  expect(values({})).toMatchObject({ DSH_SUPERAGENT_GITLAB_PROJECT: 'acme/widgets', DSH_SUPERAGENT_GITLAB_PROJECT_ID: '42' })
})
