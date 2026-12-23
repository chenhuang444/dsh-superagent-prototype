import { describe, expect, it } from 'vitest'
import { DEFAULT_RULES, RuleSchema, SettingsSchema, assessmentOutcome, enabledRules, policyEffects, ruleApplies, settingsPolicy, policyVersion, allowedSender, anyoneAllowed, listedBot, type Settings } from '../src/policy.ts'
import { ADMISSION_DEFAULTS } from '../src/admission.ts'
import type { MandateBasis } from '../src/core/index.ts'
import { migrateSettings } from '../src/app/migration.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import { githubKind } from '../src/sources/github.ts'
import { gitlabKind } from '../src/sources/gitlab.ts'
import { gerritKind } from '../src/sources/gerrit.ts'
import type { Thread, Ticket, Trigger } from '../src/core/index.ts'

const MEMBER = 'ou_alice'
const CHAT = 'oc_team'
const OBSERVED = 'oc_1111111111111111111111111111'
const feishuSource = (config: { chats: { chatId: string; listen: 'mentions' | 'all' }[]; directMessages: boolean; otherChats?: 'none' | 'mentions' | 'all' }, enabled = true) => ({ enabled, config })
// Unlisted chats are explicitly not received here; the built-in default ("mentions") is asserted under 'built-in defaults'.
const base = SettingsSchema.parse({
  policy: { sources: { feishu: { allowed: [{ id: MEMBER, name: 'Alice' }], syncChat: CHAT }, github: { allowed: [{ id: 'Alice' }] } } },
  eval: { mode: 'auto' },
  sources: { feishu: feishuSource({ chats: [{ chatId: CHAT, listen: 'mentions' }, { chatId: OBSERVED, listen: 'all' }], directMessages: true, otherChats: 'none' }) },
})
function setup(settings: Settings = base) {
  const sources = new SourceRegistry(() => settings)
  sources.register(feishuKind); sources.register(githubKind)
  return { sources, policy: settingsPolicy(settings, sources), version: policyVersion(settings) }
}
const { sources, policy } = setup()
const thread = (subscriptions: string[] = []): Thread => ({ key: 'feishu:x', ref: { source: 'feishu', id: 'x' }, createdAt: '', subscriptions, correlated: [], pending: [], meta: {} })
const feishu = (overrides: Partial<Trigger> & { meta?: Record<string, unknown> } = {}): Trigger => ({ id: 't', source: 'feishu', threads: [{ source: 'feishu', id: 'x' }], actor: { source: 'feishu', id: MEMBER }, human: true, at: '', text: 'hi', addressed: 'mention', meta: { chatId: CHAT, direct: false, mentioned: true }, ...overrides })
const unaddressed = (overrides: Partial<Trigger> = {}): Trigger => { const { addressed: _addressed, ...rest } = feishu(overrides); return rest }
const github = (login: string, addressed?: 'mention'): Trigger => ({ id: 'g', source: 'github', threads: [{ source: 'github', id: '1' }], actor: { source: 'github', id: login }, human: true, at: '', text: 'x', ...addressed ? { addressed } : {}, meta: { number: 1, isPr: true } })
/** An ended ticket whose review closed unmerged: an unaddressed message there is no follow-up. */
const ticket = { id: 'ticket', ended: { at: '', by: 'executor', reason: 'closed', outcome: 'closed' } } as Ticket

describe('source scope', () => {
  it('listens to configured chats, reads every message only where configured, and follows the direct-message switch', () => {
    expect(sources.scope(feishu())).toEqual({ listened: true, observed: false, row: CHAT })
    expect(sources.scope(feishu({ meta: { chatId: OBSERVED, direct: false, mentioned: false } }))).toEqual({ listened: true, observed: true, row: OBSERVED })
    expect(sources.scope(feishu({ meta: { chatId: 'oc_other', direct: false, mentioned: true } }))).toEqual({ listened: false, reason: 'chat_not_allowed' })
    expect(sources.scope(feishu({ meta: { chatId: 'p2p', direct: true, mentioned: false } }))).toEqual({ listened: true, observed: false, row: 'direct' })
    expect(setup({ ...base, sources: { feishu: feishuSource({ chats: [], directMessages: false }) } }).sources.scope(feishu({ meta: { chatId: 'p2p', direct: true, mentioned: false } }))).toEqual({ listened: false, reason: 'direct_messages_not_allowed' })
    expect(sources.scope(github('anyone'))).toEqual({ listened: true, observed: false })
  })
  it('listens to nothing from a configured Source whose plugin is not loaded, and keeps an invalid stored configuration disabled', () => {
    const bare = new SourceRegistry(() => base)
    expect(bare.scope(feishu())).toEqual({ listened: false, reason: 'source_not_installed' })
    expect(bare.scope(github('anyone'))).toEqual({ listened: true, observed: false })
    const broken = new SourceRegistry(() => SettingsSchema.parse({ sources: { feishu: { enabled: true, config: { chats: 'oops' } } } }))
    broken.register(feishuKind)
    expect(broken.instance('feishu')).toMatchObject({ enabled: false })
    expect(broken.scope(feishu())).toEqual({ listened: false, reason: 'source_disabled' })
  })
  it('filters everything from a disabled Source', () => {
    expect(setup({ ...base, sources: { ...base.sources, github: { enabled: false, config: {} } } }).sources.scope(github('anyone'))).toEqual({ listened: false, reason: 'source_disabled' })
  })
})
describe('built-in defaults', () => {
  it('starts new settings with every built-in rule enabled, auto acceptance, five workers and no models, tiers or extra tools', () => {
    const fresh = SettingsSchema.parse({})
    expect(fresh.policy.rules.map(rule => [rule.id, rule.enabled])).toEqual([['copy', true], ['visual', true], ['plan-change', true], ['api-change', true],
      ['research', true], ['bug-triage', true], ['review-fix', true], ['design-question', true]])
    expect(fresh.eval.mode).toBe('auto')
    expect(fresh.executor.maxWorkers).toBe(5)
    expect(fresh.eval.model).toBeNull()
    expect(fresh.executor.model).toBeNull()
    expect(fresh.executor.tiers).toEqual([])
    expect(fresh.eval.extraTools).toEqual([])
    expect(fresh.executor.extraTools).toEqual([])
  })
  it('receives ordinary comments on every code host and mention-only other chats by default, with the other receive switches off', () => {
    expect(feishuKind.schema.parse({})).toMatchObject({ chats: [], directMessages: true, otherChats: 'mentions' })
    expect(githubKind.schema.parse({})).toMatchObject({ observeIssues: false, observePulls: false, observeComments: true, observeCi: false })
    expect(gitlabKind.schema.parse({})).toMatchObject({ observeIssues: false, observeMergeRequests: false, observeComments: true, observeCi: false })
    expect(gerritKind.schema.parse({})).toMatchObject({ observeComments: true })
    const fresh = SettingsSchema.parse({})
    const sources = new SourceRegistry(() => fresh)
    sources.register(feishuKind); sources.register(githubKind); sources.register(gitlabKind); sources.register(gerritKind)
    expect(sources.scope({ source: 'feishu', meta: { chatId: 'oc_other', direct: false, mentioned: true } })).toEqual({ listened: true, observed: false, row: 'other' })
    expect(sources.scope({ source: 'github', meta: { kind: 'conversation', number: 1, isPr: true } })).toEqual({ listened: true, observed: true, row: 'comments' })
    expect(sources.scope({ source: 'gitlab', meta: { kind: 'note', iid: 1 } })).toEqual({ listened: true, observed: true, row: 'comments' })
    expect(sources.scope({ source: 'gerrit', meta: { kind: 'comments' } })).toEqual({ listened: true, observed: true, row: 'comments' })
  })
  it('defaults the admission table to inferring messages that address the agent, and ignoring an unlisted sender\'s unaddressed message', () => {
    expect(ADMISSION_DEFAULTS).toEqual({ listedUnaddressed: 'inferred', unlistedAddressed: 'inferred', unlistedUnaddressed: 'ignore' })
    const stranger = { source: 'feishu', id: 'ou_stranger' }
    // A listed sender's unaddressed message in an observed chat, an unlisted sender's mention, and an unlisted sender's direct message are inferred candidates.
    expect(policy.gate(unaddressed({ meta: { chatId: OBSERVED, direct: false, mentioned: false } }), thread(), []))
      .toMatchObject({ admissible: true, strength: 'inferred', basis: { via: 'admission', cell: 'listedUnaddressed', observation: { mode: 'auto' } } })
    expect(policy.gate(feishu({ actor: stranger }), thread(), []))
      .toMatchObject({ admissible: true, strength: 'inferred', basis: { via: 'admission', cell: 'unlistedAddressed', observation: { mode: 'auto' } } })
    expect(policy.gate(feishu({ actor: stranger, addressed: 'direct', meta: { chatId: 'p2p', direct: true, mentioned: false } }), thread(), []))
      .toMatchObject({ admissible: true, strength: 'inferred', basis: { via: 'admission', row: 'direct', cell: 'unlistedAddressed', observation: { mode: 'auto' } } })
    // An unlisted sender's unaddressed message in an observed chat stays ignored unless its cell is set to inferred.
    const quiet = unaddressed({ actor: stranger, meta: { chatId: OBSERVED, direct: false, mentioned: false } })
    expect(policy.gate(quiet, thread(), [])).toEqual({ admissible: false, reason: 'not_a_member' })
    const open = SettingsSchema.parse({ ...base, policy: { ...base.policy, sources: { ...base.policy.sources,
      feishu: { ...base.policy.sources.feishu!, admission: { [OBSERVED]: { unlistedUnaddressed: 'inferred' } } } } } })
    expect(setup(open).policy.gate(quiet, thread(), []))
      .toMatchObject({ admissible: true, strength: 'inferred', basis: { via: 'admission', cell: 'unlistedUnaddressed', observation: { mode: 'auto' } } })
  })
})
describe('gate', () => {
  it('grants explicit strength when the sender is allowed in its Source\'s part and the Source marked the Trigger addressed', () => {
    expect(policy.gate(feishu(), thread(), [])).toMatchObject({ admissible: true, strength: 'explicit', basis: { via: 'addressed', source: 'feishu', sender: 'Alice', addressed: 'mention', scope: { chatId: CHAT } } })
    expect(policy.gate(feishu({ addressed: 'direct', meta: { chatId: 'p2p', direct: true, mentioned: false } }), thread(), [])).toMatchObject({ admissible: true, strength: 'explicit', basis: { addressed: 'direct' } })
    // GitHub logins compare without case; the entry's id names the sender when it has no display name.
    expect(policy.gate(github('alice', 'mention'), thread(), [])).toMatchObject({ admissible: true, strength: 'explicit', basis: { source: 'github', sender: 'Alice' } })
  })
  it('checks each Source\'s own list: a Feishu id is not an allowed GitHub account', () => {
    // Not on GitHub's list, so the mention is only an inferred candidate through the admission table, never an explicit request.
    expect(policy.gate(github(MEMBER, 'mention'), thread(), [])).toEqual({ admissible: true, strength: 'inferred',
      basis: { source: 'github', scope: { number: 1, isPr: true }, via: 'admission', cell: 'unlistedAddressed', addressed: 'mention', observation: { mode: 'auto' } } })
    expect(allowedSender(base, { source: 'github', id: 'ALICE' })).toEqual({ id: 'Alice' })
    expect(allowedSender(base, { source: 'feishu', id: 'Alice' })).toBeUndefined()
    expect(anyoneAllowed(base)).toBe(true)
    expect(anyoneAllowed(SettingsSchema.parse({}))).toBe(false)
  })
  it('assesses follow-ups on Threads with Tickets, explicit from an allowed sender and inferred from anyone else', () => {
    const quiet = { meta: { chatId: CHAT, direct: false, mentioned: false } }
    expect(policy.gate(unaddressed({ ...quiet, actor: { source: 'feishu', id: 'ou_guest' } }), thread(['ticket']), [])).toMatchObject({ admissible: true, strength: 'inferred', basis: { via: 'followup' } })
    expect(policy.gate(unaddressed(quiet), thread(['ticket']), [])).toMatchObject({ admissible: true, strength: 'explicit', basis: { via: 'followup', sender: 'Alice' } })
    // A ticket whose review ended merged or closed takes no unaddressed follow-up; the admission table decides that message,
    // while an addressed message is still a follow-up.
    expect(policy.gate(github('someone'), thread(), [ticket])).toEqual({ admissible: false, reason: 'not_a_member' })
    expect(policy.gate(github('someone', 'mention'), thread(), [ticket])).toMatchObject({ admissible: true, strength: 'inferred', basis: { via: 'followup' } })
    // A Thread a ticket follows only for context lends no follow-up: the admission table decides, as on any Thread.
    const context = { ...thread(['ticket']), context: ['ticket'] }
    expect(policy.gate(unaddressed(quiet), context, [ticket])).toMatchObject({ admissible: false })
  })
  it('infers strength for allowed senders\' messages the Source observes, unless Eval is off', () => {
    const observed = unaddressed({ meta: { chatId: OBSERVED, direct: false, mentioned: false } })
    expect(policy.gate(observed, thread(), [])).toMatchObject({ admissible: true, strength: 'inferred', basis: { via: 'admission', observation: { mode: 'auto' } } })
    expect(setup({ ...base, eval: { ...base.eval, mode: 'off' } }).policy.gate(observed, thread(), [])).toEqual({ admissible: false, reason: 'no_mention' })
  })
  it('lends an unlisted sender\'s direct message no follow-up strength, and ignores it where the direct row says so', () => {
    const guest = feishu({ actor: { source: 'feishu', id: 'ou_guest' }, addressed: 'direct', meta: { chatId: 'p2p', direct: true, mentioned: false } })
    // By default the unlisted-addressed cell admits it as an inferred candidate from the table, not as a follow-up on the Thread's Ticket.
    expect(policy.gate(guest, thread(['ticket']), [])).toMatchObject({ admissible: true, strength: 'inferred',
      basis: { via: 'admission', row: 'direct', cell: 'unlistedAddressed', observation: { mode: 'auto' } } })
    // With the direct row's unlisted-addressed cell set to ignore, the Thread's Ticket lends it no follow-up either.
    const strict = setup({ ...base, policy: { ...base.policy, sources: { ...base.policy.sources,
      feishu: { ...base.policy.sources.feishu!, admission: { direct: { unlistedAddressed: 'ignore' } } } } } })
    expect(strict.policy.gate(guest, thread(['ticket']), [])).toEqual({ admissible: false, reason: 'not_a_member' })
  })
  it('rejects automated messages, unknown senders where the table ignores them, and allowed senders who did not address the agent', () => {
    expect(policy.gate(feishu({ human: false }), thread(), [])).toEqual({ admissible: false, reason: 'not_human' })
    const strict = setup({ ...base, policy: { ...base.policy, sources: { ...base.policy.sources,
      feishu: { ...base.policy.sources.feishu!, admission: { [CHAT]: { unlistedAddressed: 'ignore' } } } } } })
    expect(strict.policy.gate(feishu({ actor: { source: 'feishu', id: 'ou_guest' } }), thread(), [])).toEqual({ admissible: false, reason: 'not_a_member' })
    expect(policy.gate(unaddressed({ meta: { chatId: CHAT, direct: false, mentioned: false } }), thread(), [])).toEqual({ admissible: false, reason: 'no_mention' })
  })
})
describe('admission table', () => {
  const STRANGER = 'ou_stranger'
  const withTable = (admission: Record<string, Record<string, string>>, config: Record<string, unknown> = {}, mode: 'off' | 'observe' | 'auto' = 'auto') => SettingsSchema.parse({ ...base,
    eval: { ...base.eval, mode },
    sources: { ...base.sources, feishu: { enabled: true, config: { ...base.sources.feishu!.config, ...config } } },
    policy: { ...base.policy, sources: { ...base.policy.sources, feishu: { ...base.policy.sources.feishu!, admission } } } })
  const inChat = (chatId: string, sender = MEMBER, addressed = true): Trigger => {
    const message = feishu({ actor: { source: 'feishu', id: sender }, meta: { chatId, direct: false, mentioned: addressed } })
    if (addressed) return message
    const { addressed: _addressed, ...rest } = message
    return rest
  }
  it('applies the defaults with every cell unset: an unlisted sender who addresses the agent becomes an inferred candidate', () => {
    expect(policy.gate(inChat(OBSERVED, MEMBER, false), thread(), [])).toMatchObject({ admissible: true, strength: 'inferred', basis: { via: 'admission', row: OBSERVED, cell: 'listedUnaddressed', observation: { mode: 'auto' } } })
    expect(policy.gate(inChat(CHAT, STRANGER), thread(), [])).toMatchObject({ admissible: true, strength: 'inferred', basis: { via: 'admission', row: CHAT, cell: 'unlistedAddressed', observation: { mode: 'auto' } } })
    expect(policy.gate(feishu({ actor: { source: 'feishu', id: STRANGER }, addressed: 'direct', meta: { chatId: 'p2p', direct: true, mentioned: false } }), thread(), []))
      .toMatchObject({ admissible: true, strength: 'inferred', basis: { via: 'admission', row: 'direct', cell: 'unlistedAddressed', observation: { mode: 'auto' } } })
    // Setting the cell to ignore keeps the unlisted sender out.
    expect(setup(withTable({ [CHAT]: { unlistedAddressed: 'ignore' } })).policy.gate(inChat(CHAT, STRANGER), thread(), [])).toEqual({ admissible: false, reason: 'not_a_member' })
    expect(setup(withTable({ direct: { unlistedAddressed: 'ignore' } })).policy.gate(feishu({ actor: { source: 'feishu', id: STRANGER }, addressed: 'direct', meta: { chatId: 'p2p', direct: true, mentioned: false } }), thread(), [])).toEqual({ admissible: false, reason: 'not_a_member' })
    // A listed sender who addresses the agent makes an explicit request whatever the table says.
    expect(setup(withTable({ [CHAT]: { unlistedAddressed: 'ignore' } })).policy.gate(inChat(CHAT), thread(), [])).toMatchObject({ admissible: true, strength: 'explicit' })
  })
  it('makes an unlisted sender\'s mention explicit or inferred as the row says, and an inferred one waits for a mode that assesses', () => {
    const explicit = setup(withTable({ [CHAT]: { unlistedAddressed: 'explicit' } })).policy.gate(inChat(CHAT, STRANGER), thread(), [])
    expect(explicit).toEqual({ admissible: true, strength: 'explicit', basis: { source: 'feishu', scope: { chatId: CHAT, direct: false, mentioned: true }, row: CHAT, via: 'admission', cell: 'unlistedAddressed', addressed: 'mention' } })
    expect(setup(withTable({ [CHAT]: { unlistedAddressed: 'inferred' } })).policy.gate(inChat(CHAT, STRANGER), thread(), [])).toMatchObject({ admissible: true, strength: 'inferred', basis: { cell: 'unlistedAddressed' } })
    expect(setup(withTable({ [CHAT]: { unlistedAddressed: 'inferred' } }, {}, 'off')).policy.gate(inChat(CHAT, STRANGER), thread(), [])).toEqual({ admissible: false, reason: 'not_a_member' })
    expect(setup(withTable({ direct: { unlistedAddressed: 'explicit' } })).policy.gate(feishu({ actor: { source: 'feishu', id: STRANGER }, addressed: 'direct', meta: { chatId: 'p2p', direct: true, mentioned: false } }), thread(), [])).toMatchObject({ admissible: true, strength: 'explicit', basis: { row: 'direct', cell: 'unlistedAddressed' } })
    // A cell applies only to its own row: an explicit cell on OBSERVED leaves CHAT's unlisted-addressed cell at ignore here.
    expect(setup(withTable({ [CHAT]: { unlistedAddressed: 'ignore' }, [OBSERVED]: { unlistedAddressed: 'explicit' } })).policy.gate(inChat(CHAT, STRANGER), thread(), []))
      .toEqual({ admissible: false, reason: 'not_a_member' })
  })
  it('ignores a listed sender\'s unaddressed message where the row says so, and never reads the table for messages the chat does not receive', () => {
    expect(setup(withTable({ [OBSERVED]: { listedUnaddressed: 'ignore' } })).policy.gate(inChat(OBSERVED, MEMBER, false), thread(), [])).toEqual({ admissible: false, reason: 'admission_ignored' })
    // An @-only chat receives no unaddressed message, so even an inferred cell does not admit one.
    expect(setup(withTable({ [CHAT]: { listedUnaddressed: 'inferred' } })).policy.gate(inChat(CHAT, MEMBER, false), thread(), [])).toEqual({ admissible: false, reason: 'no_mention' })
    expect(setup(withTable({ [CHAT]: { unlistedUnaddressed: 'inferred' } })).policy.gate(inChat(CHAT, STRANGER, false), thread(), [])).toEqual({ admissible: false, reason: 'not_a_member' })
  })
  it('listens to mentions in chats that are not listed, as the row other, only when the Feishu card says so', () => {
    expect(sources.scope(inChat('oc_elsewhere'))).toEqual({ listened: false, reason: 'chat_not_allowed' })
    const others = setup(withTable({ other: { unlistedAddressed: 'explicit' } }, { otherChats: 'mentions' }))
    expect(others.sources.scope(inChat('oc_elsewhere'))).toEqual({ listened: true, observed: false, row: 'other' })
    expect(others.policy.gate(inChat('oc_elsewhere'), thread(), [])).toMatchObject({ admissible: true, strength: 'explicit', basis: { row: 'other' } })
    expect(others.policy.gate(inChat('oc_elsewhere', STRANGER), thread(), [])).toMatchObject({ admissible: true, strength: 'explicit', basis: { row: 'other', cell: 'unlistedAddressed' } })
  })
  it('listens to every message in chats that are not listed when the Feishu card says All, offering the unaddressed cells', () => {
    const others = setup(withTable({ other: { unlistedAddressed: 'explicit', unlistedUnaddressed: 'inferred' } }, { otherChats: 'all' }))
    expect(others.sources.scope(inChat('oc_elsewhere', MEMBER, false))).toEqual({ listened: true, observed: true, row: 'other' })
    expect(others.sources.channelAllowed({ source: 'feishu', address: { chatId: 'oc_elsewhere' } })).toBe(true)
    // A listed sender's unaddressed message becomes an inferred candidate; an unlisted sender's follows the cell.
    expect(others.policy.gate(inChat('oc_elsewhere', MEMBER, false), thread(), [])).toMatchObject({ admissible: true, strength: 'inferred',
      basis: { via: 'admission', row: 'other', cell: 'listedUnaddressed', observation: { mode: 'auto' } } })
    expect(others.policy.gate(inChat('oc_elsewhere', STRANGER, false), thread(), [])).toMatchObject({ admissible: true, strength: 'inferred',
      basis: { via: 'admission', row: 'other', cell: 'unlistedUnaddressed', observation: { mode: 'auto' } } })
    expect(others.policy.gate(inChat('oc_elsewhere', STRANGER), thread(), [])).toMatchObject({ admissible: true, strength: 'explicit',
      basis: { row: 'other', cell: 'unlistedAddressed' } })
    // Leaving the unlisted-unaddressed cell at its default ignores it, and Eval off admits no inferred candidate.
    expect(setup(withTable({ other: { unlistedAddressed: 'explicit' } }, { otherChats: 'all' })).policy
      .gate(inChat('oc_elsewhere', STRANGER, false), thread(), [])).toEqual({ admissible: false, reason: 'not_a_member' })
    expect(setup(withTable({ other: { unlistedUnaddressed: 'inferred' } }, { otherChats: 'all' }, 'off')).policy
      .gate(inChat('oc_elsewhere', MEMBER, false), thread(), [])).toEqual({ admissible: false, reason: 'no_mention' })
    // The admission table offers all three cells only while other chats receive every message.
    const row = (config: Record<string, unknown>) => feishuKind.policy!.rows!(config).find(item => item.id === 'other')!
    expect(row({ otherChats: 'all' })).toMatchObject({ note: { en: 'All' }, cells: { listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: true } })
    expect(row({ otherChats: 'mentions' })).toMatchObject({ note: { en: '@ only' }, cells: { listedUnaddressed: false, unlistedAddressed: true, unlistedUnaddressed: false } })
    // A new card defaults to "@ only" for other chats.
    expect(row({})).toMatchObject({ note: { en: '@ only' }, cells: { listedUnaddressed: false, unlistedAddressed: true, unlistedUnaddressed: false } })
  })
  it('admits no inferred follow-up while Eval is off, as no other inferred candidate, and still a listed sender\'s', () => {
    const quiet = { meta: { chatId: CHAT, direct: false, mentioned: false } }
    const off = setup({ ...base, eval: { ...base.eval, mode: 'off' } }).policy
    expect(off.gate(unaddressed({ ...quiet, actor: { source: 'feishu', id: 'ou_guest' } }), thread(['ticket']), []))
      .toEqual({ admissible: false, reason: 'not_a_member' })
    expect(off.gate(unaddressed(quiet), thread(['ticket']), [])).toMatchObject({ admissible: true, strength: 'explicit', basis: { via: 'followup' } })
  })
  it('makes an explicit request of an unlisted sender\'s message whose cell is explicit, also on a Thread with Tickets, in every mode', () => {
    for (const mode of ['auto', 'observe', 'off'] as const) {
      const open = setup(withTable({ [CHAT]: { unlistedAddressed: 'explicit' } }, {}, mode))
      expect(open.policy.gate(inChat(CHAT, STRANGER), thread(['ticket']), [])).toMatchObject({ admissible: true, strength: 'explicit',
        basis: { via: 'admission', cell: 'unlistedAddressed' } })
      // A cell that is not explicit leaves the follow-up inferred, while Eval is on.
      const strict = setup(withTable({ [CHAT]: { unlistedAddressed: 'ignore' } }, {}, mode))
      expect(strict.policy.gate(inChat(CHAT, STRANGER), thread(['ticket']), [])).toMatchObject(mode === 'off'
        ? { admissible: false } : { admissible: true, strength: 'inferred', basis: { via: 'followup' } })
    }
  })
  it('keeps follow-ups on a Thread with Tickets outside the table', () => {
    const strict = setup(withTable({ [OBSERVED]: { listedUnaddressed: 'ignore', unlistedUnaddressed: 'ignore' } }))
    expect(strict.policy.gate(inChat(OBSERVED, MEMBER, false), thread(['ticket']), [])).toMatchObject({ admissible: true, strength: 'explicit', basis: { via: 'followup' } })
    expect(strict.policy.gate(inChat(OBSERVED, STRANGER, false), thread(['ticket']), [])).toMatchObject({ admissible: true, strength: 'inferred', basis: { via: 'followup' } })
  })
  it('lends no follow-up strength to an unaddressed message when every ticket on the Thread ended merged or closed', () => {
    const ended = (outcome: 'merged' | 'closed' | 'completed' | 'dropped') =>
      ({ id: 'ticket', ended: { at: '', by: 'executor' as const, reason: outcome, outcome } }) as Ticket
    const live = { id: 'ticket' } as Ticket
    const quiet = { meta: { chatId: CHAT, direct: false, mentioned: false } }
    const guest = unaddressed({ ...quiet, actor: { source: 'feishu', id: STRANGER } })
    // A live ticket, or one that ended completed or dropped, takes an unaddressed follow-up as before.
    expect(policy.gate(guest, thread(), [live])).toMatchObject({ admissible: true, strength: 'inferred', basis: { via: 'followup' } })
    for (const outcome of ['completed', 'dropped'] as const) {
      expect(policy.gate(guest, thread(), [ended(outcome)])).toMatchObject({ admissible: true, strength: 'inferred', basis: { via: 'followup' } })
    }
    // One live ticket among ended ones keeps the follow-up strength.
    expect(policy.gate(guest, thread(), [ended('merged'), live])).toMatchObject({ admissible: true, strength: 'inferred', basis: { via: 'followup' } })
    // A merged or closed ticket takes an addressed message as a follow-up, but no unaddressed one.
    for (const outcome of ['merged', 'closed'] as const) {
      expect(policy.gate(guest, thread(), [ended(outcome)])).toMatchObject({ admissible: false })
      expect(policy.gate(inChat(CHAT, MEMBER, false), thread(), [ended(outcome)])).toMatchObject({ admissible: false, reason: 'no_mention' })
    }
    // The unaddressed message is an ordinary candidate only where the admission table admits one.
    const observed = { actor: { source: 'feishu', id: STRANGER }, meta: { chatId: OBSERVED, direct: false, mentioned: false } }
    expect(setup(withTable({ [OBSERVED]: { unlistedUnaddressed: 'inferred' } })).policy.gate(unaddressed(observed), thread(), [ended('merged')]))
      .toMatchObject({ admissible: true, strength: 'inferred', basis: { via: 'admission', cell: 'unlistedUnaddressed', observation: { mode: 'auto' } } })
    expect(setup(withTable({ [OBSERVED]: { unlistedUnaddressed: 'ignore' } })).policy.gate(unaddressed(observed), thread(), [ended('merged')])).toMatchObject({ admissible: false })
    expect(setup(withTable({ [OBSERVED]: { listedUnaddressed: 'inferred' } })).policy.gate(inChat(OBSERVED, MEMBER, false), thread(), [ended('closed')]))
      .toMatchObject({ admissible: true, strength: 'inferred', basis: { via: 'admission', cell: 'listedUnaddressed', observation: { mode: 'auto' } } })
    expect(setup(withTable({ [OBSERVED]: { listedUnaddressed: 'ignore' } })).policy.gate(inChat(OBSERVED, MEMBER, false), thread(), [ended('closed')]))
      .toMatchObject({ admissible: false })
  })
  it('lends no follow-up strength from a context-only peer ticket when the owning ticket ended merged or closed', () => {
    const owner = { id: 'owner', ended: { at: '', by: 'executor' as const, reason: 'merged', outcome: 'merged' as const } } as Ticket
    const peer = { id: 'peer' } as Ticket
    const followedForContext = { ...thread(['owner', 'peer']), context: ['peer'] }
    const quiet = { meta: { chatId: CHAT, direct: false, mentioned: false } }
    // The live peer follows the Thread only for context, so the merged owner's Thread lends the unaddressed message no follow-up.
    expect(policy.gate(unaddressed(quiet), followedForContext, [owner, peer])).toEqual({ admissible: false, reason: 'no_mention' })
    expect(policy.gate(unaddressed({ ...quiet, actor: { source: 'feishu', id: STRANGER } }), followedForContext, [owner, peer]))
      .toEqual({ admissible: false, reason: 'not_a_member' })
    // With the owning ticket live, an unaddressed message from the list is still its follow-up.
    expect(policy.gate(unaddressed(quiet), followedForContext, [{ id: 'owner' } as Ticket, peer])).toMatchObject({ admissible: true, strength: 'explicit', basis: { via: 'followup' } })
    expect(policy.gate(unaddressed({ ...quiet, actor: { source: 'feishu', id: STRANGER } }), followedForContext, [{ id: 'owner' } as Ticket, peer]))
      .toMatchObject({ admissible: true, strength: 'inferred', basis: { via: 'followup' } })
  })
  it('invalidates a Mandate once its cell gives less than the strength it was accepted with, and keeps it while the cell holds', () => {
    const open = withTable({ [CHAT]: { unlistedAddressed: 'explicit' } })
    const gate = setup(open).policy.gate(inChat(CHAT, STRANGER), thread(), [])
    if (!gate.admissible) throw new Error('expected admission')
    const mandate = { strength: gate.strength, policyVersion: 'v', basis: gate.basis, actor: { source: 'feishu', id: STRANGER }, scope: '' }
    expect(setup(open).policy.revalidate(mandate)).toBe(true)
    expect(setup(withTable({ [CHAT]: { unlistedAddressed: 'inferred' } })).policy.revalidate(mandate)).toBe(false)
    expect(setup(withTable({})).policy.revalidate(mandate)).toBe(false)
  })
  it('changes the Policy version when a cell changes', () => {
    expect(setup(withTable({ [CHAT]: { unlistedAddressed: 'explicit' } })).version).not.toBe(setup().version)
    expect(setup(withTable({})).version).toBe(setup().version)
  })
})
describe('revalidating a Mandate from the admission table', () => {
  type Cell = 'listedUnaddressed' | 'unlistedAddressed' | 'unlistedUnaddressed'
  const cells: Cell[] = ['listedUnaddressed', 'unlistedAddressed', 'unlistedUnaddressed']
  const SENDER = 'ou_sender'
  const origins: { cell: Cell; strength: 'explicit' | 'inferred' }[] = [
    { cell: 'listedUnaddressed', strength: 'inferred' }, { cell: 'unlistedAddressed', strength: 'explicit' },
    { cell: 'unlistedAddressed', strength: 'inferred' }, { cell: 'unlistedUnaddressed', strength: 'inferred' },
  ]
  const cases = origins.flatMap(origin => [true, false].flatMap(listed => (['off', 'observe', 'auto'] as const).flatMap(mode => [true, false].flatMap(rule =>
    (['all', 'mentions', 'none'] as const).flatMap(scope => [true, false].map(holds => ({ ...origin, listed, mode, rule, scope, holds })))))))
  /** docs/002: the Thread must still be received; a listed sender who addresses the agent is explicit; a sender listed since takes the listed cell. */
  function expected({ cell, strength, listed, mode, rule, scope, holds }: typeof cases[number]): boolean {
    if (scope === 'none') return false
    if (cell === 'unlistedAddressed' && listed) return true
    const now = cell === 'unlistedUnaddressed' && listed ? 'listedUnaddressed' : cell
    if ((now === 'listedUnaddressed' && !listed) || !holds) return false
    return strength === 'explicit' || (mode === 'auto' && rule)
  }
  it.each(cases)('$cell ($strength), listed now $listed, mode $mode, rule on $rule, chat receives $scope, cell holds $holds', item => {
    // The row gives each cell the strength the Mandate was accepted with, or, when it no longer holds, ignore.
    const grant = (cell: Cell) => !item.holds ? 'ignore' : cell === 'unlistedAddressed' ? item.strength : 'inferred'
    const chats = item.scope === 'none' ? [] : [{ chatId: CHAT, listen: item.scope }]
    const settings = SettingsSchema.parse({
      eval: { mode: item.mode },
      // Other chats receive nothing, so 'none' means the chat is unreceived; the listed chat's row carries mentions or all.
      sources: { feishu: feishuSource({ chats, directMessages: true, otherChats: 'none' }) },
      policy: {
        rules: [{ id: 'copy', name: 'Copy', enabled: item.rule, instruction: 'x' }],
        sources: { feishu: { allowed: item.listed ? [{ id: SENDER }] : [], admission: { [CHAT]: Object.fromEntries(cells.map(cell => [cell, grant(cell)])) } } },
      },
    })
    const addressed = item.cell === 'unlistedAddressed'
    const observed = item.strength === 'inferred' ? { observation: { mode: 'auto' as const }, rules: ['copy'] } : {}
    const basis: MandateBasis = { via: 'admission', source: 'feishu', scope: { chatId: CHAT, direct: false, mentioned: addressed }, row: CHAT, cell: item.cell,
      ...addressed ? { addressed: 'mention' as const } : {}, ...observed }
    const mandate = { strength: item.strength, policyVersion: 'v', basis, actor: { source: 'feishu', id: SENDER }, scope: '' }
    expect(setup(settings).policy.revalidate(mandate)).toBe(expected(item))
  })
})
describe('revalidate and version', () => {
  it('keeps explicit Mandates while the sender stays allowed and the Source still listens, and rule Mandates only while auto mode and the rules hold', () => {
    const basis: MandateBasis = { via: 'addressed', source: 'feishu', scope: { chatId: CHAT, direct: false }, sender: 'Alice', addressed: 'mention' }
    const mandate = { strength: 'explicit' as const, policyVersion: 'v', basis, actor: { source: 'feishu', id: MEMBER }, scope: '' }
    expect(policy.revalidate(mandate)).toBe(true)
    const nobody = { ...base, policy: { ...base.policy, sources: {} } }
    expect(setup(nobody).policy.revalidate(mandate)).toBe(false)
    const silent = { ...base, sources: { feishu: feishuSource({ chats: [], directMessages: true, otherChats: 'none' }) } }
    expect(setup(silent).policy.revalidate(mandate)).toBe(false)
    // A Mandate from before the gate recorded how it admitted a Trigger holds while its sender is listed and the Source listens.
    const listed: MandateBasis = { via: 'listed', source: 'feishu', scope: { chatId: CHAT, direct: false }, sender: 'Alice' }
    expect(setup(silent).policy.revalidate({ ...mandate, basis: listed })).toBe(false)
    expect(policy.revalidate({ ...mandate, basis: listed })).toBe(true)
    const inferred = { ...mandate, strength: 'inferred' as const, basis: { via: 'listed', observation: {}, rules: ['copy'] } satisfies MandateBasis }
    expect(policy.revalidate(inferred)).toBe(true)
    expect(setup({ ...base, eval: { ...base.eval, mode: 'observe' } }).policy.revalidate(inferred)).toBe(false)
    expect(setup({ ...base, policy: { ...base.policy, rules: base.policy.rules.map(rule => ({ ...rule, enabled: rule.id !== 'copy' })) } }).policy.revalidate(inferred)).toBe(false)
    expect(setup(nobody).policy.revalidate({ ...mandate, basis: { via: 'followup' } })).toBe(true)
  })
  it('changes the Policy version for rules, accept mode and the Sources\' parts, not for pause, concurrency, models or Source configuration', () => {
    const version = setup().version
    expect(setup({ ...base, paused: true, executor: { ...base.executor, maxWorkers: 9 }, eval: { ...base.eval, timeoutSeconds: 300 }, sources: { ...base.sources, github: { enabled: true, config: { pollSeconds: 600 } } } }).version).toBe(version)
    expect(setup({ ...base, sources: { feishu: feishuSource({ chats: [], directMessages: false }) } }).version).toBe(version)
    expect(setup({ ...base, eval: { ...base.eval, mode: 'off' } }).version).not.toBe(version)
    expect(setup({ ...base, policy: { ...base.policy, sources: { ...base.policy.sources, github: { allowed: [], admission: {} } } } }).version).not.toBe(version)
  })
})
describe('settings migration', () => {
  it('moves each member\'s identity into each Source\'s part of the Policy and drops the fields prompts and the execution environment replaced', () => {
    const saved = SettingsSchema.parse(migrateSettings({
      policy: { members: [{ name: 'Alice', feishuId: MEMBER, github: 'alice' }, { name: 'Bob', feishuId: 'ou_bob', github: '' }, { name: 'Carol', feishuId: '', github: 'carol' }], memberChat: CHAT, autoMergeLineLimit: 300,
        rules: [{ id: 'visual', name: 'V', enabled: true, visual: true, instruction: 'x' }] },
      executor: { maxWorkers: 2, reviewer: 'dave', visualReviewer: 'carol', branchPrefix: 'bot/' },
      sources: { feishu: { enabled: true, config: { chats: [], directMessages: true }, authority: { chats: [] } } },
    }))
    expect(saved.policy).toEqual({
      rules: [{ id: 'visual', name: 'V', enabled: true, instruction: 'x' }],
      sources: { feishu: { allowed: [{ id: MEMBER, name: 'Alice' }, { id: 'ou_bob', name: 'Bob' }], syncChat: CHAT, admission: {} }, github: { allowed: [{ id: 'alice' }, { id: 'carol' }], admission: {} } },
    })
    expect(saved).toMatchObject({ paused: false, executor: { model: null, maxWorkers: 2, directory: '', prepare: '', blockedCommands: [] } })
    expect(saved.sources.feishu).toEqual({ enabled: true, config: { chats: [], directMessages: true } })
    expect(SettingsSchema.parse(migrateSettings(saved))).toEqual(saved)
    expect(SettingsSchema.parse(migrateSettings({ executor: { maxWorkers: 2, paused: true } }))).toMatchObject({ paused: true, executor: { maxWorkers: 2 } })
  })
  it('moves pre-domain chat lists into the Feishu Source, the pause into a setting of its own, and members into the Sources\' parts', () => {
    const migrated = SettingsSchema.parse(migrateSettings({ paused: true, allowedChats: [CHAT, OBSERVED], allowDirectMessages: false, pollSeconds: 120, maxWorkers: 5, members: [{ name: 'A', feishuId: MEMBER, github: 'a' }],
      models: { orchestrator: { provider: 'p', model: 'm' }, worker: null, admission: null }, admission: { mode: 'auto', chats: [OBSERVED], maxEvaluators: 1, timeoutSeconds: 90, rules: [] } }))
    expect(migrated).toEqual({
      paused: true,
      sources: { feishu: feishuSource({ chats: [{ chatId: CHAT, listen: 'mentions' }, { chatId: OBSERVED, listen: 'all' }], directMessages: false }), github: { enabled: true, config: { pollSeconds: 120 } } },
      policy: { rules: [], sources: { feishu: { allowed: [{ id: MEMBER, name: 'A' }], admission: {} }, github: { allowed: [{ id: 'a' }], admission: {} } } },
      eval: { mode: 'auto', timeoutSeconds: 90, model: { provider: 'p', model: 'm' }, extraTools: [] },
      executor: { model: null, tiers: [], maxWorkers: 5, directory: '', prepare: '', cleanup: '', retentionDays: 7, blockedCommands: [], extraTools: [] },
    })
    expect(migrateSettings(migrated)).toEqual(migrated)
  })
  it('leaves chats that were observed only while admission was off outside the Feishu Source', () => {
    const migrated = SettingsSchema.parse(migrateSettings({ allowedChats: [CHAT], members: [], admission: { mode: 'off', chats: [OBSERVED] } }))
    expect(migrated.sources.feishu!.config).toEqual({ chats: [{ chatId: CHAT, listen: 'mentions' }], directMessages: true })
  })
})

it('renames the variables a stored prepare command reads from earlier project names to the current one', () => {
  const settings = SettingsSchema.parse(migrateSettings({ executor: { prepare: 'git worktree add "$DSH_TAG_DIR" -b "agent/${DSH_GO_NAME}" "refs/x/$DSH_FREELANCER_TICKET"' } }))
  expect(settings.executor.prepare).toBe('git worktree add "$DSH_SUPERAGENT_DIR" -b "agent/${DSH_SUPERAGENT_NAME}" "refs/x/$DSH_SUPERAGENT_TICKET"')
})

it('reads a stored GitHub Source configuration that names a merge account without it', () => {
  const settings = SettingsSchema.parse(migrateSettings({ sources: { github: { enabled: true, config: { repository: 'acme/widgets', cli: 'gh-agent', mergeCli: 'gh-merge-account', pollSeconds: 120 } } } }))
  expect(settings.sources.github!.config).toEqual({ repository: 'acme/widgets', cli: 'gh-agent', pollSeconds: 120 })
})

describe('assessment outcomes', () => {
  const settings = (mode: 'auto' | 'observe') => {
    const parsed = SettingsSchema.parse({})
    return { ...parsed, eval: { ...parsed.eval, mode } }
  }
  const direction = { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: 'asked' }
  const judged = (current: ReturnType<typeof settings>, matched: boolean) =>
    current.policy.rules.filter(rule => rule.enabled).map(rule => ({ rule_id: rule.id, matched, reason: 'judged' }))
  const accept = (current: ReturnType<typeof settings>, matched = true) => ({ decision: 'accept' as const, rule_assessments: judged(current, matched),
    direction, title: 'Fix', scope: 'small', reason: 'asked', intent_evidence: 'quote', worktree_name: 'fix-copy' })
  it('accepts an inferred candidate on its matched rules in auto mode only, and the Policy admits only enabled matched rules', () => {
    const auto = settings('auto')
    const outcome = assessmentOutcome(accept(auto), auto, 'inferred')
    expect(outcome).toMatchObject({ kind: 'accept', rules: auto.policy.rules.filter(rule => rule.enabled).map(rule => rule.id), name: 'fix-copy' })
    expect(outcome).not.toHaveProperty('tier')
    expect(assessmentOutcome({ ...accept(auto), executor_tier: 'ui' }, auto, 'inferred')).toMatchObject({ kind: 'accept', tier: 'ui' })
    expect(assessmentOutcome({ ...accept(settings('observe')), executor_tier: 'ui' }, settings('observe'), 'inferred'))
      .toMatchObject({ audit: { proposal: { executor_tier: 'ui' } } })
    // A Gerrit target branch named by the requester is kept on the accept (trimmed), and in the observe-mode proposal.
    expect(assessmentOutcome({ ...accept(auto), target_branch: ' feat/i18n ' }, auto, 'inferred')).toMatchObject({ kind: 'accept', targetBranch: 'feat/i18n' })
    expect(assessmentOutcome(accept(auto), auto, 'inferred')).not.toHaveProperty('targetBranch')
    expect(assessmentOutcome({ ...accept(settings('observe')), target_branch: 'feat/i18n' }, settings('observe'), 'inferred'))
      .toMatchObject({ kind: 'ignore', audit: { proposal: { target_branch: 'feat/i18n' } } })
    expect(assessmentOutcome(accept(settings('observe')), settings('observe'), 'inferred'))
      .toMatchObject({ kind: 'ignore', reason: { code: 'observed', values: { text: 'asked' } }, audit: { would_accept: true } })
    expect(assessmentOutcome(accept(auto, false), auto, 'inferred')).toMatchObject({ kind: 'ignore', reason: { code: 'noRuleMatched' } })
    expect(() => assessmentOutcome({ ...accept(auto), rule_assessments: [] }, auto, 'inferred')).toThrow('Exactly one assessment for every enabled rule')
    expect(() => assessmentOutcome({ ...accept(auto), intent_evidence: null }, auto, 'inferred')).toThrow('Acceptance requires intent_evidence')
    const scope = { scope: () => ({ listened: true as const, observed: true }) }
    const enabled = auto.policy.rules.find(rule => rule.enabled)!.id
    expect(settingsPolicy(auto, scope).admitsInferred([enabled])).toBe(true)
    expect(settingsPolicy(auto, scope).admitsInferred(['unknown'])).toBe(false)
    expect(settingsPolicy(auto, scope).admitsInferred([])).toBe(false)
    expect(settingsPolicy(settings('observe'), scope).admitsInferred([enabled])).toBe(false)
  })
})

describe('admission table settings', () => {
  it('refuses an explicit cell for messages that do not address the agent, in the settings and in a submitted Policy', () => {
    for (const cell of ['listedUnaddressed', 'unlistedUnaddressed']) {
      const part = { allowed: [], admission: { [CHAT]: { [cell]: 'explicit' } } }
      expect(() => SettingsSchema.parse({ policy: { sources: { feishu: part } } })).toThrow()
      expect(() => sources.validatePolicy({ feishu: part })).toThrow()
    }
    expect(sources.validatePolicy({ feishu: { allowed: [], admission: { [CHAT]: { unlistedAddressed: 'explicit' } } } }).feishu)
      .toMatchObject({ admission: { [CHAT]: { unlistedAddressed: 'explicit' } } })
  })
  it('accepts an explicit candidate whatever the accept mode, which bears only on inferred ones', () => {
    const rules = SettingsSchema.parse({}).policy.rules.filter(rule => rule.enabled)
    const direction = { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: 'asked' }
    const assessment = { decision: 'accept' as const, direction, title: 'Fix', scope: 'small', reason: 'asked', intent_evidence: 'quote',
      rule_assessments: rules.map((rule, index) => ({ rule_id: rule.id, matched: index === 0, reason: 'judged' })) }
    for (const mode of ['observe', 'off'] as const) {
      const settings = SettingsSchema.parse({ eval: { mode } })
      expect(assessmentOutcome(assessment, settings, 'explicit')).toMatchObject({ kind: 'accept', title: 'Fix' })
      expect(assessmentOutcome(assessment, settings, 'inferred')).toMatchObject({ kind: 'ignore', reason: { code: 'observed' } })
    }
  })
  it('admits a listed bot that mentions the agent where the Source does not observe its messages, as a listed person\'s mention needs none', () => {
    const settings = SettingsSchema.parse({ ...base, policy: { ...base.policy, sources: { ...base.policy.sources,
      feishu: { ...base.policy.sources.feishu, bots: [{ id: 'cli_alerts' }] } } } })
    const mention = feishu({ actor: { source: 'feishu', id: 'cli_alerts' }, human: false, meta: { chatId: CHAT, direct: false, mentioned: true } })
    expect(setup(settings).policy.gate(mention, thread(), [])).toMatchObject({ admissible: true, strength: 'inferred',
      basis: { via: 'bot', addressed: 'mention', row: CHAT } })
  })
})
describe('rule judgements', () => {
  it('refuses an assessment that judges one enabled rule twice and leaves another unjudged', () => {
    const parsed = SettingsSchema.parse({ eval: { mode: 'auto' }, policy: { rules: [{ id: 'copy', name: 'Copy', enabled: true, instruction: 'Fix typos.' },
      { id: 'visual', name: 'Visual', enabled: true, instruction: 'Fix colors.' }] } })
    const direction = { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: 'asked' }
    const assessment = { decision: 'accept' as const, direction, title: 'Fix', scope: 'small', reason: 'asked', intent_evidence: 'quote',
      rule_assessments: [{ rule_id: 'copy', matched: true, reason: 'typo' }, { rule_id: 'copy', matched: false, reason: 'again' }] }
    expect(() => assessmentOutcome(assessment, parsed, 'inferred')).toThrow('Exactly one assessment for every enabled rule')
    const once = { ...assessment, rule_assessments: [assessment.rule_assessments[0]!, { rule_id: 'visual', matched: false, reason: 'no colors' }] }
    expect(assessmentOutcome(once, parsed, 'inferred')).toMatchObject({ kind: 'accept', rules: ['copy'] })
  })
  it('gives new settings all eight rules enabled, so an assessment judges each of them', () => {
    const { rules } = SettingsSchema.parse({ eval: { mode: 'auto' } }).policy
    expect(rules.map(rule => [rule.id, rule.enabled])).toEqual([['copy', true], ['visual', true], ['plan-change', true], ['api-change', true],
      ['research', true], ['bug-triage', true], ['review-fix', true], ['design-question', true]])
    expect(rules.find(rule => rule.id === 'research')!.kind).toBe('answer')
    const review = rules.find(rule => rule.id === 'review-fix')!, design = rules.find(rule => rule.id === 'design-question')!
    expect(review).toMatchObject({ name: 'Review fixes', enabled: true, sources: ['github', 'gitlab', 'gerrit'] })
    expect(review.kind).toBeUndefined()
    expect(review.matchIsRequest).toBeUndefined()
    expect(design).toMatchObject({ name: 'Design questions', enabled: true, kind: 'answer', sources: ['github', 'gitlab', 'gerrit'] })
    expect(design.matchIsRequest).toBeUndefined()
    // The texts reach the Gerrit prompt too, so they name no code host or review workflow of another forge.
    for (const rule of [review, design]) expect(rule.instruction).not.toMatch(/GitHub|GitLab|\bPRs?\b|\bMRs?\b|pull request|merge request/i)
    const direction = { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: 'asked' }
    const assessment = { decision: 'accept' as const, direction, title: 'Fix', scope: 'small', reason: 'asked', intent_evidence: 'quote',
      rule_assessments: rules.map(rule => ({ rule_id: rule.id, matched: rule.id === 'copy', reason: rule.id === 'copy' ? 'typo' : 'not this rule' })) }
    expect(assessmentOutcome(assessment, SettingsSchema.parse({ eval: { mode: 'auto' } }), 'inferred')).toMatchObject({ kind: 'accept', rules: ['copy'] })
    // Judging only the first two rules no longer covers the built-in set.
    expect(() => assessmentOutcome({ ...assessment, rule_assessments: assessment.rule_assessments.slice(0, 2) },
      SettingsSchema.parse({ eval: { mode: 'auto' } }), 'inferred')).toThrow('Exactly one assessment for every enabled rule')
  })
  it('accepts a question under answer rules alone without implementation intent, and keeps change rules to a settled direction', () => {
    const parsed = SettingsSchema.parse({ eval: { mode: 'auto' }, policy: { rules: [{ id: 'copy', name: 'Copy', enabled: true, instruction: 'Fix typos.' },
      { id: 'research', name: 'Research', enabled: true, kind: 'answer', instruction: 'Answer questions.' }] } })
    const open = { implementation_requested: false, target_basis: 'undetermined', requires_design_decision: true, evidence: 'asks whether an RPC can take a duration' }
    const judged = (copy: boolean, research: boolean) => [{ rule_id: 'copy', matched: copy, reason: 'r' }, { rule_id: 'research', matched: research, reason: 'r' }]
    const assessment = { decision: 'accept' as const, direction: open, title: 'Duration parameter', scope: 'feasibility', reason: 'asked',
      intent_evidence: 'quote', worktree_name: 'rpc-duration', rule_assessments: judged(false, true) }
    expect(assessmentOutcome(assessment, parsed, 'inferred')).toMatchObject({ kind: 'accept', rules: ['research'], answer: true, name: 'rpc-duration' })
    expect(assessmentOutcome({ ...assessment, rule_assessments: judged(true, true) }, parsed, 'inferred'))
      .toMatchObject({ kind: 'ignore', reason: { code: 'directionUnsettled' } })
    const observed = { ...parsed, eval: { ...parsed.eval, mode: 'observe' as const } }
    expect(assessmentOutcome(assessment, observed, 'inferred')).toMatchObject({ kind: 'ignore', audit: { would_accept: true, proposal: { answer: true } } })
    expect(() => assessmentOutcome({ ...assessment, worktree_name: undefined }, parsed, 'inferred')).toThrow('worktree_name')
    const settled = { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: 'asked' }
    expect(assessmentOutcome({ ...assessment, direction: settled, rule_assessments: judged(true, false) }, parsed, 'inferred')).not.toHaveProperty('answer')
  })
  it('takes the match of a rule whose match is the request as the ask, but still needs a settled target and no design decision', () => {
    const parsed = SettingsSchema.parse({ eval: { mode: 'auto' }, policy: { rules: [{ id: 'copy', name: 'Copy', enabled: true, instruction: 'Fix typos.' },
      { id: 'bug-triage', name: 'Bugs', enabled: true, matchIsRequest: true, instruction: 'Investigate new bugs.' }] } })
    const unasked = { implementation_requested: false, target_basis: 'existing-standard', requires_design_decision: false, evidence: 'freezes' }
    const judged = (copy: boolean, bug: boolean) => [{ rule_id: 'copy', matched: copy, reason: 'r' }, { rule_id: 'bug-triage', matched: bug, reason: 'r' }]
    const assessment = { decision: 'accept' as const, direction: unasked, title: 'Freeze', scope: 'investigate', reason: 'new bug',
      intent_evidence: 'quote', worktree_name: 'freeze-bug', rule_assessments: judged(false, true) }
    expect(assessmentOutcome(assessment, parsed, 'inferred')).toMatchObject({ kind: 'accept', rules: ['bug-triage'] })
    // Another matched change rule still needs someone to ask for its change.
    expect(assessmentOutcome({ ...assessment, rule_assessments: judged(true, true) }, parsed, 'inferred'))
      .toMatchObject({ kind: 'ignore', reason: { code: 'directionUnsettled' } })
    for (const open of [{ target_basis: 'undetermined' }, { requires_design_decision: true }]) {
      expect(assessmentOutcome({ ...assessment, direction: { ...unasked, ...open } }, parsed, 'inferred'))
        .toMatchObject({ kind: 'ignore', reason: { code: 'directionUnsettled' } })
    }
    expect(() => RuleSchema.parse({ id: 'x', name: 'X', enabled: true, matchIsRequest: 'yes', instruction: 'y' })).toThrow()
  })
  it('ships a bug triage rule, on by default, whose match is the request and that names no deployment', () => {
    const rule = DEFAULT_RULES.find(item => item.id === 'bug-triage')!
    expect(rule).toMatchObject({ enabled: true, matchIsRequest: true })
    expect(rule.kind).toBeUndefined()
    expect(rule.instruction).not.toMatch(/https?:|\.cn\b|\.com\b/)
  })
})
describe('rule sources', () => {
  const rules = [
    { id: 'copy', name: 'Copy', enabled: true, instruction: 'Fix typos.' },
    { id: 'gl', name: 'GL', enabled: true, sources: ['gitlab'], instruction: 'Work on merge requests.' },
    { id: 'off', name: 'Off', enabled: false, sources: ['gitlab'], instruction: 'Never enabled.' },
    { id: 'ask', name: 'Ask', enabled: true, kind: 'answer' as const, sources: ['github', 'gitlab', 'gerrit'], instruction: 'Answer questions.' },
  ]
  const configured = (mode: 'auto' | 'observe' = 'auto') => SettingsSchema.parse({ eval: { mode }, policy: { rules } })
  const scope = () => ({ scope: () => ({ listened: true as const, observed: true }) })
  const direction = { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: 'asked' }
  const assessment = (source: string, matched: string[]) => ({
    decision: 'accept' as const, title: 'Fix', scope: 'small', reason: 'asked', intent_evidence: 'quote', worktree_name: 'fix-thing', direction,
    rule_assessments: enabledRules(configured(), source).map(rule => ({ rule_id: rule.id, matched: matched.includes(rule.id), reason: 'judged' })),
  })
  it('limits a rule to the Source kinds it names, and lets one without sources apply everywhere', () => {
    const parsed = configured()
    expect(ruleApplies(rules[0]!, 'feishu')).toBe(true)
    expect(ruleApplies(rules[0]!)).toBe(true)
    expect(ruleApplies(rules[1]!, 'gitlab')).toBe(true)
    expect(ruleApplies(rules[1]!, 'github')).toBe(false)
    expect(ruleApplies(rules[1]!)).toBe(true)
    expect(enabledRules(parsed).map(rule => rule.id)).toEqual(['copy', 'gl', 'ask'])
    expect(enabledRules(parsed, 'gitlab').map(rule => rule.id)).toEqual(['copy', 'gl', 'ask'])
    expect(enabledRules(parsed, 'github').map(rule => rule.id)).toEqual(['copy', 'ask'])
    expect(enabledRules(parsed, 'feishu').map(rule => rule.id)).toEqual(['copy'])
    expect(() => RuleSchema.parse({ id: 'bad', name: 'Bad', enabled: true, sources: [], instruction: 'x' })).toThrow()
    expect(() => RuleSchema.parse({ id: 'bad', name: 'Bad', enabled: true, sources: ['gitlab', 'gitlab'], instruction: 'x' })).toThrow('Duplicate rule sources')
    expect(() => RuleSchema.parse({ id: 'bad', name: 'Bad', enabled: true, sources: ['GitLab'], instruction: 'x' })).toThrow()
    expect(() => RuleSchema.parse({ id: 'bad', name: 'Bad', enabled: true, sources: ['git_lab'], instruction: 'x' })).toThrow()
  })
  it('judges an assessment against only the enabled rules that apply to its Source', () => {
    expect(assessmentOutcome(assessment('gitlab', ['gl']), configured(), 'inferred', 'gitlab')).toMatchObject({ kind: 'accept', rules: ['gl'] })
    expect(assessmentOutcome(assessment('github', ['ask']), configured(), 'inferred', 'github')).toMatchObject({ kind: 'accept', rules: ['ask'], answer: true })
    // A rule of another Source is neither required nor allowed in the judgements.
    const extra = { ...assessment('github', ['copy']), rule_assessments: [{ rule_id: 'copy', matched: true, reason: 'r' }, { rule_id: 'gl', matched: false, reason: 'r' }] }
    expect(() => assessmentOutcome(extra, configured(), 'inferred', 'github')).toThrow('Exactly one assessment for every enabled rule')
    const missing = { ...assessment('gitlab', ['gl']), rule_assessments: [{ rule_id: 'copy', matched: true, reason: 'r' }] }
    expect(() => assessmentOutcome(missing, configured(), 'inferred', 'gitlab')).toThrow('Exactly one assessment for every enabled rule')
    // Without a Source (records and callers from before it), every enabled rule is judged.
    const all = { ...assessment('gitlab', []), rule_assessments: ['copy', 'gl', 'ask'].map(id => ({ rule_id: id, matched: false, reason: 'r' })) }
    expect(assessmentOutcome(all, configured(), 'inferred')).toMatchObject({ kind: 'ignore', reason: { code: 'noRuleMatched' } })
  })
  it('admits an inferred accept only on enabled rules that apply to the Trigger\'s Source', () => {
    const policy = settingsPolicy(configured(), scope())
    expect(policy.admitsInferred(['gl'], 'gitlab')).toBe(true)
    expect(policy.admitsInferred(['gl'], 'github')).toBe(false)
    expect(policy.admitsInferred(['copy'], 'feishu')).toBe(true)
    expect(policy.admitsInferred(['ask'], 'gitlab')).toBe(true)
    expect(policy.admitsInferred(['off'], 'gitlab')).toBe(false)
    expect(policy.admitsInferred([], 'gitlab')).toBe(false)
    expect(settingsPolicy(configured('observe'), scope()).admitsInferred(['gl'], 'gitlab')).toBe(false)
  })
  it('keeps an inferred Mandate only while its matched rules are enabled and apply to its Source', () => {
    const mandate = { strength: 'inferred' as const, policyVersion: '', actor: { source: 'gitlab', id: 'alice' }, scope: '',
      basis: { via: 'followup' as const, source: 'gitlab', rules: ['gl'] } }
    expect(settingsPolicy(configured(), scope()).revalidate(mandate)).toBe(true)
    const moved = SettingsSchema.parse({ eval: { mode: 'auto' }, policy: { rules: [{ id: 'gl', name: 'GL', enabled: true, sources: ['github'], instruction: 'x' }] } })
    expect(settingsPolicy(moved, scope()).revalidate(mandate)).toBe(false)
    // Without a recorded Source the actor's Source decides.
    const older = { ...mandate, basis: { via: 'followup' as const, rules: ['gl'] } }
    expect(settingsPolicy(configured(), scope()).revalidate(older)).toBe(true)
    expect(settingsPolicy(moved, scope()).revalidate(older)).toBe(false)
    const disabled = SettingsSchema.parse({ eval: { mode: 'auto' }, policy: { rules: [{ id: 'gl', name: 'GL', enabled: false, sources: ['gitlab'], instruction: 'x' }] } })
    expect(settingsPolicy(disabled, scope()).revalidate(mandate)).toBe(false)
  })
  it('tells a ticket when its matched rule stops applying to its Source', () => {
    const base = SettingsSchema.parse({ eval: { mode: 'auto' }, policy: { rules: [{ id: 'gl', name: 'GL', enabled: true, sources: ['gitlab'], instruction: 'GL work.' }],
      sources: { gitlab: { allowed: [{ id: 'alice' }] } } } })
    const moved = SettingsSchema.parse({ ...base, policy: { ...base.policy, rules: [{ ...base.policy.rules[0]!, sources: ['github'] }] } })
    const ticket = { id: 't1', mandate: { strength: 'inferred', actor: { source: 'gitlab', id: 'alice' }, scope: '',
      basis: { via: 'admission', source: 'gitlab', cell: 'listedUnaddressed', observation: { mode: 'auto' }, rules: ['gl'] } } } as unknown as Ticket
    expect(policyEffects([ticket], base, moved, scope)).toEqual(new Map([['t1', { rules: [{ id: 'gl', name: 'GL', change: 'disabled' }] }]]))
  })
})
describe('policy effects', () => {
  const scope = () => ({ scope: () => ({ listened: true as const, observed: true }) })
  const base = SettingsSchema.parse({ policy: { rules: [{ id: 'copy', name: 'Copy', enabled: true, instruction: 'Fix typos.' },
    { id: 'visual', name: 'Visual', enabled: true, instruction: 'Fix colors.' }],
    sources: { feishu: { allowed: [{ id: 'ou_alice' }] } } } })
  const ticket = (id: string, mandate: object) => ({ id, mandate } as unknown as Ticket)
  const inferred = ticket('t1', { strength: 'inferred', actor: { source: 'feishu', id: 'ou_guest' }, basis: { via: 'listed', rules: ['copy'] } })
  const explicit = ticket('t2', { strength: 'explicit', actor: { source: 'feishu', id: 'ou_alice' }, basis: { via: 'listed', source: 'feishu' } })
  it('tells a ticket how a change bears on it, and leaves the others alone', () => {
    const rules = (copy: object, visual: object = {}) => ({ ...base, policy: { ...base.policy, rules: [{ ...base.policy.rules[0]!, ...copy }, { ...base.policy.rules[1]!, ...visual }] } })
    // A rule the ticket was not accepted under changes nothing for it.
    expect(policyEffects([inferred, explicit], base, rules({}, { enabled: false }), scope).size).toBe(0)
    expect(policyEffects([inferred], base, rules({ instruction: 'Fix typos only.' }), scope).get('t1'))
      .toEqual({ rules: [{ id: 'copy', name: 'Copy', change: 'changed', instruction: 'Fix typos only.' }] })
    expect(policyEffects([inferred], base, rules({ enabled: false }), scope).get('t1')).toEqual({ rules: [{ id: 'copy', name: 'Copy', change: 'disabled' }] })
    // Another sender on the list, as a member sync adds, bears on no ticket; taking the requester off it does.
    const allowed = (list: { id: string }[]) => ({ ...base, policy: { ...base.policy, sources: { ...base.policy.sources, feishu: { ...base.policy.sources.feishu!, allowed: list } } } })
    expect(policyEffects([inferred, explicit], base, allowed([{ id: 'ou_alice' }, { id: 'ou_bob' }]), scope).size).toBe(0)
    expect(policyEffects([explicit], base, allowed([]), scope).get('t2')).toEqual({ requesterAllowed: false, requester: { source: 'feishu', id: 'ou_alice' } })
  })
  it('tells an inferred ticket that inferred work is no longer accepted when the accept mode leaves auto, and names a bot it is for', () => {
    const auto = { ...base, eval: { ...base.eval, mode: 'auto' as const } }
    const observe = { ...base, eval: { ...base.eval, mode: 'observe' as const } }
    const rule = ticket('t3', { strength: 'inferred', actor: { source: 'feishu', id: 'ou_alice' },
      basis: { via: 'listed', source: 'feishu', rules: ['copy'], observation: {} } })
    const effects = policyEffects([rule, explicit], auto, observe, scope)
    // Not a sender's removal: the person who wrote it may still start work.
    expect(effects.get('t3')).toEqual({ proactive: false })
    expect(effects.has('t2')).toBe(false)
    const bot = ticket('t4', { strength: 'explicit', actor: { source: 'feishu', id: 'cli_ci_bot' }, basis: { via: 'listed', source: 'feishu' } })
    const listed = { ...base, policy: { ...base.policy, sources: { ...base.policy.sources, feishu: { ...base.policy.sources.feishu!, allowed: [{ id: 'cli_ci_bot' }] } } } }
    expect(policyEffects([bot], listed, base, scope).get('t4')).toEqual({ requesterAllowed: false, requester: { source: 'feishu', id: 'cli_ci_bot' } })
  })
  it('keeps an inferred follow-up\'s Mandate only while candidates become work and its rules are on, as any inferred one', () => {
    const followup = ticket('t5', { strength: 'inferred', actor: { source: 'feishu', id: 'ou_guest' }, scope: '',
      basis: { via: 'followup', source: 'feishu', scope: { chatId: 'oc_team' }, rules: ['copy'] } })
    const mode = (value: 'auto' | 'observe' | 'off') => ({ ...base, eval: { ...base.eval, mode: value } })
    const disabled = { ...mode('auto'), policy: { ...base.policy, rules: base.policy.rules.map(rule => ({ ...rule, enabled: rule.id !== 'copy' })) } }
    expect(settingsPolicy(mode('auto'), scope()).revalidate(followup.mandate)).toBe(true)
    for (const settings of [mode('observe'), mode('off'), disabled]) expect(settingsPolicy(settings, scope()).revalidate(followup.mandate)).toBe(false)
    expect(policyEffects([followup], mode('auto'), mode('observe'), scope).get('t5')).toEqual({ proactive: false })
    // An explicit follow-up holds whatever the mode.
    const explicitFollowup = ticket('t6', { ...followup.mandate, strength: 'explicit', actor: { source: 'feishu', id: 'ou_alice' } })
    expect(settingsPolicy(mode('off'), scope()).revalidate(explicitFollowup.mandate)).toBe(true)
  })
  it('revokes an inferred ticket whose cell weakens or whose candidates no longer become work, and reports a deleted rule disabled', () => {
    const chat = 'oc_1111111111111111111111111111'
    const table = (cell: 'inferred' | 'ignore', mode: 'auto' | 'observe' = 'auto') => SettingsSchema.parse({ ...base, eval: { ...base.eval, mode },
      policy: { ...base.policy, sources: { feishu: { ...base.policy.sources.feishu!, admission: { [chat]: { unlistedUnaddressed: cell } } } } } })
    const observed = () => ({ scope: () => ({ listened: true as const, observed: true, row: chat }) })
    const proactive = ticket('t3', { strength: 'inferred', actor: { source: 'feishu', id: 'ou_guest' }, scope: '',
      basis: { via: 'admission', cell: 'unlistedUnaddressed', source: 'feishu', scope: { chatId: chat }, row: chat, rules: ['copy'],
        observation: { mode: 'auto' } } })
    expect(policyEffects([proactive], table('inferred'), table('inferred'), observed).size).toBe(0)
    // A weaker cell takes the work from its sender, whom the effect names; a mode change only stops inferred work.
    expect(policyEffects([proactive], table('inferred'), table('ignore'), observed).get('t3'))
      .toEqual({ requesterAllowed: false, requester: { source: 'feishu', id: 'ou_guest' } })
    expect(policyEffects([proactive], table('inferred'), table('inferred', 'observe'), observed).get('t3')).toEqual({ proactive: false })
    const deleted = { ...base, policy: { ...base.policy, rules: base.policy.rules.filter(rule => rule.id !== 'visual') } }
    const visual = ticket('t4', { strength: 'explicit', actor: { source: 'feishu', id: 'ou_alice' },
      basis: { via: 'listed', source: 'feishu', rules: ['visual'] } })
    expect(policyEffects([visual], base, deleted, scope).get('t4')).toEqual({ rules: [{ id: 'visual', name: 'Visual', change: 'disabled' }] })
  })
})
describe('bots and events without a sender', () => {
  const observing = (config: Record<string, unknown>, part: Record<string, unknown> = {},
    mode: 'auto' | 'off' = 'auto') => SettingsSchema.parse({
    policy: { sources: { github: { allowed: [{ id: 'Alice' }], bots: [{ id: 'dependabot[bot]' }], ...part } } }, eval: { mode },
    sources: { github: { enabled: true, config } } })
  const comment: Trigger = { id: 'b', source: 'github', threads: [{ source: 'github', id: '1' }],
    actor: { source: 'github', id: 'dependabot[bot]' }, human: false, at: '', text: 'Bump lodash',
    meta: { number: 1, isPr: true, kind: 'conversation' } }
  const ci = (meta: Record<string, unknown>): Trigger => ({ id: 'ci', source: 'github', threads: [{ source: 'github', id: 'ci:main' }],
    actor: { source: 'github', id: '' }, human: false, at: '', text: 'CI failed 1/9 on main', meta: { ci: true, ...meta } })
  it('admits a bot on its Source\'s list as an inferred candidate where the Source observes its scope, and no other bot', () => {
    const { policy } = setup(observing({ observeComments: true }))
    expect(policy.gate(comment, thread(), [])).toMatchObject({ admissible: true, strength: 'inferred',
      basis: { via: 'bot', source: 'github', sender: 'dependabot[bot]', row: 'comments', observation: { mode: 'auto' } } })
    // Comments are observed by default, so a listed bot's unaddressed comment is received without its switch being named.
    expect(setup(observing({})).policy.gate(comment, thread(), [])).toMatchObject({ admissible: true, strength: 'inferred',
      basis: { via: 'bot', source: 'github', sender: 'dependabot[bot]', row: 'comments' } })
    // With the comments switch off, an unaddressed bot comment is not received.
    expect(setup(observing({ observeComments: false })).policy.gate(comment, thread(), [])).toEqual({ admissible: false, reason: 'not_human' })
    // A bot that addresses the agent still makes no explicit request; on a Thread with tickets it is no follow-up either.
    expect(policy.gate({ ...comment, addressed: 'mention' }, thread(['ticket']), [ticket])).toMatchObject({ strength: 'inferred',
      basis: { via: 'bot', addressed: 'mention' } })
    expect(policy.gate({ ...comment, actor: { source: 'github', id: 'renovate[bot]' } }, thread(), [])).toEqual({ admissible: false,
      reason: 'not_human' })
    expect(setup(observing({ observeComments: true }, {}, 'off')).policy.gate(comment, thread(), [])).toEqual({ admissible: false,
      reason: 'admission_ignored' })
  })
  it('keeps a bot candidate\'s Mandate while the bot stays on its list and candidates may become work', () => {
    const settings = observing({ observeComments: true })
    const mandate = { strength: 'inferred' as const, policyVersion: '', actor: comment.actor, scope: '',
      basis: { via: 'bot' as const, source: 'github', scope: comment.meta, row: 'comments', sender: 'dependabot[bot]',
        observation: { mode: 'auto' as const } } }
    expect(setup(settings).policy.revalidate(mandate)).toBe(true)
    expect(setup(observing({ observeComments: true }, { bots: [] })).policy.revalidate(mandate)).toBe(false)
    expect(setup({ ...settings, eval: { ...settings.eval, mode: 'observe' } }).policy.revalidate(mandate)).toBe(false)
  })
  it('finds a bot by an entry whose * stands for any characters, preferring an exact entry, and matches the whole name', () => {
    const settings = SettingsSchema.parse({ policy: { sources: { gitlab: { allowed: [], bots: [{ id: 'project_61_bot_*' },
      { id: 'Release_Bot' }, { id: '*-ci-bot' }] } } } })
    const bot = (id: string) => listedBot(settings, { source: 'gitlab', id })?.id
    expect(bot('project_61_bot_9f2c1a')).toBe('project_61_bot_*')
    expect(bot('PROJECT_61_BOT_x')).toBe('project_61_bot_*')
    expect(bot('project_61_bot_')).toBe('project_61_bot_*')
    expect(bot('release_bot')).toBe('Release_Bot')
    expect(bot('web-ci-bot')).toBe('*-ci-bot')
    // The pattern covers the whole name, and its other characters, such as the dot of a name, are literal.
    expect(bot('project_610_bot_x')).toBeUndefined()
    expect(bot('xproject_61_bot_x')).toBeUndefined()
    expect(bot('web-ci-bot-2')).toBeUndefined()
    expect(listedBot(SettingsSchema.parse({ policy: { sources: { gitlab: { allowed: [], bots: [{ id: 'a.b' }] } } } }),
      { source: 'gitlab', id: 'axb' })).toBeUndefined()
  })
  it('admits the default branch\'s CI through its row once observed and set, and never a PR\'s CI', () => {
    const admission = { ci: { unlistedUnaddressed: 'inferred' } }
    const branch = setup(observing({ observeCi: true }, { admission })).policy.gate(ci({ branch: 'main' }), thread(), [])
    expect(branch).toMatchObject({ admissible: true, strength: 'inferred',
      basis: { via: 'admission', cell: 'unlistedUnaddressed', row: 'ci', observation: { mode: 'auto' } } })
    // The cell defaults to ignore, so observing the CI changes nothing until the table says so.
    expect(setup(observing({ observeCi: true })).policy.gate(ci({ branch: 'main' }), thread(), [])).toEqual({ admissible: false,
      reason: 'admission_ignored' })
    const pull = setup(observing({ observeCi: true }, { admission })).policy.gate(ci({ number: 9, isPr: true }), thread(), [])
    expect(pull).toEqual({ admissible: false, reason: 'not_human' })
  })
  it('admits a Feishu bot on its list in a chat the Source observes', () => {
    const settings = SettingsSchema.parse({ ...base, policy: { ...base.policy, sources: { ...base.policy.sources,
      feishu: { ...base.policy.sources.feishu, bots: [{ id: 'cli_alerts', name: 'Alerts' }] } } } })
    const alert = unaddressed({ actor: { source: 'feishu', id: 'cli_alerts' }, human: false,
      meta: { chatId: OBSERVED, direct: false, mentioned: false } })
    expect(setup(settings).policy.gate(alert, thread(), []))
      .toMatchObject({ admissible: true, strength: 'inferred', basis: { via: 'bot', sender: 'Alerts', row: OBSERVED } })
    // In a chat the Source receives only mentions in, a bot's message that does not address the agent is not received.
    const unobserved = setup(settings).policy.gate({ ...alert, meta: { chatId: CHAT, direct: false, mentioned: false } }, thread(), [])
    expect(unobserved).toEqual({ admissible: false, reason: 'not_human' })
  })
  it('says on the GitHub bot list when a listed bot\'s comment is received: when it mentions the agent, or comments are observed', () => {
    const field = githubKind.policy!.fields.find(item => item.key === 'bots')!
    const comments = githubKind.fields.find(item => item.key === 'observeComments')!.label
    expect(field.hint!.en).toContain('mentions the agent')
    expect(field.hint!.en).toContain(comments.en)
    expect(field.hint!.zh).toContain(comments.zh)
  })
  it('names a GitHub Trigger\'s receiving scope, which the Source observes where its switch is on', () => {
    const { sources } = setup(observing({ observeIssues: true }))
    const github = (meta: Record<string, unknown>) => ({ source: 'github', meta })
    expect(sources.scope(github({ kind: 'issue', number: 3 }))).toEqual({ listened: true, observed: true, row: 'issues' })
    expect(sources.scope(github({ kind: 'pull', number: 4, isPr: true }))).toEqual({ listened: true, observed: false, row: 'pulls' })
    // Comments are observed by default, so the comment scope is observed without its switch being named.
    expect(sources.scope(github({ kind: 'inline', number: 4 }))).toEqual({ listened: true, observed: true, row: 'comments' })
    expect(sources.scope(github({ ci: true, branch: 'main' }))).toEqual({ listened: true, observed: false, row: 'ci' })
    expect(sources.scope(github({ ci: true, number: 4 }))).toEqual({ listened: true, observed: false })
    const rows = githubKind.policy!.rows!({ observeIssues: true })
    expect(rows.map(row => [row.id, row.cells])).toEqual([
      ['issues', { listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: true }],
      ['pulls', { listedUnaddressed: false, unlistedAddressed: true, unlistedUnaddressed: false }],
      ['comments', { listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: true }],
      ['ci', { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: false }]])
    // With the comments switch off, the comment scope is received only when addressed.
    const strict = setup(observing({ observeIssues: true, observeComments: false }))
    expect(strict.sources.scope(github({ kind: 'inline', number: 4 }))).toEqual({ listened: true, observed: false, row: 'comments' })
    const off = githubKind.policy!.rows!({ observeIssues: true, observeComments: false })
    expect(off.map(row => [row.id, row.cells])).toEqual([
      ['issues', { listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: true }],
      ['pulls', { listedUnaddressed: false, unlistedAddressed: true, unlistedUnaddressed: false }],
      ['comments', { listedUnaddressed: false, unlistedAddressed: true, unlistedUnaddressed: false }],
      ['ci', { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: false }]])
  })
})
