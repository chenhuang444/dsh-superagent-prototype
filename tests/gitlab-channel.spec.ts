import { afterEach, expect, it, vi } from 'vitest'
import type { OutboundMessage } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import { DONE_EMOJI, gitlabLink, hasGitlabReactionTarget, sendGitlab } from '../src/sources/gitlab-channel.ts'
import { gitlabChannel } from '../src/sources/gitlab-trigger.ts'
import { testGitlab, testLegacyGitlab, testMultiGitlabDeployment, testMultiRepoDeployment } from './fixtures/deployment.ts'
import { glab, glabServers, note, refused, WEB, WEB_REPO } from './fixtures/gitlab.ts'

const commands = new Commands(() => testMultiRepoDeployment(), {}, new AbortController().signal)
afterEach(() => vi.restoreAllMocks())
const message = (channel = gitlabChannel(false, 12)): OutboundMessage => ({ id: 'm1', channel, text: 'On it.', kind: 'reply' } as OutboundMessage)
const marker = '<!-- dsh-superagent:m1 -->'

it('posts a top-level note with a hidden marker of the message id', async () => {
  const api = glab(commands, { 'issues/12/notes': (flags: string[]) => flags.includes('POST') ? { id: 9 } : [] })
  expect(await sendGitlab({ commands }, message())).toBe('sent')
  expect(api.calls.at(-1)).toEqual({ project: 42, path: 'issues/12/notes', flags: ['-X', 'POST', '-f', `body=On it.\n\n${marker}`] })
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
const completion = (channel: ReturnType<typeof gitlabChannel>, id = 'c1'): OutboundMessage => ({ id, channel, text: '', kind: 'completion' })
const award = (username: string, name = 'eyes', id = 1) => ({ id, name, user: { username } })

it('acknowledges by reacting 👀 to the person\'s note, Issue or MR, once, and posts no note', async () => {
  const onNote = glab(commands, { 'merge_requests/34/notes/5/award_emoji': (flags: string[]) => flags.includes('POST') ? award('agent-bot') : [] })
  expect(await sendGitlab({ commands }, ack(gitlabChannel(true, 34, 'abcdef12', undefined, { note: '5' })))).toBe('sent')
  expect(onNote.calls.filter(call => call.flags.includes('POST'))).toEqual([{ project: 42, path: 'merge_requests/34/notes/5/award_emoji', flags: ['-X', 'POST', '-f', 'name=eyes'] }])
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

it('replaces the account\'s 👀 with ✅ on completion, keeps other people\'s reactions, and is idempotent', async () => {
  const awards = [award('carol', 'eyes', 3), award('agent-bot', 'eyes', 10), award('carol', DONE_EMOJI, 4)]
  let next = 11
  const target = 'merge_requests/34/notes/5/award_emoji'
  const api = glab(commands, {
    [target]: (flags: string[]) => {
      if (!flags.includes('POST')) return awards
      const item = award('agent-bot', flags.find(flag => flag.startsWith('name='))!.slice('name='.length), next++)
      awards.push(item)
      return item
    },
    [`${target}/10`]: (flags: string[]) => {
      if (flags.includes('DELETE')) awards.splice(awards.findIndex(item => item.id === 10), 1)
      return {}
    },
  })
  const channel = gitlabChannel(true, 34, 'abcdef12', undefined, { note: '5' })
  expect(await sendGitlab({ commands }, completion(channel))).toBe('sent')
  expect(api.calls.filter(call => call.flags.includes('POST'))).toEqual([{ project: 42, path: target, flags: ['-X', 'POST', '-f', `name=${DONE_EMOJI}`] }])
  expect(api.calls.filter(call => call.flags.includes('DELETE'))).toEqual([{ project: 42, path: `${target}/10`, flags: ['-X', 'DELETE'] }])
  expect(awards.map(item => [item.name, item.user?.username])).toEqual([
    ['eyes', 'carol'], [DONE_EMOJI, 'carol'], [DONE_EMOJI, 'agent-bot']])
  // A retry sees the account's ✅ and no 👀 of its own, so it only reads.
  api.calls.length = 0
  expect(await sendGitlab({ commands }, completion(channel))).toBe('sent')
  expect(api.calls.map(call => call.flags.includes('POST') || call.flags.includes('DELETE'))).toEqual([false])
})

it('completes with ✅ when the 👀 is already gone, and a late acknowledgement retry adds no 👀 after it', async () => {
  const awards = [award('agent-bot', DONE_EMOJI, 7)]
  let next = 8
  const target = 'issues/12/award_emoji'
  const api = glab(commands, {
    [target]: (flags: string[]) => {
      if (!flags.includes('POST')) return awards
      const item = award('agent-bot', flags.find(flag => flag.startsWith('name='))!.slice('name='.length), next++)
      awards.push(item)
      return item
    },
  })
  const channel = gitlabChannel(false, 12, undefined, undefined, { description: 'true' })
  expect(await sendGitlab({ commands }, completion(channel))).toBe('sent')
  expect(api.calls.filter(call => call.flags.includes('POST') || call.flags.includes('DELETE'))).toEqual([])
  // An acknowledgement retry finds the account's ✅, so it neither adds a 👀 nor posts a note.
  expect(await sendGitlab({ commands }, ack(channel))).toBe('sent')
  expect(api.calls.filter(call => call.flags.includes('POST') || call.flags.includes('DELETE'))).toEqual([])
  expect(api.calls.some(call => call.path.endsWith('/notes'))).toBe(false)
})

it('posts nothing for a completion whose address names no note or description', async () => {
  const api = glab(commands, {})
  expect(hasGitlabReactionTarget({ note: '5' })).toBe(true)
  expect(hasGitlabReactionTarget({ description: 'true' })).toBe(true)
  expect(hasGitlabReactionTarget({})).toBe(false)
  expect(await sendGitlab({ commands }, completion(gitlabChannel(true, 34)))).toBe('sent')
  expect(api.calls).toEqual([])
})

it('drops a completion as gone when the note is gone, and retries a failed deletion until the 👀 is removed', async () => {
  glab(commands, { 'merge_requests/34/notes/5/award_emoji': refused(404, '404 Not found') })
  expect(await sendGitlab({ commands }, completion(gitlabChannel(true, 34, 'abcdef12', undefined, { note: '5' })))).toBe('gone')
  vi.restoreAllMocks()
  const target = 'merge_requests/34/notes/5/award_emoji'
  let awards = [award('agent-bot', 'eyes', 10)]
  let failDelete = true
  const api = glab(commands, {
    [target]: (flags: string[]) => {
      if (!flags.includes('POST')) return awards
      const item = award('agent-bot', DONE_EMOJI, 11)
      awards.push(item)
      return item
    },
    [`${target}/10`]: (flags: string[]) => {
      if (flags.includes('DELETE')) {
        if (failDelete) throw refused(502, '502 Bad Gateway')
        awards = awards.filter(item => item.id !== 10)
      }
      return {}
    },
  })
  const channel = gitlabChannel(true, 34, 'abcdef12', undefined, { note: '5' })
  await expect(sendGitlab({ commands }, completion(channel))).rejects.toThrow('502')
  // The retry finds the ✅ already added and only has to remove the 👀.
  failDelete = false
  expect(await sendGitlab({ commands }, completion(channel))).toBe('sent')
  expect(api.calls.filter(call => call.flags.includes('POST')).length).toBe(1)
  expect(api.calls.filter(call => call.flags.includes('DELETE')).length).toBe(2)
  expect(awards.map(item => item.name)).toEqual([DONE_EMOJI])
})

it('starts and signs a personal note and acknowledgement fallback', async () => {
  const personal = new Commands(() => testMultiRepoDeployment({ gitlab: testGitlab({ identity: 'personal' }) }), {}, new AbortController().signal)
  const posted: string[] = []
  const push = (flags: string[]) => {
    if (!flags.includes('POST')) return []
    posted.push(flags.find(flag => flag.startsWith('body='))!.slice('body='.length))
    return { id: 9 }
  }
  glab(personal, { 'issues/12/notes': push, 'merge_requests/34/notes': push })
  expect(await sendGitlab({ commands: personal }, message())).toBe('sent')
  expect(await sendGitlab({ commands: personal }, ack(gitlabChannel(true, 34)))).toBe('sent')
  expect(posted).toEqual([
    `**[superagent]**\n\nOn it.\n\n<sub>— Posted by DSH superagent on behalf of agent-bot. 👉 To reach agent-bot's agent, write \`@${'\u200b'}agent-bot agent:\`; mentioning @${'\u200b'}agent-bot reaches the person.</sub>\n\n<!-- dsh-superagent:m1 -->`,
    `**[superagent]**\n\n收到：改按钮文字。\n\n<sub>—— 由 DSH superagent 代 agent-bot 发出。👉 找 agent-bot 的 agent 请写 \`@${'\u200b'}agent-bot agent:\`；直接 @${'\u200b'}agent-bot 是找本人。</sub>\n\n<!-- dsh-superagent:a1 -->`,
  ])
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

it('names a companion repository in the reply address, writes into its project, and links it to its own project', async () => {
  const webRepo = { id: 'web', project: 'acme/web' }
  const channel = gitlabChannel(true, 7, 'abcdef12', undefined, { note: '5' }, webRepo)
  expect(channel).toMatchObject({ source: 'gitlab', thread: 'gitlab:web:mr:7',
    address: { kind: 'mr', iid: '7', discussion: 'abcdef12', note: '5', repo: 'web', project: 'acme/web' } })
  // The primary repository's address carries no repository fields.
  expect(gitlabChannel(true, 7, undefined, undefined, {}, { id: 'main', project: 'acme/widgets' }).address).toEqual({ kind: 'mr', iid: '7' })
  // A note and an acknowledgement both address the companion's project.
  const posted = glab(commands, { '43 merge_requests/7/notes': [], '43 merge_requests/7/discussions/abcdef12/notes': { id: 10 },
    '43 merge_requests/7/notes/5/award_emoji': (flags: string[]) => flags.includes('POST') ? { id: 1, name: 'eyes', user: { username: 'agent-bot' } } : [] })
  expect(await sendGitlab({ commands }, message(channel))).toBe('sent')
  expect(posted.calls.map(call => call.project)).toEqual([43, 43])
  expect(posted.bare()).toEqual(['merge_requests/7/notes', 'merge_requests/7/discussions/abcdef12/notes'])
  expect(posted.calls.at(-1)!.flags).toEqual(['-X', 'POST', '-f', `body=On it.\n\n${marker}`])
  vi.restoreAllMocks()
  const reacted = glab(commands, { '43 merge_requests/7/notes/5/award_emoji': (flags: string[]) => flags.includes('POST') ? { id: 1, name: 'eyes', user: { username: 'agent-bot' } } : [] })
  expect(await sendGitlab({ commands }, ack(channel))).toBe('sent')
  expect(reacted.calls.map(call => call.project)).toEqual([43, 43])
  expect(reacted.bare()).toEqual(['merge_requests/7/notes/5/award_emoji', 'merge_requests/7/notes/5/award_emoji'])
  // Links point at the companion's project and name the repository.
  const links = { repository: 'acme/widgets', gitlab: { url: 'https://gitlab.example.com' } }
  expect(gitlabLink(channel.address, links)).toEqual({ url: `${WEB_REPO}/-/merge_requests/7`,
    label: { zh: 'GitLab web!7 的讨论', en: 'Discussion on GitLab web!7' } })
  const { repo: _repo, project: _project, ...primaryAddress } = channel.address
  expect(gitlabLink(primaryAddress, links)).toEqual({ url: `${WEB}/-/merge_requests/7`, label: { zh: 'GitLab !7 的讨论', en: 'Discussion on GitLab !7' } })
  // Without the server address the page falls back to the address's own URL, if any.
  expect(gitlabLink(channel.address, {}).url).toBe('')
})


it('writes on an additional GitLab server through its own account and project, and links to its address', async () => {
  const multi = testMultiGitlabDeployment({ gitlab: testGitlab({ cli: '/path/agent-glab' }), legacy: testLegacyGitlab({ cli: '/path/legacy-glab' }) })
  const commandsMulti = new Commands(() => multi, {}, new AbortController().signal)
  const oldRepo = { id: 'legacy', project: 'legacy/app' }
  const channel = gitlabChannel(false, 3, undefined, undefined, { note: '5' }, oldRepo)
  const old = 'gitlab.legacy.example.com'
  const api = glabServers(commandsMulti, {
    [`${old} 101 issues/3/notes`]: (flags: string[]) => flags.includes('POST') ? { id: 9 } : [],
    [`${old} 101 issues/3/notes/5/award_emoji`]: (flags: string[]) => flags.includes('POST') ? { id: 1, name: 'eyes', user: { username: 'legacy-bot' } } : [],
  })
  expect(await sendGitlab({ commands: commandsMulti }, message(channel))).toBe('sent')
  expect(await sendGitlab({ commands: commandsMulti }, ack(channel))).toBe('sent')
  expect(api.calls).toHaveLength(4)
  expect(api.calls.every(call => call.host === old && call.program === '/path/legacy-glab' && call.project === 101)).toBe(true)
  expect(api.calls[0]).toMatchObject({ path: 'issues/3/notes?per_page=100', flags: ['--paginate', '--output', 'ndjson'] })
  expect(api.calls[1]).toMatchObject({ path: 'issues/3/notes', flags: ['-X', 'POST', '-f', `body=On it.\n\n${marker}`] })
  expect(api.calls[2]).toMatchObject({ path: 'issues/3/notes/5/award_emoji?per_page=100', flags: ['--paginate', '--output', 'ndjson'] })
  expect(api.calls[3]).toMatchObject({ path: 'issues/3/notes/5/award_emoji', flags: ['-X', 'POST', '-f', 'name=eyes'] })
  // The link resolves the repository's own server from the map, while an address without a repository uses the primary one.
  const links = { repository: 'acme/widgets', gitlab: { url: 'https://gitlab.example.com',
    repos: { main: 'https://gitlab.example.com', legacy: 'https://gitlab.legacy.example.com' } } }
  expect(gitlabLink(channel.address, links)).toEqual({ url: 'https://gitlab.legacy.example.com/legacy/app/-/issues/3',
    label: { zh: 'GitLab legacy#3', en: 'GitLab legacy#3' } })
  expect(gitlabLink(gitlabChannel(false, 12).address, links).url).toBe('https://gitlab.example.com/acme/widgets/-/issues/12')
})
