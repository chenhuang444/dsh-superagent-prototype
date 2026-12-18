/** Gerrit outbound channel: change messages and inline replies through Set Review, tagged and idempotent, and change links. */
import { afterEach, expect, it, vi } from 'vitest'
import type { OutboundMessage } from '../src/core/index.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { gerritLink, postReview, sendGerrit } from '../src/sources/gerrit-channel.ts'
import { gerritTag, PREFIX } from '../src/sources/gerrit-identity.ts'
import { gerritChannel } from '../src/sources/gerrit-trigger.ts'
import { testGerrit, testGerritDeployment, testMixedDeployment } from './fixtures/deployment.ts'

afterEach(() => vi.restoreAllMocks())
const WEB = 'https://gerrit.example.com'
const PRIMARY = 'changes/infra%2Fwidgets~12'
const PROJECT = 'infra%2Fproto'
const COMPANION = `changes/${PROJECT}~7`
type Route = unknown | ((method: string, path: string, body: unknown) => unknown)
/** Fakes `Commands.gerrit` for the Gerrit REST paths the channel reads and posts, recording every call. */
function gerritApi(routes: Record<string, Route>) {
  const calls: { method: string; path: string; body?: unknown }[] = []
  vi.spyOn(Commands.prototype, 'gerrit').mockImplementation(async (schema, method, path, body) => {
    calls.push({ method, path, ...body !== undefined ? { body } : {} })
    const bare = path.split('?')[0]!
    const route = routes[bare] ?? routes[path]
    const value = typeof route === 'function' ? (route as (m: string, p: string, b: unknown) => unknown)(method, path, body) : route
    if (value instanceof Error) throw value
    return schema.parse(value === undefined ? (bare.endsWith('/review') ? { labels: {} } : bare.endsWith('/messages') ? [] : {}) : value)
  })
  return { calls, posts: () => calls.filter(call => call.method === 'POST') }
}
const missing = (status = 404) => new CliError('Gerrit not found', status)
const failure = (status: number, text: string) => new CliError(text, status)
const deployment = testGerritDeployment()
const commands = new Commands(() => deployment, {}, new AbortController().signal)
const message = (channel = gerritChannel(12, 'infra/widgets', { url: `${WEB}/c/infra/widgets/+/12` }), text = 'On it.'): OutboundMessage =>
  ({ id: 'm1', channel, text, kind: 'reply' })
const account = testGerrit()
const repo = { id: 'main', project: 'infra/widgets' }
const reviewInput = (body: unknown) => body as Record<string, unknown>

it('posts a review through Set Review with the host tag, owner-reviewer notification and duplicate-comment omission', async () => {
  const api = gerritApi({})
  expect(await postReview(commands, account, repo, 12, { message: 'Looking into it.', tag: gerritTag('m1') })).toEqual({ labels: {} })
  expect(api.calls).toEqual([{ method: 'POST', path: `${PRIMARY}/revisions/current/review`,
    body: { notify: 'OWNER_REVIEWERS', omit_duplicate_comments: true, message: 'Looking into it.', tag: 'dsh-superagent:m1' } }])
})

it('never sends votes or other write fields, and refuses a review without a host tag or content', async () => {
  const api = gerritApi({})
  // Even a caller that smuggles extra fields through a cast cannot make the host vote, submit or abandon.
  await postReview(commands, account, repo, 12, { message: 'Reviewed.', tag: gerritTag('m1'), labels: { 'Code-Review': 2 }, submit: true } as never)
  expect(api.calls.at(-1)!.body).toEqual({ notify: 'OWNER_REVIEWERS', omit_duplicate_comments: true, message: 'Reviewed.', tag: 'dsh-superagent:m1' })
  await expect(postReview(commands, account, repo, 12, { message: 'Hi' })).rejects.toThrow('dsh-superagent tag')
  await expect(postReview(commands, account, repo, 12, { tag: gerritTag('m1') })).rejects.toThrow('message or at least one inline comment')
  expect(api.posts()).toHaveLength(1)
})

it('posts a change-level message once, signed under personal and plain under dedicated, and finds it by its tag on retry', async () => {
  for (const personal of [false, true]) {
    const deployment = testGerritDeployment({ gerrit: testGerrit(personal ? { identity: 'personal' } : {}) })
    const host = { commands: new Commands(() => deployment, {}, new AbortController().signal) }
    const posted: Record<string, unknown>[] = []
    const api = gerritApi({
      [`${PRIMARY}/messages`]: () => posted.map((body, index) => ({ id: `msg-${index + 1}`, tag: body.tag, message: body.message })),
      [`${PRIMARY}/revisions/current/review`]: (_method: string, _path: string, body: unknown) => { posted.push(body as Record<string, unknown>); return { labels: {} } },
    })
    expect(await sendGerrit(host, message(undefined, '改好了。'))).toBe('sent')
    expect(api.posts()).toHaveLength(1)
    const body = posted[0] as { message: string; tag: string; notify: string; omit_duplicate_comments: boolean }
    expect(body.tag).toBe('dsh-superagent:m1')
    expect(body.notify).toBe('OWNER_REVIEWERS')
    expect(body.omit_duplicate_comments).toBe(true)
    expect(body.message).toBe(personal
      ? [PREFIX, '改好了。', '—— 由 DSH superagent 代 agent-bot 发出。👉 找 agent-bot 的 agent 请写 `@\u200bagent-bot agent:`；直接 @\u200bagent-bot 是找本人。'].join('\n\n')
      : '改好了。')
    // A retry finds the earlier message by its tag and posts nothing new.
    expect(await sendGerrit(host, message(undefined, '改好了。'))).toBe('sent')
    expect(api.posts()).toHaveLength(1)
    vi.restoreAllMocks()
  }
})

it('replies inline in the comment thread, carrying its path, line and side, and skips a reply already tagged', async () => {
  const channel = gerritChannel(12, 'infra/widgets', { commentId: 'c1', path: 'src/render.ts', line: 43, side: 'PARENT', url: `${WEB}/c/infra/widgets/+/12` })
  const api = gerritApi({ [`${PRIMARY}/messages`]: [], [`${PRIMARY}/comments`]: { 'src/render.ts': [{ id: 'c1', line: 43 }] } })
  expect(await sendGerrit({ commands }, message(channel))).toBe('sent')
  expect(api.posts()).toEqual([{ method: 'POST', path: `${PRIMARY}/revisions/current/review`, body: {
    notify: 'OWNER_REVIEWERS', omit_duplicate_comments: true, tag: 'dsh-superagent:m1',
    comments: { 'src/render.ts': [{ path: 'src/render.ts', in_reply_to: 'c1', message: 'On it.', line: 43, side: 'PARENT' }] },
  } }])
  vi.restoreAllMocks()
  // A tag already on an inline comment (not a message) is found too.
  const existing = gerritApi({ [`${PRIMARY}/messages`]: [],
    [`${PRIMARY}/comments`]: { 'src/render.ts': [{ id: 'c9', line: 43, tag: 'dsh-superagent:m1' }] } })
  expect(await sendGerrit({ commands }, message(channel))).toBe('sent')
  expect(existing.posts()).toHaveLength(0)
})

it('reads the parent comment when the address lacks its place, and falls back to a change-level message when it is gone', async () => {
  const bare = gerritChannel(12, 'infra/widgets', { commentId: 'c1', url: `${WEB}/c/infra/widgets/+/12` })
  const found = gerritApi({ [`${PRIMARY}/messages`]: [], [`${PRIMARY}/comments`]: { 'docs/a.md': [{ id: 'c1', line: 9, side: 'PARENT' }] } })
  expect(await sendGerrit({ commands }, message(bare))).toBe('sent')
  expect(found.posts()[0]!.body).toMatchObject({ comments: { 'docs/a.md': [{ path: 'docs/a.md', in_reply_to: 'c1', message: 'On it.', line: 9, side: 'PARENT' }] } })
  vi.restoreAllMocks()
  // The comment is not on the change: the text still goes out as a change-level message.
  const goneComment = gerritApi({ [`${PRIMARY}/messages`]: [], [`${PRIMARY}/comments`]: {} })
  expect(await sendGerrit({ commands }, message(bare))).toBe('sent')
  expect(goneComment.posts()).toEqual([{ method: 'POST', path: `${PRIMARY}/revisions/current/review`, body: {
    notify: 'OWNER_REVIEWERS', omit_duplicate_comments: true, tag: 'dsh-superagent:m1', message: 'On it.',
  } }])
})

it('answers gone when the change is missing (404), and throws other failures for the outbox to retry', async () => {
  gerritApi({ [`${PRIMARY}/messages`]: missing() })
  expect(await sendGerrit({ commands }, message())).toBe('gone')
  vi.restoreAllMocks()
  gerritApi({ [`${PRIMARY}/messages`]: [], [`${PRIMARY}/revisions/current/review`]: () => missing() })
  expect(await sendGerrit({ commands }, message())).toBe('gone')
  vi.restoreAllMocks()
  gerritApi({ [`${PRIMARY}/messages`]: [], [`${PRIMARY}/revisions/current/review`]: () => failure(500, 'boom') })
  await expect(sendGerrit({ commands }, message())).rejects.toThrow('boom')
  vi.restoreAllMocks()
  gerritApi({ [`${PRIMARY}/messages`]: [], [`${PRIMARY}/revisions/current/review`]: () => failure(400, 'bad request') })
  await expect(sendGerrit({ commands }, message())).rejects.toThrow('bad request')
  await expect(sendGerrit({ commands }, message({ source: 'gerrit', thread: 'gerrit:x', address: { kind: 'change', number: '..', project: 'infra/widgets' } })))
    .rejects.toThrow('Missing Gerrit reply target')
  await expect(sendGerrit({ commands }, message({ source: 'gerrit', thread: 'gerrit:x', address: { kind: 'change', number: '12', project: 'other/project' } })))
    .rejects.toThrow('not a project of this deployment')
})

it('scopes a companion change to its own project and repository, and a mixed deployment to the Gerrit connection', async () => {
  const mixed = testMixedDeployment()
  const mixedCommands = new Commands(() => mixed, {}, new AbortController().signal)
  const companion = gerritChannel(7, 'infra/proto', { repo: { id: 'proto', project: 'infra/proto' }, url: `${WEB}/c/infra/proto/+/7` })
  const api = gerritApi({ [`${COMPANION}/messages`]: [], [`${COMPANION}/revisions/current/review`]: { labels: {} } })
  expect(await sendGerrit({ commands: mixedCommands }, message(companion))).toBe('sent')
  expect(api.posts()[0]!.path).toBe(`${COMPANION}/revisions/current/review`)
  // The Gerrit connection's primary repository on a mixed deployment has id `gerrit` and its project path.
  const primary = gerritChannel(12, 'infra/widgets', { repo: { id: 'gerrit', project: 'infra/widgets' }, url: `${WEB}/c/infra/widgets/+/12` })
  gerritApi({ [`${PRIMARY}/messages`]: [], [`${PRIMARY}/revisions/current/review`]: { labels: {} } })
  expect(await sendGerrit({ commands: mixedCommands }, message(primary))).toBe('sent')
  // A GitLab project of the mixed deployment is never a Gerrit reply target.
  await expect(sendGerrit({ commands: mixedCommands }, message({ source: 'gerrit', thread: 'gerrit:x', address: { kind: 'change', number: '3', project: 'acme/widgets' } })))
    .rejects.toThrow('not a project of this deployment')
})

it('links an address to its change page on the configured server, naming a companion repository and an inline discussion', () => {
  const links = { repository: 'infra/widgets', gerrit: { url: WEB } }
  expect(gerritLink(gerritChannel(12, 'infra/widgets').address, links)).toEqual({ url: `${WEB}/c/infra/widgets/+/12`,
    label: { zh: 'Gerrit !12', en: 'Gerrit !12' } })
  const inline = gerritChannel(12, 'infra/widgets', { commentId: 'c1', path: 'src/a.ts', line: 3, url: `${WEB}/c/infra/widgets/+/12` })
  expect(gerritLink(inline.address, links)).toEqual({ url: `${WEB}/c/infra/widgets/+/12`,
    label: { zh: 'Gerrit !12 的讨论', en: 'Discussion on Gerrit !12' } })
  // The address's own URL wins over the server address, and a companion name includes the repository id.
  expect(gerritLink({ ...inline.address, url: `${WEB}/c/infra/widgets/+/12#comment-c1`, repo: 'proto', project: 'infra/proto' }, links))
    .toEqual({ url: `${WEB}/c/infra/widgets/+/12#comment-c1`, label: { zh: 'Gerrit proto!12 的讨论', en: 'Discussion on Gerrit proto!12' } })
  // Without the server address or project the URL is empty.
  expect(gerritLink({ kind: 'change', number: '12', project: '' }, {}).url).toBe('')
  expect(gerritLink({ kind: 'change', number: '12', project: 'infra/widgets' }, {}).url).toBe('')
  expect(gerritLink({ kind: 'change', number: '12', project: 'infra/widgets', url: `${WEB}/c/infra/widgets/+/12` }, {}).url)
    .toBe(`${WEB}/c/infra/widgets/+/12`)
})
