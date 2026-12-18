import { describe, expect, it } from 'vitest'
import { key } from '../src/core/index.ts'
import { addressOf, addressesAgent, authorOf, byAgent, ChangeSchema, changeMessageTrigger, changeRef, commentPlace, commentTrigger, CommentsSchema,
  forOwnerOnly, gerritChangeUrl, gerritChannel, gerritThread, gerritThreadKey, isHuman, mentionsAccount, parseGerritThread, reviewMessageText,
  sameGerritAccount, type GerritIdentity } from '../src/sources/gerrit-trigger.ts'
import { AGENT, ALICE, agentAccount, CHANGE_URL, change, comment, GERRIT_URL, message, user } from './fixtures/gerrit.ts'

const MAIN = { id: 'main', project: 'acme/widgets' }
const WEB = { id: 'web', project: 'acme/web' }
const MAIN_REF = changeRef(MAIN, 12, GERRIT_URL)
const WEB_REF = changeRef(WEB, 7, GERRIT_URL)
/** The operator's own account with personal identity: alice (account id 1000005 in the fixture). */
const PERSON: GerritIdentity = { login: 'alice', email: 'alice@example.com', emails: ['alice@example.com'], accountId: ALICE._account_id, identity: 'personal', trigger: 'agent' }
const PERSONAL_AGENT: GerritIdentity = { ...AGENT, identity: 'personal' }
/** A colleague of alice, the operator; their account id and email are what mention templates and emails name. */
const BOB = user('bob')

describe('threads, addresses and pages', () => {
  it('names a change thread by repository and number, the primary repository unprefixed', () => {
    expect(gerritThread('main', 12)).toBe('12')
    expect(gerritThread('web', 7)).toBe('web:7')
    expect(gerritThread('gerrit', 3)).toBe('gerrit:3')
    expect(gerritThreadKey('main', 12)).toBe('gerrit:12')
    expect(gerritThreadKey('web', 7)).toBe('gerrit:web:7')
    expect(gerritThreadKey('gerrit', 3)).toBe('gerrit:gerrit:3')
    expect(parseGerritThread('12')).toEqual({ repoId: 'main', number: 12 })
    expect(parseGerritThread('web:7')).toEqual({ repoId: 'web', number: 7 })
    expect(parseGerritThread('gerrit:3')).toEqual({ repoId: 'gerrit', number: 3 })
    for (const bad of ['main:12', '0', 'web:0', 'web:', ':7', 'abc', '12:3', 'web:7:1']) expect(parseGerritThread(bad), bad).toBeUndefined()
  })
  it('builds change pages and reply addresses for the primary and companion repositories, inline and change-level', () => {
    expect(gerritChangeUrl(GERRIT_URL, 'acme/widgets', 12)).toBe(CHANGE_URL)
    expect(gerritChangeUrl(`${GERRIT_URL}/`, 'acme/web', 7)).toBe('https://gerrit.example.com/c/acme/web/+/7')
    expect(gerritChannel(12, 'acme/widgets', { url: CHANGE_URL })).toEqual({ source: 'gerrit', thread: 'gerrit:12',
      address: { kind: 'change', number: '12', project: 'acme/widgets', url: CHANGE_URL } })
    expect(gerritChannel(7, 'acme/widgets', { repo: WEB, url: 'https://gerrit.example.com/c/acme/web/+/7' })).toEqual({ source: 'gerrit', thread: 'gerrit:web:7',
      address: { kind: 'change', number: '7', project: 'acme/web', repo: 'web', url: 'https://gerrit.example.com/c/acme/web/+/7' } })
    expect(gerritChannel(7, 'acme/web', { commentId: 'c1', path: 'src/a.ts', line: 43, side: 'PARENT', patchSet: 2, url: 'u' }).address)
      .toEqual({ kind: 'change', number: '7', project: 'acme/web', commentId: 'c1', path: 'src/a.ts', line: '43', side: 'PARENT', patchSet: '2', url: 'u' })
    // The default side is the new revision and carries no `side` key.
    expect(gerritChannel(7, 'acme/web', { commentId: 'c1', path: 'src/a.ts', line: 43, side: 'REVISION' }).address).not.toHaveProperty('side')
    expect(gerritChannel(7, 'acme/web', { commentId: 'c1', path: '/COMMIT_MSG' }).address).toEqual({ kind: 'change', number: '7', project: 'acme/web',
      commentId: 'c1', path: '/COMMIT_MSG' })
  })
})

describe('addressing under dedicated identity', () => {
  it('accepts @username, @email and the <GERRIT_ACCOUNT_id> template outside code and quotes, at word boundaries', () => {
    for (const text of ['@agent-bot can you look?', 'hi @AGENT-BOT', 'ping @agent-bot.', '@agent-bot@example.com please', 'mail @bot@example.com',
      '<GERRIT_ACCOUNT_1000096> please look', 'cc <gerrit_account_1000096>', '> quoted\n\n@agent-bot here']) {
      expect(addressesAgent(text, AGENT), text).toBe(true)
    }
    for (const text of ['@agent-bots please', 'bob@agent-bot.com', 'agent: fix this', 'no mention here', '<GERRIT_ACCOUNT_10000960>',
      '<GERRIT_ACCOUNT_999>', '```\n@agent-bot in code\n```', '`@agent-bot` inline code', '> @agent-bot quoted', 'refer to @agent-bot.x']) {
      expect(addressesAgent(text, AGENT), text).toBe(false)
    }
  })
  it('matches the account by id, username or any registered email', () => {
    expect(sameGerritAccount(agentAccount(), AGENT)).toBe(true)
    expect(sameGerritAccount({ _account_id: AGENT.accountId }, AGENT)).toBe(true)
    expect(sameGerritAccount(user('AGENT-BOT'), AGENT)).toBe(true)
    expect(sameGerritAccount({ email: 'bot@example.com' }, AGENT)).toBe(true)
    expect(sameGerritAccount(ALICE, AGENT)).toBe(false)
    expect(sameGerritAccount(undefined, AGENT)).toBe(false)
    expect(sameGerritAccount(null, AGENT)).toBe(false)
  })
})

describe('addressing under personal identity', () => {
  it('accepts a trigger line written by the account or naming it, and leaves a trigger line for another agent out', () => {
    // Alice is the operator; Bob is a colleague.
    for (const text of ['agent: fix the margin', 'hello\nAgent: change it', 'agent：fix', 'agent : spaced', '  agent: indented']) {
      expect(addressesAgent(text, PERSON, ALICE), text).toBe(true)
    }
    for (const text of ['@alice agent: fix', '@ALICE, agent: fix', `<GERRIT_ACCOUNT_${ALICE._account_id}> agent: fix`,
      '@alice@example.com agent: fix', '@bob @alice agent: fix']) {
      expect(addressesAgent(text, PERSON, BOB), text).toBe(true)
    }
    // A bare trigger is the commenter's own agent: a colleague's is not this one, and neither is one naming someone else.
    for (const text of ['agent: fix the margin', '@bob, agent: please', '@bob@example.com agent: fix',
      `<GERRIT_ACCOUNT_${BOB._account_id}> agent: fix`, '@bob\nagent: fix']) {
      expect(addressesAgent(text, PERSON, BOB), text).toBe(false)
    }
    expect(addressesAgent('@bob agent: fix', PERSON, ALICE)).toBe(false)
    expect(addressesAgent('@bob@example.com agent: fix', PERSON, ALICE)).toBe(false)
    // Mentioning alice on another line does not redirect a bare trigger written by Bob; a line naming her does.
    expect(addressesAgent('@alice\nagent: fix', PERSON, BOB)).toBe(false)
    expect(addressesAgent('@bob agent: x\n@alice agent: y', PERSON, BOB)).toBe(true)
    expect(addressOf('agent: fix', PERSON, BOB)).toBe('other-agent')
    expect(addressOf('@bob agent: x', PERSON, ALICE)).toBe('other-agent')
    expect(addressOf('@bob agent: x\nagent: y', PERSON, BOB)).toBe('other-agent')
    expect(addressOf('agent: own\n@bob agent: x', PERSON, ALICE)).toBe('addressed')
    expect(addressOf('@alice agent: fix', PERSON, BOB)).toBe('addressed')
    for (const text of ['@alice can you look?', '@agent-bot old style', 'please agent: fix', '> agent: quoted', '```\nagent: in code\n```',
      '`agent: code`', 'agent without colon', 'hello\n> agent: quoted\ncontinued']) {
      expect(addressesAgent(text, PERSON, ALICE), text).toBe(false)
    }
    // A host-written message can only reach the agent through the trigger word, never a mention of the shared account.
    expect(addressesAgent('@alice please check', PERSONAL_AGENT)).toBe(false)
  })
  it('treats a comment that only mentions the operator as for the owner, and never owner-only when a trigger names an agent', () => {
    for (const text of ['@alice could you check?', 'hi @alice.', 'mail @alice@example.com', '<GERRIT_ACCOUNT_1000005> take a look', '@ALICE see above']) {
      expect(forOwnerOnly(text, PERSON, BOB), text).toBe(true)
    }
    for (const text of ['agent: fix', '@alice agent: fix', '@alice@example.com agent: fix', '@bob could you check?', '`@alice` in code',
      '> @alice quoted', '@alice-bot check']) {
      expect(forOwnerOnly(text, PERSON, ALICE), text).toBe(false)
    }
    // A trigger line for another agent is dropped as that agent's rather than kept as an owner-only comment.
    expect(forOwnerOnly('agent: fix', PERSON, BOB)).toBe(false)
    expect(forOwnerOnly('@bob agent: fix', PERSON, ALICE)).toBe(false)
    // Under dedicated the account is the agent's own and there is no owner-only meaning.
    expect(forOwnerOnly('@agent-bot check', AGENT)).toBe(false)
    expect(mentionsAccount('@alice check', PERSON)).toBe(true)
    expect(mentionsAccount('agent: fix', PERSON)).toBe(false)
  })
})

describe('self and human filters', () => {
  it('treats every message of the dedicated account as the agent\'s own and, under personal, only host-tagged ones', () => {
    expect(byAgent(agentAccount(), undefined, AGENT)).toBe(true)
    expect(byAgent(ALICE, undefined, AGENT)).toBe(false)
    expect(byAgent(agentAccount(), undefined, PERSONAL_AGENT)).toBe(false)
    expect(byAgent(ALICE, 'dsh-superagent:outbox-1', PERSONAL_AGENT)).toBe(true)
    expect(byAgent(ALICE, 'autogenerated:gerrit:merged', PERSONAL_AGENT)).toBe(false)
  })
  it('keeps service users, deleted accounts, authorless messages and Gerrit-generated messages non-human', () => {
    expect(isHuman(ALICE, undefined)).toBe(true)
    expect(isHuman(agentAccount(), undefined)).toBe(false)
    expect(isHuman(agentAccount({ tags: [] }), undefined)).toBe(true)
    expect(isHuman({ _account_id: 0, username: 'deleted' }, undefined)).toBe(false)
    expect(isHuman(ALICE, 'autogenerated:gerrit:newPatchSet')).toBe(false)
    expect(isHuman(ALICE, 'dsh-superagent:outbox-1')).toBe(true)
    expect(isHuman(undefined, undefined)).toBe(false)
    expect(isHuman(null, undefined)).toBe(false)
  })
})

describe('change messages as Triggers', () => {
  it('builds a Trigger for an addressed human change message, with actor, address, page and change metadata', () => {
    const trigger = changeMessageTrigger(message('m1', ALICE, '@agent-bot please fix the margin', { date: '2026-09-09 01:02:03.456000000' }), MAIN_REF, AGENT)!
    expect(trigger).toEqual({ id: key('gerrit-message', 'main', '12', 'm1'), source: 'gerrit', threads: [{ source: 'gerrit', id: '12' }],
      actor: { source: 'gerrit', id: 'alice' }, human: true, addressed: 'mention', at: '2026-09-09T01:02:03.456Z',
      text: '@agent-bot please fix the margin', channel: { source: 'gerrit', thread: 'gerrit:12',
        address: { kind: 'change', number: '12', project: 'acme/widgets', url: CHANGE_URL } },
      url: `${CHANGE_URL}#message-m1`, meta: { repoId: 'main', project: 'acme/widgets', changeNumber: 12, kind: 'message', messageId: 'm1', addressed: 'mention' } })
  })
  it('never triggers on ordinary comments, pure votes, system messages, service users or the agent\'s own messages', () => {
    const ref = MAIN_REF
    expect(changeMessageTrigger(message('m1', ALICE, 'looks good to me'), ref, AGENT)).toBeUndefined()
    // A vote or label change adds no addressed human text: Gerrit marks its system messages `autogenerated:*`.
    expect(changeMessageTrigger(message('m2', ALICE, 'Code-Review+2', { tag: 'autogenerated:gerrit:newPatchSet' }), ref, AGENT)).toBeUndefined()
    expect(changeMessageTrigger(message('m3', agentAccount(), '@agent-bot ping'), ref, AGENT)).toBeUndefined()
    expect(changeMessageTrigger(message('m4', agentAccount({ tags: [] }), '@agent-bot ping'), ref, AGENT)).toBeUndefined()
    expect(changeMessageTrigger(message('m5', agentAccount(), '@agent-bot ping'), ref, PERSONAL_AGENT)).toBeUndefined()
    expect(changeMessageTrigger(message('m6', undefined, '@agent-bot hello'), ref, AGENT)).toBeUndefined()
    expect(changeMessageTrigger(message('m7', ALICE, '   '), ref, AGENT)).toBeUndefined()
    expect(changeMessageTrigger(message('m8', ALICE, '@agent-bot ping', { tag: 'autogenerated:gerrit:merged' }), ref, AGENT)).toBeUndefined()
  })
  it('keeps the operator\'s own untagged trigger under personal while skipping host-tagged messages and ordinary notes', () => {
    const owner = changeMessageTrigger(message('m1', ALICE, 'agent: fix the margin'), MAIN_REF, PERSON)!
    expect(owner).toMatchObject({ human: true, addressed: 'mention', actor: { source: 'gerrit', id: 'alice' }, text: 'agent: fix the margin' })
    expect(changeMessageTrigger(message('m2', ALICE, 'just a remark'), MAIN_REF, PERSON)).toBeUndefined()
    expect(changeMessageTrigger(message('m3', ALICE, 'agent: fix', { tag: 'dsh-superagent:outbox-1' }), MAIN_REF, PERSON)).toBeUndefined()
    // A colleague's bare trigger is for the colleague's own agent; naming alice is what reaches this one.
    expect(changeMessageTrigger(message('m4', BOB, 'agent: fix'), MAIN_REF, PERSON)).toBeUndefined()
    expect(changeMessageTrigger(message('m5', BOB, '@alice agent: fix'), MAIN_REF, PERSON))
      .toMatchObject({ addressed: 'mention', actor: { source: 'gerrit', id: 'bob' } })
    expect(changeMessageTrigger(message('m6', BOB, '@bob agent: fix'), MAIN_REF, PERSON)).toBeUndefined()
    expect(changeMessageTrigger(message('m7', ALICE, '@bob agent: fix'), MAIN_REF, PERSON)).toBeUndefined()
    expect(changeMessageTrigger(message('m8', ALICE, '@alice could you check?'), MAIN_REF, PERSON)).toBeUndefined()
  })
  it('drops a colleague\'s other-agent trigger under personal even when ordinary comments are observed', () => {
    const observed = { observed: true }
    // A bare trigger from Bob is Bob's own agent, not alice's, and not an ordinary comment either.
    expect(changeMessageTrigger(message('m1', BOB, 'agent: fix the margin'), MAIN_REF, PERSON, observed)).toBeUndefined()
    expect(changeMessageTrigger(message('m2', BOB, '@bob agent: fix the margin'), MAIN_REF, PERSON, observed)).toBeUndefined()
    expect(changeMessageTrigger(message('m3', ALICE, '@bob agent: fix the margin'), MAIN_REF, PERSON, observed)).toBeUndefined()
    // Naming alice on the trigger line reaches her agent; the commenter's own trigger still reaches alice's agent too.
    expect(changeMessageTrigger(message('m4', BOB, '@alice agent: fix the margin'), MAIN_REF, PERSON, observed))
      .toMatchObject({ addressed: 'mention', actor: { source: 'gerrit', id: 'bob' } })
    expect(changeMessageTrigger(message('m5', ALICE, 'agent: fix the margin'), MAIN_REF, PERSON, observed))
      .toMatchObject({ addressed: 'mention', actor: { source: 'gerrit', id: 'alice' } })
    expect(changeMessageTrigger(message('m6', BOB, 'please fix the margin'), MAIN_REF, PERSON, observed))
      .toMatchObject({ actor: { source: 'gerrit', id: 'bob' } })
    expect(changeMessageTrigger(message('m6', BOB, 'please fix the margin'), MAIN_REF, PERSON, observed)).not.toHaveProperty('addressed')
  })
  it('uses the impersonated real author when only it is reported, and names an account without a username by its id', () => {
    const real = changeMessageTrigger(message('m1', undefined, '@agent-bot hi', { real_author: ALICE }), MAIN_REF, AGENT)!
    expect(real.actor).toEqual({ source: 'gerrit', id: 'alice' })
    expect(authorOf(message('m2', null, 'x', { real_author: ALICE }))).toEqual(ALICE)
    const bare = changeMessageTrigger(message('m3', { _account_id: 1000123 }, '@agent-bot hi'), MAIN_REF, AGENT)!
    expect(bare.actor).toEqual({ source: 'gerrit', id: '1000123' })
  })
  it('scopes a companion repository\'s Trigger, channel, page and ID to that repository', () => {
    const trigger = changeMessageTrigger(message('m9', ALICE, '@agent-bot web fix'), WEB_REF, AGENT)!
    expect(trigger).toMatchObject({ id: key('gerrit-message', 'web', '7', 'm9'), threads: [{ source: 'gerrit', id: 'web:7' }],
      url: `https://gerrit.example.com/c/acme/web/+/7#message-m9`,
      channel: { thread: 'gerrit:web:7', address: { kind: 'change', number: '7', project: 'acme/web', repo: 'web', url: 'https://gerrit.example.com/c/acme/web/+/7' } },
      meta: { repoId: 'web', project: 'acme/web', changeNumber: 7, kind: 'message', messageId: 'm9', addressed: 'mention' } })
  })
})

describe('ordinary comments under observation', () => {
  it('keeps the person\'s text of a review and drops pure votes and review summaries', () => {
    for (const text of ['Patch Set 1: Code-Review+2', 'Patch Set 2: Verified+1 Code-Review+1 (2 comments)', 'Patch Set 1: -Code-Review',
      'Patch Set 1: Code-Review-1', 'Patch Set 1: Foo-1', 'Patch Set 1: Custom-Label+1 (1 comment)', 'Code-Review+2',
      'Patch Set 1: Code-Review+2 (2 comments)', 'Patch Set 1:\n\n(2 comments)', 'Patch Set 1: (1 comment)'])
      expect(reviewMessageText(text), text).toBeUndefined()
    expect(reviewMessageText('Patch Set 1: Thanks!')).toBe('Thanks!')
    expect(reviewMessageText('Patch Set 1:\n\nThis is the first message.')).toBe('This is the first message.')
    expect(reviewMessageText('Patch Set 1: Code-Review+2\n\nPlease rename this')).toBe('Please rename this')
    expect(reviewMessageText('Patch Set 1: Verified+1 Code-Review+1 (2 comments)\n\nPlease rename this')).toBe('Please rename this')
    expect(reviewMessageText('Patch Set 1: Code-Review+2\n\n(2 comments)\n\nPlease rename this')).toBe('Please rename this')
    // Text that happens to start like a vote is kept once the summary is over.
    expect(reviewMessageText('Patch Set 1: Code-Review+2\n\nCode-Review+2 is too strict here')).toBe('Code-Review+2 is too strict here')
    expect(reviewMessageText('Please rename this')).toBe('Please rename this')
  })
  it('emits an ordinary human change message without addressed when observed, and nothing when not', () => {
    const observed = { observed: true }
    const ordinary = changeMessageTrigger(message('m1', ALICE, 'could we rename this?'), MAIN_REF, AGENT, observed)!
    expect(ordinary).toMatchObject({ id: key('gerrit-message', 'main', '12', 'm1'), human: true, actor: { source: 'gerrit', id: 'alice' },
      text: 'could we rename this?', url: `${CHANGE_URL}#message-m1`,
      channel: { source: 'gerrit', thread: 'gerrit:12', address: { kind: 'change', number: '12', project: 'acme/widgets', url: CHANGE_URL } },
      meta: { repoId: 'main', project: 'acme/widgets', changeNumber: 12, kind: 'message', messageId: 'm1' } })
    expect(ordinary).not.toHaveProperty('addressed')
    expect(ordinary.meta).not.toHaveProperty('addressed')
    expect(changeMessageTrigger(message('m2', ALICE, 'could we rename this?'), MAIN_REF, AGENT)).toBeUndefined()
    for (const text of ['Patch Set 1: Code-Review+2', 'Patch Set 2: Verified+1 Code-Review+1 (2 comments)', 'Patch Set 1: -Code-Review', 'Patch Set 1: Foo-1'])
      expect(changeMessageTrigger(message('v', ALICE, text), MAIN_REF, AGENT, observed), text).toBeUndefined()
    // A reviewer's text after the summary, and a plain review message, are ordinary Triggers.
    expect(changeMessageTrigger(message('m3', ALICE, 'Patch Set 1: Code-Review+2\n\nPlease rename this'), MAIN_REF, AGENT, observed)?.text)
      .toBe('Please rename this')
    expect(changeMessageTrigger(message('m4', ALICE, 'Patch Set 1: Thanks!'), MAIN_REF, AGENT, observed)?.text).toBe('Thanks!')
    // An addressed message remains explicit and keeps its text as written.
    expect(changeMessageTrigger(message('m5', ALICE, 'agent: fix the margin'), MAIN_REF, PERSON, observed))
      .toMatchObject({ addressed: 'mention', text: 'agent: fix the margin' })
    // System, agent, host-tagged and service-user messages stay excluded.
    expect(changeMessageTrigger(message('m6', agentAccount(), 'ordinary note'), MAIN_REF, AGENT, observed)).toBeUndefined()
    expect(changeMessageTrigger(message('m7', user('svc', { tags: ['SERVICE_USER'] }), 'ordinary note'), MAIN_REF, AGENT, observed)).toBeUndefined()
    expect(changeMessageTrigger(message('m8', ALICE, 'ordinary note', { tag: 'dsh-superagent:x' }), MAIN_REF, PERSON, observed)).toBeUndefined()
  })
  it('emits an ordinary human inline comment without addressed when observed, skipping empty and owner-only ones', () => {
    const observed = { observed: true }
    const ordinary = commentTrigger(comment('c1', ALICE, 'nit: rename this'), 'src/render.ts', MAIN_REF, AGENT, observed)!
    expect(ordinary).toMatchObject({ id: key('gerrit-comment', 'main', '12', 'c1'), human: true, actor: { source: 'gerrit', id: 'alice' },
      text: 'src/render.ts:43\n\nnit: rename this', url: `${CHANGE_URL}#comment-c1`,
      channel: { source: 'gerrit', thread: 'gerrit:12', address: { kind: 'change', number: '12', project: 'acme/widgets', commentId: 'c1',
        path: 'src/render.ts', line: '43', patchSet: '1', url: CHANGE_URL } },
      meta: { repoId: 'main', project: 'acme/widgets', changeNumber: 12, kind: 'comment', commentId: 'c1', path: 'src/render.ts', line: 43, patchSet: 1 } })
    expect(ordinary).not.toHaveProperty('addressed')
    expect(ordinary.meta).not.toHaveProperty('addressed')
    expect(commentTrigger(comment('c2', ALICE, 'nit: rename this'), 'src/render.ts', MAIN_REF, AGENT)).toBeUndefined()
    expect(commentTrigger(comment('c3', ALICE, '', { unresolved: false }), 'src/render.ts', MAIN_REF, AGENT, observed)).toBeUndefined()
    expect(commentTrigger(comment('c4', agentAccount(), 'ordinary note'), 'src/render.ts', MAIN_REF, AGENT, observed)).toBeUndefined()
    expect(commentTrigger(comment('c5', ALICE, 'ordinary note', { tag: 'dsh-superagent:x' }), 'src/render.ts', MAIN_REF, PERSON, observed)).toBeUndefined()
    // A comment that only asks the operator is kept for the person until the agent has joined the change.
    expect(commentTrigger(comment('c6', ALICE, '@alice take a look'), 'src/render.ts', MAIN_REF, PERSON, observed)).toBeUndefined()
    expect(commentTrigger(comment('c7', ALICE, '@alice take a look'), 'src/render.ts', MAIN_REF, PERSON, { observed: true, joined: true }))
      .toMatchObject({ text: 'src/render.ts:43\n\n@alice take a look' })
    expect(commentTrigger(comment('c7', ALICE, '@alice take a look'), 'src/render.ts', MAIN_REF, PERSON, { observed: true, joined: true }))
      .not.toHaveProperty('addressed')
    // Addressed inline comments stay explicit.
    expect(commentTrigger(comment('c8', ALICE, 'agent: rename this'), 'src/render.ts', MAIN_REF, PERSON, observed))
      .toMatchObject({ addressed: 'mention' })
    // A colleague's bare trigger is Bob's own agent, dropped even while observed; naming alice reaches hers.
    expect(commentTrigger(comment('c9', BOB, 'agent: rename this'), 'src/render.ts', MAIN_REF, PERSON, observed)).toBeUndefined()
    expect(commentTrigger(comment('c10', BOB, '@alice agent: rename this'), 'src/render.ts', MAIN_REF, PERSON, observed))
      .toMatchObject({ addressed: 'mention', actor: { source: 'gerrit', id: 'bob' } })
    expect(commentTrigger(comment('c11', ALICE, '@bob agent: rename this'), 'src/render.ts', MAIN_REF, PERSON, observed)).toBeUndefined()
  })
  it('leaves comments that only mention the operator for the person unless the agent has joined', () => {
    const observed = { observed: true }
    const owner = message('m1', ALICE, '@alice could you check?')
    expect(changeMessageTrigger(owner, MAIN_REF, PERSON, observed)).toBeUndefined()
    const kept = changeMessageTrigger(owner, MAIN_REF, PERSON, { observed: true, joined: true })!
    expect(kept).toMatchObject({ text: '@alice could you check?' })
    expect(kept).not.toHaveProperty('addressed')
    // Another person's mention and the operator's own ordinary comment are not owner-only.
    expect(changeMessageTrigger(message('m2', ALICE, '@bob could you check?'), MAIN_REF, PERSON, observed))
      .toMatchObject({ text: '@bob could you check?' })
    expect(changeMessageTrigger(message('m3', ALICE, 'looks good to me'), MAIN_REF, PERSON, observed))
      .toMatchObject({ text: 'looks good to me' })
    // An owner mention with the trigger is an addressed request; under dedicated the operator is not special.
    expect(changeMessageTrigger(message('m4', ALICE, '@alice agent: fix'), MAIN_REF, PERSON, observed)).toMatchObject({ addressed: 'mention' })
    expect(changeMessageTrigger(message('m5', ALICE, '@alice could you check?'), MAIN_REF, AGENT, observed))
      .toMatchObject({ text: '@alice could you check?' })
  })
})

describe('inline comments as Triggers', () => {
  it('addresses an inline reply with the comment id, path, line, side and patch set, and prefixes its text with the place', () => {
    const trigger = commentTrigger(comment('c1', ALICE, '@agent-bot why this margin?', { side: 'PARENT', in_reply_to: 'p1', patch_set: 2, unresolved: false }),
      'src/render.ts', MAIN_REF, AGENT)!
    expect(trigger).toEqual({ id: key('gerrit-comment', 'main', '12', 'c1'), source: 'gerrit', threads: [{ source: 'gerrit', id: '12' }],
      actor: { source: 'gerrit', id: 'alice' }, human: true, addressed: 'mention', at: '2026-09-09T00:00:00.000Z',
      text: 'src/render.ts:43\n\n@agent-bot why this margin?', url: `${CHANGE_URL}#comment-c1`,
      channel: { source: 'gerrit', thread: 'gerrit:12', address: { kind: 'change', number: '12', project: 'acme/widgets', commentId: 'c1',
        path: 'src/render.ts', line: '43', side: 'PARENT', patchSet: '2', url: CHANGE_URL } },
      meta: { repoId: 'main', project: 'acme/widgets', changeNumber: 12, kind: 'comment', commentId: 'c1', path: 'src/render.ts', line: 43,
        side: 'PARENT', patchSet: 2, inReplyTo: 'p1', unresolved: false, addressed: 'mention' } })
  })
  it('takes the line from a range, the path from the map key, leaves REVISION comments without a side, and skips empty or unaddressed ones', () => {
    const onRange = commentTrigger({ ...comment('c2', ALICE, '@agent-bot range'), line: undefined, path: undefined,
      range: { start_line: 10, end_line: 12 } }, 'src/range.ts', MAIN_REF, AGENT)!
    expect(onRange).toMatchObject({ text: 'src/range.ts:12\n\n@agent-bot range', meta: { path: 'src/range.ts', line: 12 } })
    expect(onRange.channel!.address).not.toHaveProperty('side')
    expect(onRange.channel!.address.line).toBe('12')
    expect(commentPlace({ id: 'x', side: 'REVISION', line: 5 }, 'a.ts')).toEqual({ path: 'a.ts', line: 5 })
    expect(commentPlace({ id: 'x', side: 'PARENT' }, 'a.ts')).toEqual({ path: 'a.ts', side: 'PARENT' })
    // A resolve action (empty body) and ordinary comments are no Trigger, even on the agent's own change.
    expect(commentTrigger(comment('c3', ALICE, '', { unresolved: false }), 'src/a.ts', MAIN_REF, AGENT)).toBeUndefined()
    expect(commentTrigger(comment('c4', ALICE, 'nit: rename this'), 'src/a.ts', MAIN_REF, AGENT)).toBeUndefined()
    expect(commentTrigger(comment('c5', agentAccount(), '@agent-bot ping'), 'src/a.ts', MAIN_REF, AGENT)).toBeUndefined()
    expect(commentTrigger(comment('c6', { _account_id: 7, username: 'svc', tags: ['SERVICE_USER'] }, '@agent-bot ping'), 'src/a.ts', MAIN_REF, AGENT)).toBeUndefined()
    expect(commentTrigger(comment('c7', ALICE, '@agent-bot ping', { tag: 'autogenerated:gerrit:merged' }), 'src/a.ts', MAIN_REF, AGENT)).toBeUndefined()
  })
  it('takes an untagged owner comment that starts with the trigger under personal, and ignores host-tagged comments', () => {
    const owner = commentTrigger(comment('c1', ALICE, 'agent: rename this'), 'src/render.ts', MAIN_REF, PERSON)!
    expect(owner).toMatchObject({ human: true, addressed: 'mention', text: 'src/render.ts:43\n\nagent: rename this', actor: { source: 'gerrit', id: 'alice' } })
    expect(commentTrigger(comment('c2', ALICE, 'agent: rename this', { tag: 'dsh-superagent:outbox-1' }), 'src/render.ts', MAIN_REF, PERSON)).toBeUndefined()
    expect(commentTrigger(comment('c3', ALICE, '@alice take a look'), 'src/render.ts', MAIN_REF, PERSON)).toBeUndefined()
    // Bob's bare trigger is his own agent; naming alice reaches this one.
    expect(commentTrigger(comment('c4', BOB, 'agent: rename this'), 'src/render.ts', MAIN_REF, PERSON)).toBeUndefined()
    expect(commentTrigger(comment('c5', BOB, '@alice agent: rename this'), 'src/render.ts', MAIN_REF, PERSON))
      .toMatchObject({ addressed: 'mention', actor: { source: 'gerrit', id: 'bob' } })
  })
})

describe('tolerant schemas', () => {
  it('keeps valid change messages and skips a malformed one, and preserves the query\'s _more_changes marker', () => {
    const parsed = ChangeSchema.parse(change(12, { messages: [{ id: 'm1', date: '2026-09-09 00:00:00.000000000', message: 'ok', author: null }, { id: 'bad' }],
      _more_changes: true }))
    expect(parsed.messages).toEqual([{ id: 'm1', date: '2026-09-09 00:00:00.000000000', message: 'ok', author: null }])
    expect(parsed._more_changes).toBe(true)
    expect(parsed.topic).toBeUndefined()
  })
  it('fills each comment\'s path from its map key and drops malformed comments', () => {
    const parsed = CommentsSchema.parse({ 'src/a.ts': [{ id: 'c1', line: 3, message: 'hi', updated: '2026-09-09 00:00:00.000000000' }, { line: 4 }],
      '/COMMIT_MSG': [{ id: 'c2', path: '/COMMIT_MSG', updated: '2026-09-09 00:00:00.000000000' }] })
    expect(parsed['src/a.ts']).toEqual([{ id: 'c1', line: 3, message: 'hi', updated: '2026-09-09 00:00:00.000000000', path: 'src/a.ts' }])
    expect(parsed['/COMMIT_MSG']![0]!.path).toBe('/COMMIT_MSG')
  })
})
