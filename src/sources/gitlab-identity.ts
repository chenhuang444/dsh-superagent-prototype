/**
 * Who wrote a GitLab note or item, and whom it addresses, under the deployment's GitLab identity (`GitlabIdentityKind`).
 *
 * `dedicated`: the agent has an account of its own; its notes are the ones that account wrote, and `@<login>` addresses it.
 * `personal`: the agent acts with the operator's own account. Every note, MR description and acknowledgement the host writes
 * starts with the bold `[superagent]` prefix, ends with a visible signature and carries a hidden marker; a note of that account
 * without the marker is the operator's own. A line that starts with the trigger word and a colon, after any mentions, addresses
 * the agent(s) it names: the mentioned accounts, or the note's own author when it names none. A trigger line that names nobody
 * who is the operator addresses another agent, not this one; a note that only mentions the operator account stays with them.
 */
import { escapeRegExp, sameName } from '../infra/text.ts'
import { chinese, ownWords, summons, summonsMentions } from './personal-identity.ts'
import type { GitlabAccount } from '../deployment.ts'

/** The account and identity a decision reads; tests and channels pass only these fields. */
export type GitlabIdentity = Pick<GitlabAccount, 'login' | 'identity' | 'trigger'>
/** The hidden marker of a message the host wrote; `id` is the outbox message's, or the tool call's, id. */
export const markerOf = (id: string): string => `<!-- dsh-superagent:${id} -->`
const MARKER = /<!-- dsh-superagent:[^\s>]+ -->/
/** True when `body` carries a host marker. */
export const marked = (body: string | null | undefined): boolean => MARKER.test(body ?? '')

/** True when the agent wrote a note or item: its account's, and with `personal` only one the host marked. */
export function byAgent(author: string, body: string | null | undefined, identity: GitlabIdentity): boolean {
  if (!sameName(author, identity.login)) return false
  return identity.identity === 'dedicated' || marked(body)
}
/** True when the operator wrote it with their own account under `personal`: the account's, without the host's marker. */
export const byOwner = (author: string, body: string | null | undefined, identity: GitlabIdentity): boolean =>
  identity.identity === 'personal' && sameName(author, identity.login) && !marked(body)

/** `@login`, in any case, not inside an address or a longer name. */
export const mentions = (text: string, login: string): boolean =>
  new RegExp(`(?<![\\w@.])@${escapeRegExp(login)}(?![A-Za-z0-9_-]|\\.\\w)`, 'i').test(text)

export { ownWords, summons }
/** How a note or item addresses the agent, or why it does not. */
export type GitlabAddress = 'addressed' | 'other-agent' | 'owner-only' | 'ordinary'
/**
 * Classifies who a note or item addresses. Under `dedicated`, a mention of the account anywhere addresses it. Under
 * `personal`, a trigger line (`agent:` at a line start, after any mentions) addresses the agents it names — the mentioned
 * accounts, or the note's own author when it names none — so a bare trigger by someone else is for their own agent, not
 * this one. With no trigger line, a note that mentions the operator is `owner-only`; everything else is `ordinary`.
 */
export function addressOf(text: string, identity: GitlabIdentity, author?: string): GitlabAddress {
  const { login, trigger } = identity
  if (identity.identity === 'dedicated') return mentions(text, login) ? 'addressed' : 'ordinary'
  const lines = summonsMentions(text, trigger)
  if (!lines) return mentions(ownWords(text), login) ? 'owner-only' : 'ordinary'
  for (const named of lines) {
    const targets = named.length ? named : author ? [author] : []
    if (targets.some(name => sameName(name, login))) return 'addressed'
  }
  return 'other-agent'
}
/** True when a note or item addresses this agent (see {@link addressOf}). */
export const addressesAgent = (text: string, identity: GitlabIdentity, author?: string): boolean =>
  addressOf(text, identity, author) === 'addressed'
/**
 * True when, under `personal`, a note only asks the operator as a person: it mentions their account and addresses no agent.
 * Such a note is no message for the agent, unless it answers in a discussion the agent took part in.
 */
export const forOwnerOnly = (text: string, identity: GitlabIdentity, author?: string): boolean =>
  addressOf(text, identity, author) === 'owner-only'
/** True when, under `personal`, a trigger line addresses another person's agent rather than this one. */
export const forOtherAgent = (text: string, identity: GitlabIdentity, author?: string): boolean =>
  addressOf(text, identity, author) === 'other-agent'

export { chinese }
/** The bold `[superagent]` line alone at the start of every body the host writes under `personal`. */
export const PREFIX = '**[superagent]**'
/**
 * The visible line a `personal` deployment adds under everything the host writes: who wrote it on whose behalf, and how to
 * address this agent rather than the person. It mentions nobody and addresses nobody: a zero-width space follows each `@` of
 * the account, and the trigger word is in code.
 */
export function signature(identity: GitlabIdentity, text: string): string {
  const { login, trigger } = identity
  return chinese(text)
    ? `<sub>—— 由 DSH superagent 代 ${login} 发出。👉 找 ${login} 的 agent 请写 \`@${'\u200b'}${login} ${trigger}:\`；直接 @${'\u200b'}${login} 是找本人。</sub>`
    : `<sub>— Posted by DSH superagent on behalf of ${login}. 👉 To reach ${login}'s agent, write \`@${'\u200b'}${login} ${trigger}:\`; mentioning @${'\u200b'}${login} reaches the person.</sub>`
}
/**
 * A body the host posts: the text, under `personal` the `[superagent]` prefix above it and the signature below it, and the
 * marker of `id`. `language` is the text whose language the signature follows (the request a reply answers), the text itself
 * by default.
 */
export function signedBody(identity: GitlabIdentity, id: string, text: string, language = text): string {
  const body = text.trimEnd()
  const parts = identity.identity === 'personal' ? [PREFIX, body, signature(identity, language)] : [body]
  return `${parts.filter(part => part).join('\n\n')}\n\n${markerOf(id)}`
}
