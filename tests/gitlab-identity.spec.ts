import { expect, it } from 'vitest'
import { addressOf, addressesAgent, byAgent, byOwner, forOtherAgent, forOwnerOnly, marked, markerOf, ownWords, PREFIX, signedBody, summons }
  from '../src/sources/gitlab-identity.ts'
import { AGENT, PERSONAL } from './fixtures/gitlab-identity.ts'

const ZH_FOOTER = `<sub>—— 由 DSH superagent 代 agent-bot 发出。👉 找 agent-bot 的 agent 请写 \`@${'\u200b'}agent-bot agent:\`；直接 @${'\u200b'}agent-bot 是找本人。</sub>`
const EN_FOOTER = `<sub>— Posted by DSH superagent on behalf of agent-bot. 👉 To reach agent-bot's agent, write \`@${'\u200b'}agent-bot agent:\`; mentioning @${'\u200b'}agent-bot reaches the person.</sub>`

it('finds the trigger word at a line start, after mentions, in any case and with either colon', () => {
  for (const text of ['agent: set the gap', '@lisi agent: set the gap', '@lisi @wangwu, agent：改一下', 'Agent : fix',
    'first paragraph\n\nagent: also the button', '  agent: indented a little', '@a.b-c、agent: x'])
    expect(summons(text, 'agent'), text).toBe(true)
})

it('does not count the trigger word inside prose, names, quotes, code or comments', () => {
  for (const text of ['this agent: is wrong', '@build-agent: ping', '@ciagent：hi', '> agent: quoted', '>quoted\nagent: lazy continuation',
    '```\nagent: in a fence\n```', '~~~yaml\nagent: x\n~~~', '    agent: indented code', '`agent:` in code', '>>>\nagent: quote block\n>>>',
    '<!-- agent: hidden -->', '<details>\nagent: folded\n</details>', 'agentx: other word', 'agent no colon'])
    expect(summons(text, 'agent'), text).toBe(false)
  expect(summons('agent: x', '')).toBe(false)
})

it('quotes of a signed body, whose footer names the trigger word in code, do not address the agent', () => {
  const body = signedBody(PERSONAL, 'm1', '已改好。', '改一下')
  expect(summons(body, 'agent')).toBe(false)
  expect(summons(`> ${body.split('\n').join('\n> ')}\n\nthanks`, 'agent')).toBe(false)
})

it('keeps the words a person wrote: text after a closed fence and after a blank line that ends a quote', () => {
  expect(ownWords('```\ncode\n```\nagent: after')).toContain('agent: after')
  expect(summons('> quoted\n\nagent: after', 'agent')).toBe(true)
})

it('tells the agent from the person under personal by the marker, and by the account under dedicated', () => {
  const signed = signedBody(PERSONAL, 'm1', 'Done.')
  expect(marked(signed)).toBe(true)
  expect(signed).toContain(markerOf('m1'))
  expect(signed).toContain('DSH superagent')
  expect(byAgent('Agent-Bot', signed, PERSONAL)).toBe(true)
  expect(byAgent('agent-bot', 'my own words', PERSONAL)).toBe(false)
  expect(byOwner('agent-bot', 'my own words', PERSONAL)).toBe(true)
  // Another person pasting the marker is still that person.
  expect(byAgent('carol', signed, PERSONAL)).toBe(false)
  expect(byAgent('agent-bot', 'anything', AGENT)).toBe(true)
  expect(byOwner('agent-bot', 'anything', AGENT)).toBe(false)
})

it('signs in the language of the request, without mentioning the account, and only under personal', () => {
  expect(signedBody(PERSONAL, 'm1', '好的', '把间距改成 8px')).toContain('代 agent-bot 发出')
  expect(signedBody(PERSONAL, 'm1', 'OK', 'fix the gap')).toContain('on behalf of agent-bot')
  expect(signedBody(PERSONAL, 'm1', 'OK')).not.toMatch(/@agent-bot\b/)
  expect(signedBody(AGENT, 'm1', 'OK')).toBe(`OK\n\n${markerOf('m1')}`)
})

it('starts a personal body with [superagent] in bold on its own first line and ends it with the Meego-style footer', () => {
  expect(PREFIX).toBe('**[superagent]**')
  expect(signedBody(PERSONAL, 'm1', '好的', '把间距改成 8px')).toBe([PREFIX, '好的', ZH_FOOTER, markerOf('m1')].join('\n\n'))
  expect(signedBody(PERSONAL, 'm1', 'OK', 'fix the gap')).toBe([PREFIX, 'OK', EN_FOOTER, markerOf('m1')].join('\n\n'))
  // The body's language decides the footer when no other language is named; an empty body keeps the prefix and footer.
  expect(signedBody(PERSONAL, 'm1', '好的')).toBe([PREFIX, '好的', ZH_FOOTER, markerOf('m1')].join('\n\n'))
  expect(signedBody(PERSONAL, 'm1', '', '好的')).toBe([PREFIX, ZH_FOOTER, markerOf('m1')].join('\n\n'))
  expect(signedBody(PERSONAL, 'm1', '')).toBe([PREFIX, EN_FOOTER, markerOf('m1')].join('\n\n'))
  // A custom trigger is named in the footer in backticks, so quoting the footer addresses nobody; the account is no mention.
  const custom = signedBody({ ...PERSONAL, trigger: 'bot' }, 'm1', '好的')
  expect(custom).toContain(`请写 \`@${'\u200b'}agent-bot bot:\``)
  expect(summons(custom, 'bot')).toBe(false)
  expect(custom).not.toMatch(/@agent-bot\b/)
  expect(signedBody({ ...PERSONAL, login: 'alice', trigger: 'bot' }, 'm1', '好的')).toContain('由 DSH superagent 代 alice 发出')
})

it('leaves a dedicated body byte-identical: neither prefix nor footer, only the marker', () => {
  expect(signedBody(AGENT, 'm1', 'OK')).toBe(`OK\n\n${markerOf('m1')}`)
  expect(signedBody(AGENT, 'm1', '好的')).toBe(`好的\n\n${markerOf('m1')}`)
})

it('addresses the agent by @login when dedicated, and under personal by a trigger line naming the account or written by it', () => {
  expect(addressesAgent('@agent-bot fix', AGENT)).toBe(true)
  expect(addressesAgent('agent: fix', AGENT)).toBe(false)
  expect(addressesAgent('@agent-bot fix', PERSONAL, 'bob')).toBe(false)
  // A bare trigger is the commenter's own agent: the operator's own comment reaches it, a colleague's does not.
  expect(addressesAgent('agent: fix', PERSONAL, 'agent-bot')).toBe(true)
  expect(addressesAgent('agent: fix', PERSONAL, 'bob')).toBe(false)
  expect(forOtherAgent('agent: fix', PERSONAL, 'bob')).toBe(true)
  // Naming someone before the trigger addresses that person's agent, not the commenter's.
  expect(addressesAgent('@agent-bot agent: fix', PERSONAL, 'bob')).toBe(true)
  expect(addressesAgent('@lisi agent: fix', PERSONAL, 'agent-bot')).toBe(false)
  expect(forOtherAgent('@lisi agent: fix', PERSONAL, 'agent-bot')).toBe(true)
  expect(addressesAgent('@lisi @agent-bot, agent: fix', PERSONAL, 'bob')).toBe(true)
  // A message with trigger lines for both the agent and another is addressed to the agent; one only for another is not.
  expect(addressOf('@lisi agent: x\nagent: y', PERSONAL, 'bob')).toBe('other-agent')
  expect(addressOf('agent: own\n@agent-bot agent: ours', PERSONAL, 'bob')).toBe('addressed')
  expect(addressOf('@lisi agent: x', PERSONAL, 'bob')).toBe('other-agent')
  expect(forOwnerOnly('@agent-bot 你看下', PERSONAL, 'bob')).toBe(true)
  expect(forOwnerOnly('@agent-bot agent: 改一下', PERSONAL, 'bob')).toBe(false)
  expect(forOwnerOnly('agent: fix @agent-bot', PERSONAL, 'bob')).toBe(false)
  expect(forOwnerOnly('`@agent-bot` in code', PERSONAL)).toBe(false)
  expect(forOwnerOnly('@agent-bot 你看下', AGENT)).toBe(false)
})
