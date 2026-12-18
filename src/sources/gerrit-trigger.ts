/**
 * Gerrit changes, change messages and inline comments normalized into domain Triggers, with the addressing rules of the
 * deployment's Gerrit identity:
 *
 * `dedicated`: the agent has a service account; a message addresses it by `@<login>`, `@<email>` or the pseudonymized
 * `<GERRIT_ACCOUNT_<id>>` template, and everything the account writes is the agent's own.
 * `personal`: the agent acts with the operator's own account; the host tags what it writes (`dsh-superagent:<id>`). A
 * trigger line at a line start addresses the agents it names: leading mentions name those people's agents, and a trigger with
 * no mention addresses the commenter's own agent. A trigger line aimed at another agent is not received at all; mentioning the
 * operator alone reaches the person, not the agent.
 *
 * Only human, non-agent change messages and inline comments become Triggers. With `observeComments` off only explicitly
 * addressed ones do; with it on, ordinary human comments and change messages also become inferred candidates (or
 * follow-ups), except pure votes and review summaries, system messages, and under `personal` comments that only ask the
 * operator unless the agent has joined the change. Pure votes, label changes and system messages never wake the agent
 * (their change state is still observed).
 */
import { z } from 'zod'
import { key, type ChannelRef, type Trigger } from '../core/index.ts'
import type { GerritAccount } from '../deployment.ts'
import { parseGerritTime } from '../forge/gerrit-http.ts'
import { escapeRegExp, sameName } from '../infra/text.ts'
import { ownWords } from './personal-identity.ts'

export const SOURCE = 'gerrit'
/** The ReviewInput tag prefix of everything the host writes; a Gerrit tag applies to the change message, votes and inline comments. */
export const TAG_PREFIX = 'dsh-superagent:'
/** The account fields the addressing and self-filter rules read; a resolved `GerritAccount` satisfies it. */
export type GerritIdentity = Pick<GerritAccount, 'login' | 'email' | 'identity' | 'trigger' | 'accountId'> & { emails?: readonly string[] }
/** A repository as Gerrit references name it: `main` for the deployment's primary repository (or `gerrit` when Gerrit is a secondary connection). */
export interface GerritRepoRef { id: string; project: string }
/** The companion repository a reference names, or undefined for the primary repository (`main`), which carries none. */
const companion = (repo?: GerritRepoRef): GerritRepoRef | undefined => repo && repo.id !== 'main' ? repo : undefined

/**
 * A Gerrit Thread id: the change number alone for the primary repository (`12`), or prefixed with the repository id for a
 * companion (`web:12`); the full Thread key prefixes `gerrit:` (`gerrit:12`, `gerrit:web:12`). A secondary Gerrit connection's
 * primary repository has id `gerrit`, so its Thread key is `gerrit:gerrit:12`.
 */
export const gerritThread = (repoId: string, number: number): string => repoId === 'main' ? String(number) : `${repoId}:${number}`
/** The full Thread key (`gerrit:12`, `gerrit:web:12`) of change `number` in repository `repoId`. */
export const gerritThreadKey = (repoId: string, number: number): string => `${SOURCE}:${gerritThread(repoId, number)}`
/** A Gerrit Thread id split into its repository and change number. */
export interface ParsedGerritThread { repoId: string; number: number }
/** Splits `12` or `web:12`; undefined for any other id (`main:12` is not written, the primary repository has no prefix). */
export function parseGerritThread(thread: string): ParsedGerritThread | undefined {
  const match = /^(?:([a-z][a-z0-9-]{0,31}):)?([1-9]\d*)$/.exec(thread)
  if (!match || match[1] === 'main') return undefined
  return { repoId: match[1] ?? 'main', number: Number(match[2]) }
}
/** The web page of change `number` in `project` on the server at `url` (`https://host[:port]`): `<url>/c/<project>/+/<n>`. */
export const gerritChangeUrl = (url: string, project: string, number: number): string => `${url.replace(/\/+$/, '')}/c/${project}/+/${number}`

/**
 * The Gerrit reply address of change `number` in `project`: `url` is the change's page, and `commentId` (with `path`, `line`
 * and `side` of a parent-side comment) marks an inline reply in that comment's thread; a change-level message has none.
 * A companion repository's address also names its `repo` id; the primary repository's carries none.
 */
export const gerritChannel = (number: number, project: string,
  extra: { repo?: GerritRepoRef; commentId?: string; path?: string; line?: number; side?: string; patchSet?: number; url?: string } = {}): ChannelRef => {
  const name = companion(extra.repo)
  return { source: SOURCE, thread: gerritThreadKey(name?.id ?? 'main', number),
    address: { kind: 'change', number: String(number), project: name ? name.project : project, ...name ? { repo: name.id } : {},
      ...extra.commentId ? { commentId: extra.commentId } : {}, ...extra.path ? { path: extra.path } : {},
      ...extra.line != null ? { line: String(extra.line) } : {}, ...extra.side === 'PARENT' ? { side: 'PARENT' } : {},
      ...extra.patchSet != null ? { patchSet: String(extra.patchSet) } : {}, ...extra.url ? { url: extra.url } : {} } }
}

/** A Gerrit account as change and comment payloads report it; only `DETAILED_ACCOUNTS` fills username and email. */
export const AccountSchema = z.looseObject({
  _account_id: z.number().int().nullish(), name: z.string().nullish(), display_name: z.string().nullish(), email: z.string().nullish(),
  username: z.string().nullish(), tags: z.array(z.string()).nullish(), inactive: z.boolean().nullish(),
}).nullish()
export type GerritActor = NonNullable<z.infer<typeof AccountSchema>>
/** An author as payloads may carry it: absent or null for a deleted or system account. */
export type MaybeActor = GerritActor | null | undefined
/** One message of a change's history; system messages carry a `tag` such as `autogenerated:gerrit:newPatchSet`. */
export const ChangeMessageSchema = z.looseObject({
  id: z.string(), author: AccountSchema, real_author: AccountSchema, date: z.string(), message: z.string(), tag: z.string().nullish(),
  _revision_number: z.number().int().nullish(),
})
export type ChangeMessage = z.infer<typeof ChangeMessageSchema>
/** One inline comment of a change; `/changes/<id>/comments` keys them by path and the comment itself may omit `path`. */
export const CommentSchema = z.looseObject({
  id: z.string(), path: z.string().nullish(), line: z.number().int().nullish(), side: z.string().nullish(),
  range: z.looseObject({ start_line: z.number().int().nullish(), start_character: z.number().int().nullish(),
    end_line: z.number().int().nullish(), end_character: z.number().int().nullish() }).nullish(),
  in_reply_to: z.string().nullish(), message: z.string().nullish(), updated: z.string().nullish(), author: AccountSchema,
  tag: z.string().nullish(), patch_set: z.number().int().nullish(), revision_number: z.number().int().nullish(),
  unresolved: z.boolean().nullish(),
})
export type Comment = z.infer<typeof CommentSchema>
/** The comments of a change by path, with each comment's `path` filled from the map key when the payload omits it. */
export type Comments = Record<string, Comment[]>
export const CommentsSchema = z.record(z.string(), z.array(z.unknown())).transform(map => {
  const comments: Comments = {}
  for (const [path, items] of Object.entries(map)) {
    const parsed = items.flatMap(item => { const result = CommentSchema.safeParse(item); return result.success ? [{ ...result.data, path: result.data.path ?? path }] : [] })
    if (parsed.length) comments[path] = parsed
  }
  return comments
})
/**
 * A change as the query, detail and state endpoints return it. `messages` is present with `o=MESSAGES`; a malformed message
 * is skipped so one bad record never hides a change. `_more_changes` marks the last item of a query page that has more.
 */
export const ChangeSchema = z.looseObject({
  _number: z.number().int().positive(), project: z.string(), branch: z.string().nullish(), subject: z.string().nullish(),
  status: z.string().nullish(), topic: z.string().nullish(), change_id: z.string().nullish(), owner: AccountSchema,
  created: z.string().nullish(), updated: z.string().nullish(), submitted: z.string().nullish(),
  current_revision: z.string().nullish(), current_revision_number: z.number().int().nullish(),
  messages: z.array(z.unknown()).nullish().transform(items => items?.flatMap(item => {
    const result = ChangeMessageSchema.safeParse(item); return result.success ? [result.data] : []
  })),
  labels: z.record(z.string(), z.unknown()).nullish(), total_comment_count: z.number().int().nullish(),
  unresolved_comment_count: z.number().int().nullish(), _more_changes: z.boolean().nullish(),
})
export type Change = z.infer<typeof ChangeSchema>

/** What a Trigger names of its change: its repository, canonical project, number and web page. */
export interface GerritChangeRef { repo: GerritRepoRef; project: string; number: number; url: string }
/** Builds the change reference used by trigger builders; `baseUrl` is the Gerrit server's `https://host[:port]`. */
export const changeRef = (repo: GerritRepoRef, number: number, baseUrl: string, project = repo.project): GerritChangeRef =>
  ({ repo, project, number, url: gerritChangeUrl(baseUrl, project, number) })

/** The author of a change message: `author`, else the impersonated `real_author` when the payload carries only that. */
export const authorOf = (message: Pick<ChangeMessage, 'author' | 'real_author'>): GerritActor | undefined => message.author ?? message.real_author ?? undefined
/** The account's display handle: its username, else its numeric account id, else its email; empty when unknown. */
export const actorId = (author: MaybeActor): string =>
  author?.username || (author?._account_id != null ? String(author._account_id) : author?.email || '')

/** True when the payload's author is `agent`'s account: by numeric id, username or any registered email. */
export function sameGerritAccount(author: MaybeActor, agent: GerritIdentity): boolean {
  if (!author) return false
  if (author._account_id != null && author._account_id === agent.accountId) return true
  if (author.username && sameName(author.username, agent.login)) return true
  return !!author.email && [agent.email, ...(agent.emails ?? [])].filter(Boolean).some(email => sameName(author.email!, email))
}
/** True when the host's tag prefix marks the message as written by the agent under `personal`. */
export const agentTag = (tag: string | null | undefined): boolean => !!tag && tag.startsWith(TAG_PREFIX)
/** True when a Gerrit account carries the `SERVICE_USER` tag. */
const serviceUserTag = (author: MaybeActor): boolean => (author?.tags ?? []).some(tag => tag.toUpperCase() === 'SERVICE_USER')
/** True when a message or comment is Gerrit's own system output, such as an uploaded patch set or a merge. */
export const autogenerated = (tag: string | null | undefined): boolean => !!tag && tag.startsWith('autogenerated:')
/**
 * True when the agent itself wrote the message or comment: with `personal` a host-tagged message (whatever account posted
 * it), with `dedicated` any message of the agent's account.
 */
export const byAgent = (author: MaybeActor, tag: string | null | undefined, agent: GerritIdentity): boolean =>
  agent.identity === 'personal' ? agentTag(tag) : sameGerritAccount(author, agent)
/**
 * True when the message or comment came from a person: it names an author that is neither a service user, nor deleted
 * (`_account_id` 0), and it is not Gerrit-generated (`autogenerated:*`).
 */
export function isHuman(author: MaybeActor, tag: string | null | undefined): boolean {
  if (!author || serviceUserTag(author) || autogenerated(tag)) return false
  return author._account_id !== 0
}

/**
 * True when `text` mentions the account by its `@<login>`, one of its `@<email>` addresses or the pseudonymized
 * `<GERRIT_ACCOUNT_<id>>` template, in any case and at a word boundary, outside code and quotes.
 */
export function mentionsAccount(text: string, agent: GerritIdentity): boolean {
  const words = ownWords(text)
  if (agent.login) {
    if (new RegExp(`(?<![\\w@.-])@${escapeRegExp(agent.login)}(?![A-Za-z0-9_-]|\\.\\w)`, 'i').test(words)) return true
  }
  for (const email of new Set([agent.email, ...(agent.emails ?? [])].filter(Boolean))) {
    if (new RegExp(`(?<![\\w@.-])@${escapeRegExp(email)}(?![A-Za-z0-9_-])`, 'i').test(words)) return true
  }
  return agent.accountId != null && new RegExp(`(?<![A-Za-z0-9_])<GERRIT_ACCOUNT_${agent.accountId}>(?![A-Za-z0-9_])`, 'i').test(words)
}
/**
 * How a personal trigger line may name someone: the pseudonymized account template, a full email address, or a `@login`.
 * A mention is followed by a separator before the trigger word; the trigger line may start with up to three spaces.
 */
const MENTION_TOKEN = String.raw`(?:<GERRIT_ACCOUNT_\d+>|@[A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+|@[A-Za-z0-9_.-]+)`
const MENTION_SEPARATOR = '[\\s,，、]+'
/**
 * The mentions written before the trigger on every line that starts with the trigger word (outside quotes and code): one
 * entry per such line, with the mention tokens it names (an empty list when the trigger starts the line). Undefined when no
 * line does.
 */
function triggerMentions(text: string, trigger: string): string[][] | undefined {
  if (!trigger) return undefined
  const line = new RegExp(`^ {0,3}((?:${MENTION_TOKEN}${MENTION_SEPARATOR})*)${escapeRegExp(trigger)}\\s*[:：]`, 'i')
  const found: string[][] = []
  for (const item of ownWords(text).split('\n')) {
    const match = line.exec(item)
    if (!match) continue
    found.push([...match[1]!.matchAll(new RegExp(MENTION_TOKEN, 'gi'))].map(part => part[0]))
  }
  return found.length ? found : undefined
}
/** True when one mention token names `agent`, checking emails as emails so a login prefix inside another address never matches. */
function mentionIsOperator(mention: string, agent: GerritIdentity): boolean {
  if (mention.startsWith('<')) return mentionsAccount(mention, agent)
  if (/^@[^@\s]+@[^@\s]+$/.test(mention)) {
    const email = mention.slice(1).replace(/[.,;:]+$/, '')
    return [agent.email, ...(agent.emails ?? [])].filter(Boolean).some(item => sameName(email, item))
  }
  return mentionsAccount(mention, agent)
}
/** How a Gerrit message or comment addresses the agent, or why it does not. */
export type GerritAddress = 'addressed' | 'other-agent' | 'owner-only' | 'ordinary'
/**
 * Classifies who a change message or inline comment addresses. Under `dedicated`, a mention of the account anywhere
 * addresses it. Under `personal`, a trigger line addresses the agents it names: its leading mentions, or the comment's own
 * author when it names none. A trigger line aimed at another agent is `other-agent`; with no trigger line, a message that
 * mentions the operator is `owner-only` and everything else is `ordinary`.
 */
export function addressOf(text: string, agent: GerritIdentity, author?: MaybeActor): GerritAddress {
  if (agent.identity === 'dedicated') return mentionsAccount(text, agent) ? 'addressed' : 'ordinary'
  const lines = triggerMentions(text, agent.trigger)
  if (!lines) return mentionsAccount(text, agent) ? 'owner-only' : 'ordinary'
  for (const mentions of lines) {
    if (mentions.length === 0) {
      if (sameGerritAccount(author, agent)) return 'addressed'
    } else if (mentions.some(mention => mentionIsOperator(mention, agent))) return 'addressed'
  }
  return 'other-agent'
}
/** True when `text` addresses this agent (see {@link addressOf}). */
export function addressesAgent(text: string, agent: GerritIdentity, author?: MaybeActor): boolean {
  return addressOf(text, agent, author) === 'addressed'
}
/**
 * True when, under `personal`, a comment only asks the operator as a person: it mentions the operator's account and has no
 * trigger line naming an agent. Such a comment is kept for the person unless the agent has joined the change.
 */
export function forOwnerOnly(text: string, agent: GerritIdentity, author?: MaybeActor): boolean {
  return addressOf(text, agent, author) === 'owner-only'
}
/** A label vote in Gerrit's review summary: `Code-Review+2`, `Verified-1`, a custom `Foo-1`, or a removed `-Code-Review`. */
const VOTE_TOKEN = /^(?:[A-Za-z][A-Za-z0-9_-]*[+-]\d+|-[A-Za-z][A-Za-z0-9_-]*)(?=[\s,;]|$)/
/** Gerrit's count of inline comments in a review summary, such as `(2 comments)`. */
const COMMENT_COUNT = /^\(\d+\s+comments?\)(?=[\s,;]|$)/i
/** The `Patch Set N:` opening of a review's change message; only spaces and tabs after the colon belong to this line. */
const PATCH_SET = /^Patch Set\s+\d+:[ \t]*/i
/** Removes leading label votes and an inline-comment count from one summary line; `summary` tells whether any was found. */
function stripReviewSummary(text: string): { text: string; summary: boolean } {
  let rest = text
  let summary = false
  for (;;) {
    rest = rest.replace(/^[\s,;]+/, '')
    const vote = VOTE_TOKEN.exec(rest)
    if (vote) { rest = rest.slice(vote[0].length); summary = true; continue }
    const count = COMMENT_COUNT.exec(rest)
    if (count) { rest = rest.slice(count[0].length); summary = true; continue }
    break
  }
  return { text: rest, summary }
}
/**
 * The person's own text of a change message, without Gerrit's review summary (`Patch Set N:`, label votes and an
 * inline-comment count), or undefined when the message carries only such a summary (a pure vote or a review that points at
 * inline comments). Text after the summary, and a message on the summary line such as `Patch Set 1: Thanks!`, is kept.
 */
export function reviewMessageText(text: string): string | undefined {
  const normalized = text.replace(/\r\n/g, '\n').trim()
  if (!normalized) return undefined
  const prefix = PATCH_SET.exec(normalized)
  const rest = prefix ? normalized.slice(prefix[0].length) : normalized
  const newline = rest.indexOf('\n')
  const head = newline < 0 ? rest : rest.slice(0, newline)
  const tail = newline < 0 ? '' : rest.slice(newline + 1)
  const parsed = stripReviewSummary(head)
  // A comment count can sit on a following line; drop leading summary-only lines but keep any human text.
  const lines = tail.split('\n')
  while (lines.length) {
    const first = lines[0]!.trim()
    if (!first) { lines.shift(); continue }
    const summary = stripReviewSummary(first)
    if (summary.summary && !summary.text.trim()) { lines.shift(); continue }
    break
  }
  const body = [parsed.text.trim(), lines.join('\n').trim()].filter(part => part).join('\n').trim()
  return body || undefined
}
/** The place of an inline comment: its path (map key fallback), new-side line (`line`, else the range's end line) and side. */
export function commentPlace(comment: Comment, path?: string): { path: string; line?: number; side?: 'PARENT' } {
  const at = comment.path ?? path ?? ''
  const line = comment.line ?? comment.range?.end_line ?? undefined
  return { path: at, ...line != null ? { line } : {}, ...comment.side === 'PARENT' ? { side: 'PARENT' as const } : {} }
}

/** How the Source emits an ordinary Trigger for a human comment that does not address the agent. */
export interface OrdinaryOptions {
  /** True while `observeComments` receives ordinary human comments; without it only addressed ones become Triggers. */
  observed?: boolean
  /** True when the agent has joined the change (a host write or a subscribed ticket); owner-only comments are kept then. */
  joined?: boolean
}

/**
 * The change-level Trigger of a human change message: an addressed one always, and an ordinary one while `observed`.
 * Undefined for system, agent, empty or unaddressed messages when not observing, for pure votes and review summaries, and
 * under `personal` for a trigger line aimed at another agent. `meta.addressed` is present only for an addressed message; an
 * ordinary message carries no `addressed` field and its text omits Gerrit's review summary.
 */
export function changeMessageTrigger(message: ChangeMessage, ref: GerritChangeRef, agent: GerritIdentity,
  ordinary: OrdinaryOptions = {}): Trigger | undefined {
  const author = authorOf(message)
  if (!isHuman(author, message.tag) || byAgent(author, message.tag, agent)) return undefined
  const raw = message.message ?? ''
  if (!raw.trim()) return undefined
  const address = addressOf(raw, agent, author)
  if (address === 'other-agent') return undefined
  const addressed = address === 'addressed'
  const text = addressed ? raw : ordinary.observed ? reviewMessageText(raw) : undefined
  if (text === undefined) return undefined
  if (!addressed && address === 'owner-only' && !ordinary.joined) return undefined
  const at = parseGerritTime(message.date) ?? message.date
  const url = `${ref.url}#message-${message.id}`
  return { id: key('gerrit-message', ref.repo.id, String(ref.number), message.id), source: SOURCE,
    threads: [{ source: SOURCE, id: gerritThread(ref.repo.id, ref.number) }], actor: { source: SOURCE, id: actorId(author) }, human: true,
    ...addressed ? { addressed: 'mention' as const } : {}, at, text, channel: gerritChannel(ref.number, ref.project, { repo: ref.repo, url: ref.url }), url,
    meta: { repoId: ref.repo.id, project: ref.project, changeNumber: ref.number, kind: 'message', messageId: message.id,
      ...addressed ? { addressed: 'mention' as const } : {}, ...message.tag ? { tag: message.tag } : {} } }
}

/**
 * The inline-comment Trigger of a human comment: an addressed one always, and an ordinary one while `observed`.
 * Undefined for system, agent, empty or unaddressed comments when not observing, and under `personal` for a trigger line aimed
 * at another agent. `path` is the `/comments` map key. The reply address carries the comment id and its place, so a reply
 * goes inline there; an ordinary comment has no `addressed` field and asks the operator only until the agent has joined the
 * change.
 */
export function commentTrigger(comment: Comment, path: string, ref: GerritChangeRef, agent: GerritIdentity,
  ordinary: OrdinaryOptions = {}): Trigger | undefined {
  const author = comment.author
  if (!isHuman(author, comment.tag) || byAgent(author, comment.tag, agent)) return undefined
  const body = comment.message ?? ''
  if (!body.trim()) return undefined
  const address = addressOf(body, agent, author)
  if (address === 'other-agent') return undefined
  const addressed = address === 'addressed'
  if (!addressed && (!ordinary.observed || (address === 'owner-only' && !ordinary.joined))) return undefined
  const place = commentPlace(comment, path)
  const at = parseGerritTime(comment.updated) ?? comment.updated ?? new Date().toISOString()
  const url = `${ref.url}#comment-${comment.id}`
  const text = [`${place.path}${place.line != null ? `:${place.line}` : ''}`, body].filter(Boolean).join('\n\n')
  return { id: key('gerrit-comment', ref.repo.id, String(ref.number), comment.id), source: SOURCE,
    threads: [{ source: SOURCE, id: gerritThread(ref.repo.id, ref.number) }], actor: { source: SOURCE, id: actorId(author) }, human: true,
    ...addressed ? { addressed: 'mention' as const } : {}, at, text, url,
    channel: gerritChannel(ref.number, ref.project, { repo: ref.repo, commentId: comment.id, path: place.path, ...place.line != null ? { line: place.line } : {},
      ...place.side ? { side: place.side } : {}, ...comment.patch_set != null ? { patchSet: comment.patch_set } : {}, url: ref.url }),
    meta: { repoId: ref.repo.id, project: ref.project, changeNumber: ref.number, kind: 'comment', commentId: comment.id, path: place.path,
      ...place.line != null ? { line: place.line } : {}, ...place.side ? { side: place.side } : {},
      ...comment.patch_set != null ? { patchSet: comment.patch_set } : {}, ...comment.in_reply_to ? { inReplyTo: comment.in_reply_to } : {},
      ...comment.unresolved != null ? { unresolved: comment.unresolved } : {}, ...addressed ? { addressed: 'mention' as const } : {} } }
}
