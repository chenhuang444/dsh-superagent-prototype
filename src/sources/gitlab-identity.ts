/**
 * Who wrote a GitLab note or item, and whom it addresses, under the deployment's GitLab identity (`GitlabIdentityKind`).
 *
 * `dedicated`: the agent has an account of its own; its notes are the ones that account wrote, and `@<login>` addresses it.
 * `personal`: the agent acts with the operator's own account. Every note, MR description and acknowledgement the host writes
 * starts with the bold `[superagent]` prefix, ends with a visible signature and carries a hidden marker; a note of that account
 * without the marker is the operator's own, and a line that starts with the trigger word and a colon, after any mentions,
 * addresses the agent.
 */
import { escapeRegExp, sameName } from '../infra/text.ts'
import { chinese, ownWords, summons } from './personal-identity.ts'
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
/** True when a note or item addresses the agent: by `@login` with `dedicated`, by the trigger word with `personal`. */
export const addressesAgent = (text: string, identity: GitlabIdentity): boolean =>
  identity.identity === 'personal' ? summons(text, identity.trigger) : mentions(text, identity.login)
/**
 * True when, under `personal`, a note only asks the operator as a person: it mentions their account and does not address the
 * agent. Such a note is no message for the agent, unless it answers in a discussion the agent took part in.
 */
export const forOwnerOnly = (text: string, identity: GitlabIdentity): boolean =>
  identity.identity === 'personal' && mentions(ownWords(text), identity.login) && !summons(text, identity.trigger)

export { chinese }
/** The bold `[superagent]` line alone at the start of every body the host writes under `personal`. */
export const PREFIX = '**[superagent]**'
/**
 * The visible line a `personal` deployment adds under everything the host writes: who wrote it on whose behalf, and how to
 * address the agent rather than the person. It mentions nobody and addresses nobody: a zero-width space follows the `@` of the
 * account, and the trigger word is in code.
 */
export function signature(identity: GitlabIdentity, text: string): string {
  const { login, trigger } = identity
  return chinese(text)
    ? `<sub>—— 由 DSH superagent 代 ${login} 发出。👉 找 agent 请在评论开头写 \`${trigger}:\`；直接 @${'\u200b'}${login} 是找本人。</sub>`
    : `<sub>— Posted by DSH superagent on behalf of ${login}. 👉 To address the agent, start a comment with \`${trigger}:\`; mentioning @${'\u200b'}${login} reaches the person.</sub>`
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
