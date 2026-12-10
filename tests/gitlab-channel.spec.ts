import { afterEach, expect, it, vi } from 'vitest'
import type { OutboundMessage } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import { gitlabLink, sendGitlab } from '../src/sources/gitlab-channel.ts'
import { gitlabChannel } from '../src/sources/gitlab-trigger.ts'
import { testGitlabDeployment } from './fixtures/deployment.ts'
import { glab, note, refused, WEB } from './fixtures/gitlab.ts'

const commands = new Commands(() => testGitlabDeployment(), {}, new AbortController().signal)
afterEach(() => vi.restoreAllMocks())
const message = (channel = gitlabChannel(false, 12)): OutboundMessage => ({ id: 'm1', channel, text: 'On it.', kind: 'reply' } as OutboundMessage)
const marker = '<!-- dsh-superagent:m1 -->'

it('posts a top-level note with a hidden marker of the message id', async () => {
  const api = glab(commands, { 'issues/12/notes': (flags: string[]) => flags.includes('POST') ? { id: 9 } : [] })
  expect(await sendGitlab({ commands }, message())).toBe('sent')
  expect(api.calls.at(-1)).toEqual({ path: 'issues/12/notes', flags: ['-X', 'POST', '-f', `body=On it.\n\n${marker}`] })
})

it('sends a message once: a note of the agent with its marker is found again, wherever it went', async () => {
  const api = glab(commands, { 'merge_requests/34/notes': [note(1, 'carol', marker), note(2, 'agent-bot', `Done\n\n${marker}`)] })
  expect(await sendGitlab({ commands }, message(gitlabChannel(true, 34, 'abcdef12')))).toBe('sent')
  expect(api.calls.map(call => call.flags.includes('POST'))).toEqual([false])
})

it('replies into the discussion of the note it answers, and on the MR when that discussion was deleted', async () => {
  const replied = glab(commands, { 'merge_requests/34/discussions/abcdef12/notes': { id: 10 } })
  expect(await sendGitlab({ commands }, message(gitlabChannel(true, 34, 'abcdef12')))).toBe('sent')
  expect(replied.bare()).toEqual(['merge_requests/34/notes', 'merge_requests/34/discussions/abcdef12/notes'])
  vi.restoreAllMocks()
  const fallback = glab(commands, { 'merge_requests/34/discussions/abcdef12/notes': refused(404, '404 Discussion Not Found'),
    'merge_requests/34/notes': (flags: string[]) => flags.includes('POST') ? { id: 11 } : [] })
  expect(await sendGitlab({ commands }, message(gitlabChannel(true, 34, 'abcdef12')))).toBe('sent')
  expect(fallback.calls.filter(call => call.flags.includes('POST')).map(call => call.path))
    .toEqual(['merge_requests/34/discussions/abcdef12/notes', 'merge_requests/34/notes'])
})

const ack = (channel: ReturnType<typeof gitlabChannel>): OutboundMessage => ({ id: 'a1', channel, text: '收到：改按钮文字。', kind: 'acknowledgement' })
const award = (username: string, name = 'eyes') => ({ id: 1, name, user: { username } })

it('acknowledges by reacting 👀 to the person\'s note, Issue or MR, once, and posts no note', async () => {
  const onNote = glab(commands, { 'merge_requests/34/notes/5/award_emoji': (flags: string[]) => flags.includes('POST') ? award('agent-bot') : [] })
  expect(await sendGitlab({ commands }, ack(gitlabChannel(true, 34, 'abcdef12', undefined, { note: '5' })))).toBe('sent')
  expect(onNote.calls.filter(call => call.flags.includes('POST'))).toEqual([{ path: 'merge_requests/34/notes/5/award_emoji', flags: ['-X', 'POST', '-f', 'name=eyes'] }])
  vi.restoreAllMocks()
  // A retry finds the account's reaction; another person's 👀 is not it.
  const again = glab(commands, { 'merge_requests/34/notes/5/award_emoji': [award('carol'), award('agent-bot'), award('agent-bot', 'thumbsup')] })
  expect(await sendGitlab({ commands }, ack(gitlabChannel(true, 34, 'abcdef12', undefined, { note: '5' })))).toBe('sent')
  expect(again.calls.some(call => call.flags.includes('POST'))).toBe(false)
  vi.restoreAllMocks()
  const onIssue = glab(commands, { 'issues/12/award_emoji': (flags: string[]) => flags.includes('POST') ? award('agent-bot') : [] })
  expect(await sendGitlab({ commands }, ack(gitlabChannel(false, 12, undefined, undefined, { description: 'true' })))).toBe('sent')
  expect(onIssue.calls.filter(call => call.flags.includes('POST')).map(call => call.path)).toEqual(['issues/12/award_emoji'])
})

it('posts an acknowledgement as a note when there is nothing to react to, or the note is gone', async () => {
  const bare = glab(commands, { 'merge_requests/34/notes': (flags: string[]) => flags.includes('POST') ? { id: 9 } : [] })
  expect(await sendGitlab({ commands }, ack(gitlabChannel(true, 34)))).toBe('sent')
  expect(bare.calls.filter(call => call.flags.includes('POST')).map(call => call.path)).toEqual(['merge_requests/34/notes'])
  vi.restoreAllMocks()
  const deleted = glab(commands, { 'merge_requests/34/notes/5/award_emoji': refused(404, '404 Not found'),
    'merge_requests/34/discussions/abcdef12/notes': refused(404, '404 Discussion Not Found'),
    'merge_requests/34/notes': (flags: string[]) => flags.includes('POST') ? { id: 9 } : [] })
  expect(await sendGitlab({ commands }, ack(gitlabChannel(true, 34, 'abcdef12', undefined, { note: '5' })))).toBe('sent')
  expect(deleted.calls.filter(call => call.flags.includes('POST')).map(call => call.path))
    .toEqual(['merge_requests/34/notes/5/award_emoji', 'merge_requests/34/discussions/abcdef12/notes', 'merge_requests/34/notes'])
  vi.restoreAllMocks()
  // A reply is a note even where its address names a note to react to.
  const reply = glab(commands, { 'merge_requests/34/discussions/abcdef12/notes': { id: 10 } })
  expect(await sendGitlab({ commands }, message(gitlabChannel(true, 34, 'abcdef12', undefined, { note: '5' })))).toBe('sent')
  expect(reply.calls.filter(call => call.flags.includes('POST')).map(call => call.path)).toEqual(['merge_requests/34/discussions/abcdef12/notes'])
})

it('answers gone for a locked Issue, and throws for other failures so the outbox retries', async () => {
  glab(commands, { 'issues/12/notes': (flags: string[]) => flags.includes('POST') ? refused(403, '403 Forbidden - Your note was not posted because the issue is locked') : [] })
  expect(await sendGitlab({ commands }, message())).toBe('gone')
  vi.restoreAllMocks()
  glab(commands, { 'issues/12/notes': (flags: string[]) => flags.includes('POST') ? refused(403, '403 Forbidden') : [] })
  await expect(sendGitlab({ commands }, message())).rejects.toThrow('403 Forbidden')
  vi.restoreAllMocks()
  glab(commands, { 'issues/12/notes': refused(502, '502 Bad Gateway') })
  await expect(sendGitlab({ commands }, message())).rejects.toThrow('502')
  await expect(sendGitlab({ commands }, message({ source: 'gitlab', thread: 'gitlab:x', address: { kind: 'issue', iid: '../1' } }))).rejects.toThrow('Missing GitLab reply target')
})

it('links an address to its Issue or MR on the configured server', () => {
  const links = { repository: 'acme/widgets', gitlab: { url: 'https://gitlab.example.com' } }
  expect(gitlabLink(gitlabChannel(true, 34).address, links)).toEqual({ url: `${WEB}/-/merge_requests/34`, label: { zh: 'GitLab !34', en: 'GitLab !34' } })
  expect(gitlabLink(gitlabChannel(false, 12, 'abcdef12', `${WEB}/-/issues/12#note_5`).address, links))
    .toEqual({ url: `${WEB}/-/issues/12#note_5`, label: { zh: 'GitLab #12 的讨论', en: 'Discussion on GitLab #12' } })
  expect(gitlabLink(gitlabChannel(false, 12).address, { repository: 'acme/widgets' }).url).toBe('')
})
